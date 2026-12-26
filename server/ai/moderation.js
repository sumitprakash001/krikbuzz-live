'use strict';
// M5: chat moderation. A fast local filter catches common abuse (English + Hinglish, with leetspeak folding);
// when an LLM is configured it also classifies messages the filter lets through.
const llm = require('./llm');

const BLOCKLIST = [
  'fuck', 'fck', 'fuk', 'motherfucker', 'shit', 'bitch', 'bastard', 'asshole', 'dick', 'cunt', 'whore', 'slut', 'retard',
  'idiot', 'idiots', 'moron', 'dumbass', 'scum',
  'chutiya', 'chutia', 'madarchod', 'bhenchod', 'behenchod', 'bhosdi', 'bhosdike', 'gandu', 'randi', 'harami',
  'kutte', 'kamina', 'kamine', 'lodu', 'lavde', 'lund',
  // common Hinglish short forms
  'bsdk', 'bsdke', 'bsdka', 'bkl', 'bkchod', 'bakchod', 'mkc', 'mkb', 'tmkc', 'tmkb', 'bhosda', 'bhosdika', 'bhosdiwale',
  'chutiye', 'chutye', 'choot', 'gaand', 'lauda', 'lawda', 'randwa', 'madarjat',
];
const THREATS = [/\bteri (maa|ma|behen|bhen)\b/, /\bkill (you|u|him|her|them)\b/, /\bi will (hurt|kill|find) /, /\bgo die\b/, /\bkys\b/, /\bdie in a\b/];
// "chhakka" means a six in cricket, but aimed at a person it is a slur.
const SLUR_PATTERNS = [/\b(tu|tum|you|u|ur|you're|youre|ye|yeh)\s+(ek\s+|a\s+)?chh?akk?a\b/, /\b(n[i1]gg|f[a@]gg)/];

function fold(text) {
  return text.toLowerCase()
    .replace(/[@4]/g, 'a').replace(/[3]/g, 'e').replace(/[1!|]/g, 'i').replace(/[0]/g, 'o').replace(/[$5]/g, 's').replace(/[7]/g, 't')
    .replace(/(.)\1{2,}/g, '$1$1');
}

function localCheck(text) {
  const t = fold(text);
  const words = t.split(/[^a-z]+/).filter(Boolean);
  const squashed = t.replace(/[^a-z]/g, '');
  for (const w of words) if (BLOCKLIST.includes(w)) return { blocked: true, reason: 'abusive language' };
  for (const w of ['fuck', 'motherfucker', 'madarchod', 'bhenchod', 'behenchod', 'chutiya', 'bhosdike']) {
    if (squashed.includes(w)) return { blocked: true, reason: 'abusive language' };
  }
  if (THREATS.some((r) => r.test(t))) return { blocked: true, reason: 'threat or harassment' };
  if (SLUR_PATTERNS.some((r) => r.test(t))) return { blocked: true, reason: 'hate speech' };
  return { blocked: false };
}

const SYSTEM = 'You moderate a live cricket fan chat. Banter, trash talk about teams and criticism of players\' performance are ALLOWED. '
  + 'BLOCK personal abuse, slurs, hate speech, threats, sexual content, or harassment of anyone, in any language (including Hindi/Hinglish). '
  + 'Reply with exactly one word: ALLOW or BLOCK.';

async function moderate(text) {
  const local = localCheck(text);
  if (local.blocked) return { ...local, by: 'filter' };
  if (llm.enabled) {
    const verdict = await llm.complete({ system: SYSTEM, prompt: text, maxTokens: 3, temperature: 0, timeout: 2500 });
    if (verdict && /BLOCK/i.test(verdict)) return { blocked: true, reason: 'flagged by AI moderation', by: 'ai' };
  }
  return { blocked: false };
}

module.exports = { moderate, localCheck };

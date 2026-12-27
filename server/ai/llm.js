'use strict';
// Thin multi-provider LLM client with timeout and a circuit breaker.
// Every caller has a deterministic fallback, so the app works (and the feed never blocks) without a key.
const config = require('../config');

const { provider, apiKey, timeoutMs } = config.llm;
const DEFAULT_MODELS = {
  gemini: 'gemini-2.0-flash',
  groq: 'openai/gpt-oss-20b', // llama-3.1-8b-instant was retired on Groq's free tier in Aug 2026
  openrouter: 'openai/gpt-oss-20b',
  openai: 'gpt-4o-mini',
};
const model = config.llm.model || DEFAULT_MODELS[provider];
const enabled = !!(provider && apiKey && model);
const reasoning = /gpt-oss/i.test(model || '');

let failures = 0;
let openUntil = 0;

async function complete({ system, prompt, maxTokens = 120, temperature = 0.7, timeout = timeoutMs }) {
  if (!enabled || Date.now() < openUntil) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const text = provider === 'gemini'
      ? await gemini(system, prompt, maxTokens, temperature, ctrl.signal)
      : await openaiCompatible(system, prompt, maxTokens, temperature, ctrl.signal);
    failures = 0;
    return text ? text.trim() : null;
  } catch (e) {
    failures += 1;
    if (failures >= 3) { openUntil = Date.now() + 30000; failures = 0; }
    console.warn('[llm]', e.name === 'AbortError' ? `timed out after ${timeout} ms` : e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function gemini(system, prompt, maxTokens, temperature, signal) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens, temperature },
    }),
  });
  if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return j.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || null;
}

async function openaiCompatible(system, prompt, maxTokens, temperature, signal) {
  const base = config.llm.baseUrl || {
    groq: 'https://api.groq.com/openai/v1',
    openrouter: 'https://openrouter.ai/api/v1',
    openai: 'https://api.openai.com/v1',
  }[provider];
  const res = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model, temperature,
      // Reasoning models (gpt-oss) spend tokens thinking before they answer: keep the thinking short
      // and leave room for it, or the visible answer comes back empty.
      ...(reasoning ? { reasoning_effort: 'low', max_tokens: Math.max(maxTokens, 600) } : { max_tokens: maxTokens }),
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`${provider} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return j.choices?.[0]?.message?.content || null;
}

/** Called once at startup: prints in the logs whether the configured LLM answers. */
async function selfTest() {
  if (!enabled) { console.log('[llm] no API key set: commentary, moderation and Ask use their non-AI fallbacks'); return; }
  const out = await complete({ system: 'Reply with the single word OK.', prompt: 'ping', maxTokens: 5, temperature: 0, timeout: 15000 });
  console.log(out ? `[llm] ${provider} / ${model} is working` : `[llm] ${provider} / ${model} did NOT answer: check the key and model (see the warning above)`);
}

module.exports = { complete, selfTest, enabled, info: { provider: enabled ? provider : 'none', model: enabled ? model : null } };

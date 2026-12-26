'use strict';
// M6b: "Ask the match". Answers come from stored balls only.
// 1) A deterministic engine handles the common questions with exact numbers.
// 2) Anything else goes to the LLM (if configured) with a facts sheet; every number in its reply must
//    appear in that sheet or the reply is discarded.  3) Otherwise we refuse.
const llm = require('./llm');
const store = require('../store');

const REFUSAL = "I can only answer from this match's recorded ball-by-ball data, and it doesn't cover that.";

function allPlayers(cards) {
  const set = new Set();
  for (const c of cards) {
    c.batting.forEach((b) => set.add(b.name));
    c.bowling.forEach((b) => set.add(b.name));
  }
  return [...set];
}

function findPlayer(q, players) {
  const ql = q.toLowerCase();
  const full = players.find((p) => ql.includes(p.toLowerCase()));
  if (full) return full;
  const tokens = ql.split(/[^a-z]+/).filter((t) => t.length >= 3);
  const hits = players.filter((p) => p.toLowerCase().split(' ').some((part) => tokens.includes(part)));
  return hits.length === 1 ? hits[0] : null;
}

const ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18,
  nineteenth: 19, twentieth: 20, last: -1 };

function batLine(b) {
  return `${b.name} ${b.runs}${b.out ? '' : '*'} off ${b.balls} ball${b.balls === 1 ? '' : 's'} (${b.fours}x4, ${b.sixes}x6)`;
}
function bowlLine(b) {
  return `${b.name} ${b.wickets}/${b.runs} in ${b.overs} overs (economy ${b.economy})`;
}

function aggregateBatting(cards) {
  return cards.flatMap((c) => c.batting.map((b) => ({ ...b, team: c.battingTeam })));
}
function aggregateBowling(cards) {
  return cards.flatMap((c) => c.bowling.map((b) => ({ ...b, team: c.bowlingTeam })));
}

function ruleAnswer(question, state) {
  const q = question.toLowerCase().trim();
  if (!state.current) return { answer: 'The match has not started yet, so there is no data to answer from.' };

  const cur = state.current;
  const inningsOnly = /\b(this|current) innings\b/.test(q);
  const cards = inningsOnly ? [cur] : state.innings;
  const scope = inningsOnly ? 'in this innings' : 'in this match';
  const players = allPlayers(state.innings);

  // Things the data cannot know.
  if (/\b(who will|will .* win|predict|going to win|weather|pitch report|toss|next match|tomorrow|career|average in|ipl|world cup|ranking)\b/.test(q)) {
    return { answer: REFUSAL, refused: true };
  }

  if (/\b(won|winner|result)\b/.test(q)) {
    return { answer: state.result ? state.result : `No result yet: ${cur.battingTeam} are ${cur.runs}/${cur.wickets} after ${cur.overs} overs.` };
  }

  // Over N
  const overM = q.match(/\bover\s*(?:no\.?|number)?\s*(\d{1,2})\b/) || q.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+over\b/)
    || q.match(new RegExp(`\\b(${Object.keys(ORD).join('|')})\\s+over\\b`));
  if (overM && /\b(runs?|happen|scored|in|cost)\b/.test(q)) {
    let n = Number(overM[1]) || ORD[overM[1]];
    const list = cur.overRuns;
    if (n === -1) n = list.length ? list[list.length - 1].over + 1 : 0;
    const o = list.find((x) => x.over === n - 1);
    if (!o) return { answer: `Over ${n} has not been bowled in the current innings yet.` };
    return { answer: `${o.runs} run${o.runs === 1 ? '' : 's'} came off over ${n} of the ${ordinal(cur.inningsNo)} innings.` };
  }

  const player = findPlayer(q, players);
  if (player) {
    const bat = aggregateBatting(state.innings).filter((b) => b.name === player);
    const bowl = aggregateBowling(state.innings).filter((b) => b.name === player);
    const parts = [];
    const wantsBowl = /\b(wicket|bowl|economy|figures|overs|conceded)\b/.test(q);
    const wantsBat = /\b(runs?|scored|bat|strike|sixes|fours|out|score)\b/.test(q) && !wantsBowl;
    if (!wantsBowl && bat.length) {
      for (const b of bat) parts.push(`${batLine(b)}, strike rate ${b.strikeRate}${b.out ? `, ${b.dismissal}` : ', not out'}.`);
    }
    if (!wantsBat && bowl.length) for (const b of bowl) parts.push(`Bowling: ${bowlLine(b)}.`);
    if (!parts.length) {
      if (wantsBowl) return { answer: `${player} has not bowled in this match.` };
      if (wantsBat) return { answer: `${player} has not batted in this match yet.` };
      return { answer: REFUSAL, refused: true };
    }
    return { answer: parts.join(' ') };
  }

  if (/\b(top|highest|leading|best|most)\b.*\b(scorer|run[- ]?getter|runs|batter|batsman)\b|\bwho (has )?scored (the )?most\b/.test(q)) {
    const all = aggregateBatting(cards).sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    if (!all.length || all[0].runs === 0) return { answer: `Nobody has scored a run ${scope} yet.` };
    const top = all[0];
    const ties = all.filter((b) => b.runs === top.runs);
    const runnerUp = all.find((b) => b.runs < top.runs);
    return { answer: `The top scorer ${scope} is ${ties.map((b) => `${b.name} (${b.team})`).join(' and ')} with ${top.runs} run${top.runs === 1 ? '' : 's'}: ${batLine(top)}.${runnerUp ? ` Next best: ${batLine(runnerUp)}.` : ''}` };
  }

  if (/\b(most|top|leading|best|highest)\b.*\b(wickets?|bowler|wicket[- ]taker)\b|\bbest bowling\b/.test(q)) {
    const all = aggregateBowling(cards).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
    if (!all.length) return { answer: `No one has bowled ${scope} yet.` };
    if (all[0].wickets === 0) return { answer: `No bowler has taken a wicket ${scope} yet. Most economical so far: ${bowlLine(all.slice().sort((a, b) => a.economy - b.economy)[0])}.` };
    return { answer: `The leading wicket-taker ${scope} is ${all[0].name} (${all[0].team}): ${bowlLine(all[0])}.` };
  }

  if (/\b(economical|economy)\b/.test(q)) {
    const all = aggregateBowling(cards).filter((b) => b.legalBalls >= 6).sort((a, b) => a.economy - b.economy);
    if (!all.length) return { answer: `No bowler has completed an over ${scope} yet.` };
    return { answer: `Most economical ${scope} (min. one over): ${bowlLine(all[0])}.` };
  }
  if (/\bexpensive\b/.test(q)) {
    const all = aggregateBowling(cards).filter((b) => b.legalBalls >= 6).sort((a, b) => b.economy - a.economy);
    if (!all.length) return { answer: `No bowler has completed an over ${scope} yet.` };
    return { answer: `Most expensive ${scope} (min. one over): ${bowlLine(all[0])}.` };
  }

  if (/\b(sixes|six|6s)\b/.test(q) || /\b(fours|four|4s|boundar)/.test(q)) {
    const sixes = cards.reduce((s, c) => s + c.sixes, 0);
    const fours = cards.reduce((s, c) => s + c.fours, 0);
    if (/\bsix|6s\b/.test(q) && !/\bfour|4s|boundar/.test(q)) return { answer: `${sixes} six${sixes === 1 ? '' : 'es'} ${scope}.` };
    if (/\bfour|4s\b/.test(q) && !/\bsix|boundar/.test(q)) return { answer: `${fours} four${fours === 1 ? '' : 's'} ${scope}.` };
    return { answer: `${fours} four${fours === 1 ? '' : 's'} and ${sixes} six${sixes === 1 ? '' : 'es'} ${scope}.` };
  }

  if (/\bextras?\b|\bwides?\b|\bno[- ]?balls?\b/.test(q)) {
    const e = cards.reduce((a, c) => ({ total: a.total + c.extras.total, wd: a.wd + c.extras.wd, nb: a.nb + c.extras.nb, lb: a.lb + c.extras.lb, b: a.b + c.extras.b }), { total: 0, wd: 0, nb: 0, lb: 0, b: 0 });
    return { answer: `${e.total} extras ${scope}: ${e.wd} wides, ${e.nb} no-balls, ${e.lb} leg byes, ${e.b} byes.` };
  }

  if (/\bpartnership\b/.test(q)) {
    if (!cur.partnership) return { answer: 'There is no partnership in progress: the innings is complete.' };
    return { answer: `The current partnership between ${cur.atCrease.join(' and ')} is ${cur.partnership.runs} runs off ${cur.partnership.balls} balls.` };
  }

  if (/\b(last wicket|fall of wicket|fow|who got out|latest wicket)\b/.test(q)) {
    const fow = state.innings.flatMap((c) => c.fow.map((f) => ({ ...f, team: c.battingTeam })));
    if (!fow.length) return { answer: 'No wickets have fallen yet.' };
    const f = fow[fow.length - 1];
    return { answer: `The last wicket was ${f.player} of ${f.team}, out with the score at ${f.runs}/${f.wicket} in ${f.overs} overs.` };
  }

  if (/\b(required|asking) (run )?rate\b|\brrr\b/.test(q)) {
    if (cur.inningsNo !== 2) return { answer: 'There is no required rate yet: this is the first innings.' };
    return { answer: `The required rate is ${cur.requiredRate} with ${Math.max(cur.target - cur.runs, 0)} needed off ${cur.ballsLeft} balls.` };
  }
  if (/\b(run ?rate|crr|scoring rate)\b/.test(q)) {
    return { answer: `${cur.battingTeam} are scoring at ${cur.runRate} runs per over (${cur.runs} in ${cur.overs} overs).` };
  }
  if (/\b(target|need|needed|to win|chase|chasing)\b/.test(q)) {
    if (cur.inningsNo !== 2) return { answer: `There is no target yet: ${cur.battingTeam} are batting first, ${cur.runs}/${cur.wickets} after ${cur.overs} overs.` };
    return { answer: `${cur.battingTeam} are chasing ${cur.target}. They need ${Math.max(cur.target - cur.runs, 0)} off ${cur.ballsLeft} balls.` };
  }
  if (/\b(who('?s| is)? (batting|at the crease|on strike)|batters?|batsmen)\b/.test(q)) {
    if (!cur.atCrease.length) return { answer: 'Nobody is at the crease: the innings is complete.' };
    const lines = cur.atCrease.map((n) => cur.batting.find((b) => b.name === n)).filter(Boolean).map(batLine);
    return { answer: `At the crease: ${lines.join('; ')}.` };
  }
  if (/\b(who('?s| is)? bowling|current bowler|bowling now)\b/.test(q)) {
    if (!cur.currentBowler) return { answer: 'Nobody is bowling: the innings is complete.' };
    return { answer: `${bowlLine(cur.bowling.find((b) => b.name === cur.currentBowler))}.` };
  }
  if (/\bhow many wickets\b|\bwickets (down|fallen|lost)\b/.test(q)) {
    return { answer: `${cur.battingTeam} have lost ${cur.wickets} wicket${cur.wickets === 1 ? '' : 's'}.` };
  }
  if (/\b(score|scorecard|how('?s| is) (the )?(match|game)|what'?s happening|situation|status|overs)\b/.test(q)) {
    const lines = state.innings.map((c) => `${c.battingTeam} ${c.runs}/${c.wickets} (${c.overs} ov)`);
    let tail = '';
    if (state.result) tail = ` ${state.result}`;
    else if (cur.inningsNo === 2 && !cur.complete) tail = ` Need ${Math.max(cur.target - cur.runs, 0)} off ${cur.ballsLeft} balls.`;
    return { answer: `${lines.join(' vs ')}.${tail}` };
  }
  return null;
}

const ordinal = (n) => (n === 1 ? '1st' : '2nd');

function factsSheet(state) {
  return {
    status: state.status,
    result: state.result,
    innings: state.innings.map((c) => ({
      inningsNo: c.inningsNo, battingTeam: c.battingTeam, bowlingTeam: c.bowlingTeam, runs: c.runs, wickets: c.wickets,
      overs: c.overs, runRate: c.runRate, target: c.target, requiredRate: c.requiredRate, ballsLeft: c.ballsLeft,
      extras: c.extras, fours: c.fours, sixes: c.sixes,
      batting: c.batting.map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, strikeRate: b.strikeRate, out: b.out, dismissal: b.dismissal })),
      bowling: c.bowling.map((b) => ({ name: b.name, overs: b.overs, maidens: b.maidens, runs: b.runs, wickets: b.wickets, economy: b.economy })),
      fallOfWickets: c.fow, runsPerOver: c.overRuns.map((o) => ({ over: o.over + 1, runs: o.runs })),
      atCrease: c.atCrease, currentBowler: c.currentBowler, partnership: c.partnership,
    })),
  };
}

const numbersIn = (s) => (s.match(/\d+(?:\.\d+)?/g) || []).map(Number);

async function llmAnswer(question, state) {
  if (!llm.enabled) return null;
  const facts = factsSheet(state);
  const factsJson = JSON.stringify(facts);
  const system = 'You answer fans\' questions about ONE live cricket match using ONLY the JSON facts provided. '
    + 'Never guess or compute new statistics beyond simple lookups. Never mention numbers that are not in the facts. '
    + 'If the facts do not contain the answer, reply exactly: REFUSE. Keep answers to 1-2 sentences.';
  const text = await llm.complete({ system, prompt: `FACTS:\n${factsJson}\n\nQUESTION: ${question}`, maxTokens: 120, temperature: 0, timeout: 5000 });
  if (!text || /REFUSE/i.test(text)) return { answer: REFUSAL, refused: true, source: 'refusal' };
  const allowed = new Set(numbersIn(factsJson));
  const bad = numbersIn(text).filter((n) => !allowed.has(n));
  if (bad.length) return { answer: REFUSAL, refused: true, source: 'refusal' }; // number guard: never invent a number
  return { answer: text, source: 'ai' };
}

async function ask(matchId, question) {
  const state = store.matchState(matchId);
  const rule = ruleAnswer(question, state);
  if (rule) return { answer: rule.answer, source: rule.refused ? 'refusal' : 'data', asOfSeq: state.lastSeq };
  const ai = await llmAnswer(question, state);
  if (ai) return { ...ai, asOfSeq: state.lastSeq };
  return { answer: REFUSAL, source: 'refusal', asOfSeq: state.lastSeq };
}

module.exports = { ask, ruleAnswer, factsSheet, REFUSAL };

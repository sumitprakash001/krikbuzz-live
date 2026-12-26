'use strict';
// G2: AI innings summary with 3 highlights, generated when an innings ends.
const llm = require('./llm');

function highlightsFor(card) {
  const h = [];
  const topBat = [...card.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  if (topBat) h.push(`${topBat.name} top-scored with ${topBat.runs}${topBat.out ? '' : '*'} off ${topBat.balls} balls (${topBat.fours} fours, ${topBat.sixes} sixes).`);
  const topBowl = [...card.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  if (topBowl) h.push(`${topBowl.name} led the attack with ${topBowl.wickets}/${topBowl.runs} from ${topBowl.overs} overs.`);
  const bigOver = [...card.overRuns].sort((a, b) => b.runs - a.runs)[0];
  if (bigOver) h.push(`The biggest over was over ${bigOver.over + 1}, which went for ${bigOver.runs} runs.`);
  if (h.length < 3) h.push(`${card.fours} fours and ${card.sixes} sixes were hit in the innings.`);
  return h.slice(0, 3);
}

async function inningsSummary(card) {
  const highlights = highlightsFor(card);
  const headline = `${card.battingTeam} ${card.runs}/${card.wickets} in ${card.overs} overs (run rate ${card.runRate}).`;
  let summary = `${headline} ${card.inningsNo === 1 ? `${card.bowlingTeam} need ${card.runs + 1} to win.` : card.result || ''}`.trim();
  if (llm.enabled) {
    const facts = JSON.stringify({ headline, highlights, result: card.result, inningsNo: card.inningsNo, target: card.inningsNo === 1 ? card.runs + 1 : card.target });
    const text = await llm.complete({
      system: 'Write a 2-sentence cricket innings summary using ONLY the facts given. Do not add any number not in the facts.',
      prompt: facts, maxTokens: 120, temperature: 0.6, timeout: 6000,
    });
    const allowed = new Set((facts.match(/\d+(?:\.\d+)?/g) || []).map(Number));
    if (text && (text.match(/\d+(?:\.\d+)?/g) || []).map(Number).every((n) => allowed.has(n))) summary = text.trim();
  }
  return { innings: card.innings, inningsNo: card.inningsNo, game: card.game, battingTeam: card.battingTeam, summary, highlights };
}

module.exports = { inningsSummary, highlightsFor };

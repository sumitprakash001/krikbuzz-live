'use strict';
// M6a: one line of commentary per ball, from the ball data only. Runs off the hot path:
// the ball is stored and broadcast first; commentary follows as a separate "commentary" event.
const llm = require('./llm');

const pick = (arr, seed) => arr[Math.abs(seed) % arr.length];
const first = (name) => name.split(' ')[0];

function templateCommentary(b) {
  const s = b.seq;
  const who = `${b.bowler} to ${b.batter}`;
  if (b.wicket) {
    const how = {
      bowled: pick(['cleans him up! Stumps rattled.', 'through the gate and timber!', 'bowled him, the off stump is cartwheeling.'], s),
      lbw: pick(['trapped in front, the finger goes up. LBW!', 'struck on the pad, plumb, given out.'], s),
      caught: `edged or skied, and ${b.fielder} holds on. Caught!`,
      stumped: `beaten in flight, ${b.fielder} whips the bails off. Stumped!`,
      'run out': `a mix-up! ${b.fielder} hits the stumps and ${first(b.playerOut)} is run out.`,
    }[b.wicketKind];
    return `${who}, OUT! ${how} ${b.playerOut} has to go. ${b.score.runs}/${b.score.wickets}.`;
  }
  if (b.extraType === 'wd') return `${who}, wide. Strays down leg${b.extras > 1 ? ` and they pick up ${b.extras - 1} more` : ''}.`;
  if (b.extraType === 'nb') return `${who}, no-ball! Overstepped${b.runsBat ? `, and ${first(b.batter)} gets ${b.runsBat} off it` : ''}.`;
  if (b.extraType === 'lb') return `${who}, off the pads for ${b.extras} leg bye${b.extras > 1 ? 's' : ''}.`;
  if (b.extraType === 'b') return `${who}, beats everyone, ${b.extras} bye${b.extras > 1 ? 's' : ''}.`;
  if (b.boundary === 6) return `${who}, SIX! ${pick(['Launched over long-on!', 'Into the stands at midwicket!', 'Picked up and dispatched over square leg!', 'Straight down the ground, huge!'], s)}`;
  if (b.boundary === 4) return `${who}, FOUR! ${pick(['Cracking cover drive.', 'Pulled hard, beats the man at deep square.', 'Cut away past point.', 'Flicked off the pads, races away.'], s)}`;
  const r = b.runsBat;
  if (r === 0) return `${who}, ${pick(['no run, defended back down the pitch.', 'dot ball, beaten outside off.', 'played to mid-off, no run.', 'good length, left alone.'], s)}`;
  if (r === 1) return `${who}, ${pick(['nudged into the leg side for a single.', 'pushed to cover, quick single.', 'worked to long-on for one.'], s)}`;
  if (r === 2) return `${who}, ${pick(['driven into the gap, they come back for two.', 'clipped to deep midwicket for a couple.'], s)}`;
  return `${who}, ${r} runs, superb running between the wickets.`;
}

const SYSTEM = 'You are a lively cricket commentator. Write ONE line (max 25 words) of commentary for the delivery described in the JSON. '
  + '"outcome" is exactly what happened on this ball: describe that and nothing else (never call a scoring ball a dot ball). '
  + 'If you mention the over, call it "over <overNumber>". Use only facts in the JSON; invent no names, scores or statistics. No hashtags, no emojis.';

function outcomeText(b) {
  if (b.wicket) return `WICKET: ${b.playerOut} out, ${b.wicketKind}`;
  if (b.extraType === 'wd') return `wide, ${b.extras} run${b.extras > 1 ? 's' : ''} added`;
  if (b.extraType === 'nb') return `no-ball${b.runsBat ? `, and ${b.runsBat} off the bat${b.boundary ? ` (a ${b.boundary === 6 ? 'SIX' : 'FOUR'})` : ''}` : ''}`;
  if (b.extraType === 'lb') return `${b.extras} leg bye${b.extras > 1 ? 's' : ''}`;
  if (b.extraType === 'b') return `${b.extras} bye${b.extras > 1 ? 's' : ''}`;
  if (b.boundary === 6) return 'SIX';
  if (b.boundary === 4) return 'FOUR';
  return b.runsBat === 0 ? 'dot ball, no run' : `${b.runsBat} run${b.runsBat > 1 ? 's' : ''} taken`;
}

let inflight = 0;
async function commentaryFor(ball) {
  if (llm.enabled && inflight < 4) {
    inflight += 1;
    try {
      const facts = {
        outcome: outcomeText(ball),
        bowler: ball.bowler, batter: ball.batter, runsOffBat: ball.runsBat, extras: ball.extras, extraType: ball.extraType,
        wicketKind: ball.wicketKind, playerOut: ball.playerOut, fielder: ball.fielder,
        overNumber: ball.over + 1, scoreAfterBall: `${ball.score.runs}/${ball.score.wickets}`,
      };
      const text = await llm.complete({ system: SYSTEM, prompt: JSON.stringify(facts), maxTokens: 60, temperature: 0.9, timeout: 3000 });
      if (text) return text.split('\n')[0].replace(/^["']|["']$/g, '').slice(0, 220);
    } finally {
      inflight -= 1;
    }
  }
  return templateCommentary(ball);
}

module.exports = { commentaryFor, templateCommentary };

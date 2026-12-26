'use strict';
// Independent check of the ball log: recomputes every innings from scratch and compares with what was stored.
// Usage: node scripts/verify-balls.js [baseUrl] [matchId]
const base = process.argv[2] || 'http://localhost:8080';
const matchId = process.argv[3] || 'demo';

(async () => {
  const { balls } = await (await fetch(`${base}/api/matches/${matchId}/balls?since=0`)).json();
  const errors = [];
  let prevSeq = 0;
  const innings = new Map();
  for (const b of balls) {
    if (b.type !== 'ball') errors.push(`seq ${b.seq}: type`);
    if (b.seq !== prevSeq + 1) errors.push(`seq gap ${prevSeq} -> ${b.seq}`);
    prevSeq = b.seq;
    if (!innings.has(b.innings)) innings.set(b.innings, { runs: 0, wkts: 0, legal: 0, bowlerOver: new Map(), bowlerBalls: {}, batRuns: 0, extras: 0, ended: false });
    const s = innings.get(b.innings);
    if (s.ended) errors.push(`seq ${b.seq}: ball after innings end`);
    const expectedOver = Math.floor(s.legal / 6);
    if (b.over !== expectedOver) errors.push(`seq ${b.seq}: over ${b.over} expected ${expectedOver}`);
    s.runs += b.runsBat + b.extras;
    s.batRuns += b.runsBat;
    s.extras += b.extras;
    if (b.legal) s.legal += 1;
    if (b.legal && (s.bowlerBalls[b.bowler] = (s.bowlerBalls[b.bowler] || 0) + 1) > 24) errors.push(`seq ${b.seq}: ${b.bowler} over 4 overs`);
    if (b.wicket) s.wkts += 1;
    if (b.runs !== b.runsBat + b.extras) errors.push(`seq ${b.seq}: runs mismatch`);
    if (b.legal !== !(b.extraType === 'wd' || b.extraType === 'nb')) errors.push(`seq ${b.seq}: legal flag`);
    const overs = `${Math.floor(s.legal / 6)}.${s.legal % 6}`;
    if (b.score.runs !== s.runs || b.score.wickets !== s.wkts || b.score.legalBalls !== s.legal || b.score.overs !== overs) {
      errors.push(`seq ${b.seq}: score ${JSON.stringify(b.score)} expected ${s.runs}/${s.wkts} ${overs}`);
    }
    const rr = s.legal ? Math.round((s.runs * 600) / s.legal) / 100 : 0;
    if (b.score.runRate !== rr) errors.push(`seq ${b.seq}: run rate ${b.score.runRate} expected ${rr}`);
    if (!s.bowlerOver.has(b.over)) s.bowlerOver.set(b.over, b.bowler);
    else if (s.bowlerOver.get(b.over) !== b.bowler) errors.push(`seq ${b.seq}: bowler changed mid-over`);
    if (s.bowlerOver.get(b.over - 1) === b.bowler) errors.push(`seq ${b.seq}: same bowler consecutive overs`);
    if (s.legal > 120) errors.push(`seq ${b.seq}: more than 20 overs`);
    if (s.wkts > 10) errors.push(`seq ${b.seq}: more than 10 wickets`);
    if (b.inningsEnd) s.ended = true;
    if (b.wicket && b.playerOut !== b.batter && b.playerOut !== b.nonStriker) errors.push(`seq ${b.seq}: out player not at crease`);
  }
  const done = [...innings.entries()].map(([i, s]) => `inn ${i}: ${s.runs}/${s.wkts} (${Math.floor(s.legal / 6)}.${s.legal % 6})${s.ended ? ' done' : ''}`);
  console.log(`${balls.length} balls checked. ${done.join(' | ')}`);
  const results = balls.filter((b) => b.result).map((b) => `game ${b.game}: ${b.result}`);
  if (results.length) console.log(results.join('\n'));
  if (errors.length) { console.error(`${errors.length} errors:\n${errors.slice(0, 20).join('\n')}`); process.exit(1); }
  console.log('OK: every stored score matches an independent recount');
})();

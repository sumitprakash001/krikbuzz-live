'use strict';
// Pure cricket helpers: everything on the scoreboard is derived from stored balls.

const TEAMS = {
  'Mumbai Monsoons': {
    short: 'MUM',
    players: ['Arjun Rao', 'Kabir Mehta', 'Dev Iyer', 'Rohan Kulkarni', 'Ishaan Batra', 'Nikhil Joshi',
      'Aman Sethi', 'Varun Pillai', 'Siddharth Nair', 'Manav Gill', 'Tanmay Desai'],
  },
  'Chennai Cyclones': {
    short: 'CHE',
    players: ['Karthik Raman', 'Vikram Suresh', 'Aditya Menon', 'Pranav Reddy', 'Harsh Vardhan', 'Yash Tiwari',
      'Rahul Bhat', 'Sameer Khan', 'Mohit Saini', 'Akash Dubey', 'Gaurav Chauhan'],
  },
};

const BUCKETS = ['0-5', '6-10', '11+'];
const bucketFor = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');
const pointsFor = (predicted, actual) => {
  const d = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  return d === 0 ? 10 : d === 1 ? 3 : 0;
};

const oversStr = (legalBalls) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
const rate = (runs, legalBalls) => (legalBalls ? Math.round((runs * 600) / legalBalls) / 100 : 0);

/** Aggregate one innings' balls (ordered by seq) into a full scorecard. */
function inningsCard(balls) {
  if (!balls.length) return null;
  const first = balls[0];
  const last = balls[balls.length - 1];
  const bat = new Map();
  const bowl = new Map();
  const extras = { total: 0, wd: 0, nb: 0, lb: 0, b: 0 };
  const fow = [];
  let fours = 0;
  let sixes = 0;
  let partnership = { runs: 0, balls: 0 };
  const getBat = (n) => {
    if (!bat.has(n)) bat.set(n, { name: n, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: 'not out' });
    return bat.get(n);
  };
  const getBowl = (n) => {
    if (!bowl.has(n)) bowl.set(n, { name: n, legalBalls: 0, runs: 0, wickets: 0, dots: 0, overRuns: {} });
    return bowl.get(n);
  };
  const overs = new Map(); // over -> runs

  for (const b of balls) {
    getBat(b.batter);
    getBat(b.nonStriker);
    const s = getBat(b.batter);
    const bw = getBowl(b.bowler);
    s.runs += b.runsBat;
    if (b.extraType !== 'wd') s.balls += 1;
    if (b.boundary === 4) { s.fours += 1; fours += 1; }
    if (b.boundary === 6) { s.sixes += 1; sixes += 1; }
    if (b.extras) {
      extras.total += b.extras;
      extras[b.extraType] += b.extras;
    }
    const conceded = b.runsBat + (b.extraType === 'wd' || b.extraType === 'nb' ? b.extras : 0);
    bw.runs += conceded;
    bw.overRuns[b.over] = (bw.overRuns[b.over] || 0) + conceded;
    if (b.legal) bw.legalBalls += 1;
    if (b.legal && b.runs === 0) bw.dots += 1;
    overs.set(b.over, (overs.get(b.over) || 0) + b.runs);
    partnership.runs += b.runs;
    if (b.legal) partnership.balls += 1;
    if (b.wicket) {
      const out = getBat(b.playerOut);
      out.out = true;
      out.dismissal = dismissalText(b);
      if (b.wicketKind !== 'run out') bw.wickets += 1;
      fow.push({ wicket: b.score.wickets, runs: b.score.runs, overs: b.score.overs, player: b.playerOut });
      partnership = { runs: 0, balls: 0 };
    }
  }

  const bowling = [...bowl.values()].map((x) => {
    const maidens = Object.entries(x.overRuns).filter(([o, r]) => r === 0 && overCompleteBy(balls, Number(o), x.name)).length;
    return {
      name: x.name, overs: oversStr(x.legalBalls), legalBalls: x.legalBalls, maidens, runs: x.runs,
      wickets: x.wickets, dots: x.dots, economy: rate(x.runs, x.legalBalls),
    };
  });
  const batting = [...bat.values()].map((x) => ({ ...x, strikeRate: x.balls ? Math.round((x.runs * 10000) / x.balls) / 100 : 0 }));
  const atCrease = last.inningsEnd ? [] : [last.nextStriker, last.nextNonStriker].filter(Boolean);
  const thisOver = balls.filter((b) => b.over === last.over).map(ballLabel);

  return {
    game: first.game,
    innings: first.innings,
    inningsNo: first.inningsNo,
    battingTeam: first.battingTeam,
    bowlingTeam: first.bowlingTeam,
    runs: last.score.runs,
    wickets: last.score.wickets,
    legalBalls: last.score.legalBalls,
    overs: last.score.overs,
    runRate: last.score.runRate,
    target: last.score.target ?? null,
    requiredRate: last.score.requiredRate ?? null,
    ballsLeft: last.score.ballsLeft,
    complete: !!last.inningsEnd,
    extras, fours, sixes, batting, bowling, fow,
    partnership: last.inningsEnd ? null : partnership,
    atCrease,
    currentBowler: last.inningsEnd ? null : last.bowler,
    thisOver,
    overRuns: [...overs.entries()].map(([over, runs]) => ({ over, runs })),
    lastSeq: last.seq,
    result: last.result || null,
  };
}

function overCompleteBy(balls, over, bowler) {
  const legal = balls.filter((b) => b.over === over && b.bowler === bowler && b.legal).length;
  return legal === 6;
}

function dismissalText(b) {
  switch (b.wicketKind) {
    case 'bowled': return `b ${b.bowler}`;
    case 'lbw': return `lbw b ${b.bowler}`;
    case 'caught': return `c ${b.fielder} b ${b.bowler}`;
    case 'stumped': return `st ${b.fielder} b ${b.bowler}`;
    case 'run out': return `run out (${b.fielder})`;
    default: return b.wicketKind;
  }
}

function ballLabel(b) {
  if (b.wicket) return 'W';
  if (b.extraType === 'wd') return b.extras > 1 ? `${b.extras}wd` : 'wd';
  if (b.extraType === 'nb') return b.runsBat ? `${b.runsBat}nb` : 'nb';
  if (b.extraType === 'lb') return `${b.extras}lb`;
  if (b.extraType === 'b') return `${b.extras}b`;
  return String(b.runsBat);
}

module.exports = { TEAMS, BUCKETS, bucketFor, pointsFor, oversStr, rate, inningsCard, ballLabel };

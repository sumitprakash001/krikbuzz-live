'use strict';
// Ball simulator: drives always-live matches, looping forever (game after game).
// State is rebuilt from stored balls, so a restart resumes exactly where it stopped.
const store = require('./store');
const bus = require('./bus');
const config = require('./config');
const { TEAMS, oversStr, rate, inningsCard } = require('./cricket');
const { ingestBall } = require('./pipeline');

const WICKET_KINDS = [['caught', 0.5], ['bowled', 0.2], ['lbw', 0.15], ['run out', 0.1], ['stumped', 0.05]];
const weighted = (pairs, rnd = Math.random) => {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [v, w] of pairs) { if ((r -= w) <= 0) return v; }
  return pairs[pairs.length - 1][0];
};
const randOf = (arr) => arr[Math.floor(Math.random() * arr.length)];

class MatchSim {
  constructor(match) {
    this.match = match;
    this.teams = [match.team_a, match.team_b];
    this.overs = match.overs;
    this.timer = null;
    this.intervalMs = config.ballIntervalMs;
    this.ctx = null;
  }

  /** Rebuild the innings context from the database. */
  load() {
    const last = store.lastBall(this.match.id);
    if (!last) return this.newInnings({ game: 1, innings: 1, inningsNo: 1, target: null });
    if (last.inningsEnd) {
      if (last.inningsNo === 1) return this.newInnings({ game: last.game, innings: last.innings + 1, inningsNo: 2, target: last.score.runs + 1 });
      return this.newInnings({ game: last.game + 1, innings: last.innings + 1, inningsNo: 1, target: null });
    }
    const balls = store.inningsBalls(this.match.id, last.innings);
    const bowlerBalls = {};
    for (const b of balls) if (b.legal) bowlerBalls[b.bowler] = (bowlerBalls[b.bowler] || 0) + 1;
    const lastOverBowler = last.overComplete ? last.bowler : (balls.filter((b) => b.over === last.over - 1).pop() || {}).bowler || null;
    const card = inningsCard(balls);
    const bat = {};
    const bowlFig = {};
    for (const x of card.batting) bat[x.name] = { runs: x.runs, balls: x.balls, fours: x.fours, sixes: x.sixes };
    for (const x of card.bowling) bowlFig[x.name] = { legalBalls: x.legalBalls, runs: x.runs, wickets: x.wickets };
    this.ctx = {
      game: last.game, innings: last.innings, inningsNo: last.inningsNo,
      battingTeam: last.battingTeam, bowlingTeam: last.bowlingTeam, target: last.score.target ?? null,
      runs: last.score.runs, wickets: last.score.wickets, legalBalls: last.score.legalBalls,
      striker: last.nextStriker, nonStriker: last.nextNonStriker, nextBatterIdx: last.nextBatterIdx,
      bowler: last.overComplete ? null : last.bowler, lastOverBowler, bowlerBalls, bat, bowlFig,
    };
    return this.ctx;
  }

  newInnings({ game, innings, inningsNo, target }) {
    // Alternate who bats first each game.
    const firstIdx = (game - 1) % 2;
    const batIdx = inningsNo === 1 ? firstIdx : 1 - firstIdx;
    const battingTeam = this.teams[batIdx];
    const bowlingTeam = this.teams[1 - batIdx];
    const bat = TEAMS[battingTeam].players;
    this.ctx = {
      game, innings, inningsNo, battingTeam, bowlingTeam, target,
      runs: 0, wickets: 0, legalBalls: 0, striker: bat[0], nonStriker: bat[1], nextBatterIdx: 2,
      bowler: null, lastOverBowler: null, bowlerBalls: {}, bat: {}, bowlFig: {},
    };
    return this.ctx;
  }

  pickBowler() {
    const c = this.ctx;
    const bowlers = TEAMS[c.bowlingTeam].players.slice(6);
    const maxBalls = Math.ceil(this.overs / bowlers.length) * 6;
    // Pick among the bowlers with the most quota left, so the 4-over cap can always be honoured.
    const left = (b) => maxBalls - (c.bowlerBalls[b] || 0);
    const ok = bowlers.filter((b) => b !== c.lastOverBowler && left(b) > 0);
    if (!ok.length) return randOf(bowlers.filter((b) => b !== c.lastOverBowler));
    const most = Math.max(...ok.map(left));
    return randOf(ok.filter((b) => left(b) === most));
  }

  /** Generate, store and broadcast one delivery. */
  bowl() {
    if (!this.ctx) this.load();
    const c = this.ctx;
    const fielding = TEAMS[c.bowlingTeam].players;
    if (!c.bowler) c.bowler = this.pickBowler();
    const over = Math.floor(c.legalBalls / 6);
    const ballsLeftBefore = this.overs * 6 - c.legalBalls;
    const rrr = c.target ? ((c.target - c.runs) * 6) / Math.max(ballsLeftBefore, 1) : 0;
    const aggressive = over >= this.overs - 4 || rrr > 10;

    const outcome = weighted([
      ['wd', 3.5], ['nb', 1], ['lb', 2], ['b', 0.5], ['W', aggressive ? 7 : 5.5],
      [0, aggressive ? 26 : 34], [1, 31], [2, 8], [3, 1], [4, aggressive ? 14 : 11], [6, aggressive ? 8 : 4.5],
    ]);

    const b = {
      type: 'ball', matchId: this.match.id, game: c.game, innings: c.innings, inningsNo: c.inningsNo,
      battingTeam: c.battingTeam, bowlingTeam: c.bowlingTeam, over, ball: 0,
      batter: c.striker, nonStriker: c.nonStriker, bowler: c.bowler,
      runsBat: 0, extras: 0, extraType: null, legal: true, boundary: null,
      wicket: false, wicketKind: null, playerOut: null, fielder: null, runs: 0,
    };
    let crossings = 0;
    if (outcome === 'wd') { b.extraType = 'wd'; b.legal = false; b.extras = weighted([[1, 9], [2, 0.6], [5, 0.4]]); crossings = b.extras === 5 ? 0 : b.extras - 1; }
    else if (outcome === 'nb') { b.extraType = 'nb'; b.legal = false; b.extras = 1; b.runsBat = weighted([[0, 4], [1, 3], [4, 2], [6, 1]]); b.boundary = b.runsBat >= 4 ? b.runsBat : null; crossings = b.boundary ? 0 : b.runsBat; }
    else if (outcome === 'lb' || outcome === 'b') { b.extraType = outcome; b.extras = weighted([[1, 8], [2, 1], [4, 1]]); crossings = b.extras === 4 ? 0 : b.extras; }
    else if (outcome === 'W') {
      b.wicket = true;
      b.wicketKind = weighted(WICKET_KINDS);
      b.playerOut = b.wicketKind === 'run out' && Math.random() < 0.3 ? c.nonStriker : c.striker;
      if (b.wicketKind === 'caught') b.fielder = randOf(fielding.filter((p) => p !== c.bowler));
      if (b.wicketKind === 'stumped') b.fielder = fielding[5]; // keeper
      if (b.wicketKind === 'run out') b.fielder = randOf(fielding);
    } else {
      b.runsBat = outcome;
      b.boundary = outcome === 4 || outcome === 6 ? outcome : null;
      crossings = b.boundary ? 0 : outcome;
    }
    b.runs = b.runsBat + b.extras;

    // Apply to the innings context.
    c.runs += b.runs;
    if (b.legal) { c.legalBalls += 1; c.bowlerBalls[c.bowler] = (c.bowlerBalls[c.bowler] || 0) + 1; }
    b.ball = c.legalBalls - over * 6;
    if (crossings % 2 === 1) [c.striker, c.nonStriker] = [c.nonStriker, c.striker];
    if (b.wicket) {
      c.wickets += 1;
      const bat = TEAMS[c.battingTeam].players;
      const incoming = c.wickets < 10 ? bat[c.nextBatterIdx++] : null;
      if (b.playerOut === c.striker) c.striker = incoming; else c.nonStriker = incoming;
    }
    b.overComplete = b.legal && b.ball === 6;
    if (b.overComplete) {
      [c.striker, c.nonStriker] = [c.nonStriker, c.striker];
      c.lastOverBowler = c.bowler;
      c.bowler = null;
    }
    const ballsLeft = this.overs * 6 - c.legalBalls;
    b.inningsEnd = c.wickets >= 10 || ballsLeft === 0 || (c.target != null && c.runs >= c.target);
    b.score = {
      runs: c.runs, wickets: c.wickets, legalBalls: c.legalBalls, overs: oversStr(c.legalBalls), runRate: rate(c.runs, c.legalBalls),
      target: c.target, ballsLeft,
      requiredRate: c.target != null ? (ballsLeft ? Math.round(((Math.max(c.target - c.runs, 0)) * 600) / ballsLeft) / 100 : null) : null,
    };
    b.nextStriker = c.striker;
    b.nextNonStriker = c.nonStriker;
    b.nextBatterIdx = c.nextBatterIdx;
    b.result = null;
    if (b.inningsEnd && c.inningsNo === 2) {
      if (c.runs >= c.target) b.result = `${c.battingTeam} won by ${10 - c.wickets} wicket${10 - c.wickets === 1 ? '' : 's'}`;
      else if (c.runs === c.target - 1) b.result = 'Match tied';
      else b.result = `${c.bowlingTeam} won by ${c.target - 1 - c.runs} run${c.target - 1 - c.runs === 1 ? '' : 's'}`;
    }
    // Compact live figures so clients can render the scoreboard from the stream alone.
    const bs = (c.bat[b.batter] ||= { runs: 0, balls: 0, fours: 0, sixes: 0 });
    bs.runs += b.runsBat;
    if (b.extraType !== 'wd') bs.balls += 1;
    if (b.boundary === 4) bs.fours += 1;
    if (b.boundary === 6) bs.sixes += 1;
    const bf = (c.bowlFig[b.bowler] ||= { legalBalls: 0, runs: 0, wickets: 0 });
    if (b.legal) bf.legalBalls += 1;
    bf.runs += b.runsBat + (b.extraType === 'wd' || b.extraType === 'nb' ? b.extras : 0);
    if (b.wicket && b.wicketKind !== 'run out') bf.wickets += 1;
    b.crease = b.inningsEnd ? [] : [c.striker, c.nonStriker].filter(Boolean).map((n, i) => ({
      name: n, onStrike: i === 0, ...(c.bat[n] || { runs: 0, balls: 0, fours: 0, sixes: 0 }),
    }));
    b.bowlerFigures = { name: b.bowler, overs: oversStr(bf.legalBalls), runs: bf.runs, wickets: bf.wickets };
    b.ts = Date.now();

    const saved = ingestBall(this.match.id, b);
    if (b.inningsEnd) this.load(); // sets up the next innings (or next game: loops forever)
    return saved;
  }

  start(intervalMs) {
    if (intervalMs) this.intervalMs = Math.max(200, Math.min(3000, intervalMs)); // spec: at least one ball every 3s
    this.stop();
    this.load();
    const tick = () => {
      try { this.bowl(); } catch (e) { console.error('[sim]', e); this.ctx = null; }
      this.timer = setTimeout(tick, this.intervalMs);
    };
    this.timer = setTimeout(tick, this.intervalMs);
  }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }
  get running() { return !!this.timer; }
}

// ---- Manager with leader election (only one instance bowls when scaled out) ----
const sims = new Map();
let isLeader = !config.redisUrl;
const LOCK_KEY = 'krik:sim-leader';

function sim(matchId) {
  if (!sims.has(matchId)) {
    const m = store.getMatch(matchId);
    if (!m) return null;
    sims.set(matchId, new MatchSim(m));
  }
  return sims.get(matchId);
}

async function electionTick() {
  const redis = bus.getRedis();
  if (!redis) return;
  try {
    const got = await redis.set(LOCK_KEY, config.instanceId, 'PX', 8000, 'NX');
    let leader = got === 'OK';
    if (!leader) {
      const holder = await redis.get(LOCK_KEY);
      if (holder === config.instanceId) { await redis.pexpire(LOCK_KEY, 8000); leader = true; }
    }
    if (leader !== isLeader) {
      isLeader = leader;
      console.log(`[sim] ${config.instanceId} is ${leader ? 'now the simulator leader' : 'a follower'}`);
      if (leader && config.simulator) sim('demo').start();
      if (!leader) for (const s of sims.values()) s.stop();
    }
  } catch (e) { console.warn('[sim] election', e.message); }
}

function startAuto() {
  if (config.redisUrl) {
    isLeader = false;
    electionTick();
    setInterval(electionTick, 3000).unref();
  } else if (config.simulator) {
    sim('demo').start();
  }
}

/** Admin control. Commands are applied on the leader; followers forward via the bus. */
function control(matchId, { action = 'step', count = 1, intervalMs } = {}) {
  const s = sim(matchId);
  if (!s) return null;
  if (!isLeader) {
    bus.publish('__control__', { type: 'sim_control', matchId, action, count, intervalMs });
    return { forwarded: true, action };
  }
  return apply(s, action, count, intervalMs);
}

function apply(s, action, count, intervalMs) {
  if (action === 'start') { s.start(intervalMs); return { action, running: true, intervalMs: s.intervalMs }; }
  if (action === 'stop') { s.stop(); return { action, running: false }; }
  if (action === 'step') {
    s.load();
    const n = Math.max(1, Math.min(200, Number(count) || 1));
    const balls = [];
    for (let i = 0; i < n; i += 1) balls.push(s.bowl());
    return { action, running: s.running, balls: balls.map((b) => ({ seq: b.seq, innings: b.innings, over: b.over, ball: b.ball, runs: b.runs, wicket: b.wicket })) };
  }
  const e = new Error('action must be start, stop or step'); e.status = 400; throw e;
}

bus.onEvent((matchId, msg) => {
  if (matchId === '__control__' && msg.type === 'sim_control' && isLeader) {
    const s = sim(msg.matchId);
    if (s) try { apply(s, msg.action, msg.count, msg.intervalMs); } catch (e) { console.warn('[sim] control', e.message); }
  }
});

const status = (matchId) => ({ leader: isLeader, instance: config.instanceId, running: !!sims.get(matchId)?.running });

/** On shutdown, hand leadership over immediately instead of waiting for the lock to expire. */
async function release() {
  for (const s of sims.values()) s.stop();
  const redis = bus.getRedis();
  if (redis && isLeader) {
    try { if ((await redis.get(LOCK_KEY)) === config.instanceId) await redis.del(LOCK_KEY); } catch { /* ignore */ }
  }
}

module.exports = { startAuto, control, status, release, MatchSim };

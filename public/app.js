'use strict';
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const MATCH = new URLSearchParams(location.search).get('match') || 'demo';
  const LS = { token: 'kb.token', user: 'kb.user', snap: `kb.snap.${MATCH}` };
  const FEED_MAX = 150;
  // Where the API lives. Same origin when served by the Node server; otherwise (VS Code Live Server,
  // a static host…) fall back to ?api=… or http://localhost:8080. Resolved in boot().
  let API_BASE = '';
  async function resolveApiBase() {
    const fromQuery = new URLSearchParams(location.search).get('api');
    if (fromQuery) { localStorage.setItem('kb.api', fromQuery.replace(/\/$/, '')); }
    const candidates = [fromQuery && fromQuery.replace(/\/$/, ''), '', localStorage.getItem('kb.api'), 'http://localhost:8080'].filter((x) => x != null);
    for (const base of [...new Set(candidates)]) {
      try {
        const r = await fetch(`${base}/api/health`, { cache: 'no-store' });
        const j = await r.json();
        if (j.status === 'ok') { API_BASE = base; return true; }
      } catch { /* try the next one */ }
    }
    return false;
  }

  const S = {
    token: localStorage.getItem(LS.token),
    user: JSON.parse(localStorage.getItem(LS.user) || 'null'),
    state: null,          // last full match state from the API
    lastSeq: 0,           // highest ball seq rendered
    live: null,           // latest ball (drives the scoreboard)
    feed: [],             // recent balls, oldest -> newest
    summaries: [],
    window: null,         // prediction window
    myPreds: [],
    leaderboard: [],
    ws: null, retry: 0, retryTimer: null, everConnected: false,
    tab: 'live', unread: 0, watching: 0,
  };

  // ---------- helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const timeStr = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const isDesktop = () => matchMedia('(min-width: 960px)').matches;

  async function api(path, opts = {}) {
    const headers = { 'content-type': 'application/json' };
    if (S.token) headers.authorization = `Bearer ${S.token}`;
    let res;
    try {
      res = await fetch(`${API_BASE}/api${path}`, { ...opts, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    } catch {
      const e = new Error('Network error: check your connection'); e.status = 0; throw e;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && S.token && !path.startsWith('/auth')) signOut(true);
      const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; e.data = data; e.headers = res.headers; throw e;
    }
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
  }
  const announce = (msg) => { const a = $('#sr-announcer'); a.textContent = ''; setTimeout(() => { a.textContent = msg; }, 30); };
  function banner(msg, kind = 'warn') {
    const b = $('#banner');
    if (!msg) { b.hidden = true; return; }
    b.textContent = msg; b.className = `banner ${kind === 'error' ? 'error' : ''}`; b.hidden = false;
  }

  // ---------- connection status ----------
  function setConn(mode, text) {
    const c = $('#conn');
    c.className = `conn ${mode}`;
    $('.conn-text', c).textContent = text;
  }

  // ---------- scoreboard ----------
  function pipClass(label) {
    if (label === 'W') return 'pW';
    if (label === '4') return 'p4';
    if (label === '6') return 'p6';
    if (/[a-z]/.test(label)) return 'pX';
    return '';
  }
  function ballLabel(b) {
    if (b.wicket) return 'W';
    if (b.extraType === 'wd') return b.extras > 1 ? `${b.extras}wd` : 'wd';
    if (b.extraType === 'nb') return b.runsBat ? `${b.runsBat}nb` : 'nb';
    if (b.extraType === 'lb') return `${b.extras}lb`;
    if (b.extraType === 'b') return `${b.extras}b`;
    return String(b.runsBat);
  }

  function renderScoreboard(flash) {
    const body = $('#sb-body');
    const m = S.state?.match;
    if (m) $('#sb-match').textContent = `${m.teamA} vs ${m.teamB} · ${m.venue || ''}`.trim();
    $('#sb-watch').textContent = S.watching ? `${S.watching} watching` : '';
    const b = S.live;
    body.removeAttribute('aria-busy');
    if (!b) {
      body.innerHTML = `<p class="state-msg">${S.state ? 'The match is about to begin. First ball any second…' : 'Loading…'}</p>`;
      return;
    }
    const sc = b.score;
    const first = S.state?.innings?.find((c) => c.game === b.game && c.inningsNo === 1 && c.innings !== b.innings);
    const thisOver = S.feed.filter((x) => x.innings === b.innings && x.over === b.over);
    const creaseRows = (b.crease || []).map((p) => `
      <span class="${p.onStrike ? 'striker' : ''}">${esc(p.name)}</span>
      <span class="r">${p.runs} (${p.balls})</span>`).join('');
    const bf = b.bowlerFigures;
    let chase = '';
    if (sc.target != null && !b.inningsEnd) {
      const need = Math.max(sc.target - sc.runs, 0);
      chase = `<div class="target-line">${esc(b.battingTeam)} need <b>${need}</b> off <b>${sc.ballsLeft}</b> balls</div>`;
    } else if (first) {
      chase = `<div class="target-line">${esc(first.battingTeam)} ${first.runs}/${first.wickets} (${first.overs})</div>`;
    }
    body.innerHTML = `
      <div class="score-row ${flash ? 'flash' : ''}">
        <span class="team">${esc(b.battingTeam)}</span>
        <span class="score" aria-label="${sc.runs} runs for ${sc.wickets} wickets">${sc.runs}/${sc.wickets}</span>
        <span class="overs" aria-label="${sc.overs} overs">(${sc.overs} ov)</span>
      </div>
      <div class="rates">
        <span>CRR <b>${sc.runRate.toFixed(2)}</b></span>
        ${sc.target != null ? `<span>Target <b>${sc.target}</b></span>` : ''}
        ${sc.requiredRate != null && !b.inningsEnd ? `<span>RRR <b>${sc.requiredRate.toFixed(2)}</b></span>` : ''}
        <span class="muted">Game ${b.game} · ${b.inningsNo === 1 ? '1st' : '2nd'} innings</span>
      </div>
      ${chase}
      ${b.result ? `<div class="result-line">${esc(b.result)}. Next game starts shortly.</div>` : ''}
      ${b.inningsEnd && !b.result ? '<div class="result-line">Innings break</div>' : ''}
      ${creaseRows || bf ? `<div class="crease">${creaseRows}
        ${bf && !b.inningsEnd ? `<span class="bowler">${esc(bf.name)}</span><span class="r bowler">${bf.wickets}-${bf.runs} (${bf.overs})</span>` : ''}</div>` : ''}
      <div class="this-over" aria-label="This over: ${thisOver.map(ballLabel).join(', ') || 'no balls yet'}">
        <span class="label">This over</span>
        ${thisOver.map((x) => { const l = ballLabel(x); return `<span class="pip ${pipClass(l)}" aria-hidden="true">${esc(l)}</span>`; }).join('')}
      </div>`;
    document.title = `${b.battingTeam.split(' ')[0]} ${sc.runs}/${sc.wickets} (${sc.overs}) · Krikbuzz Live`;
  }

  // ---------- feed ----------
  function feedItem(b) {
    const label = ballLabel(b);
    const li = document.createElement('li');
    li.className = `ball${b.wicket ? ' w' : ''}`;
    li.dataset.seq = b.seq;
    li.innerHTML = `
      <div class="over-no"><span>${b.over}.${b.ball}</span><span class="pip ${pipClass(label)}">${esc(label)}</span></div>
      <div>
        <div class="text">${b.commentary ? esc(b.commentary) : `<span class="pending">${esc(b.bowler)} to ${esc(b.batter)}: ${esc(label === '0' ? 'no run' : label)}</span>`}</div>
        <div class="meta">${esc(b.battingTeam)} ${b.score.runs}/${b.score.wickets}</div>
      </div>`;
    return li;
  }
  function summaryItem(s) {
    const li = document.createElement('li');
    li.className = 'summary';
    li.innerHTML = `<h3>Innings summary: ${esc(s.battingTeam)}</h3><p>${esc(s.summary)}</p>
      <ul>${s.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>`;
    return li;
  }
  function renderFeed() {
    const ol = $('#feed');
    ol.innerHTML = '';
    if (!S.feed.length) { ol.innerHTML = '<li class="state-msg">Waiting for the first ball…</li>'; return; }
    const frag = document.createDocumentFragment();
    for (let i = S.feed.length - 1; i >= 0; i -= 1) addFeedNodes(frag, S.feed[i], S.feed[i - 1], false);
    ol.appendChild(frag);
  }
  function addFeedNodes(parent, b, prev, prepend) {
    const nodes = [];
    const sum = S.summaries.find((s) => s.innings === b.innings);
    if (b.inningsEnd && sum) nodes.push(summaryItem(sum));
    nodes.push(feedItem(b));
    if (prev && prev.over !== b.over && prev.innings === b.innings) {
      const brk = document.createElement('li');
      brk.className = 'over-break';
      const runs = S.feed.filter((x) => x.innings === prev.innings && x.over === prev.over).reduce((s, x) => s + x.runs, 0);
      brk.textContent = `End of over ${prev.over + 1} · ${runs} run${runs === 1 ? '' : 's'} · ${prev.score.runs}/${prev.score.wickets}`;
      nodes.push(brk);
    }
    if (prepend) for (let i = nodes.length - 1; i >= 0; i -= 1) parent.prepend(nodes[i]);
    else nodes.forEach((n) => parent.appendChild(n));
  }

  // ---------- live ball handling ----------
  function onBall(b) {
    if (b.seq <= S.lastSeq) return; // duplicate
    const prev = S.feed[S.feed.length - 1];
    S.feed.push(b);
    if (S.feed.length > FEED_MAX) S.feed.splice(0, S.feed.length - FEED_MAX);
    S.lastSeq = b.seq;
    S.live = b;
    const ol = $('#feed');
    if (ol.querySelector('.state-msg')) ol.innerHTML = '';
    addFeedNodes(ol, b, prev, true);
    while (ol.children.length > FEED_MAX + 40) ol.lastElementChild.remove();
    renderScoreboard(true);

    if (b.wicket) {
      announce(`Wicket! ${b.playerOut} out. ${b.battingTeam} ${b.score.runs} for ${b.score.wickets}.`);
      notifyLocal(`WICKET! ${b.battingTeam} ${b.score.runs}/${b.score.wickets}`, `${b.playerOut} is out (${b.wicketKind})`);
    } else if (b.boundary) {
      announce(`${b.boundary === 6 ? 'Six' : 'Four'} by ${b.batter}. ${b.score.runs} for ${b.score.wickets}.`);
    }
    if (b.overComplete || b.inningsEnd) announce(`End of over. ${b.battingTeam} ${b.score.runs} for ${b.score.wickets} after ${b.score.overs} overs.`);
    if (b.wicket || b.overComplete || b.inningsEnd || S.tab === 'card') refreshState();
    saveSnapshot();
  }

  function onCommentary({ seq, text }) {
    const b = S.feed.find((x) => x.seq === seq);
    if (b) b.commentary = text;
    const el = document.querySelector(`#feed li[data-seq="${seq}"] .text`);
    if (el) el.textContent = text;
  }

  // ---------- full state (scorecard) ----------
  let refreshTimer = null;
  function refreshState() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      try {
        S.state = await api(`/matches/${MATCH}`);
        S.window = S.state.prediction;
        renderScorecard();
        renderPredict();
        saveSnapshot();
      } catch { /* the live stream keeps going; scorecard refreshes next over */ }
    }, 400);
  }

  function renderScorecard() {
    const wrap = $('#card');
    const st = S.state;
    if (!st) { wrap.innerHTML = '<p class="state-msg">Loading scorecard…</p>'; return; }
    if (!st.innings.length) { wrap.innerHTML = '<p class="state-msg">No balls bowled yet in this game.</p>'; return; }
    wrap.innerHTML = st.innings.map((c) => `
      <section class="inn" aria-label="${esc(c.battingTeam)} innings">
        <h3><span>${esc(c.battingTeam)}</span><span>${c.runs}/${c.wickets} (${c.overs})</span></h3>
        <div class="table-scroll"><table>
          <caption class="sr-only">${esc(c.battingTeam)} batting</caption>
          <thead><tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead>
          <tbody>${c.batting.map((p) => `<tr><td>${esc(p.name)}<span class="how">${esc(p.dismissal)}</span></td><td><b>${p.runs}</b></td><td>${p.balls}</td><td>${p.fours}</td><td>${p.sixes}</td><td>${p.strikeRate.toFixed(1)}</td></tr>`).join('')}</tbody>
        </table></div>
        <p class="extras-line">Extras ${c.extras.total} (wd ${c.extras.wd}, nb ${c.extras.nb}, lb ${c.extras.lb}, b ${c.extras.b}) · Run rate ${c.runRate.toFixed(2)}</p>
        ${c.fow.length ? `<p class="extras-line">Fall of wickets: ${c.fow.map((f) => `${f.runs}-${f.wicket} (${esc(f.player)}, ${f.overs})`).join(', ')}</p>` : ''}
        <div class="table-scroll"><table>
          <caption class="sr-only">${esc(c.bowlingTeam)} bowling</caption>
          <thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">M</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th></tr></thead>
          <tbody>${c.bowling.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.overs}</td><td>${p.maidens}</td><td>${p.runs}</td><td><b>${p.wickets}</b></td><td>${p.economy.toFixed(2)}</td></tr>`).join('')}</tbody>
        </table></div>
      </section>`).join('') + (st.result ? `<p class="result-line">${esc(st.result)}</p>` : '');
  }

  // ---------- predictions ----------
  let predictKey = '';
  function renderPredict() {
    const el = $('#predict');
    const w = S.window;
    // Re-render only when something the fan can see changed, so a half-made choice is never wiped.
    const key = JSON.stringify([S.user?.id, w, S.myPreds.map((p) => [p.innings, p.over, p.bucket, p.points])]);
    if (key === predictKey) return;
    predictKey = key;
    if (!S.user) {
      el.innerHTML = `<div class="window"><p>Call the runs in the next over: <b>10 points</b> for the right bucket, <b>3</b> for the one next to it.</p>
        <button class="btn" type="button" data-signin>Sign in to predict</button></div>`;
      $('[data-signin]', el).onclick = () => openAuth('login');
      return;
    }
    let form = '';
    const already = w && w.open && S.myPreds.find((p) => p.innings === w.innings && p.over === w.over);
    if (!w) form = '<p class="state-msg">Loading…</p>';
    else if (!w.open) form = '<p class="muted">Predictions reopen at the start of the next innings.</p>';
    else if (already) form = `<p>Locked in: <b>${esc(already.bucket)}</b> runs for over ${w.over + 1}. Scored when the over ends.</p>`;
    else {
      form = `<form id="pred-form">
        <fieldset class="buckets">
          <legend>Runs in over <b>${w.over + 1}</b> of innings ${w.innings} (closes when its first ball is bowled)</legend>
          ${[['0-5', 'quiet'], ['6-10', 'steady'], ['11+', 'big over']].map(([v, d], i) => `
            <div class="bucket"><input type="radio" name="bucket" id="bk${i}" value="${v}" ${i === 1 ? 'checked' : ''}>
            <label for="bk${i}">${v}<small>${d}</small></label></div>`).join('')}
        </fieldset>
        <button class="btn" type="submit">Lock prediction</button>
        <p id="pred-status" class="form-status" role="status"></p>
      </form>`;
    }
    const mine = S.myPreds.slice(0, 8).map((p) => `<li><span>Inn ${p.innings} · Over ${p.over + 1}: <b>${esc(p.bucket)}</b></span>
      <span class="pts ${p.points == null ? '' : `p${p.points}`}">${p.points == null ? 'pending' : `+${p.points}`}</span></li>`).join('');
    el.innerHTML = `<div class="window">${form}</div>${mine ? `<h3 class="sub-title">Your calls</h3><ul class="my-preds">${mine}</ul>` : ''}`;
    const f = $('#pred-form');
    if (f) {
      f.onsubmit = async (e) => {
        e.preventDefault();
        const bucket = new FormData(f).get('bucket');
        const btn = $('button[type=submit]', f);
        btn.disabled = true;
        try {
          await api(`/matches/${MATCH}/predictions`, { method: 'POST', body: { innings: w.innings, over: w.over, bucket } });
          toast(`Locked: ${bucket} for over ${w.over + 1}`);
          await loadMyPreds();
        } catch (err) {
          $('#pred-status').textContent = err.message;
          $('#pred-status').classList.add('error');
          btn.disabled = false;
          if (err.status === 409) loadMyPreds();
        }
      };
    }
  }

  async function loadMyPreds() {
    if (!S.user) { renderPredict(); return; }
    try {
      const r = await api(`/matches/${MATCH}/predictions/me`);
      S.myPreds = r.predictions;
      S.window = r.window;
    } catch { /* keep last */ }
    renderPredict();
  }

  function renderLeaderboard(list) {
    S.leaderboard = list;
    const ol = $('#leaderboard');
    if (!list.length) { ol.innerHTML = '<li class="state-msg">No predictions yet. Be the first on the board.</li>'; return; }
    ol.innerHTML = list.map((r, i) => `<li class="row ${S.user && r.userId === S.user.id ? 'me' : ''}">
      <span class="rank">${i + 1}</span><span>${esc(r.name)}${S.user && r.userId === S.user.id ? ' (you)' : ''}
      <span class="muted small-text"> · ${r.exact} exact</span></span><span class="score-pts">${r.points}</span></li>`).join('');
  }
  async function loadLeaderboard() {
    try { renderLeaderboard((await api(`/matches/${MATCH}/leaderboard`)).leaderboard); } catch (e) {
      $('#leaderboard').innerHTML = `<li class="state-msg error">Couldn't load the leaderboard. ${esc(e.message)}</li>`;
    }
  }

  // ---------- chat ----------
  function chatItem(m) {
    const li = document.createElement('li');
    li.className = `msg${S.user && m.userId === S.user.id ? ' mine' : ''}`;
    li.innerHTML = `<div class="who">${esc(m.name)}<span class="when">${timeStr(m.ts)}</span></div><div>${esc(m.text)}</div>`;
    return li;
  }
  function addChat(m) {
    const ol = $('#chat');
    if (ol.querySelector('.state-msg')) ol.innerHTML = '';
    if (ol.querySelector(`[data-id="${m.id}"]`)) return;
    const nearBottom = ol.scrollHeight - ol.scrollTop - ol.clientHeight < 80;
    const li = chatItem(m); li.dataset.id = m.id;
    ol.appendChild(li);
    while (ol.children.length > 200) ol.firstElementChild.remove();
    if (nearBottom) ol.scrollTop = ol.scrollHeight;
    if (S.tab !== 'chat' && !isDesktop()) { S.unread += 1; const b = $('#chat-badge'); b.textContent = S.unread; b.hidden = false; }
  }
  async function loadChat() {
    const ol = $('#chat');
    try {
      const { messages } = await api(`/matches/${MATCH}/chat`);
      ol.innerHTML = '';
      if (!messages.length) ol.innerHTML = '<li class="state-msg">No messages yet. Start the conversation!</li>';
      messages.forEach((m) => { const li = chatItem(m); li.dataset.id = m.id; ol.appendChild(li); });
      ol.scrollTop = ol.scrollHeight;
    } catch (e) {
      ol.innerHTML = `<li class="state-msg error">Couldn't load chat. ${esc(e.message)}</li>`;
    }
  }
  let cooldownTimer = null;
  $('#chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!S.user) { openAuth('login'); return; }
    const input = $('#chat-input');
    const status = $('#chat-status');
    const text = input.value.trim();
    if (!text) return;
    const btn = $('#chat-form button');
    btn.disabled = true;
    status.className = 'form-status';
    status.textContent = 'Sending…';
    try {
      const { message } = await api(`/matches/${MATCH}/chat`, { method: 'POST', body: { text } });
      addChat(message);
      input.value = '';
      status.textContent = '';
      btn.disabled = false;
    } catch (err) {
      status.classList.add('error');
      if (err.status === 422) { status.textContent = `Not sent: ${err.data.reason || 'blocked by moderation'}. Keep it about the cricket.`; btn.disabled = false; }
      else if (err.status === 429) {
        let left = err.data.retryAfter || 10;
        const tick = () => {
          status.textContent = `You're sending too fast. Try again in ${left}s.`;
          if (left-- <= 0) { clearInterval(cooldownTimer); status.textContent = ''; btn.disabled = false; }
        };
        clearInterval(cooldownTimer); tick(); cooldownTimer = setInterval(tick, 1000);
      } else { status.textContent = err.message; btn.disabled = false; }
    }
  });

  // ---------- ask ----------
  async function askQuestion(question) {
    const ol = $('#answers');
    const li = document.createElement('li');
    li.innerHTML = `<div class="q">You asked: ${esc(question)}</div><div class="a muted" aria-busy="true">Checking the match data…</div>`;
    ol.prepend(li);
    try {
      const r = await api(`/matches/${MATCH}/ask`, { method: 'POST', body: { question } });
      const label = { data: 'From match data', ai: 'AI, checked against match data', refusal: "Can't answer from the data" }[r.source] || 'Answer';
      li.innerHTML = `<div class="q">You asked: ${esc(question)}</div><div class="a">${esc(r.answer)}</div><span class="src ${r.source}">${label}${r.asOfSeq ? ` · as of ball #${r.asOfSeq}` : ''}</span>`;
      if (S.speak && 'speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(r.answer));
    } catch (e) {
      li.innerHTML = `<div class="q">You asked: ${esc(question)}</div><div class="a" style="color:#ffb4b6">Couldn't get an answer: ${esc(e.message)}</div>`;
    }
  }
  $('#ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#ask-input');
    const q = input.value.trim();
    if (!q) return;
    input.value = '';
    askQuestion(q);
  });
  $('#ask-chips').addEventListener('click', (e) => { if (e.target.matches('.chip')) askQuestion(e.target.textContent); });

  // Voice ask (bonus): Web Speech API where available.
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const mic = $('#mic');
    mic.hidden = false;
    let rec = null;
    mic.onclick = () => {
      if (rec) { rec.stop(); return; }
      rec = new SR();
      rec.lang = 'en-IN'; rec.interimResults = false; rec.maxAlternatives = 1;
      mic.setAttribute('aria-pressed', 'true');
      rec.onresult = (ev) => { const q = ev.results[0][0].transcript; S.speak = true; askQuestion(q); };
      rec.onerror = (ev) => toast(ev.error === 'not-allowed' ? 'Microphone permission denied' : 'Voice input failed');
      rec.onend = () => { rec = null; mic.setAttribute('aria-pressed', 'false'); };
      rec.start();
    };
  }

  // ---------- tabs ----------
  const tabs = [...document.querySelectorAll('[role=tab]')];
  function selectTab(name, focus) {
    if (isDesktop() && name === 'live') name = 'predict';
    S.tab = name;
    for (const t of tabs) {
      const on = t.dataset.tab === name;
      t.setAttribute('aria-selected', on);
      t.tabIndex = on ? 0 : -1;
      $(`#${t.getAttribute('aria-controls')}`).hidden = !on;
      if (on && focus) t.focus();
    }
    if (name === 'chat') { S.unread = 0; $('#chat-badge').hidden = true; const ol = $('#chat'); ol.scrollTop = ol.scrollHeight; }
    if (name === 'card') refreshState();
    if (name === 'predict') loadLeaderboard();
  }
  tabs.forEach((t) => {
    t.addEventListener('click', () => selectTab(t.dataset.tab));
    t.addEventListener('keydown', (e) => {
      const visible = tabs.filter((x) => getComputedStyle(x).display !== 'none');
      const i = visible.indexOf(t);
      let n = null;
      if (e.key === 'ArrowRight') n = visible[(i + 1) % visible.length];
      if (e.key === 'ArrowLeft') n = visible[(i - 1 + visible.length) % visible.length];
      if (e.key === 'Home') n = visible[0];
      if (e.key === 'End') n = visible[visible.length - 1];
      if (n) { e.preventDefault(); selectTab(n.dataset.tab, true); }
    });
  });
  matchMedia('(min-width: 960px)').addEventListener('change', () => selectTab(S.tab));

  // ---------- auth ----------
  let authMode = 'login';
  function openAuth(mode) {
    authMode = mode;
    const signup = mode === 'signup';
    $('#auth-title').textContent = signup ? 'Create your account' : 'Sign in';
    $('#auth-submit').textContent = signup ? 'Sign up' : 'Sign in';
    $('#name-field').hidden = !signup;
    $('#auth-name').required = signup;
    $('#auth-password').autocomplete = signup ? 'new-password' : 'current-password';
    $('#auth-switch-text').textContent = signup ? 'Already have an account?' : 'New here?';
    $('#auth-switch').textContent = signup ? 'Sign in' : 'Create an account';
    $('#auth-error').textContent = '';
    const d = $('#auth-dialog');
    if (!d.open) d.showModal();
    (signup ? $('#auth-name') : $('#auth-email')).focus();
  }
  $('#auth-switch').onclick = () => openAuth(authMode === 'login' ? 'signup' : 'login');
  $('#auth-cancel').onclick = () => $('#auth-dialog').close();
  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#auth-email').value.trim();
    const password = $('#auth-password').value;
    const name = $('#auth-name').value.trim();
    const err = $('#auth-error');
    if (!email || !password || (authMode === 'signup' && !name)) { err.textContent = 'Please fill in every field.'; return; }
    const btn = $('#auth-submit');
    btn.disabled = true;
    err.textContent = '';
    try {
      const r = await api(`/auth/${authMode}`, { method: 'POST', body: authMode === 'signup' ? { email, password, name } : { email, password } });
      S.token = r.token; S.user = r.user;
      localStorage.setItem(LS.token, r.token);
      localStorage.setItem(LS.user, JSON.stringify(r.user));
      $('#auth-dialog').close();
      $('#auth-password').value = '';
      toast(`Welcome, ${r.user.name}!`);
      renderAccount(); loadMyPreds(); renderLeaderboard(S.leaderboard); loadChat();
    } catch (ex) {
      err.textContent = ex.message;
    } finally { btn.disabled = false; }
  });
  function signOut(expired) {
    S.token = null; S.user = null; S.myPreds = [];
    localStorage.removeItem(LS.token); localStorage.removeItem(LS.user);
    renderAccount(); renderPredict();
    if (expired) toast('Your session expired. Please sign in again.');
  }
  function renderAccount() {
    const b = $('#account');
    if (S.user) { b.textContent = `${S.user.name.split(' ')[0]}${S.user.role === 'admin' ? ' (admin)' : ''} · Sign out`; b.onclick = () => signOut(); }
    else { b.textContent = 'Sign in'; b.onclick = () => openAuth('login'); }
  }

  // ---------- notifications (bonus) ----------
  const bell = $('#bell');
  bell.setAttribute('aria-pressed', String(localStorage.getItem('kb.alerts') === '1' && window.Notification?.permission === 'granted'));
  bell.onclick = async () => {
    if (!('Notification' in window)) { toast('Notifications are not supported on this browser'); return; }
    if (bell.getAttribute('aria-pressed') === 'true') {
      localStorage.setItem('kb.alerts', '0'); bell.setAttribute('aria-pressed', 'false'); toast('Wicket alerts off');
      try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) { await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); } } catch { /* ignore */ }
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications were blocked'); return; }
    localStorage.setItem('kb.alerts', '1'); bell.setAttribute('aria-pressed', 'true');
    try {
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api('/push/vapid-key');
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (publicKey.length % 4)) % 4)), (c) => c.charCodeAt(0));
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await api(`/matches/${MATCH}/push/subscribe`, { method: 'POST', body: { subscription: sub.toJSON() } });
      toast('Wicket alerts on, even when the app is closed');
    } catch {
      toast('Wicket alerts on while this page is open');
    }
  };
  async function notifyLocal(title, body) {
    if (localStorage.getItem('kb.alerts') !== '1' || !('Notification' in window) || Notification.permission !== 'granted') return;
    if (document.visibilityState === 'visible') return;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) return; // the server push covers it
      if (reg) reg.showNotification(title, { body, tag: 'wicket', icon: '/icon.svg' });
      else new Notification(title, { body });
    } catch { /* ignore */ }
  }

  // ---------- offline snapshot (PWA) ----------
  let snapTimer = null;
  function saveSnapshot() {
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => {
      try { localStorage.setItem(LS.snap, JSON.stringify({ state: S.state, feed: S.feed.slice(-40), live: S.live, at: Date.now() })); } catch { /* quota */ }
    }, 1000);
  }
  function loadSnapshot() {
    try {
      const snap = JSON.parse(localStorage.getItem(LS.snap) || 'null');
      if (!snap) return false;
      S.state = snap.state; S.feed = snap.feed || []; S.live = snap.live;
      S.lastSeq = 0; // re-sync everything once online
      renderScoreboard(); renderFeed(); renderScorecard();
      banner(`You're offline. Showing the scorecard saved at ${timeStr(snap.at)}.`);
      return true;
    } catch { return false; }
  }

  // ---------- realtime ----------
  function connect() {
    clearTimeout(S.retryTimer);
    if (S.ws && (S.ws.readyState === 0 || S.ws.readyState === 1)) return;
    const origin = API_BASE ? new URL(API_BASE) : location;
    const proto = origin.protocol === 'https:' ? 'wss' : 'ws';
    const since = S.lastSeq ? `&since=${S.lastSeq}` : '';
    setConn('', S.everConnected ? 'Reconnecting…' : 'Connecting…');
    const ws = new WebSocket(`${proto}://${origin.host}/ws?matchId=${encodeURIComponent(MATCH)}${since}`);
    S.ws = ws;
    ws.onopen = () => { S.retry = 0; S.everConnected = true; stopPolling(); setConn('live', 'Live'); banner(null); };
    // App-level heartbeat: keeps proxies and free hosts (which idle out on no inbound traffic) from dropping us.
    const beat = setInterval(() => { if (ws.readyState === 1) ws.send('{"type":"ping"}'); }, 60000);
    ws.addEventListener('close', () => clearInterval(beat));
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      switch (m.type) {
        case 'snapshot':
          S.state = m.state; S.window = m.state.prediction;
          if (!S.lastSeq) {
            // First connect: seed the feed from the snapshot's recent balls.
            S.feed = m.state.recentBalls || [];
            S.lastSeq = m.state.lastSeq; S.live = S.feed[S.feed.length - 1] || null;
            renderFeed(); loadOlderFeed();
          }
          renderScoreboard(); renderScorecard(); renderPredict();
          break;
        case 'ball': onBall(m); break;
        case 'replay_done': if (m.count) toast(`Caught up on ${m.count} ball${m.count === 1 ? '' : 's'} you missed`); break;
        case 'commentary': onCommentary(m); break;
        case 'chat': addChat(m.message); break;
        case 'leaderboard': renderLeaderboard(m.leaderboard); break;
        case 'over_scored':
          if (S.user && S.myPreds.some((p) => p.innings === m.innings && p.over === m.over)) {
            const mine = S.myPreds.find((p) => p.innings === m.innings && p.over === m.over);
            const pts = mine.bucket === m.bucket ? 10 : Math.abs(['0-5', '6-10', '11+'].indexOf(mine.bucket) - ['0-5', '6-10', '11+'].indexOf(m.bucket)) === 1 ? 3 : 0;
            toast(`Over ${m.over + 1}: ${m.runs} runs. You scored +${pts}`);
          }
          loadMyPreds();
          break;
        case 'prediction_window':
          if (!S.window || S.window.over !== m.over || S.window.innings !== m.innings) { S.window = m; renderPredict(); }
          break;
        case 'innings_summary':
          S.summaries = S.summaries.filter((s) => s.innings !== m.innings).concat(m);
          renderFeed();
          toast(`Innings summary ready: ${m.battingTeam}`);
          break;
        case 'presence': S.watching = m.watching; $('#sb-watch').textContent = `${m.watching} watching`; break;
        default: break;
      }
    };
    ws.onclose = () => {
      setConn('down', navigator.onLine ? 'Reconnecting…' : 'Offline');
      if (!navigator.onLine) banner("You're offline. We'll catch up on every ball you miss when you're back.");
      const delay = Math.min(8000, 500 * 2 ** S.retry) * (0.7 + Math.random() * 0.6);
      S.retry += 1;
      if (S.retry >= 2 && navigator.onLine) startPolling();
      S.retryTimer = setTimeout(connect, delay);
    };
    ws.onerror = () => ws.close();
  }

  async function loadOlderFeed() {
    // Fill the feed with the last few overs (the snapshot only carries 12 balls).
    const first = S.feed[0];
    if (!first || first.seq <= 1) return;
    try {
      const { balls } = await api(`/matches/${MATCH}/balls?since=${Math.max(0, first.seq - 60)}&limit=${Math.min(59, first.seq - 1)}`);
      const older = balls.filter((b) => b.seq < first.seq);
      S.feed = older.concat(S.feed);
      renderFeed(); renderScoreboard();
    } catch { /* older balls are a nice-to-have */ }
  }

  window.addEventListener('online', () => { banner(null); S.retry = 0; if (S.ws && S.ws.readyState === 1) setConn('live', 'Live'); else connect(); });
  window.addEventListener('offline', () => { setConn('down', 'Offline'); banner("You're offline. We'll catch up on every ball you miss when you're back."); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') connect(); });

  // ---------- HTTP fallback (networks that block WebSockets) ----------
  async function loadStateOverHttp() {
    try {
      const st = await api(`/matches/${MATCH}`);
      if (S.lastSeq) return;
      S.state = st; S.window = st.prediction;
      S.feed = st.recentBalls || [];
      S.lastSeq = st.lastSeq; S.live = S.feed[S.feed.length - 1] || null;
      renderFeed(); renderScoreboard(); renderScorecard(); renderPredict(); loadOlderFeed();
    } catch { /* the WebSocket snapshot or the next poll will fill it in */ }
  }
  let pollTimer = null;
  let pollTick = 0;
  function startPolling() {
    if (pollTimer) return;
    setConn('live', 'Live (polling)');
    pollTimer = setInterval(async () => {
      if (S.ws && S.ws.readyState === 1) { stopPolling(); return; }
      try {
        // Re-read a few recent balls too, so commentary that arrived after a ball is picked up.
        const { balls } = await api(`/matches/${MATCH}/balls?since=${Math.max(0, S.lastSeq - 4)}`);
        for (const b of balls) {
          if (b.seq > S.lastSeq) onBall(b);
          else if (b.commentary) onCommentary({ seq: b.seq, text: b.commentary });
        }
        setConn('live', 'Live (polling)');
        pollTick += 1;
        if (pollTick % 4 === 0) { loadLeaderboard(); if (S.tab === 'chat' || isDesktop()) loadChat(); }
      } catch { setConn('down', navigator.onLine ? 'Reconnecting…' : 'Offline'); }
    }, 2500);
  }
  function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

  // ---------- boot ----------
  async function boot() {
    renderAccount();
    renderPredict();
    if (!(await resolveApiBase())) {
      setConn('down', navigator.onLine ? 'No server' : 'Offline');
      if (!loadSnapshot()) {
        $('#sb-body').removeAttribute('aria-busy');
        $('#sb-body').innerHTML = '<p class="state-msg error">Can\'t reach the Krikbuzz server. Start it with <code>npm start</code> and open http://localhost:8080 (or add <code>?api=http://your-server:8080</code> to this page\'s address).</p>';
        $('#feed').innerHTML = '<li class="state-msg error">Waiting for the server…</li>';
      }
      // Keep checking without reloading the page, so an open sign-in form is never wiped.
      while (!(await new Promise((r) => setTimeout(r, 5000)).then(resolveApiBase))) { /* keep waiting */ }
      banner(null);
      $('#feed').innerHTML = '<li class="state-msg">Loading deliveries…</li>';
    }
    // Service worker only when the app and API share an origin (it caches same-origin API responses).
    if ('serviceWorker' in navigator && !API_BASE) navigator.serviceWorker.register('./sw.js').catch(() => {});
    if (!navigator.onLine) { loadSnapshot(); setConn('down', 'Offline'); }
    try {
      const { summaries } = await api(`/matches/${MATCH}/summaries`);
      S.summaries = summaries;
    } catch (e) {
      if (e.status === 404) { $('#sb-body').innerHTML = '<p class="state-msg error">This match does not exist.</p>'; return; }
      if (!S.state && !loadSnapshot()) $('#sb-body').innerHTML = `<p class="state-msg error">Couldn't reach Krikbuzz. ${esc(e.message)} Retrying…</p>`;
    }
    await loadStateOverHttp();
    connect();
    setTimeout(() => { if (!S.ws || S.ws.readyState !== 1) startPolling(); }, 6000);
    loadChat();
    loadLeaderboard();
    if (S.user) {
      api('/auth/me').then((r) => { S.user = r.user; localStorage.setItem(LS.user, JSON.stringify(r.user)); renderAccount(); }).catch(() => {});
      loadMyPreds();
    }
    selectTab(isDesktop() ? 'predict' : 'live');
  }
  boot();
})();

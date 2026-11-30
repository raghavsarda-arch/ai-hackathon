/* Go Easy: rewards, mini-games and small UI helpers (confetti, slide-to-act, haptics).
   Loaded before app.js. Rewards live in this browser only (demo): XP, coins, streaks, badges. */
const GE = (() => {
  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $q = (s, r = document) => r.querySelector(s);
  const day = (d = new Date()) => d.toISOString().slice(0, 10);
  const reduced = () => document.documentElement.hasAttribute('data-rm') || (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const haptic = (ms = 40) => { try { if (navigator.vibrate && !reduced()) navigator.vibrate(ms); } catch {} };
  let actx = null;
  const beep = (notes = [660, 880], ms = 140) => { try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); notes.forEach((f, i) => { const o = actx.createOscillator(), g = actx.createGain(); o.frequency.value = f; o.type = 'square'; g.gain.value = 0.05; o.connect(g); g.connect(actx.destination); o.start(actx.currentTime + i * ms / 1000); o.stop(actx.currentTime + (i + 1) * ms / 1000); }); } catch {} };

  /* ---------- persistent progress ---------- */
  const blank = () => ({ xp: 0, coins: 0, streak: 0, lastDay: '', best: {}, plays: 0, day: '', chal: {}, pred: null, week: 0, wk: 0 });
  let S = null;
  const uid = () => (typeof me !== 'undefined' && me ? me.id : 'guest');
  const load = () => {
    const k = 'ge_rw_' + uid();
    if (S && S._k === k) return S;
    let o = null; try { o = JSON.parse(localStorage.getItem(k)); } catch {}
    S = Object.assign(blank(), o || {}, { _k: k });
    const wk = Math.floor(Date.now() / (7 * 864e5)); if (S.wk !== wk) { S.wk = wk; S.week = 0; }
    if (S.day !== day()) { S.day = day(); S.chal = {}; }
    return S;
  };
  const save = () => { try { localStorage.setItem(S._k, JSON.stringify(S)); } catch {} };
  const touch = () => { const t = day(); if (S.lastDay === t) return; const y = day(new Date(Date.now() - 864e5)); S.streak = S.lastDay === y ? S.streak + 1 : 1; S.lastDay = t; };
  const lvlOf = (xp) => 1 + Math.floor(xp / 150);
  const TITLES = ['Rookie', 'Street Scout', 'Traffic Whisperer', 'Route Wizard', 'City Legend'];
  const title = (l) => TITLES[Math.min(TITLES.length - 1, l - 1)];
  function award(pts, why) {
    load(); touch(); S.xp += pts; S.week += pts; S.coins += Math.floor(pts / 5); save();
    if (typeof toast === 'function') toast(`+${pts} XP · ${why}`);
    haptic(30); return pts;
  }
  const CH = [
    { id: 'play2', t: 'Play 2 games', need: 2, rw: 30, ev: 'play' },
    { id: 'react', t: 'Reaction under 400 ms', need: 1, rw: 40, ev: 'react400' },
    { id: 'mem', t: 'Win a Memory Match', need: 1, rw: 30, ev: 'memwin' },
  ];
  function event(name, n = 1) {
    load();
    CH.filter((c) => c.ev === name).forEach((c) => {
      if (S.chal[c.id + '_ok']) return;
      S.chal[c.id] = (S.chal[c.id] || 0) + n;
      if (S.chal[c.id] >= c.need) { S.chal[c.id + '_ok'] = 1; save(); award(c.rw, 'Challenge: ' + c.t); }
    });
    save();
  }
  const RIVALS = ['Aarav', 'Diya', 'Kabir', 'Isha', 'Vihaan', 'Anaya', 'Rehan', 'Meera'];
  function board() {
    load();
    const hash = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, S.wk);
    const rows = RIVALS.map((n) => ({ name: n, pts: 80 + (hash(n) % 700), me: false }));
    rows.push({ name: 'You', pts: S.week, me: true });
    return rows.sort((a, b) => b.pts - a.pts);
  }
  function profile(extra = {}) {
    load();
    const lvl = lvlOf(S.xp), pct = Math.round(((S.xp % 150) / 150) * 100);
    const B = [
      ['🎮', 'First game', S.plays >= 1], ['🔥', '3-day streak', S.streak >= 3], ['⚡', 'Reflex ace', (S.best.react || 9999) < 300],
      ['🧠', 'Memory pro', (S.best.memory || 0) >= 40], ['🏃', 'Runner 25+', (S.best.runner || 0) >= 25], ['⭐', 'Level 3', lvl >= 3],
      ['🛺', '5 rides', (extra.trips || 0) >= 5], ['💎', '500 XP', S.xp >= 500],
    ].map(([i, n, ok]) => ({ i, n, ok }));
    return { xp: S.xp, lvl, pct, coins: S.coins, streak: S.streak, week: S.week, plays: S.plays, title: title(lvl), badges: B };
  }

  /* ---------- confetti ---------- */
  function confetti(ms = 2400) {
    if (reduced()) return;
    const c = document.createElement('canvas'); c.id = 'confetti'; c.width = innerWidth; c.height = innerHeight; document.body.appendChild(c);
    const g = c.getContext('2d'), cols = ['#C6FF3D', '#FF4D9D', '#6C3BFF', '#FFD23F', '#3DD6FF', '#2EE6A6'];
    const ps = Array.from({ length: 150 }, () => ({ x: innerWidth / 2 + (Math.random() - .5) * 120, y: innerHeight * .35, vx: (Math.random() - .5) * 13, vy: -Math.random() * 14 - 3, s: 6 + Math.random() * 7, r: Math.random() * 6, vr: (Math.random() - .5) * .4, c: cols[(Math.random() * cols.length) | 0] }));
    const t0 = performance.now();
    (function tick(t) {
      g.clearRect(0, 0, c.width, c.height);
      ps.forEach((p) => { p.vy += .35; p.x += p.vx; p.y += p.vy; p.r += p.vr; g.save(); g.translate(p.x, p.y); g.rotate(p.r); g.fillStyle = p.c; g.strokeStyle = '#17122E'; g.lineWidth = 2; g.fillRect(-p.s / 2, -p.s / 2, p.s, p.s * .6); g.strokeRect(-p.s / 2, -p.s / 2, p.s, p.s * .6); g.restore(); });
      if (t - t0 < ms) requestAnimationFrame(tick); else c.remove();
    })(t0);
  }

  /* ---------- slide to act (Go Online, accept ride) ---------- */
  function slider(el, o) {
    el.innerHTML = `<div class="slide ${o.off ? 'off' : ''}"><div class="fill"></div><div class="lbl">${h(o.label)}</div><button type="button" class="knob" aria-label="${h(o.label)}">${o.icon || '➜'}</button></div>`;
    const box = $q('.slide', el), knob = $q('.knob', el), fill = $q('.fill', el); let x = 0, drag = false, sx = 0, max = 0, done = false;
    const setX = (v) => { x = Math.max(0, Math.min(max, v)); knob.style.transform = `translateX(${x}px)`; fill.style.width = x + 30 + 'px'; };
    const finish = () => { if (done) return; done = true; setX(max); box.classList.add('done'); haptic(60); o.onDone && o.onDone(); };
    knob.onpointerdown = (e) => { max = box.clientWidth - knob.offsetWidth - 8; drag = true; sx = e.clientX - x; try { knob.setPointerCapture(e.pointerId); } catch {} knob.style.transition = 'none'; fill.style.transition = 'none'; };
    knob.onpointermove = (e) => { if (drag) setX(e.clientX - sx); };
    knob.onpointerup = knob.onpointercancel = () => { if (!drag) return; drag = false; knob.style.transition = 'transform .25s'; fill.style.transition = 'width .25s'; x >= max * .86 ? finish() : setX(0); };
    knob.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); max = box.clientWidth - knob.offsetWidth - 8; finish(); } };
  }

  /* ---------- the games ---------- */
  const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const GAMES = [
    { id: 'react', name: 'Reflex Tap', emoji: '⚡', blurb: '5 rounds. Tap on lime.', start(box, api) {
      let round = 0, times = [], t0 = 0, timer = null, st = 'idle';
      const big = document.createElement('div'); big.className = 'gbig'; big.textContent = 'Tap to start · 5 rounds'; box.appendChild(big);
      const next = () => { st = 'wait'; big.className = 'gbig wait'; big.textContent = 'Wait for lime…'; timer = setTimeout(() => { st = 'go'; big.className = 'gbig go'; big.textContent = 'TAP!'; t0 = performance.now(); }, 1000 + Math.random() * 2200); };
      big.onclick = () => {
        if (st === 'wait') { clearTimeout(timer); st = 'early'; big.className = 'gbig'; big.textContent = 'Too soon! Tap to retry'; }
        else if (st === 'go') { const ms = Math.round(performance.now() - t0); times.push(ms); round++; haptic(25); if (round >= 5) { const avg = Math.round(times.reduce((a, b) => a + b) / 5); S.best.react = Math.min(S.best.react || 9999, avg); if (avg < 400) event('react400'); api.finish({ big: avg + ' ms', sub: 'Average reaction. Best ' + S.best.react + ' ms', pts: Math.max(5, Math.min(60, Math.round((600 - avg) / 10) + 10)) }); } else { st = 'idle'; big.className = 'gbig'; big.textContent = ms + ' ms · tap for next'; } }
        else next();
      };
      return { destroy() { clearTimeout(timer); } };
    } },
    { id: 'memory', name: 'Memory Match', emoji: '🧠', blurb: 'Find the 6 pairs.', start(box, api) {
      const E = ['🛺', '🏍️', '🚕', '🛵', '🚦', '🗺️'], deck = shuffle([...E, ...E]); let first = null, lock = false, moves = 0, found = 0;
      const g = document.createElement('div'); g.className = 'mem'; box.appendChild(g);
      const info = document.createElement('p'); info.className = 'small muted'; info.textContent = 'Moves: 0'; box.appendChild(info);
      deck.forEach((e) => { const b = document.createElement('button'); b.textContent = '?'; b.onclick = () => {
        if (lock || b.classList.contains('up') || b.classList.contains('ok')) return; b.textContent = e; b.classList.add('up'); haptic(15);
        if (!first) { first = { b, e }; return; }
        moves++; info.textContent = 'Moves: ' + moves;
        if (first.e === e) { first.b.classList.replace('up', 'ok'); b.classList.replace('up', 'ok'); first = null; found++; if (found === 6) { const sc = Math.max(10, 60 - moves * 3); S.best.memory = Math.max(S.best.memory || 0, sc); event('memwin'); api.finish({ big: moves + ' moves', sub: 'All pairs found!', pts: Math.max(10, Math.round(sc * .6)) }); } }
        else { lock = true; const f = first; first = null; setTimeout(() => { f.b.textContent = '?'; b.textContent = '?'; f.b.classList.remove('up'); b.classList.remove('up'); lock = false; }, 650); }
      }; g.appendChild(b); });
      return { destroy() {} };
    } },
    { id: 'runner', name: 'Pothole Dash', emoji: '🏃', blurb: 'One thumb. Tap to jump.', start(box, api) {
      const cv = document.createElement('canvas'); cv.width = 320; cv.height = 150; box.appendChild(cv); const g = cv.getContext('2d');
      let y = 0, vy = 0, obs = [{ x: 360, w: 24 }], sp = 3, dist = 0, alive = true, raf = 0, last = performance.now(), gap = 0;
      const jump = () => { if (y === 0 && alive) { vy = 9.5; haptic(15); } };
      cv.onpointerdown = jump; const key = (e) => { if (e.code === 'Space' || e.key === 'ArrowUp') { e.preventDefault(); jump(); } }; document.addEventListener('keydown', key);
      (function loop(t) {
        const dt = Math.min(2, (t - last) / 16.7); last = t; sp = 3 + dist / 900; dist += sp * dt;
        vy -= .55 * dt; y = Math.max(0, y + vy * dt); if (y === 0 && vy < 0) vy = 0;
        obs.forEach((o) => { o.x -= sp * dt * 1.4; }); if (obs[0].x < -30) obs.shift();
        gap -= sp * dt; if (gap <= 0) { obs.push({ x: 340, w: 22 + Math.random() * 12 }); gap = 90 + Math.random() * 110 + sp * 10; }
        g.clearRect(0, 0, 320, 150); g.fillStyle = '#6C3BFF'; g.fillRect(0, 120, 320, 30); g.fillStyle = '#17122E'; g.fillRect(0, 118, 320, 4);
        g.font = '28px serif'; g.fillText('🛺', 36, 118 - y); obs.forEach((o) => g.fillText('🕳️', o.x, 124));
        g.fillStyle = '#17122E'; g.font = '700 14px sans-serif'; g.fillText(Math.floor(dist / 10) + ' m', 8, 18);
        if (obs.some((o) => o.x < 58 && o.x + o.w > 38) && y < 18) { alive = false; const sc = Math.floor(dist / 10); S.best.runner = Math.max(S.best.runner || 0, sc); api.finish({ big: sc + ' m', sub: 'Best ' + S.best.runner + ' m', pts: Math.min(60, 5 + Math.floor(sc / 4)) }); return; }
        raf = requestAnimationFrame(loop);
      })(last);
      return { destroy() { alive = false; cancelAnimationFrame(raf); document.removeEventListener('keydown', key); } };
    } },
    { id: 'puzzle', name: 'Emoji Puzzle', emoji: '🧩', blurb: 'Guess the word.', start(box, api) {
      const P = [['🌧️🎀', 'Rainbow', ['Rainbow', 'Raincoat', 'Ribbon', 'Storm']], ['🍯🌙', 'Honeymoon', ['Honeymoon', 'Moonwalk', 'Sweetheart', 'Midnight']], ['🔥🪰', 'Firefly', ['Firefly', 'Fireman', 'Flamingo', 'Spark']], ['🌞🌻', 'Sunflower', ['Sunflower', 'Sunrise', 'Daisy', 'Sunday']], ['🍿🌽', 'Popcorn', ['Popcorn', 'Cornflakes', 'Snack', 'Cinema']], ['🏏🌟', 'Super Over', ['Super Over', 'Sixer', 'Duck', 'Wicket']], ['🚦🛑', 'Traffic Jam', ['Traffic Jam', 'Red Alert', 'Road Rage', 'Signal']], ['🐯🪖', 'Tiger Safari', ['Tiger Safari', 'War Zone', 'Cat Walk', 'Army']]];
      const set = shuffle(P).slice(0, 5); let i = 0, ok = 0; const wrap = document.createElement('div'); box.appendChild(wrap);
      const show = () => {
        const [em, ans, opts] = set[i]; wrap.innerHTML = `<div class="puz">${em}</div><p class="small muted" style="text-align:center">Question ${i + 1} of 5</p><div class="opts"></div>`;
        shuffle(opts).forEach((o) => { const b = document.createElement('button'); b.textContent = o; b.onclick = () => {
          wrap.querySelectorAll('.opts button').forEach((x) => { x.disabled = true; if (x.textContent === ans) x.classList.add('right'); }); if (o === ans) { ok++; haptic(20); } else b.classList.add('wrong');
          setTimeout(() => { i++; if (i >= 5) { S.best.puzzle = Math.max(S.best.puzzle || 0, ok); api.finish({ big: ok + '/5', sub: 'Puzzles solved', pts: ok * 8 }); } else show(); }, 700);
        }; wrap.querySelector('.opts').appendChild(b); });
      };
      show(); return { destroy() {} };
    } },
    { id: 'traffic', name: 'Guess the Traffic', emoji: '🚦', only: 'rider', blurb: 'Sooner or later?', start(box, api, ctx) {
      const eta = ctx.eta && ctx.eta(); const w = document.createElement('div'); box.appendChild(w);
      if (eta == null) { w.innerHTML = '<p>Your driver’s ETA isn’t live yet. Try again in a few seconds.</p>'; return { destroy() {} }; }
      if (S.pred && S.pred.rideId === ctx.rideId()) { w.innerHTML = `<p>🔒 Prediction locked: <b>${S.pred.guess}</b> than ${S.pred.eta} min. We’ll tell you when your driver arrives.</p>`; return { destroy() {} }; }
      w.innerHTML = `<p>Right now the ETA says <b>${eta} min</b>. Will your driver arrive <b>sooner</b> or <b>later</b>?</p><div class="opts"><button data-g="sooner">⏩ Sooner</button><button data-g="later">🐢 Later</button></div>`;
      w.querySelectorAll('button').forEach((b) => b.onclick = () => { S.pred = { rideId: ctx.rideId(), guess: b.dataset.g, eta, at: Date.now() }; save(); haptic(30); w.innerHTML = `<p>🔒 Locked in: <b>${b.dataset.g}</b> than ${eta} min. We’ll reveal it when your driver arrives. Play another game meanwhile!</p>`; });
      return { destroy() {} };
    } },
  ];
  // Called by the app when the driver arrives: settles a "Guess the Traffic" prediction.
  function resolve(rideId) {
    load(); const p = S.pred; if (!p || p.rideId !== rideId) return;
    S.pred = null; const mins = (Date.now() - p.at) / 60000, actual = mins < p.eta ? 'sooner' : 'later';
    if (actual === p.guess) { award(40, 'Traffic prediction nailed it'); if (typeof toast === 'function') toast('🎯 You called it: your driver came ' + actual + ' than ' + p.eta + ' min'); } else { award(10, 'Good guess'); }
    save();
  }

  /* ---------- the hub (carousel + stage + challenges + leaderboard) ---------- */
  function mountHub(el, o = {}) {
    load(); const mode = o.mode || 'rider', ctx = { mode, eta: o.eta, rideId: o.rideId || (() => 'x') }; let cur = null, paused = false, stage = null;
    const games = GAMES.filter((g) => (!g.only || g.only === mode) && (!o.only || o.only.includes(g.id)));
    el.innerHTML = `<div class="hub"><div id="hx"></div><div class="gcar">${games.map((g) => `<button class="gcard" data-g="${g.id}"><span>${g.emoji}</span><b>${g.name}</b><small>${g.blurb}</small></button>`).join('')}</div><div id="gs"></div><div id="hd"></div></div>`;
    const paint = () => {
      const p = profile(o.extra || {}); const ch = CH.map((c) => `<div class="chal ${S.chal[c.id + '_ok'] ? 'done' : ''}"><span class="ck">${S.chal[c.id + '_ok'] ? '✓' : ''}</span>${h(c.t)}<span class="rw">+${c.rw} XP</span></div>`).join('');
      const lb = board().slice(0, 6).map((r, i) => `<div class="row ${r.me ? 'me' : ''}"><span><span class="rk">${i + 1}</span>${h(r.name)}</span><b>${r.pts} pts</b></div>`).join('');
      $q('#hx', el).innerHTML = `<h3>${h(o.heading || (mode === 'rider' ? 'Waiting? Level up instead.' : 'Quiet right now? Make it count.'))}</h3><div class="xp"><span class="lvl">LVL ${p.lvl}</span><i><b style="width:${p.pct}%"></b></i><span>${p.xp} XP</span></div>`;
      $q('#hd', el).innerHTML = `<div class="card"><h3 style="font-size:16px">🎯 Daily challenges</h3>${ch}<div class="small muted" style="margin-top:6px">🔥 ${p.streak}-day streak · 🪙 ${p.coins} coins (demo rewards)</div></div><div class="card lb"><h3 style="font-size:16px">🏆 This week's leaderboard</h3>${lb}<div class="small muted" style="margin-top:6px">Rivals are simulated for the demo.</div></div>`;
    };
    const stop = () => { if (cur) { cur.destroy(); cur = null; } if (stage) { stage.remove(); stage = null; } };
    const run = (id) => {
      if (paused) return; stop(); const g = games.find((x) => x.id === id);
      stage = document.createElement('div'); stage.className = 'gstage'; stage.innerHTML = `<div class="ghd"><b>${g.emoji} ${g.name}</b><button class="x" aria-label="Close game">✕</button></div><div class="gb"></div>`; $q('#gs', el).appendChild(stage);
      $q('.x', stage).onclick = stop; const body = $q('.gb', stage);
      const api = { finish: ({ big, sub, pts }) => {
        S.plays++; save(); event('play'); if (cur) { cur.destroy(); cur = null; } award(pts, g.name);
        body.innerHTML = `<div class="gres"><div class="big-num">${h(big)}</div><p>${h(sub)}</p><span class="xpgain">+${pts} XP</span></div><div class="opts"><button class="again">Play again</button><button class="close">Close</button></div>`;
        $q('.again', body).onclick = () => run(id); $q('.close', body).onclick = stop; paint(); o.onPlay && o.onPlay();
      } };
      cur = g.start(body, api, ctx);
    };
    el.querySelectorAll('.gcard').forEach((b) => b.onclick = () => run(b.dataset.g));
    paint();
    return {
      paint,
      pause(msg) { paused = true; stop(); haptic(80); const gs = $q('#gs', el); if (gs) gs.innerHTML = `<div class="pausebar">${h(msg || 'Paused')}</div>`; },
      resume() { paused = false; const gs = $q('#gs', el); if (gs) gs.innerHTML = ''; },
      destroy() { stop(); el.innerHTML = ''; },
    };
  }

  /* ---------- generated vibe music (WebAudio, no files) ---------- */
  let vib = 'off', vt = null, vstep = 0;
  const NOTE = { chill: [220, 261.6, 329.6, 392], lofi: [196, 233.1, 293.7, 349.2, 392], hype: [110, 110, 146.8, 164.8] };
  function vibe(name) {
    clearInterval(vt); vt = null; vib = name; if (name === 'off') return;
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch { return; }
    const seq = NOTE[name], hype = name === 'hype', t = hype ? 380 : name === 'lofi' ? 700 : 1400;
    const play = () => { try { const o = actx.createOscillator(), g = actx.createGain(), f = seq[vstep++ % seq.length]; o.type = hype ? 'sawtooth' : name === 'lofi' ? 'triangle' : 'sine'; o.frequency.value = f; g.gain.setValueAtTime(0.0001, actx.currentTime); g.gain.exponentialRampToValueAtTime(hype ? .06 : .05, actx.currentTime + .05); g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + (t / 1000) * 1.6); o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + (t / 1000) * 1.7); } catch {} };
    play(); vt = setInterval(play, t);
  }
  const spend = (n) => { load(); if (S.coins < n) return false; S.coins -= n; save(); return true; };
  return { spend, vibe, vibeNow: () => vib, load, save: () => save(), award, event, profile, board, confetti, slider, haptic, beep, hub: mountHub, resolve, lvlOf, title, reduced };
})();

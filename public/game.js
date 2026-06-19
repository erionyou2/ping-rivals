'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   PING RIVALS — client.

   Three netcode jobs live here:
     1. CLIENT-SIDE PREDICTION for YOUR paddle  → zero-latency feel.
     2. INTERPOLATION for the ball + opponent    → smooth despite lag.
     3. Sending only your paddle TARGET + ability → server stays authoritative.

   The server tells us our `side` ('left' | 'right') on join. We mirror the
   server's deterministic paddle rule locally so prediction matches truth.
   ═══════════════════════════════════════════════════════════════════════════ */

// These MUST match server/game.js (kept in sync deliberately).
const FIELD = { W: 900, H: 506 };
const PADDLE = { W: 16, H: 90, MARGIN: 28, SPEED: 620 };
const BALL_R = 10;
const INTERP_DELAY = 100; // ms we render in the past for smooth interpolation

// ── Socket ────────────────────────────────────────────────────────────────
const socket = io();

// ── Global client state ─────────────────────────────────────────────────────
const me = {
  name: '',
  side: null,            // 'left' | 'right'
  stats: null,           // { totalHits, totalPoints, rackets, balls, unlocked... }
  racket: 'wooden',
  ball: 'classic',
};

let configs = { rackets: [], balls: [] };
let currentScreen = 'start';
let roomCode = null;

// snapshot buffer for interpolation: [{ recv, data }]
const snapshots = [];
let latest = null;           // most recent raw snapshot data
let predictedY = FIELD.H / 2;// our predicted paddle center
let myPaddleH = PADDLE.H;    // our current paddle height (from server, for ability sizing)
let lastInputSent = 0;
let lastInputTarget = -1;

// input flags
const keys = { up: false, down: false };
let touchTargetY = null;

// fx
const particles = [];
const ballTrail = [];

// ─────────────────────────────────────────────────────────────────────────────
// DOM helpers
// ─────────────────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
function show(screen) {
  currentScreen = screen;
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(`screen-${screen}`).classList.add('active');
}

// ═══════════════════════════════════════════════════════════════════════════
// WEB AUDIO — tiny synth beeps. Lazily created on first user gesture.
// ═══════════════════════════════════════════════════════════════════════════
let actx = null;
function audioInit() {
  if (!actx) {
    try { actx = new (window.AudioContext || window.webkitAudioContext)(); }
    catch (e) { /* no audio available */ }
  }
  if (actx && actx.state === 'suspended') actx.resume();
}
function beep(freq, dur = 0.08, type = 'square', vol = 0.08) {
  if (!actx) return;
  const t = actx.currentTime;
  const osc = actx.createOscillator();
  const gain = actx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  gain.gain.setValueAtTime(vol, t);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain).connect(actx.destination);
  osc.start(t);
  osc.stop(t + dur);
}
const sfx = {
  hit:   () => beep(440, 0.06, 'square', 0.09),
  wall:  () => beep(220, 0.05, 'triangle', 0.06),
  score: () => { beep(660, 0.12, 'sawtooth', 0.09); setTimeout(() => beep(330, 0.14, 'sawtooth', 0.08), 90); },
  ability: () => { beep(880, 0.1, 'sine', 0.1); setTimeout(() => beep(1320, 0.12, 'sine', 0.08), 70); },
  win:   () => { [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => beep(f, 0.16, 'square', 0.09), i * 120)); },
};

// ═══════════════════════════════════════════════════════════════════════════
// START SCREEN
// ═══════════════════════════════════════════════════════════════════════════
function cfgRacket(id) { return configs.rackets.find((r) => r.id === id); }
function cfgBall(id) { return configs.balls.find((b) => b.id === id); }

/** Fill a <select> with tier items; lock the ones not yet unlocked. */
function populateSelect(sel, items, unlocked, unit, current) {
  sel.innerHTML = '';
  for (const it of items) {
    const opt = document.createElement('option');
    const isUnlocked = unlocked.includes(it.id);
    opt.value = it.id;
    const req = it[unit];
    opt.textContent = isUnlocked
      ? it.name
      : `${it.name} 🔒 (${req} ${unit})`;
    opt.disabled = !isUnlocked;
    sel.appendChild(opt);
  }
  sel.value = unlocked.includes(current) ? current : items[0].id;
}

/** Update a progress bar toward the next locked tier. */
function updateProgress(barEl, labelEl, value, items, unit) {
  // find current tier and next tier
  let prev = items[0];
  let next = null;
  for (const it of items) {
    if (value >= it[unit]) prev = it;
    else { next = it; break; }
  }
  if (!next) {
    barEl.style.width = '100%';
    labelEl.textContent = `${value} ${unit} · MAX TIER reached (${prev.name})`;
    return;
  }
  const span = next[unit] - prev[unit];
  const into = value - prev[unit];
  barEl.style.width = `${Math.max(4, Math.min(100, (into / span) * 100))}%`;
  labelEl.textContent = `${unit === 'hits' ? 'Hits' : 'Points'}: ${value} / ${next[unit]} → unlocks ${next.name}`;
}

function renderStartScreen() {
  const s = me.stats;
  $('stat-hits').textContent = s.totalHits;
  $('stat-points').textContent = s.totalPoints;

  populateSelect($('select-racket'), s.rackets, s.unlockedRackets, 'hits', me.racket);
  populateSelect($('select-ball'), s.balls, s.unlockedBalls, 'points', me.ball);
  me.racket = $('select-racket').value;
  me.ball = $('select-ball').value;

  $('racket-desc').textContent = describeRacket(me.racket);
  $('ball-desc').textContent = describeBall(me.ball);

  updateProgress($('racket-progress'), $('racket-progress-label'), s.totalHits, s.rackets, 'hits');
  updateProgress($('ball-progress'), $('ball-progress-label'), s.totalPoints, s.balls, 'points');
}

function describeRacket(id) {
  const r = cfgRacket(id);
  return r ? `${r.ability} — ${r.desc}` : '';
}
function describeBall(id) {
  const b = cfgBall(id);
  return b ? b.desc : '';
}

// login (debounced) whenever the name changes so stats refresh
let loginTimer = null;
function doLogin() {
  const name = $('name-input').value.trim() || 'Player';
  me.name = name;
  socket.emit('login', { name }, (payload) => {
    me.stats = payload;
    configs = { rackets: payload.rackets, balls: payload.balls };
    renderStartScreen();
  });
}

$('name-input').addEventListener('input', () => {
  clearTimeout(loginTimer);
  loginTimer = setTimeout(doLogin, 350);
});
$('select-racket').addEventListener('change', (e) => {
  me.racket = e.target.value;
  $('racket-desc').textContent = describeRacket(me.racket);
});
$('select-ball').addEventListener('change', (e) => {
  me.ball = e.target.value;
  $('ball-desc').textContent = describeBall(me.ball);
});

$('btn-create').addEventListener('click', () => {
  audioInit();
  if (!me.stats) return;
  socket.emit('createRoom', { name: me.name, racket: me.racket, ball: me.ball }, (res) => {
    if (!res || !res.ok) { $('start-error').textContent = (res && res.error) || 'Could not create room.'; return; }
    me.side = res.side;
    roomCode = res.code;
    enterLobby();
  });
});

$('btn-join').addEventListener('click', () => {
  audioInit();
  const code = $('join-code').value.trim().toUpperCase();
  if (code.length !== 4) { $('start-error').textContent = 'Enter a 4-letter code.'; return; }
  socket.emit('joinRoom', { name: me.name, code, racket: me.racket, ball: me.ball }, (res) => {
    if (!res || !res.ok) { $('start-error').textContent = (res && res.error) || 'Could not join.'; return; }
    me.side = res.side;
    roomCode = res.code;
    enterLobby();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LOBBY SCREEN
// ═══════════════════════════════════════════════════════════════════════════
function enterLobby() {
  $('room-code').textContent = roomCode;
  populateSelect($('lobby-racket'), me.stats.rackets, me.stats.unlockedRackets, 'hits', me.racket);
  populateSelect($('lobby-ball'), me.stats.balls, me.stats.unlockedBalls, 'points', me.ball);
  $('lobby-racket-desc').textContent = describeRacket(me.racket);
  $('lobby-ball-desc').textContent = describeBall(me.ball);
  show('lobby');
}

$('lobby-racket').addEventListener('change', (e) => {
  me.racket = e.target.value;
  $('lobby-racket-desc').textContent = describeRacket(me.racket);
  socket.emit('equip', { racket: me.racket, ball: me.ball });
});
$('lobby-ball').addEventListener('change', (e) => {
  me.ball = e.target.value;
  $('lobby-ball-desc').textContent = describeBall(me.ball);
  socket.emit('equip', { racket: me.racket, ball: me.ball });
});

$('btn-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(roomCode);
    $('copy-feedback').textContent = 'Copied!';
  } catch (e) {
    $('copy-feedback').textContent = roomCode;
  }
  setTimeout(() => ($('copy-feedback').textContent = ''), 1500);
});

$('btn-leave-lobby').addEventListener('click', () => {
  socket.emit('leaveRoom');
  resetToStart();
});

socket.on('lobby', (data) => {
  roomCode = data.code;
  $('room-code').textContent = data.code;
  const p1 = data.players[0];
  const p2 = data.players[1];
  fillLobbyPlayer($('lobby-p1'), p1, 'P1');
  fillLobbyPlayer($('lobby-p2'), p2, 'P2');
  $('lobby-status').textContent = data.players.length < 2
    ? 'Waiting for opponent…'
    : 'Both players in! Starting…';
  // If a match (re)started, the state stream will switch us to the game screen.
});

function fillLobbyPlayer(el, p, tag) {
  el.querySelector('.lp-tag').textContent = tag;
  if (!p) {
    el.querySelector('.lp-name').textContent = 'waiting…';
    el.querySelector('.lp-equip').textContent = '';
    el.classList.remove('ready');
    return;
  }
  const r = cfgRacket(p.racket);
  const b = cfgBall(p.ball);
  el.querySelector('.lp-name').textContent = p.name;
  el.querySelector('.lp-equip').textContent = `${r ? r.name : p.racket} · ${b ? b.name : p.ball}`;
  el.classList.add('ready');
}

socket.on('opponentLeft', () => {
  $('lobby-status').textContent = 'Opponent left. Waiting for a new player…';
});

// ═══════════════════════════════════════════════════════════════════════════
// INPUT — keyboard + touch. We compute a TARGET Y and send it to the server.
// ═══════════════════════════════════════════════════════════════════════════
window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') { keys.up = true; e.preventDefault(); }
  if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') { keys.down = true; e.preventDefault(); }
  if (e.code === 'Space') { activateAbility(); e.preventDefault(); }
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') keys.up = false;
  if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') keys.down = false;
});

function activateAbility() {
  if (currentScreen !== 'game') return;
  audioInit();
  socket.emit('ability');
}

// Touch / pointer: drag anywhere on the canvas to position your paddle.
const canvas = $('game-canvas');
function pointerToFieldY(clientY) {
  const rect = canvas.getBoundingClientRect();
  return ((clientY - rect.top) / rect.height) * FIELD.H;
}
canvas.addEventListener('touchstart', (e) => { touchTargetY = pointerToFieldY(e.touches[0].clientY); e.preventDefault(); }, { passive: false });
canvas.addEventListener('touchmove', (e) => { touchTargetY = pointerToFieldY(e.touches[0].clientY); e.preventDefault(); }, { passive: false });
canvas.addEventListener('touchend', () => { touchTargetY = null; });
// double-tap as ability on mobile
let lastTap = 0;
canvas.addEventListener('touchstart', () => {
  const now = Date.now();
  if (now - lastTap < 300) activateAbility();
  lastTap = now;
});

/**
 * Send our desired paddle target. Throttled, but always sent on change so the
 * server reacts immediately to key presses/releases.
 */
function sendInput() {
  const half = myPaddleH / 2;
  let target;
  if (touchTargetY != null) {
    target = touchTargetY;
  } else if (keys.up && !keys.down) {
    target = half;             // drive toward the top
  } else if (keys.down && !keys.up) {
    target = FIELD.H - half;   // drive toward the bottom
  } else {
    target = predictedY;       // hold position
  }
  target = Math.max(half, Math.min(FIELD.H - half, target));

  const now = performance.now();
  const changed = Math.abs(target - lastInputTarget) > 0.5;
  if (changed || now - lastInputSent > 60) {
    socket.emit('input', { y: target });
    lastInputSent = now;
    lastInputTarget = target;
  }
  return target;
}

// ═══════════════════════════════════════════════════════════════════════════
// STATE STREAM — buffer snapshots, fire events (sound/particles)
// ═══════════════════════════════════════════════════════════════════════════
socket.on('state', (data) => {
  snapshots.push({ recv: performance.now(), data });
  while (snapshots.length > 30) snapshots.shift();
  latest = data;

  // sync our paddle height (Carbon/Plasma change it) for prediction + drawing
  const mine = data.players.find((p) => p.side === me.side);
  if (mine) myPaddleH = mine.paddleH;

  // first time we get state, jump to the game screen
  if (currentScreen !== 'game' && (data.state === 'countdown' || data.state === 'playing' || data.state === 'paused')) {
    enterGame(data);
  }

  // fire discrete events → sounds + particles
  if (data.events && data.events.length) {
    for (const ev of data.events) handleEvent(ev);
  }
  updateHud(data);
});

function handleEvent(ev) {
  if (ev.type === 'hit') { sfx.hit(); spawnBurst(ev.x, ev.y, ev.side === 'left' ? '#00f0ff' : '#ff2e97', 14); }
  else if (ev.type === 'wall') { sfx.wall(); }
  else if (ev.type === 'score') { sfx.score(); spawnBurst(FIELD.W / 2, FIELD.H / 2, '#ffd84d', 30); }
  else if (ev.type === 'ability') { sfx.ability(); }
}

socket.on('opponentDisconnected', (d) => {
  $('game-overlay').textContent = `${d.name} disconnected — waiting…`;
});
socket.on('opponentForfeit', () => {/* matchEnd follows */});

// ═══════════════════════════════════════════════════════════════════════════
// GAME SCREEN
// ═══════════════════════════════════════════════════════════════════════════
function enterGame(data) {
  show('game');
  const left = data.players.find((p) => p.side === 'left');
  const right = data.players.find((p) => p.side === 'right');
  $('hud-name-left').textContent = left ? left.name : 'P1';
  $('hud-name-right').textContent = right ? right.name : 'P2';
  $('hud-racket-left').textContent = left ? (cfgRacket(left.racket)?.name || '') : '';
  $('hud-racket-right').textContent = right ? (cfgRacket(right.racket)?.name || '') : '';
  predictedY = FIELD.H / 2;
}

function updateHud(data) {
  const left = data.players.find((p) => p.side === 'left');
  const right = data.players.find((p) => p.side === 'right');
  $('score-left').textContent = left ? left.score : 0;
  $('score-right').textContent = right ? right.score : 0;

  const mine = data.players.find((p) => p.side === me.side);
  if (mine) {
    $('match-hits').textContent = mine.hitsThisMatch;
    const ind = $('ability-indicator');
    const r = cfgRacket(mine.racket);
    if (r && (mine.racket === 'plasma' || mine.racket === 'quantum')) {
      if (mine.abilityReady) {
        ind.textContent = `SPACE: ${r.ability} READY`;
        ind.className = 'ability-indicator ready';
      } else {
        ind.textContent = `${r.ability} used (resets next point)`;
        ind.className = 'ability-indicator used';
      }
    } else {
      ind.textContent = r ? `${r.ability}` : '';
      ind.className = 'ability-indicator';
    }
  }

  // overlay: countdown / paused / clear
  const ov = $('game-overlay');
  if (data.state === 'countdown') ov.textContent = data.countdown > 0 ? String(data.countdown) : 'GO!';
  else if (data.state === 'paused') ov.textContent = (data.pausedReason || 'Paused') + ' — waiting…';
  else ov.textContent = '';
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERPOLATION: find the two snapshots around (now - INTERP_DELAY) and lerp.
// Returns interpolated ball + a getter for a side's paddleY.
// ─────────────────────────────────────────────────────────────────────────────
function lerp(a, b, t) { return a + (b - a) * t; }

function interpolatedState() {
  if (!latest) return null;
  const target = performance.now() - INTERP_DELAY;

  // find s0 (<= target) and s1 (>= target)
  let s0 = null, s1 = null;
  for (let i = snapshots.length - 1; i >= 0; i--) {
    if (snapshots[i].recv <= target) { s0 = snapshots[i]; s1 = snapshots[i + 1] || snapshots[i]; break; }
  }
  if (!s0) { s0 = snapshots[0]; s1 = snapshots[0]; }
  if (!s0) return { data: latest, alpha: 0, s0: { data: latest }, s1: { data: latest } };

  const span = s1.recv - s0.recv;
  const alpha = span > 0 ? Math.max(0, Math.min(1, (target - s0.recv) / span)) : 0;
  return { s0, s1, alpha };
}

function getInterpPaddle(side, interp) {
  const a = interp.s0.data.players.find((p) => p.side === side);
  const b = interp.s1.data.players.find((p) => p.side === side);
  if (!a) return FIELD.H / 2;
  if (!b) return a.paddleY;
  return lerp(a.paddleY, b.paddleY, interp.alpha);
}

// ═══════════════════════════════════════════════════════════════════════════
// PARTICLES
// ═══════════════════════════════════════════════════════════════════════════
function spawnBurst(x, y, color, count) {
  for (let i = 0; i < count; i++) {
    const ang = Math.random() * Math.PI * 2;
    const spd = 60 + Math.random() * 220;
    particles.push({ x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, life: 1, color });
  }
}
function updateParticles(dt) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vx *= 0.94; p.vy *= 0.94;
    p.life -= dt * 1.8;
    if (p.life <= 0) particles.splice(i, 1);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// RENDER LOOP
// ═══════════════════════════════════════════════════════════════════════════
const ctx = canvas.getContext('2d');
let lastFrame = performance.now();

function frame(now) {
  const dt = Math.min((now - lastFrame) / 1000, 0.05);
  lastFrame = now;

  if (currentScreen === 'game' && latest) {
    // 1) PREDICT our own paddle: same "move toward target" rule as the server.
    const isPlaying = latest.state === 'playing';
    const target = sendInput();
    if (isPlaying || latest.state === 'countdown') {
      const half = myPaddleH / 2;
      const maxStep = PADDLE.SPEED * dt;
      const desired = Math.max(half, Math.min(FIELD.H - half, target));
      predictedY += Math.max(-maxStep, Math.min(maxStep, desired - predictedY));
    }
    // gentle reconcile toward the server's authoritative value to avoid drift
    const mine = latest.players.find((p) => p.side === me.side);
    if (mine) predictedY = lerp(predictedY, mine.paddleY, 0.08);

    updateParticles(dt);
    drawGame();
  }

  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

function drawGame() {
  ctx.clearRect(0, 0, FIELD.W, FIELD.H);

  // center dashed line
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 3;
  ctx.setLineDash([12, 18]);
  ctx.beginPath();
  ctx.moveTo(FIELD.W / 2, 0);
  ctx.lineTo(FIELD.W / 2, FIELD.H);
  ctx.stroke();
  ctx.setLineDash([]);

  const interp = interpolatedState();
  if (!interp) return;
  const data = interp.s1.data;

  // ── paddles ──
  for (const side of ['left', 'right']) {
    const sp = data.players.find((p) => p.side === side);
    if (!sp) continue;
    const ph = sp.paddleH;
    let y;
    if (side === me.side) y = predictedY;           // predicted (mine)
    else y = getInterpPaddle(side, interp);          // interpolated (opponent)
    const x = side === 'left' ? PADDLE.MARGIN : FIELD.W - PADDLE.MARGIN - PADDLE.W;
    const color = side === 'left' ? '#00f0ff' : '#ff2e97';
    drawPaddle(x, y - ph / 2, PADDLE.W, ph, color, sp.phaseActive);
  }

  // ── ball (interpolated) ──
  const ball = interpBall(interp);
  drawBall(ball, data.ball);

  // ── particles ──
  for (const p of particles) {
    ctx.globalAlpha = Math.max(0, p.life);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function interpBall(interp) {
  const a = interp.s0.data.ball;
  const b = interp.s1.data.ball;
  return { x: lerp(a.x, b.x, interp.alpha), y: lerp(a.y, b.y, interp.alpha) };
}

function drawPaddle(x, y, w, h, color, glowExtra) {
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = glowExtra ? 35 : 18;
  ctx.fillStyle = color;
  roundRect(x, y, w, h, 6);
  ctx.fill();
  ctx.restore();
}

function drawBall(pos, ballData) {
  // Comet trail
  if (ballData.type === 'comet') {
    ballTrail.push({ x: pos.x, y: pos.y });
    if (ballTrail.length > 14) ballTrail.shift();
    for (let i = 0; i < ballTrail.length; i++) {
      const t = i / ballTrail.length;
      ctx.globalAlpha = t * 0.5;
      ctx.fillStyle = '#ffae42';
      ctx.beginPath();
      ctx.arc(ballTrail[i].x, ballTrail[i].y, BALL_R * t, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  } else if (ballTrail.length) {
    ballTrail.length = 0;
  }

  // ball color hints at its skin; dims a touch when time-dilated
  const colors = { classic: '#ffffff', speed: '#7dffd6', heavy: '#c0c8ff', erratic: '#ff9bf0', comet: '#ffd84d' };
  const color = colors[ballData.type] || '#ffffff';
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = (ballData.timeScale && ballData.timeScale < 1) ? 40 : 22;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, BALL_R, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ═══════════════════════════════════════════════════════════════════════════
// END SCREEN
// ═══════════════════════════════════════════════════════════════════════════
socket.on('matchEnd', (data) => {
  const iWon = data.winnerSide === me.side;
  $('end-title').textContent = iWon ? 'YOU WIN!' : 'YOU LOSE';
  $('end-title').className = 'screen-title ' + (iWon ? 'win' : 'lose');
  if (iWon) sfx.win();

  const left = data.results.find((r) => r.side === 'left');
  const right = data.results.find((r) => r.side === 'right');
  $('end-score').textContent = `${left ? left.score : 0} — ${right ? right.score : 0}`;

  const mine = data.results.find((r) => r.side === me.side);
  if (mine) {
    $('end-hits').textContent = `+${mine.hitsThisMatch}`;
    $('end-points').textContent = `+${mine.pointsThisMatch}`;
    // refresh our cached stats + unlock note
    me.stats = mine.stats;
    configs = { rackets: mine.stats.rackets, balls: mine.stats.balls };
    const nr = mine.stats.rackets.find((r) => mine.stats.totalHits < r.hits);
    const nb = mine.stats.balls.find((b) => mine.stats.totalPoints < b.points);
    const notes = [];
    if (nr) notes.push(`${nr.hits - mine.stats.totalHits} hits → ${nr.name}`);
    if (nb) notes.push(`${nb.points - mine.stats.totalPoints} points → ${nb.name}`);
    $('end-unlock').textContent = notes.length ? `Next: ${notes.join('  ·  ')}` : 'All tiers unlocked!';
  }
  $('end-status').textContent = '';
  show('end');
});

socket.on('rematchPending', (d) => {
  $('end-status').textContent = d.side === me.side ? 'Waiting for opponent to accept…' : 'Opponent wants a rematch!';
});

$('btn-rematch').addEventListener('click', () => {
  socket.emit('rematch');
  $('end-status').textContent = 'Waiting for opponent to accept…';
});
$('btn-back').addEventListener('click', () => {
  socket.emit('leaveRoom');
  // refresh stats then go to start
  doLogin();
  resetToStart();
});

// ═══════════════════════════════════════════════════════════════════════════
// MISC
// ═══════════════════════════════════════════════════════════════════════════
function resetToStart() {
  roomCode = null;
  me.side = null;
  snapshots.length = 0;
  latest = null;
  particles.length = 0;
  ballTrail.length = 0;
  show('start');
  doLogin();
}

socket.on('connect', () => {
  // initial stats load (uses whatever name is in the box, default Player)
  if (currentScreen === 'start') doLogin();
});

// boot
doLogin();

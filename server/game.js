'use strict';

/**
 * game.js — AUTHORITATIVE game simulation.
 *
 * Everything in here runs ONLY on the server. The client never simulates the
 * ball; it just renders snapshots and predicts its own paddle. This module is
 * intentionally free of any networking code so the physics are easy to read,
 * test, and re-balance.
 *
 * Coordinate system: a fixed virtual field (FIELD.W x FIELD.H). The client
 * scales this to whatever canvas size it has. All speeds are in units/second.
 *
 * ───────────────────────────────────────────────────────────────────────────
 *  BALANCE KNOBS LIVE AT THE TOP. Tweak these to change feel.
 * ───────────────────────────────────────────────────────────────────────────
 */

// ── Field & object dimensions ───────────────────────────────────────────────
const FIELD = { W: 900, H: 506 }; // 16:9 virtual play area
const PADDLE = {
  W: 16,            // paddle thickness
  H: 90,            // base paddle height (length)
  MARGIN: 28,       // distance of paddle face from the wall
  SPEED: 620,       // max paddle travel speed (units/sec) — caps teleporting
};
const BALL_R = 10;

// ── Ball speed tuning ────────────────────────────────────────────────────────
const BALL_BASE_SPEED = 380;  // serve speed for the Classic ball
const BALL_MAX_SPEED = 900;   // hard cap so rallies never become unplayable
const MAX_BOUNCE_ANGLE = (50 * Math.PI) / 180; // angle off paddle at the edges

// ── Ability tuning ───────────────────────────────────────────────────────────
const RUBBER_BOOST = 1.15;    // Rubber: outgoing speed multiplier
const CARBON_LENGTH = 1.25;   // Carbon: paddle length multiplier
const MAGNET_SPIN_COEF = 0.55;// Magnet: spin = paddleVelocity * this
const SPIN_DECAY = 0.985;     // per-frame spin decay (curve fades over flight)
const PHASE_LENGTH_MS = 1500; // Plasma: how long the 2x wall lasts
const PHASE_SCALE = 2.0;      // Plasma: paddle height multiplier while active
const DILATION_LENGTH_MS = 1000; // Quantum: how long the ball is slowed
const DILATION_SCALE = 0.4;   // Quantum: ball moves at 40% speed while active

// ── Ball-skin tuning ──────────────────────────────────────────────────────────
const SPEED_BALL_MULT = 1.10; // Speed ball: +10% base speed
const HEAVY_SPIN_MULT = 0.25; // Heavy ball: incoming spin reduced (counters curve)
const ERRATIC_WOBBLE = 0.18;  // Erratic ball: random vy fraction added on wall bounce
const COMET_INCREMENT = 22;   // Comet ball: speed added per paddle hit in a rally

const MAX_SCORE = 11; // first to 11 wins

/**
 * RACKET TIERS — source of truth for unlock requirements + ability metadata.
 * The server sends this list to clients so the UI never duplicates it.
 * `hits` = total lifetime hits required to unlock.
 */
const RACKETS = [
  { id: 'wooden',  name: 'Wooden Racket',  hits: 0,   ability: 'None',         desc: 'Standard issue. No ability.' },
  { id: 'rubber',  name: 'Rubber Racket',  hits: 25,  ability: 'Bounce Boost', desc: 'Ball leaves your paddle 15% faster.' },
  { id: 'carbon',  name: 'Carbon Racket',  hits: 75,  ability: 'Wide Guard',   desc: 'Paddle is 25% longer.' },
  { id: 'magnet',  name: 'Magnet Racket',  hits: 150, ability: 'Curve Shot',   desc: 'Adds spin based on paddle movement at contact.' },
  { id: 'plasma',  name: 'Plasma Racket',  hits: 300, ability: 'Phase Wall',   desc: 'SPACE: 2x paddle size for 1.5s (once per point).' },
  { id: 'quantum', name: 'Quantum Racket', hits: 600, ability: 'Time Dilation',desc: 'SPACE: slow the ball to 40% for 1s (once per point).' },
];

/**
 * BALL TIERS — unlocked by total POINTS WON. Each has a gameplay modifier.
 * `points` = total lifetime points won required to unlock.
 */
const BALLS = [
  { id: 'classic', name: 'Classic Ball', points: 0,   desc: 'Normal speed, normal physics.' },
  { id: 'speed',   name: 'Speed Ball',   points: 20,  desc: 'Base ball speed +10%.' },
  { id: 'heavy',   name: 'Heavy Ball',   points: 50,  desc: 'Bounces resist spin (counters Curve Shot).' },
  { id: 'erratic', name: 'Erratic Ball', points: 100, desc: 'Slight random wobble on wall bounces.' },
  { id: 'comet',   name: 'Comet Ball',   points: 200, desc: 'Speeds up each paddle hit in a rally. Trail FX.' },
];

// ─────────────────────────────────────────────────────────────────────────────
// Unlock helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Returns the list of racket ids unlocked for a given lifetime hit count. */
function unlockedRackets(totalHits) {
  return RACKETS.filter((r) => totalHits >= r.hits).map((r) => r.id);
}

/** Returns the list of ball ids unlocked for a given lifetime points-won count. */
function unlockedBalls(totalPoints) {
  return BALLS.filter((b) => totalPoints >= b.points).map((b) => b.id);
}

/** The next racket tier you have NOT unlocked yet (or null if maxed). */
function nextRacket(totalHits) {
  return RACKETS.find((r) => totalHits < r.hits) || null;
}

/** The next ball tier you have NOT unlocked yet (or null if maxed). */
function nextBall(totalPoints) {
  return BALLS.find((b) => totalPoints < b.points) || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Room / player factory helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Build a fresh player object for a room slot. */
function createPlayer(socketId, name, side, racket, ball) {
  return {
    socketId,
    name,
    side,                 // 'left' | 'right'
    racket: racket || 'wooden',
    ball: ball || 'classic',
    // paddle state (center Y). Server is authoritative.
    paddleY: FIELD.H / 2,
    targetY: FIELD.H / 2, // where the client wants the paddle to be
    paddleVY: 0,          // current paddle velocity (units/sec) — used by Curve Shot
    _lastY: FIELD.H / 2,  // previous frame Y, to derive paddleVY
    // scoring & stats
    score: 0,
    hitsThisMatch: 0,
    pointsThisMatch: 0,
    // ability bookkeeping (reset every point)
    abilityUsedThisPoint: false,
    phaseUntil: 0,        // Plasma: timestamp until which the 2x wall is active
    connected: true,
  };
}

/** Create a brand-new room keyed by a 4-letter code. Creator is `left` (P1). */
function createRoom(code) {
  return {
    code,
    players: [],          // index 0 = P1 (creator/left), index 1 = P2 (right)
    state: 'lobby',       // lobby | countdown | playing | paused | ended
    countdown: 0,         // seconds remaining in 3-2-1
    ball: makeBall(),
    events: [],           // discrete events for THIS broadcast (sounds/particles)
    winnerSide: null,
    pausedReason: null,
    serveTo: 'left',      // which side the next serve flies toward
  };
}

function makeBall() {
  return {
    x: FIELD.W / 2,
    y: FIELD.H / 2,
    vx: 0,
    vy: 0,
    speed: BALL_BASE_SPEED,
    spin: 0,            // current curve force (units/sec^2-ish)
    timeScale: 1,       // 1 = normal, <1 = Quantum slow
    timeUntil: 0,       // timestamp when timeScale returns to 1
    rallyHits: 0,       // paddle hits this rally (Comet ball)
    type: 'classic',    // which ball skin is in play (from P1)
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Match flow
// ─────────────────────────────────────────────────────────────────────────────

/** Base serve speed for this match, factoring in the active ball skin. */
function baseBallSpeed(room) {
  let s = BALL_BASE_SPEED;
  if (room.ball.type === 'speed') s *= SPEED_BALL_MULT;
  return s;
}

/**
 * Reset the ball to center and serve it toward `towardSide`. Also clears
 * per-point ability usage so Plasma/Quantum can be used again next point.
 */
function resetBall(room, towardSide) {
  const b = room.ball;
  b.x = FIELD.W / 2;
  b.y = FIELD.H / 2;
  b.spin = 0;
  b.timeScale = 1;
  b.timeUntil = 0;
  b.rallyHits = 0;
  b.speed = baseBallSpeed(room);

  const dir = towardSide === 'left' ? -1 : 1;
  // small random launch angle so serves aren't identical
  const angle = (Math.random() * 0.5 - 0.25); // ~ -14°..+14°
  b.vx = dir * b.speed * Math.cos(angle);
  b.vy = b.speed * Math.sin(angle);

  for (const p of room.players) {
    p.abilityUsedThisPoint = false;
    p.phaseUntil = 0;
  }
}

/** Begin a match: pick P1's ball skin, reset scores, serve. */
function startMatch(room) {
  // BALL CHOICE RULE: the room creator (P1, players[0]) decides the ball skin.
  room.ball = makeBall();
  room.ball.type = room.players[0] ? room.players[0].ball : 'classic';
  for (const p of room.players) {
    p.score = 0;
    p.hitsThisMatch = 0;
    p.pointsThisMatch = 0;
    p.paddleY = FIELD.H / 2;
    p.targetY = FIELD.H / 2;
    p._lastY = FIELD.H / 2;
  }
  room.winnerSide = null;
  room.serveTo = Math.random() < 0.5 ? 'left' : 'right';
  resetBall(room, room.serveTo);
}

// ─────────────────────────────────────────────────────────────────────────────
// Input & abilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Apply a paddle input from a client. We only accept a TARGET Y. The server
 * moves the paddle toward it at a capped speed inside step(), which means a
 * client physically cannot teleport its paddle no matter what it sends.
 */
function applyInput(player, targetY) {
  if (typeof targetY !== 'number' || Number.isNaN(targetY)) return;
  player.targetY = clamp(targetY, 0, FIELD.H);
}

/**
 * Handle a SPACE press. Only Plasma & Quantum have an activated ability, and
 * each may be used once per point. Returns true if the ability fired.
 */
function activateAbility(room, player) {
  if (room.state !== 'playing') return false;
  if (player.abilityUsedThisPoint) return false;

  if (player.racket === 'plasma') {
    // Phase Wall: enlarge this paddle to 2x for a short window.
    player.phaseUntil = Date.now() + PHASE_LENGTH_MS;
    player.abilityUsedThisPoint = true;
    room.events.push({ type: 'ability', ability: 'phase', side: player.side });
    return true;
  }

  if (player.racket === 'quantum') {
    // Time Dilation: slow the whole ball briefly. In practice this matters most
    // for the opponent's incoming shot (you press it as the ball heads at you).
    const b = room.ball;
    b.timeScale = DILATION_SCALE;
    b.timeUntil = Date.now() + DILATION_LENGTH_MS;
    player.abilityUsedThisPoint = true;
    room.events.push({ type: 'ability', ability: 'dilation', side: player.side });
    return true;
  }

  return false;
}

/** Effective paddle height for a player, factoring Carbon + active Plasma. */
function effectivePaddleH(player) {
  let h = PADDLE.H;
  if (player.racket === 'carbon') h *= CARBON_LENGTH;
  if (player.racket === 'plasma' && Date.now() < player.phaseUntil) h *= PHASE_SCALE;
  return h;
}

// ─────────────────────────────────────────────────────────────────────────────
// The simulation step — called at a fixed 60 Hz from the server loop.
// `dt` is in seconds. Returns one of: null | { scored: 'left'|'right' } | 'win'
// so the server can react (persist stats, broadcast end, etc.).
// ─────────────────────────────────────────────────────────────────────────────
function step(room, dt) {
  if (room.state !== 'playing') return null;
  const b = room.ball;
  const now = Date.now();

  // 1) Move both paddles toward their targets at the capped speed. This is the
  //    SAME rule the client predicts locally for its own paddle, so they match.
  for (const p of room.players) {
    const ph = effectivePaddleH(p);
    const half = ph / 2;
    const maxStep = PADDLE.SPEED * dt;
    const desired = clamp(p.targetY, half, FIELD.H - half);
    const delta = clamp(desired - p.paddleY, -maxStep, maxStep);
    p.paddleY += delta;
    p.paddleVY = (p.paddleY - p._lastY) / dt; // velocity for Curve Shot
    p._lastY = p.paddleY;
  }

  // 2) Time dilation (Quantum): expire the slow if its window has passed.
  if (b.timeUntil && now >= b.timeUntil) {
    b.timeScale = 1;
    b.timeUntil = 0;
  }
  const scale = b.timeScale || 1;

  // 3) Apply spin/curve. Heavy ball reduces how much spin bends the path.
  const spinFactor = room.ball.type === 'heavy' ? HEAVY_SPIN_MULT : 1;
  b.vy += b.spin * spinFactor * dt;
  b.spin *= Math.pow(SPIN_DECAY, dt * 60); // frame-rate independent decay

  // 4) Integrate position (scaled by time dilation).
  b.x += b.vx * dt * scale;
  b.y += b.vy * dt * scale;

  // 5) Top/bottom wall bounces.
  if (b.y - BALL_R < 0) {
    b.y = BALL_R;
    b.vy = Math.abs(b.vy);
    onWallBounce(room);
  } else if (b.y + BALL_R > FIELD.H) {
    b.y = FIELD.H - BALL_R;
    b.vy = -Math.abs(b.vy);
    onWallBounce(room);
  }

  // 6) Paddle collisions.
  for (const p of room.players) {
    if (tryPaddleHit(room, p)) break; // at most one paddle per frame
  }

  // 7) Scoring — ball past a paddle face/wall.
  if (b.x < -BALL_R) {
    return handleScore(room, 'right'); // right player scored on left's goal
  }
  if (b.x > FIELD.W + BALL_R) {
    return handleScore(room, 'left');
  }

  return null;
}

function onWallBounce(room) {
  const b = room.ball;
  // Erratic ball: nudge vy by a small random fraction of current speed.
  if (b.type === 'erratic') {
    const speed = Math.hypot(b.vx, b.vy) || 1;
    b.vy += (Math.random() * 2 - 1) * ERRATIC_WOBBLE * speed;
  }
  room.events.push({ type: 'wall' });
}

/**
 * Collision test + response for a single paddle. Returns true if it hit.
 * This is where most racket/ball abilities are applied.
 */
function tryPaddleHit(room, p) {
  const b = room.ball;
  const ph = effectivePaddleH(p);
  const half = ph / 2;
  const top = p.paddleY - half;
  const bottom = p.paddleY + half;

  // Vertical overlap (with ball radius) is shared by both sides.
  const yOverlap = b.y >= top - BALL_R && b.y <= bottom + BALL_R;
  if (!yOverlap) return false;

  if (p.side === 'left') {
    const face = PADDLE.MARGIN + PADDLE.W; // right edge of the left paddle
    // Only collide when moving toward the paddle and crossing its face.
    if (b.vx < 0 && b.x - BALL_R <= face && b.x - BALL_R >= PADDLE.MARGIN - PADDLE.W) {
      reflectOffPaddle(room, p, +1);     // serve to the right
      b.x = face + BALL_R;               // unstick
      return true;
    }
  } else {
    const face = FIELD.W - PADDLE.MARGIN - PADDLE.W; // left edge of right paddle
    if (b.vx > 0 && b.x + BALL_R >= face && b.x + BALL_R <= FIELD.W - PADDLE.MARGIN + PADDLE.W) {
      reflectOffPaddle(room, p, -1);     // serve to the left
      b.x = face - BALL_R;               // unstick
      return true;
    }
  }
  return false;
}

/**
 * Compute the outgoing ball after a paddle hit. `dir` is +1 (rightward) for the
 * left paddle, -1 (leftward) for the right paddle.
 *
 * Classic Pong control: where the ball strikes the paddle sets the angle.
 * Abilities layered on top:
 *   - Rubber  → +15% outgoing speed
 *   - Comet   → +speed per rally hit
 *   - Magnet  → spin from paddle velocity (curve), reduced by Heavy ball
 */
function reflectOffPaddle(room, p, dir) {
  const b = room.ball;
  const ph = effectivePaddleH(p);

  // Outgoing speed = current speed, modified by abilities/ball skin.
  let speed = b.speed;
  if (p.racket === 'rubber') speed *= RUBBER_BOOST;
  if (b.type === 'comet') {
    b.rallyHits += 1;
    speed += COMET_INCREMENT * b.rallyHits;
  }
  speed = Math.min(speed, BALL_MAX_SPEED);
  b.speed = speed;

  // Angle from contact point: -1 (top) .. +1 (bottom) of the paddle.
  const rel = clamp((b.y - p.paddleY) / (ph / 2), -1, 1);
  const angle = rel * MAX_BOUNCE_ANGLE;
  b.vx = dir * speed * Math.cos(angle);
  b.vy = speed * Math.sin(angle);

  // Curve Shot (Magnet): impart spin proportional to paddle motion at contact.
  if (p.racket === 'magnet') {
    b.spin = p.paddleVY * MAGNET_SPIN_COEF;
  } else {
    b.spin = 0; // a non-magnet hit clears any residual curve
  }

  // Stat tracking + event for sound/particles.
  p.hitsThisMatch += 1;
  room.events.push({ type: 'hit', side: p.side, x: b.x, y: b.y });
}

/**
 * Award a point to `scoringSide`. Resets the ball (served toward the player who
 * was just scored on) or ends the match at MAX_SCORE.
 */
function handleScore(room, scoringSide) {
  const scorer = room.players.find((p) => p.side === scoringSide);
  const loserSide = scoringSide === 'left' ? 'right' : 'left';
  if (scorer) {
    scorer.score += 1;
    scorer.pointsThisMatch += 1;
  }
  room.events.push({ type: 'score', side: scoringSide });

  if (scorer && scorer.score >= MAX_SCORE) {
    room.state = 'ended';
    room.winnerSide = scoringSide;
    return 'win';
  }

  // Serve toward the player who just got scored on (standard table-tennis-ish).
  room.serveTo = loserSide;
  resetBall(room, loserSide);
  return { scored: scoringSide };
}

// ─────────────────────────────────────────────────────────────────────────────
// Serialization: trim the room down to what clients actually need each frame.
// ─────────────────────────────────────────────────────────────────────────────
function snapshot(room) {
  const now = Date.now();
  return {
    t: now,
    state: room.state,
    countdown: room.countdown,
    winnerSide: room.winnerSide,
    pausedReason: room.pausedReason,
    ball: {
      x: round(room.ball.x),
      y: round(room.ball.y),
      vx: round(room.ball.vx),
      vy: round(room.ball.vy),
      type: room.ball.type,
      timeScale: room.ball.timeScale,
      rallyHits: room.ball.rallyHits,
    },
    players: room.players.map((p) => ({
      side: p.side,
      name: p.name,
      racket: p.racket,
      ball: p.ball,
      paddleY: round(p.paddleY),
      paddleH: round(effectivePaddleH(p)),
      score: p.score,
      hitsThisMatch: p.hitsThisMatch,
      connected: p.connected,
      // ability UI: is SPACE available this point? (Plasma/Quantum only)
      abilityReady:
        (p.racket === 'plasma' || p.racket === 'quantum') && !p.abilityUsedThisPoint,
      phaseActive: p.racket === 'plasma' && now < p.phaseUntil,
    })),
    events: room.events,
  };
}

// ── tiny utils ────────────────────────────────────────────────────────────────
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function round(v) {
  return Math.round(v * 100) / 100;
}

module.exports = {
  FIELD,
  PADDLE,
  BALL_R,
  MAX_SCORE,
  RACKETS,
  BALLS,
  unlockedRackets,
  unlockedBalls,
  nextRacket,
  nextBall,
  createPlayer,
  createRoom,
  startMatch,
  resetBall,
  applyInput,
  activateAbility,
  effectivePaddleH,
  step,
  snapshot,
};

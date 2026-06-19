'use strict';

/**
 * index.js — networking layer.
 *
 * Responsibilities:
 *   - Serve the static client (/public).
 *   - Manage rooms & the lobby (create/join with 4-letter codes).
 *   - Run ONE authoritative 60 Hz loop that steps every active room and
 *     broadcasts a state snapshot to its two players.
 *   - Handle disconnect → pause → 30s grace → end.
 *   - Persist progression at match end.
 *
 * The actual physics live in game.js; this file is just plumbing + flow.
 */

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const game = require('./game');
const store = require('./persistence');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

// Serve the client.
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('/healthz', (_req, res) => res.send('ok'));

// ─────────────────────────────────────────────────────────────────────────────
// Room registry
// ─────────────────────────────────────────────────────────────────────────────
const rooms = new Map();          // code -> room
const socketRoom = new Map();     // socketId -> code

const TICK_HZ = 60;
const TICK_MS = 1000 / TICK_HZ;
const COUNTDOWN_SECONDS = 3;
const DISCONNECT_GRACE_MS = 30000;

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O to avoid confusion
  let code;
  do {
    code = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function playerInRoom(room, socketId) {
  return room.players.find((p) => p.socketId === socketId);
}

/** Tier config + a player's unlocked items, used to populate the start screen. */
function statsPayload(name) {
  const rec = store.getPlayer(name);
  return {
    name: rec.name,
    totalHits: rec.totalHits,
    totalPoints: rec.totalPoints,
    rackets: game.RACKETS,
    balls: game.BALLS,
    unlockedRackets: game.unlockedRackets(rec.totalHits),
    unlockedBalls: game.unlockedBalls(rec.totalPoints),
  };
}

/** Sanitize an equip request against what the player has actually unlocked. */
function sanitizeEquip(name, racket, ball) {
  const rec = store.getPlayer(name);
  const ur = game.unlockedRackets(rec.totalHits);
  const ub = game.unlockedBalls(rec.totalPoints);
  return {
    racket: ur.includes(racket) ? racket : 'wooden',
    ball: ub.includes(ball) ? ball : 'classic',
  };
}

/** Broadcast lobby info (who's in, equips) so both clients can render it. */
function emitLobby(room) {
  io.to(room.code).emit('lobby', {
    code: room.code,
    state: room.state,
    players: room.players.map((p) => ({
      side: p.side,
      name: p.name,
      racket: p.racket,
      ball: p.ball,
      connected: p.connected,
    })),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Match lifecycle
// ─────────────────────────────────────────────────────────────────────────────
function beginCountdown(room) {
  game.startMatch(room);
  room.state = 'countdown';
  room.countdown = COUNTDOWN_SECONDS;
  emitLobby(room);

  const tick = () => {
    if (!rooms.has(room.code)) return;
    if (room.state !== 'countdown') return; // a disconnect may have paused us
    room.countdown -= 1;
    if (room.countdown <= 0) {
      room.state = 'playing';
    } else {
      room._countdownTimer = setTimeout(tick, 1000);
    }
  };
  room._countdownTimer = setTimeout(tick, 1000);
}

/** Persist both players' progression after a match ends. */
function persistMatch(room) {
  for (const p of room.players) {
    store.addStats(p.name, { hits: p.hitsThisMatch, points: p.pointsThisMatch });
  }
}

function endMatch(room) {
  room.state = 'ended';
  persistMatch(room);
  const winner = room.players.find((p) => p.side === room.winnerSide);
  io.to(room.code).emit('matchEnd', {
    winnerSide: room.winnerSide,
    winnerName: winner ? winner.name : null,
    results: room.players.map((p) => ({
      side: p.side,
      name: p.name,
      score: p.score,
      hitsThisMatch: p.hitsThisMatch,
      pointsThisMatch: p.pointsThisMatch,
      stats: statsPayload(p.name), // fresh totals + unlocks for the end screen
    })),
  });
}

function destroyRoom(room) {
  if (room._countdownTimer) clearTimeout(room._countdownTimer);
  if (room._graceTimer) clearTimeout(room._graceTimer);
  for (const p of room.players) socketRoom.delete(p.socketId);
  rooms.delete(room.code);
}

// ─────────────────────────────────────────────────────────────────────────────
// The single authoritative game loop. Steps every room, emits snapshots.
// ─────────────────────────────────────────────────────────────────────────────
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min((now - lastTick) / 1000, 0.05); // clamp big hitches
  lastTick = now;

  for (const room of rooms.values()) {
    if (room.state === 'playing') {
      const result = game.step(room, dt);
      if (result === 'win') {
        const snap = game.snapshot(room); // flush final events (the winning score)
        io.to(room.code).emit('state', snap);
        room.events = [];
        endMatch(room);
        continue;
      }
    }

    // Broadcast during countdown + playing + paused so clients stay live.
    if (room.state === 'countdown' || room.state === 'playing' || room.state === 'paused') {
      const snap = game.snapshot(room);
      io.to(room.code).emit('state', snap);
      room.events = []; // events are one-shot; clear after sending
    }
  }
}, TICK_MS);

// ─────────────────────────────────────────────────────────────────────────────
// Socket handlers
// ─────────────────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  // Identify / load stats for the start screen.
  socket.on('login', ({ name } = {}, ack) => {
    const clean = String(name || '').trim().slice(0, 16) || 'Player';
    socket.data.name = clean;
    const payload = statsPayload(clean);
    if (typeof ack === 'function') ack(payload);
    else socket.emit('stats', payload);
  });

  // P1 creates a room → becomes the 'left' player.
  socket.on('createRoom', ({ name, racket, ball } = {}, ack) => {
    const clean = String(name || socket.data.name || 'Player').trim().slice(0, 16) || 'Player';
    socket.data.name = clean;
    const equip = sanitizeEquip(clean, racket, ball);

    const code = makeCode();
    const room = game.createRoom(code);
    const player = game.createPlayer(socket.id, clean, 'left', equip.racket, equip.ball);
    room.players.push(player);
    rooms.set(code, room);
    socketRoom.set(socket.id, code);
    socket.join(code);

    if (typeof ack === 'function') ack({ ok: true, code, side: 'left' });
    emitLobby(room);
  });

  // P2 joins with a code → becomes the 'right' player.
  socket.on('joinRoom', ({ name, code, racket, ball } = {}, ack) => {
    const clean = String(name || socket.data.name || 'Player').trim().slice(0, 16) || 'Player';
    socket.data.name = clean;
    const upper = String(code || '').trim().toUpperCase();
    const room = rooms.get(upper);

    if (!room) return ack && ack({ ok: false, error: 'Room not found.' });
    if (room.players.length >= 2) return ack && ack({ ok: false, error: 'Room is full.' });

    const equip = sanitizeEquip(clean, racket, ball);
    const player = game.createPlayer(socket.id, clean, 'right', equip.racket, equip.ball);
    room.players.push(player);
    socketRoom.set(socket.id, upper);
    socket.join(upper);

    if (typeof ack === 'function') ack({ ok: true, code: upper, side: 'right' });
    emitLobby(room);

    // Both players present → kick off the 3-2-1 countdown.
    if (room.players.length === 2) beginCountdown(room);
  });

  // Change equipped racket/ball while still in the lobby.
  socket.on('equip', ({ racket, ball } = {}) => {
    const code = socketRoom.get(socket.id);
    const room = code && rooms.get(code);
    if (!room || (room.state !== 'lobby' && room.state !== 'ended')) return;
    const p = playerInRoom(room, socket.id);
    if (!p) return;
    const equip = sanitizeEquip(p.name, racket, ball);
    p.racket = equip.racket;
    p.ball = equip.ball;
    emitLobby(room);
  });

  // High-frequency paddle input: client sends a TARGET Y only.
  socket.on('input', ({ y } = {}) => {
    const code = socketRoom.get(socket.id);
    const room = code && rooms.get(code);
    if (!room) return;
    const p = playerInRoom(room, socket.id);
    if (p) game.applyInput(p, y);
  });

  // SPACE → activate the equipped racket's ability (Plasma/Quantum).
  socket.on('ability', () => {
    const code = socketRoom.get(socket.id);
    const room = code && rooms.get(code);
    if (!room) return;
    const p = playerInRoom(room, socket.id);
    if (p) game.activateAbility(room, p);
  });

  // Rematch request — when both sides agree, restart the countdown.
  socket.on('rematch', () => {
    const code = socketRoom.get(socket.id);
    const room = code && rooms.get(code);
    if (!room) return;
    const p = playerInRoom(room, socket.id);
    if (!p) return;
    p.wantsRematch = true;
    if (room.players.length === 2 && room.players.every((x) => x.wantsRematch)) {
      room.players.forEach((x) => (x.wantsRematch = false));
      beginCountdown(room);
    } else {
      io.to(room.code).emit('rematchPending', { side: p.side });
    }
  });

  // Leave back to the lobby/start screen explicitly.
  socket.on('leaveRoom', () => handleLeave(socket, false));

  // ── Disconnect → pause → 30s grace → end ──────────────────────────────────
  socket.on('disconnect', () => handleLeave(socket, true));

  function handleLeave(sock, isDisconnect) {
    const code = socketRoom.get(sock.id);
    const room = code && rooms.get(code);
    if (!room) return;
    const p = playerInRoom(room, sock.id);
    if (!p) return;

    socketRoom.delete(sock.id);

    // If the match hasn't really started, just tear the room down.
    if (room.state === 'lobby' || room.state === 'ended') {
      room.players = room.players.filter((x) => x.socketId !== sock.id);
      if (room.players.length === 0) {
        destroyRoom(room);
      } else {
        // The remaining player is effectively back to waiting.
        room.state = 'lobby';
        room.players.forEach((x, i) => (x.side = i === 0 ? 'left' : 'right'));
        io.to(room.code).emit('opponentLeft');
        emitLobby(room);
      }
      return;
    }

    // Mid-match: mark disconnected, pause, and start the 30s grace timer.
    p.connected = false;
    room.state = 'paused';
    room.pausedReason = `${p.name} disconnected`;
    if (room._countdownTimer) clearTimeout(room._countdownTimer);
    io.to(room.code).emit('opponentDisconnected', { name: p.name, graceMs: DISCONNECT_GRACE_MS });

    room._graceTimer = setTimeout(() => {
      // Grace expired: award the win to whoever stayed, then end.
      const stayer = room.players.find((x) => x.connected);
      if (stayer) {
        room.winnerSide = stayer.side;
        io.to(room.code).emit('opponentForfeit', { winnerSide: stayer.side });
        endMatch(room);
      } else {
        destroyRoom(room);
      }
    }, DISCONNECT_GRACE_MS);
  }
});

server.listen(PORT, () => {
  console.log(`🏓 Ping Rivals server listening on http://localhost:${PORT}`);
});

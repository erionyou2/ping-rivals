'use strict';

/**
 * persistence.js — dead-simple JSON file store for per-player progression.
 *
 * Stats are keyed by the player NAME they type on the start screen (case-insensitive).
 * We persist two lifetime counters:
 *   - totalHits   → unlocks racket tiers
 *   - totalPoints → unlocks ball skins (points WON)
 *
 * Writes are debounced so a busy match doesn't hammer the disk. The file lives
 * at server/data/players.json and is created on first write.
 *
 * NOTE: This is intentionally lightweight (no DB). For a hobby game on a free
 * host this is plenty. On some platforms (e.g. ephemeral filesystems) the file
 * may reset on redeploy — see README for a note about persistent disks.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'players.json');

let store = {};         // in-memory cache: { lowercaseName: { name, totalHits, totalPoints } }
let writeTimer = null;

function load() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      store = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) || {};
    }
  } catch (err) {
    console.error('[persistence] failed to load, starting fresh:', err.message);
    store = {};
  }
}

function flush() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
  } catch (err) {
    console.error('[persistence] failed to write:', err.message);
  }
}

/** Debounced save — coalesces rapid updates into one disk write. */
function scheduleFlush() {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    flush();
  }, 500);
}

function keyFor(name) {
  return String(name || '').trim().toLowerCase();
}

/** Get (or lazily create) a player's stats record. */
function getPlayer(name) {
  const key = keyFor(name);
  if (!key) return { name: 'Player', totalHits: 0, totalPoints: 0 };
  if (!store[key]) {
    store[key] = { name: String(name).trim(), totalHits: 0, totalPoints: 0 };
    scheduleFlush();
  }
  return store[key];
}

/** Add to a player's lifetime totals (typically at match end) and persist. */
function addStats(name, { hits = 0, points = 0 } = {}) {
  const rec = getPlayer(name);
  rec.totalHits += Math.max(0, hits);
  rec.totalPoints += Math.max(0, points);
  scheduleFlush();
  return rec;
}

load();

module.exports = { getPlayer, addStats, flush };

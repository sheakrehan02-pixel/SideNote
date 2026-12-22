/**
 * How often does the detector flag a student who does nothing wrong?
 *
 * A simulated honest student reads and answers for 10 minutes. The eyes are
 * on the page, except that about every 25 seconds the student looks down at
 * the keyboard for 0.5 to 4 seconds. The tracker misses by an average error
 * that the accuracy check allows (up to 180 px). This is a SIMULATION: it tests the
 * rules against tracking error. It says nothing about real students, and it
 * does not replace recorded sessions.
 *
 * Usage: node scripts/simulate_false_alarms.js [path/to/cheating-detector.js]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const W = 1440;
const H = 900;
const FPS = 30;
const MINUTES = 10;
const STUDENTS = 200;
const SMOOTH_ALPHA = 0.25; // same smoothing as gaze-engine.js

function load(file) {
  const box = { innerWidth: W, innerHeight: H, console };
  box.window = box;
  vm.createContext(box);
  vm.runInContext(fs.readFileSync(file, 'utf8'), box);
  return box.SideNoteCheatingDetector;
}

function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(r) {
  return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}

/**
 * Tracker error: half is a slow drift that lasts seconds (a shifted head or a
 * poor calibration), half is frame-to-frame jitter. A 2D normal error with
 * standard deviation s has average length s * sqrt(pi / 2).
 */
function runStudent(Detector, avgErrorPx, seed) {
  const r = rng(seed);
  const s = avgErrorPx / Math.sqrt(Math.PI / 2);
  const slow = s * Math.SQRT1_2;
  const fast = s * Math.SQRT1_2;
  const keep = Math.exp(-1 / (8 * FPS)); // drift changes over about 8 seconds
  const kick = Math.sqrt(1 - keep * keep) * slow;
  let dx = normal(r) * slow;
  let dy = normal(r) * slow;
  let x = 0.5 * W;
  let y = 0.4 * H;
  let sx = null;
  let sy = null;
  let left = 0;
  let keyboard = 0;
  let last = 'ok';
  const detector = new Detector();
  let suspicious = 0;
  let warnings = 0;
  let first = null;

  for (let f = 0; f < FPS * 60 * MINUTES; f++) {
    if (keyboard > 0) keyboard -= 1;
    else if (r() < 1 / (25 * FPS)) {
      keyboard = Math.round((0.5 + 3.5 * r()) * FPS);
      left = keyboard;
      x = (0.3 + 0.4 * r()) * W;
      y = 1.05 * H;
    }
    if (left <= 0) {
      // Next place to look, anywhere on the page inside a 5% margin.
      x = (0.05 + 0.9 * r()) * W;
      y = (0.05 + 0.9 * r()) * H;
      left = Math.round((0.3 + 2.7 * r()) * FPS);
    }
    left -= 1;
    dx = keep * dx + kick * normal(r);
    dy = keep * dy + kick * normal(r);
    const gx = Math.max(0, Math.min(W, x + dx + fast * normal(r)));
    const gy = Math.max(0, Math.min(H, y + dy + fast * normal(r)));
    sx = sx == null ? gx : sx + SMOOTH_ALPHA * (gx - sx);
    sy = sy == null ? gy : sy + SMOOTH_ALPHA * (gy - sy);
    const now = Math.round((f * 1000) / FPS);
    const res = detector.update({
      gaze: { x: sx, y: sy },
      faceVisible: true,
      hands: { inLap: keyboard > 0, count: 2 }, // hands read as low while typing
      headPose: { pitch: 0.02 + (keyboard > 0 ? 0.12 : 0) + 0.01 * normal(r), yaw: 0.01 * normal(r), roll: 0 },
      facesCount: 1,
      now: now
    });
    const top = res.flags && res.flags[0] ? res.flags[0].id + ':' + res.flags[0].severity : res.status;
    if (top !== last) {
      if (res.status !== 'ok') detector.logEvent(res.status, res.messages, res.flags, now);
      if (res.status === 'warning') warnings += 1;
      if (res.status === 'suspicious') {
        suspicious += 1;
        if (first == null) first = f / FPS;
      }
      last = top;
    }
  }
  return { suspicious, warnings, first, score: detector.getReport().integrityScore };
}

function median(v) {
  const s = v.slice().sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

function run(Detector, avgErrorPx, students) {
  const out = [];
  for (let i = 0; i < (students || STUDENTS); i++) out.push(runStudent(Detector, avgErrorPx, 1000 + i));
  return {
    avgErrorPx,
    students: out.length,
    flaggedPct: (100 * out.filter((o) => o.suspicious > 0).length) / out.length,
    medianSuspicious: median(out.map((o) => o.suspicious)),
    medianWarnings: median(out.map((o) => o.warnings)),
    medianScore: median(out.map((o) => o.score))
  };
}

module.exports = { load, run };

if (require.main === module) {
  const file = process.argv[2] || path.join(__dirname, '..', 'website', 'js', 'cheating-detector.js');
  const Detector = load(file);
  console.log('Honest student, ' + MINUTES + ' minutes, ' + STUDENTS + ' simulated students per row');
  [60, 120, 180].forEach((e) => {
    const r = run(Detector, e);
    console.log(
      'tracker error ' + e + ' px: flagged "suspicious" ' + r.flaggedPct.toFixed(1) +
      '% of students, median ' + r.medianSuspicious + ' of those and ' + r.medianWarnings + ' warnings each, median score ' + r.medianScore
    );
  });
}

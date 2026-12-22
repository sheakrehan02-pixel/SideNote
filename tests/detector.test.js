// Run: node --test tests/detector.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { load, run } = require('../scripts/simulate_false_alarms.js');

const Detector = load(path.join(__dirname, '..', 'website', 'js', 'cheating-detector.js'));
const PAGE = { gaze: { x: 720, y: 400 }, faceVisible: true, hands: { inLap: false, count: 2 }, headPose: { pitch: 0.05, yaw: 0, roll: 0 }, facesCount: 1 };
const LOW = { gaze: { x: 720, y: 870 } };
const DOWN = { gaze: { x: 720, y: 890 }, headPose: { pitch: 0.17, yaw: 0, roll: 0 } };
const LAP = Object.assign({ hands: { inLap: true, count: 1 } }, DOWN);
const SIDE = { gaze: { x: 1440, y: 400 }, headPose: { pitch: 0.05, yaw: 0.15, roll: 0 } };

/** play([[seconds, change], ...]) → { detector, statuses, ids } */
function play(parts, fps = 30) {
  const detector = new Detector();
  const statuses = new Set();
  const ids = new Set();
  let now = 0;
  let last = 'ok';
  let result;
  for (const [seconds, change] of parts) {
    for (let i = 0; i < seconds * fps; i++) {
      now += 1000 / fps;
      result = detector.update(Object.assign({}, PAGE, change, { now }));
      statuses.add(result.status);
      result.flags.forEach((f) => ids.add(f.id + ':' + f.severity));
      const key = result.flags[0] ? result.flags[0].id + result.flags[0].severity : 'ok';
      if (key !== last) detector.logEvent(result.status, result.messages, result.flags, now);
      last = key;
    }
  }
  return { detector, statuses, ids, result };
}

test('reading the bottom of the page is never a warning', () => {
  const r = play([[5, {}], [60, LOW], [5, {}]]);
  assert.deepEqual([...r.statuses], ['ok']);
  assert.equal(r.detector.getReport().integrityScore, 100);
});

test('a four-second look at the keyboard is never a warning', () => {
  assert.deepEqual([...play([[5, {}], [4, LAP], [5, {}]]).statuses], ['ok']);
});

test('head and eyes down for twelve seconds becomes suspicious', () => {
  const r = play([[5, {}], [12, DOWN]]);
  assert.ok(r.ids.has('looking_down:warning') && r.ids.has('looking_down:suspicious'));
});

test('hands low while looking down is phone_risk, shown first', () => {
  const r = play([[5, {}], [12, LAP]]);
  assert.equal(r.result.flags[0].id, 'phone_risk');
  assert.equal(r.result.flags[0].severity, 'suspicious');
});

test('hands low while reading is only a note', () => {
  const r = play([[5, {}], [30, { hands: { inLap: true, count: 2 } }]]);
  assert.deepEqual([...r.statuses], ['ok']);
  assert.ok(r.ids.has('hands_in_lap:info'));
});

test('turning to the side counts, eyes alone at the edge do not', () => {
  assert.ok(play([[5, {}], [12, SIDE]]).statuses.has('suspicious'));
  assert.deepEqual([...play([[5, {}], [30, { gaze: { x: 1440, y: 400 } }]]).statuses], ['ok']);
});

test('without head pose, gaze alone never warns', () => {
  const r = play([[5, { headPose: null }], [30, Object.assign({}, DOWN, { headPose: null })]]);
  assert.deepEqual([...r.statuses], ['ok']);
});

test('a camera that always sees a tilted head is not a flag', () => {
  const tilted = { headPose: { pitch: 0.3, yaw: 0.2, roll: 0 } };
  assert.deepEqual([...play([[10, tilted], [30, Object.assign({}, tilted, LOW)]]).statuses], ['ok']);
});

test('result does not depend on the frame rate', () => {
  for (const fps of [10, 30, 60]) {
    assert.ok(!play([[5, {}], [4, DOWN], [3, {}]], fps).statuses.has('warning'), fps + ' fps, short');
    assert.ok(!play([[5, {}], [7, DOWN], [3, {}]], fps).statuses.has('suspicious'), fps + ' fps, medium');
    assert.ok(play([[5, {}], [12, DOWN]], fps).statuses.has('suspicious'), fps + ' fps, long');
  }
});

test('a missing face warns, and a second face warns', () => {
  assert.ok(play([[5, {}], [12, { faceVisible: false, gaze: null }]]).ids.has('face_not_visible:suspicious'));
  assert.ok(!play([[5, {}], [1, { faceVisible: false, gaze: null }], [5, {}]]).statuses.has('warning'));
  assert.ok(play([[5, {}], [10, { facesCount: 2 }]]).ids.has('multiple_faces:suspicious'));
});

test('one long look is one incident, and later ones are separate', () => {
  const r = play([[5, {}], [12, LAP], [30, {}], [12, DOWN], [2, {}]]);
  const report = r.detector.getReport();
  assert.equal(report.suspiciousCount, 2);
  assert.equal(report.integrityScore, 100 - 12 - 8);
});

test('simulated honest students are rarely called suspicious', () => {
  const r = run(Detector, 180, 40);
  assert.ok(r.flaggedPct <= 5, 'flagged ' + r.flaggedPct + '%');
});

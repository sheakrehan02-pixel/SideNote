/**
 * Smoke: phones/tablets flag as electronic_device; paper/pencils never do.
 *
 * Usage: node scripts/smoke_objects.js
 * Exit 0 = pass, 1 = fail
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const detectorPath = path.join(__dirname, '..', 'website', 'js', 'cheating-detector.js');
const code = fs.readFileSync(detectorPath, 'utf8');
const sandbox = { innerWidth: 1440, innerHeight: 900, console };
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

const CheatingDetector = sandbox.SideNoteCheatingDetector;
const failures = [];

function assert(cond, msg) {
  if (!cond) failures.push(msg);
}

function gazeCenter() {
  return { x: 720, y: 400 };
}

function phoneObjects() {
  return {
    hasElectronic: true,
    hasPhone: true,
    hasTablet: false,
    hasStationery: false,
    primaryElectronic: 'phone',
    primaryStationery: null,
    inHand: true
  };
}

function tabletObjects() {
  return {
    hasElectronic: true,
    hasPhone: false,
    hasTablet: true,
    hasStationery: false,
    primaryElectronic: 'tablet',
    primaryStationery: null,
    inHand: false
  };
}

function paperObjects() {
  return {
    hasElectronic: false,
    hasPhone: false,
    hasTablet: false,
    hasStationery: true,
    primaryElectronic: null,
    primaryStationery: 'paper',
    inHand: false
  };
}

function pencilObjects() {
  return {
    hasElectronic: false,
    hasPhone: false,
    hasTablet: false,
    hasStationery: true,
    primaryElectronic: null,
    primaryStationery: 'pencil',
    inHand: false
  };
}

function maxFlag(d, objects, frames) {
  let best = null;
  const RANK = { info: 1, warning: 2, suspicious: 3 };
  for (let i = 0; i < frames; i++) {
    const r = d.update({
      gaze: gazeCenter(),
      faceVisible: true,
      hands: { inLap: false, count: 0 },
      objects: objects
    });
    (r.flags || []).forEach(function (f) {
      if (!best || (RANK[f.severity] || 0) > (RANK[best.severity] || 0)) best = f;
    });
  }
  return best;
}

const phone = maxFlag(new CheatingDetector(), phoneObjects(), 22);
assert(phone && phone.id === 'electronic_device', 'phone should flag electronic_device, got ' + (phone && phone.id));
assert(phone && phone.severity === 'suspicious', 'sustained phone should be suspicious, got ' + (phone && phone.severity));

const tablet = maxFlag(new CheatingDetector(), tabletObjects(), 22);
assert(tablet && tablet.id === 'electronic_device', 'tablet/iPad should flag electronic_device');

const paper = maxFlag(new CheatingDetector(), paperObjects(), 22);
assert(!paper || paper.id !== 'electronic_device', 'paper must not be electronic_device');
assert(!paper || paper.severity === 'info' || paper.id === 'allowed_item', 'paper should stay info/allowed_item');

const pencil = maxFlag(new CheatingDetector(), pencilObjects(), 22);
assert(!pencil || pencil.id !== 'electronic_device', 'pencil must not be electronic_device');

const both = maxFlag(new CheatingDetector(), {
  hasElectronic: true,
  hasPhone: true,
  hasTablet: false,
  hasStationery: true,
  primaryElectronic: 'phone',
  primaryStationery: 'paper',
  inHand: true
}, 22);
assert(both && both.id === 'electronic_device', 'phone + paper in frame should still flag the phone');

if (failures.length) {
  console.error('FAIL');
  failures.forEach(function (f) { console.error(' - ' + f); });
  process.exit(1);
}

console.log('PASS smoke_objects: phones/tablets flagged; paper/pencils not treated as devices');
process.exit(0);

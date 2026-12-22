/**
 * Side Note: turns webcam signals into moments worth a human look.
 *
 * update({ gaze, faceVisible, hands?, headPose?, facesCount?, now? })
 *   → { status, messages, color, flags: [{ id, severity, confidence, startedAt, message }] }
 *
 * Three rules keep honest students from being flagged:
 *
 * 1. Time, not frames. A flag needs seconds of behavior, so a fast laptop is
 *    not stricter than a slow one.
 * 2. Gaze alone is never enough. Webcam gaze can be off by 180 px and still
 *    pass calibration, which is wider than the zones at the edge of the page.
 *    "Looking down" and "looking away" count only when the head turns too,
 *    measured against that student's own resting position.
 * 3. One incident is one entry. Flickering in and out does not add up.
 *
 * The head-turn limits below are starting values. They have not been checked
 * on recorded sessions yet.
 */
(function (global) {
  'use strict';

  // Zones, as fractions of the window. The exit line is further in, so noise
  // at the edge does not switch a zone on and off.
  var LAP_ENTER_Y = 0.82;
  var LAP_EXIT_Y = 0.74;
  var OFF_ENTER_X = 0.03;
  var OFF_EXIT_X = 0.06;

  // Head turn away from the student's own resting pose (units: face-engine.js).
  var PITCH_DOWN = 0.06;
  var YAW_AWAY = 0.08;

  // Seconds of behavior needed before anything is said.
  // Looking down gets the longest limit, because people look at the keyboard.
  var DOWN_WARN_MS = 5500;
  var DOWN_SUSPICIOUS_MS = 10000;
  var WARN_MS = 3000;
  var SUSPICIOUS_MS = 8000;
  var FACE_WARN_MS = 3000;
  var FACE_SUSPICIOUS_MS = 8000;
  var INFO_MS = 2000;
  var HELD_SHARE = 0.8; // share of the window the behavior must fill

  var MAX_GAP_MS = 500; // one sample never stands for more than this
  var KEEP_MS = 11000;
  var MERGE_MS = 10000; // same signal again within this long = same incident

  var BASELINE_MIN = 20;
  var BASELINE_MAX = 300;
  var BASELINE_EVERY = 15;

  var STATUS_COLORS = { ok: '#7a9e6a', warning: '#c4956a', suspicious: '#c46a6a' };
  var SEVERITY_RANK = { ok: 0, info: 1, warning: 2, suspicious: 3 };

  /** Which signal is shown first when two have the same severity. */
  var FLAG_PRIORITY = {
    phone_risk: 100,
    multiple_faces: 60,
    looking_down: 50,
    gaze_off_screen: 50,
    face_not_visible: 40,
    hands_in_lap: 30
  };

  /** Points taken off per incident. backend/detector.py uses the same numbers. */
  var PENALTY = { warning: 2, suspicious: 8, phone_risk: 12 };

  var FLAG_COPY = {
    looking_down: {
      info: ['Eyes near the bottom of the page', 0.3],
      warning: ['Head tilted down for a moment', 0.5],
      suspicious: ['Head and eyes down for several seconds', 0.7]
    },
    gaze_off_screen: {
      info: ['Eyes near the edge of the page', 0.3],
      warning: ['Head turned to the side for a moment', 0.5],
      suspicious: ['Head and eyes to the side for several seconds', 0.7]
    },
    face_not_visible: {
      warning: ['Cannot see your face. Check the camera angle and lighting', 0.6],
      suspicious: ['Face out of view for several seconds. Check the camera', 0.75]
    },
    hands_in_lap: {
      info: ['Hands below the desk line', 0.3]
    },
    phone_risk: {
      warning: ['Head down with hands low', 0.6],
      suspicious: ['Head down with hands low for several seconds', 0.8]
    },
    multiple_faces: {
      warning: ['More than one face in view', 0.6],
      suspicious: ['More than one face in view for several seconds', 0.75]
    }
  };

  function median(values) {
    var s = values.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function isNumber(n) {
    return typeof n === 'number' && isFinite(n);
  }

  function CheatingDetector() {
    this.samples = []; // { t, reasons }
    this.events = [];
    this.inLapZone = false;
    this.inOffZone = false;
    this.starts = {}; // reason → time it began
    this.restPitch = [];
    this.restYaw = [];
    this.rest = null; // { pitch, yaw }, refreshed every BASELINE_EVERY samples
    this.restCount = 0;
  }

  /**
   * Learn how this student sits, only from moments when the eyes are in the
   * middle of the page. Without this, a low laptop camera looks like a head
   * that is always tilted.
   */
  CheatingDetector.prototype._learnRest = function (pose, x, y) {
    if (!pose || !isNumber(pose.pitch) || !isNumber(pose.yaw)) return;
    if (x < 0.2 || x > 0.8 || y < 0.15 || y > 0.65) return;
    this.restPitch.push(pose.pitch);
    this.restYaw.push(pose.yaw);
    if (this.restPitch.length > BASELINE_MAX) {
      this.restPitch.shift();
      this.restYaw.shift();
    }
    this.restCount += 1;
    if (this.restPitch.length >= BASELINE_MIN && (!this.rest || this.restCount % BASELINE_EVERY === 0)) {
      this.rest = { pitch: median(this.restPitch), yaw: median(this.restYaw) };
    }
  };

  /** Which way the head has turned. known is false until there is a baseline. */
  CheatingDetector.prototype._head = function (pose) {
    if (!pose || !isNumber(pose.pitch) || !isNumber(pose.yaw) || !this.rest) {
      return { known: false, down: false, away: false };
    }
    return {
      known: true,
      down: pose.pitch - this.rest.pitch > PITCH_DOWN,
      away: Math.abs(pose.yaw - this.rest.yaw) > YAW_AWAY
    };
  };

  CheatingDetector.prototype._readReasons = function (input) {
    var gaze = input.gaze;
    if (input.faceVisible === false || !gaze || !isNumber(gaze.x) || !isNumber(gaze.y)) {
      return ['face_not_visible'];
    }

    var reasons = [];
    var x = gaze.x / global.innerWidth;
    var y = gaze.y / global.innerHeight;

    if (!this.inLapZone && y > LAP_ENTER_Y) this.inLapZone = true;
    else if (this.inLapZone && y < LAP_EXIT_Y) this.inLapZone = false;

    if (!this.inOffZone && (x < OFF_ENTER_X || x > 1 - OFF_ENTER_X)) this.inOffZone = true;
    else if (this.inOffZone && x > OFF_EXIT_X && x < 1 - OFF_EXIT_X) this.inOffZone = false;

    var head = this._head(input.headPose);
    this._learnRest(input.headPose, x, y);

    if (this.inLapZone) reasons.push('eyes_low');
    if (this.inOffZone) reasons.push('eyes_side');
    if (this.inLapZone && head.down) reasons.push('looking_down');
    if (this.inOffZone && head.away) reasons.push('gaze_off_screen');
    if (input.hands && input.hands.inLap) {
      reasons.push('hands_in_lap');
      if (reasons.indexOf('looking_down') >= 0) reasons.push('phone_risk');
    }
    if (isNumber(input.facesCount) && input.facesCount > 1) reasons.push('multiple_faces');
    return reasons;
  };

  /** True when the reason filled most of the last windowMs. */
  CheatingDetector.prototype._held = function (reason, windowMs, now) {
    var from = now - windowMs;
    var filled = 0;
    for (var i = this.samples.length - 1; i > 0; i--) {
      var end = this.samples[i].t;
      if (end <= from) break;
      if (this.samples[i].reasons.indexOf(reason) < 0) continue;
      var begin = Math.max(this.samples[i - 1].t, end - MAX_GAP_MS, from);
      filled += end - begin;
    }
    return filled >= windowMs * HELD_SHARE;
  };

  CheatingDetector.prototype.update = function (input) {
    input = input || {};
    var now = isNumber(input.now) ? input.now : Date.now();
    var reasons = this._readReasons(input);
    var self = this;

    Object.keys(this.starts).forEach(function (id) {
      if (reasons.indexOf(id) < 0) delete self.starts[id];
    });
    reasons.forEach(function (id) {
      if (self.starts[id] == null) self.starts[id] = now;
    });

    this.samples.push({ t: now, reasons: reasons });
    while (this.samples.length && this.samples[0].t < now - KEEP_MS) this.samples.shift();

    return this._evaluate(reasons, input, now);
  };

  CheatingDetector.prototype._flag = function (id, severity, now, startReason, meta) {
    var copy = FLAG_COPY[id][severity];
    var began = this.starts[startReason || id];
    var flag = {
      id: id,
      severity: severity,
      confidence: copy[1],
      startedAt: new Date(began == null ? now : began).toISOString(),
      message: copy[0]
    };
    if (meta) flag.meta = meta;
    return flag;
  };

  CheatingDetector.prototype._evaluate = function (reasons, input, now) {
    var self = this;
    var flags = [];

    function active(id) { return reasons.indexOf(id) >= 0; }

    function climb(id, warnMs, suspiciousMs, meta) {
      if (!active(id)) return false;
      if (self._held(id, suspiciousMs, now)) flags.push(self._flag(id, 'suspicious', now, null, meta));
      else if (self._held(id, warnMs, now)) flags.push(self._flag(id, 'warning', now, null, meta));
      else return false;
      return true;
    }

    var handCount = input.hands && input.hands.count ? input.hands.count : 1;

    climb('phone_risk', DOWN_WARN_MS, DOWN_SUSPICIOUS_MS, {
      contributing_flags: ['looking_down', 'hands_in_lap'],
      hand_count: handCount
    });
    climb('multiple_faces', WARN_MS, SUSPICIOUS_MS, { faces: input.facesCount });
    climb('face_not_visible', FACE_WARN_MS, FACE_SUSPICIOUS_MS);

    if (!climb('looking_down', DOWN_WARN_MS, DOWN_SUSPICIOUS_MS) && active('eyes_low') && this._held('eyes_low', INFO_MS, now)) {
      flags.push(this._flag('looking_down', 'info', now, 'eyes_low'));
    }
    if (!climb('gaze_off_screen', WARN_MS, SUSPICIOUS_MS) && active('eyes_side') && this._held('eyes_side', INFO_MS, now)) {
      flags.push(this._flag('gaze_off_screen', 'info', now, 'eyes_side'));
    }
    if (active('hands_in_lap') && this._held('hands_in_lap', INFO_MS, now)) {
      flags.push(this._flag('hands_in_lap', 'info', now, null, { hand_count: handCount }));
    }

    flags.sort(function (a, b) {
      return (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]) ||
        (FLAG_PRIORITY[b.id] - FLAG_PRIORITY[a.id]);
    });

    var status = flags.length && flags[0].severity !== 'info' ? flags[0].severity : 'ok';
    return {
      status: status,
      messages: flags
        .filter(function (f) { return f.severity !== 'info'; })
        .map(function (f) { return f.message; }),
      color: STATUS_COLORS[status],
      flags: flags
    };
  };

  /**
   * Record an incident. The same signal coming back within 10 seconds extends
   * the last entry, and a stronger one upgrades it, so one glance is one entry.
   */
  CheatingDetector.prototype.logEvent = function (status, messages, flags, now) {
    if (status === 'ok') return;
    now = isNumber(now) ? now : Date.now();
    var list = (flags || []).filter(function (f) { return f.severity !== 'info'; });
    var ids = list.map(function (f) { return f.id; });
    var entry = {
      time: new Date(now).toISOString(),
      lastSeen: new Date(now).toISOString(),
      status: status,
      messages: (messages || []).slice(),
      flags: list.map(function (f) { return Object.assign({}, f); })
    };

    var prev = this.events[this.events.length - 1];
    var related = prev && now - Date.parse(prev.lastSeen) <= MERGE_MS &&
      (ids.length ? prev.flags.some(function (f) { return ids.indexOf(f.id) >= 0; }) : prev.status === status);
    if (!related) {
      this.events.push(entry);
      return;
    }
    prev.lastSeen = entry.lastSeen;
    var phoneNow = ids.indexOf('phone_risk') >= 0;
    var phoneBefore = prev.flags.some(function (f) { return f.id === 'phone_risk'; });
    var rankNow = SEVERITY_RANK[status];
    var rankBefore = SEVERITY_RANK[prev.status];
    if (rankNow > rankBefore || (rankNow === rankBefore && phoneNow && !phoneBefore)) {
      prev.status = status;
      prev.messages = entry.messages;
      prev.flags = entry.flags;
    }
  };

  CheatingDetector.prototype.getReport = function () {
    var score = 100;
    var suspicious = 0;
    var warnings = 0;
    this.events.forEach(function (e) {
      if (e.status === 'suspicious') {
        suspicious += 1;
        var phone = e.flags.some(function (f) { return f.id === 'phone_risk' && f.severity === 'suspicious'; });
        score -= phone ? PENALTY.phone_risk : PENALTY.suspicious;
      } else if (e.status === 'warning') {
        warnings += 1;
        score -= PENALTY.warning;
      }
    });
    return {
      integrityScore: Math.max(0, score),
      suspiciousCount: suspicious,
      warningCount: warnings,
      events: this.events.slice()
    };
  };

  global.SideNoteCheatingDetector = CheatingDetector;
})(window);

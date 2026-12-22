/**
 * Side Note — Browser proctoring rules (normalized screen zones).
 *
 * update({ gaze, faceVisible, hands?, headPose?, facesCount?, objects? })
 *   → { status, messages, color, flags: [{ id, severity, confidence, startedAt, message }] }
 *
 * Uses gaze (x, y) as fraction of viewport — NOT elementFromPoint, which
 * breaks when gaze coordinates are noisy. Zones have hysteresis so brief
 * noise doesn't flip warnings on/off.
 *
 * Co-occurrence: looking_down + hands_in_lap → phone_risk (higher priority).
 *
 * FROZEN (week2_tune, 2026-08-03): do not tweak zone/dwell/phone constants
 * without a new labeled eval — see docs/THRESHOLD_NOTES.md.
 */
(function (global) {
  'use strict';

  // --- FROZEN week2_tune — see docs/THRESHOLD_NOTES.md ---
  // Gaze zones (viewport-normalized). Lap enter above typical exam UI (~0.85).
  var LAP_ENTER_Y = 0.88;
  var LAP_EXIT_Y = 0.80;
  var OFF_ENTER_X = 0.025;
  var OFF_EXIT_X = 0.08;

  // Dwell windows (frames at demo update rate).
  var WARNING_FRAMES = 12;
  var SUSPICIOUS_FRAMES = 22;
  /** Gaze-only looking_down → suspicious (no hands). Longer than co-occurrence phone_risk. */
  var DOWN_ALONE_SUSPICIOUS_FRAMES = 26;
  /** phone_risk (looking_down + hands) escalates a bit sooner — high-value signal. */
  var PHONE_WARNING_FRAMES = 12;
  var PHONE_SUSPICIOUS_FRAMES = 18;
  var HISTORY_LEN = 44;
  var CLEAN_FRAMES_TO_RESET = 6;
  // --- end freeze ---
  /** Extra-device dwell — separate from frozen gaze/phone_risk windows. */
  var OBJECT_WARNING_FRAMES = 10;
  var OBJECT_SUSPICIOUS_FRAMES = 16;
  var ALLOWED_ITEM_INFO_FRAMES = 8;

  var STATUS_COLORS = {
    ok: '#7a9e6a',
    warning: '#c4956a',
    suspicious: '#c46a6a'
  };

  var SEVERITY_RANK = { ok: 0, info: 1, warning: 2, suspicious: 3 };

  /** Higher = preferred “current signal” when severities tie (taxonomy order). */
  var FLAG_PRIORITY = {
    phone_risk: 100,
    electronic_device: 95,
    looking_down: 50,
    gaze_off_screen: 50,
    multiple_faces: 45,
    face_not_visible: 40,
    hands_in_lap: 30,
    allowed_item: 8
  };

  /** Taxonomy-aligned copy + base confidence by flag id / severity. */
  var FLAG_COPY = {
    looking_down: {
      warning: {
        message: 'Glanced toward the bottom of the screen',
        baseConfidence: 0.55
      },
      suspicious: {
        message: 'Looking down for a while — phone or notes on your desk?',
        baseConfidence: 0.8
      }
    },
    gaze_off_screen: {
      warning: {
        message: 'Glanced toward the edge of the screen',
        baseConfidence: 0.5
      },
      suspicious: {
        message: 'Gaze off to the side for a while — second screen or device?',
        baseConfidence: 0.78
      }
    },
    face_not_visible: {
      warning: {
        message: 'Cannot see your face — check camera angle and lighting',
        baseConfidence: 0.7
      },
      suspicious: {
        message: 'Face has been missing for a while — check camera',
        baseConfidence: 0.85
      }
    },
    hands_in_lap: {
      info: {
        message: 'Hands briefly left the keyboard area',
        baseConfidence: 0.4
      },
      warning: {
        message: 'Hands appear below the desk line',
        baseConfidence: 0.6
      }
    },
    phone_risk: {
      warning: {
        message: 'Looking down with hands low — keep eyes on the exam',
        baseConfidence: 0.75
      },
      suspicious: {
        message: 'Sustained look down with hands in lap — possible phone or notes',
        baseConfidence: 0.92
      }
    },
    // Mendeley dataset: no_of_face>=2 → cheat_rate 1.0 (P=1.0 on this corpus)
    multiple_faces: {
      warning: {
        message: 'More than one person appears on camera',
        baseConfidence: 0.8
      },
      suspicious: {
        message: 'Multiple people visible for a while — check who is in frame',
        baseConfidence: 0.92
      }
    },
    electronic_device: {
      warning: {
        message: 'A phone, tablet, or extra screen is visible on camera',
        baseConfidence: 0.74
      },
      suspicious: {
        message: 'Phone, iPad, or second screen stays in view — extra device for review',
        baseConfidence: 0.9
      }
    },
    allowed_item: {
      info: {
        message: 'Paper, pencil, or notes visible — treated as exam materials, not a device',
        baseConfidence: 0.55
      }
    }
  };

  function emptyResult() {
    return { status: 'ok', messages: [], color: STATUS_COLORS.ok, flags: [] };
  }

  function clamp01(n) {
    return Math.max(0, Math.min(1, n));
  }

  function handsInLap(hands) {
    return !!(hands && hands.inLap);
  }

  function handCount(hands) {
    if (!hands) return 0;
    if (typeof hands.count === 'number' && hands.count > 0) return hands.count;
    return hands.inLap ? 1 : 0;
  }

  function CheatingDetector() {
    this.history = [];
    this.events = [];
    this.cleanStreak = 0;
    this.inLapZone = false;
    this.inOffZone = false;
    this.lastSignals = null;
    /** @type {Object.<string, string>} flag id → ISO startedAt while reason is active */
    this.flagStarts = {};
    /** When true, update() does not accumulate history or emit scored flags. */
    this.paused = false;
  }

  CheatingDetector.prototype.pause = function () {
    this.paused = true;
    this.history = [];
    this.flagStarts = {};
    this.cleanStreak = 0;
    this.inLapZone = false;
    this.inOffZone = false;
  };

  CheatingDetector.prototype.resume = function () {
    this.paused = false;
    this.history = [];
    this.flagStarts = {};
    this.cleanStreak = 0;
    this.inLapZone = false;
    this.inOffZone = false;
  };

  CheatingDetector.prototype.isPaused = function () {
    return !!this.paused;
  };

  CheatingDetector.prototype._pushHistory = function (reasons) {
    this.history.push(reasons.slice());
    if (this.history.length > HISTORY_LEN) this.history.shift();
  };

  CheatingDetector.prototype._countReason = function (reason, windowSize) {
    var slice = this.history.slice(-windowSize);
    return slice.filter(function (r) { return r.indexOf(reason) >= 0; }).length;
  };

  CheatingDetector.prototype._zoneReasons = function (x, y) {
    var reasons = [];

    if (!this.inLapZone && y > LAP_ENTER_Y) this.inLapZone = true;
    else if (this.inLapZone && y < LAP_EXIT_Y) this.inLapZone = false;
    if (this.inLapZone) reasons.push('looking_down');

    if (!this.inOffZone && (x < OFF_ENTER_X || x > 1 - OFF_ENTER_X)) this.inOffZone = true;
    else if (this.inOffZone && x > OFF_EXIT_X && x < 1 - OFF_EXIT_X) this.inOffZone = false;
    if (this.inOffZone) reasons.push('gaze_off_screen');

    return reasons;
  };

  /**
   * Head-pose gates (Face Mesh) — Mendeley-backed categorical buckets.
   * In that corpus, non-forward head_pose and |yaw|>0.05 were perfect-precision
   * cheat cues; raw pitch alone was weak — so we bucket then gate.
   * When headPose is missing (scripted eval / Mesh down), reasons pass through.
   */
  var HEAD_PITCH_DENY_DOWN = -0.04;
  var HEAD_PITCH_CONFIRM_DOWN = 0.04; // bucket "down"
  var HEAD_YAW_SIDE = 0.05;           // Mendeley: |yaw|>0.05 → P=1.0
  var HEAD_YAW_DENY_OFF = 0.05;

  function poseBucket(headPose) {
    if (!headPose || typeof headPose.pitch !== 'number') return null;
    var pitch = headPose.pitch;
    var yaw = typeof headPose.yaw === 'number' ? headPose.yaw : 0;
    if (Math.abs(yaw) >= HEAD_YAW_SIDE && Math.abs(yaw) >= Math.abs(pitch)) {
      return yaw > 0 ? 'right' : 'left';
    }
    if (pitch >= HEAD_PITCH_CONFIRM_DOWN) return 'down';
    if (pitch <= HEAD_PITCH_DENY_DOWN) return 'up';
    return 'forward';
  }

  CheatingDetector.prototype._applyHeadPoseGate = function (reasons, headPose) {
    var bucket = poseBucket(headPose);
    if (!bucket) return reasons;

    var out = reasons.slice();
    var yNorm = null;
    if (this.lastSignals && this.lastSignals.gaze && typeof this.lastSignals.gaze.y === 'number') {
      yNorm = this.lastSignals.gaze.y / (global.innerHeight || 1);
    }
    var xNorm = null;
    if (this.lastSignals && this.lastSignals.gaze && typeof this.lastSignals.gaze.x === 'number') {
      xNorm = this.lastSignals.gaze.x / (global.innerWidth || 1);
    }

    // Forward head → drop lap/edge flicker from noisy gaze
    if (bucket === 'forward' || bucket === 'up') {
      if (bucket === 'up' && out.indexOf('looking_down') >= 0) {
        out = out.filter(function (r) { return r !== 'looking_down'; });
      }
      if (bucket === 'forward' && out.indexOf('gaze_off_screen') >= 0) {
        out = out.filter(function (r) { return r !== 'gaze_off_screen'; });
      }
    }

    // Down bucket + gaze in lower third → support looking_down (no zone constant change)
    if (bucket === 'down' && out.indexOf('looking_down') < 0 && yNorm != null && yNorm > 0.72) {
      out.push('looking_down');
    }

    // Side bucket + gaze toward that half → support off-screen
    if ((bucket === 'left' || bucket === 'right') && out.indexOf('gaze_off_screen') < 0) {
      if (xNorm != null && (xNorm < 0.22 || xNorm > 0.78)) {
        out.push('gaze_off_screen');
      }
    }

    return out;
  };

  CheatingDetector.prototype._appendFaceCountReasons = function (reasons, facesCount) {
    if (typeof facesCount === 'number' && facesCount >= 2) {
      reasons.push('multiple_faces');
    }
    return reasons;
  };

  /**
   * Append hand + co-occurrence reasons.
   * phone_risk requires BOTH looking_down (lap gaze zone) AND hands_in_lap.
   */
  CheatingDetector.prototype._appendHandReasons = function (reasons, hands) {
    if (!handsInLap(hands)) return reasons;

    reasons.push('hands_in_lap');
    // Co-occurrence only — never emit phone_risk from hands alone
    if (reasons.indexOf('looking_down') >= 0) {
      reasons.push('phone_risk');
    }
    return reasons;
  };

  function objectKindLabel(objects) {
    if (!objects) return 'device';
    if (objects.primaryElectronic === 'phone') return 'phone';
    if (objects.primaryElectronic === 'tablet') return 'tablet / iPad';
    if (objects.primaryElectronic === 'laptop') return 'laptop';
    if (objects.primaryElectronic === 'monitor') return 'extra screen';
    return 'device';
  }

  function stationeryLabel(objects) {
    if (!objects) return 'notes';
    if (objects.primaryStationery === 'pencil') return 'pencil / pen';
    if (objects.primaryStationery === 'paper') return 'paper / notes';
    if (objects.primaryStationery === 'book') return 'book / notes';
    return 'exam materials';
  }

  /**
   * Object detector reasons.
   * electronic_device = phone / tablet / laptop / extra screen.
   * allowed_item = paper, pencil, book — info only, never a cheat device.
   */
  CheatingDetector.prototype._appendObjectReasons = function (reasons, objects) {
    if (!objects) return reasons;
    if (objects.hasElectronic) {
      reasons.push('electronic_device');
    } else if (objects.hasStationery) {
      reasons.push('allowed_item');
    }
    return reasons;
  };

  /**
   * Normalize update() input.
   *
   * Preferred:
   *   update({ gaze, faceVisible, hands?, headPose?, facesCount?, objects? })
   *
   * Legacy (still accepted):
   *   update(gaze, faceVisible)
   *
   * hands:     { inLap: boolean, count?: number } | null
   * headPose:  { pitch?: number, yaw?: number, roll?: number } | null
   * facesCount: number | null
   * objects:   { hasElectronic, hasStationery, primaryElectronic, primaryStationery, inHand, ... } | null
   */
  CheatingDetector.prototype._normalizeSignals = function (input, faceVisibleLegacy) {
    if (input && typeof input === 'object' && !Array.isArray(input) &&
        ('gaze' in input || 'faceVisible' in input || 'hands' in input ||
         'headPose' in input || 'facesCount' in input || 'objects' in input)) {
      return {
        gaze: input.gaze != null ? input.gaze : null,
        faceVisible: input.faceVisible !== false,
        hands: input.hands != null ? input.hands : null,
        headPose: input.headPose != null ? input.headPose : null,
        facesCount: typeof input.facesCount === 'number' ? input.facesCount : null,
        objects: input.objects != null ? input.objects : null
      };
    }

    return {
      gaze: input != null ? input : null,
      faceVisible: faceVisibleLegacy !== false,
      hands: null,
      headPose: null,
      facesCount: null,
      objects: null
    };
  };

  CheatingDetector.prototype._syncFlagStarts = function (reasonIds) {
    var now = new Date().toISOString();
    var active = {};
    var i;
    for (i = 0; i < reasonIds.length; i++) active[reasonIds[i]] = true;

    Object.keys(this.flagStarts).forEach(function (id) {
      if (!active[id]) delete this.flagStarts[id];
    }, this);

    for (i = 0; i < reasonIds.length; i++) {
      if (!this.flagStarts[reasonIds[i]]) this.flagStarts[reasonIds[i]] = now;
    }
  };

  /**
   * Build a taxonomy flag object. One id upgrades severity (no parallel warn/sus ids).
   */
  CheatingDetector.prototype._makeFlag = function (id, severity, frameCount, threshold, meta) {
    var copy = FLAG_COPY[id] && FLAG_COPY[id][severity];
    if (!copy) return null;

    var dwell = threshold > 0 ? frameCount / threshold : 0;
    var confidence = clamp01(copy.baseConfidence + Math.min(0.15, dwell * 0.1));

    // Head-pose bucket agreement (Mendeley: non-forward pose → high precision)
    var bucket = poseBucket(this.lastSignals && this.lastSignals.headPose);
    if (bucket) {
      if (id === 'looking_down' || id === 'phone_risk') {
        if (bucket === 'down') confidence = clamp01(confidence + 0.1);
        else if (bucket === 'up' || bucket === 'forward') confidence = clamp01(confidence - 0.08);
      }
      if (id === 'gaze_off_screen') {
        if (bucket === 'left' || bucket === 'right') confidence = clamp01(confidence + 0.1);
        else if (bucket === 'forward') confidence = clamp01(confidence - 0.08);
      }
    }
    if (id === 'multiple_faces') {
      confidence = clamp01(confidence + 0.05);
    }
    if (id === 'electronic_device') {
      var objs = this.lastSignals && this.lastSignals.objects;
      if (objs && objs.inHand) confidence = clamp01(confidence + 0.08);
      if (objs && (objs.hasPhone || objs.hasTablet)) confidence = clamp01(confidence + 0.05);
    }

    var flag = {
      id: id,
      severity: severity,
      confidence: Math.round(confidence * 100) / 100,
      startedAt: this.flagStarts[id] || new Date().toISOString(),
      message: copy.message
    };
    if (meta) flag.meta = meta;
    return flag;
  };

  CheatingDetector.prototype.update = function (input, faceVisibleLegacy) {
    if (this.paused) {
      return emptyResult();
    }

    var signals = this._normalizeSignals(input, faceVisibleLegacy);
    this.lastSignals = signals;

    var reasons = [];
    var gaze = signals.gaze;
    var faceVisible = signals.faceVisible;

    if (!faceVisible || !gaze || typeof gaze.x !== 'number' || typeof gaze.y !== 'number') {
      reasons.push('face_not_visible');
      this._appendObjectReasons(reasons, signals.objects);
      this.cleanStreak = 0;
      this._syncFlagStarts(reasons);
      this._pushHistory(reasons);
      return this._evaluate(reasons, signals);
    }

    var x = gaze.x / global.innerWidth;
    var y = gaze.y / global.innerHeight;

    reasons = this._zoneReasons(x, y);
    // Store gaze on lastSignals early so head-pose nudge can read y
    this.lastSignals = signals;
    reasons = this._applyHeadPoseGate(reasons, signals.headPose);
    this._appendFaceCountReasons(reasons, signals.facesCount);
    this._appendHandReasons(reasons, signals.hands);
    this._appendObjectReasons(reasons, signals.objects);

    if (!reasons.length) {
      this.cleanStreak += 1;
      if (this.cleanStreak >= CLEAN_FRAMES_TO_RESET) {
        this.history = [];
        this.flagStarts = {};
      }
    } else {
      this.cleanStreak = 0;
    }

    this._syncFlagStarts(reasons);
    this._pushHistory(reasons);
    return this._evaluate(reasons, signals);
  };

  CheatingDetector.prototype._evaluate = function (reasons, signals) {
    if (!reasons.length) {
      return emptyResult();
    }

    signals = signals || this.lastSignals || {};
    var hands = signals.hands;

    var countDown = this._countReason('looking_down', DOWN_ALONE_SUSPICIOUS_FRAMES);
    var countOff = this._countReason('gaze_off_screen', SUSPICIOUS_FRAMES);
    var countFace = this._countReason('face_not_visible', WARNING_FRAMES);
    var warnDown = this._countReason('looking_down', WARNING_FRAMES);
    var warnOff = this._countReason('gaze_off_screen', WARNING_FRAMES);
    var countFaceLong = this._countReason('face_not_visible', SUSPICIOUS_FRAMES);
    var countHands = this._countReason('hands_in_lap', WARNING_FRAMES);
    var countPhone = this._countReason('phone_risk', PHONE_SUSPICIOUS_FRAMES);
    var warnPhone = this._countReason('phone_risk', PHONE_WARNING_FRAMES);
    var warnHandsBrief = this._countReason('hands_in_lap', 4);

    var flags = [];
    var flag;
    var phoneMeta = {
      contributing_flags: ['looking_down', 'hands_in_lap'],
      hand_count: handCount(hands),
      requires: 'looking_down+hands_in_lap'
    };

    // phone_risk first — requires co-occurrence; escalates sooner than gaze-only down
    if (countPhone >= PHONE_SUSPICIOUS_FRAMES) {
      flag = this._makeFlag('phone_risk', 'suspicious', countPhone, PHONE_SUSPICIOUS_FRAMES, phoneMeta);
      if (flag) flags.push(flag);
    } else if (warnPhone >= PHONE_WARNING_FRAMES && reasons.indexOf('phone_risk') >= 0) {
      flag = this._makeFlag('phone_risk', 'warning', warnPhone, PHONE_WARNING_FRAMES, phoneMeta);
      if (flag) flags.push(flag);
    }

    // looking_down — gaze alone needs longer dwell for suspicious; warning uses WARNING_FRAMES
    var bucket = poseBucket(signals.headPose);
    var headDeniesDown = bucket === 'up';
    if (countDown >= DOWN_ALONE_SUSPICIOUS_FRAMES && !headDeniesDown) {
      flag = this._makeFlag('looking_down', 'suspicious', countDown, DOWN_ALONE_SUSPICIOUS_FRAMES);
      if (flag) flags.push(flag);
    } else if (warnDown >= WARNING_FRAMES && reasons.indexOf('looking_down') >= 0) {
      flag = this._makeFlag('looking_down', 'warning', warnDown, WARNING_FRAMES);
      if (flag) flags.push(flag);
    }

    var headDeniesOff = bucket === 'forward';
    if (countOff >= SUSPICIOUS_FRAMES && !headDeniesOff) {
      flag = this._makeFlag('gaze_off_screen', 'suspicious', countOff, SUSPICIOUS_FRAMES);
      if (flag) flags.push(flag);
    } else if (warnOff >= WARNING_FRAMES && reasons.indexOf('gaze_off_screen') >= 0) {
      flag = this._makeFlag('gaze_off_screen', 'warning', warnOff, WARNING_FRAMES);
      if (flag) flags.push(flag);
    }

    if (reasons.indexOf('face_not_visible') >= 0) {
      if (countFaceLong >= SUSPICIOUS_FRAMES) {
        flag = this._makeFlag('face_not_visible', 'suspicious', countFaceLong, SUSPICIOUS_FRAMES);
        if (flag) flags.push(flag);
      } else if (countFace >= WARNING_FRAMES) {
        flag = this._makeFlag('face_not_visible', 'warning', countFace, WARNING_FRAMES);
        if (flag) flags.push(flag);
      }
    }

    // multiple_faces — Mendeley no_of_face>=2 was perfect precision
    var countMulti = this._countReason('multiple_faces', SUSPICIOUS_FRAMES);
    var warnMulti = this._countReason('multiple_faces', WARNING_FRAMES);
    if (countMulti >= SUSPICIOUS_FRAMES) {
      flag = this._makeFlag('multiple_faces', 'suspicious', countMulti, SUSPICIOUS_FRAMES, {
        faces_count: signals.facesCount
      });
      if (flag) flags.push(flag);
    } else if (warnMulti >= WARNING_FRAMES && reasons.indexOf('multiple_faces') >= 0) {
      flag = this._makeFlag('multiple_faces', 'warning', warnMulti, WARNING_FRAMES, {
        faces_count: signals.facesCount
      });
      if (flag) flags.push(flag);
    }

    // electronic_device — phone / tablet / extra screen (not paper or pencils)
    var objects = signals.objects;
    var countDevice = this._countReason('electronic_device', OBJECT_SUSPICIOUS_FRAMES);
    var warnDevice = this._countReason('electronic_device', OBJECT_WARNING_FRAMES);
    if (countDevice >= OBJECT_SUSPICIOUS_FRAMES) {
      flag = this._makeFlag('electronic_device', 'suspicious', countDevice, OBJECT_SUSPICIOUS_FRAMES, {
        kind: objects && objects.primaryElectronic,
        in_hand: !!(objects && objects.inHand),
        has_phone: !!(objects && objects.hasPhone),
        has_tablet: !!(objects && objects.hasTablet)
      });
      if (flag) {
        flag.message = 'A ' + objectKindLabel(objects) +
          (objects && objects.inHand ? ' in hand' : '') +
          ' stays in view — extra device for review';
        flags.push(flag);
      }
    } else if (warnDevice >= OBJECT_WARNING_FRAMES && reasons.indexOf('electronic_device') >= 0) {
      flag = this._makeFlag('electronic_device', 'warning', warnDevice, OBJECT_WARNING_FRAMES, {
        kind: objects && objects.primaryElectronic,
        in_hand: !!(objects && objects.inHand),
        has_phone: !!(objects && objects.hasPhone),
        has_tablet: !!(objects && objects.hasTablet)
      });
      if (flag) {
        flag.message = 'A ' + objectKindLabel(objects) +
          (objects && objects.inHand ? ' appears in your hand' : ' is visible on camera');
        flags.push(flag);
      }
    }

    var countAllowed = this._countReason('allowed_item', ALLOWED_ITEM_INFO_FRAMES);
    if (reasons.indexOf('allowed_item') >= 0 && countAllowed >= ALLOWED_ITEM_INFO_FRAMES) {
      flag = this._makeFlag('allowed_item', 'info', countAllowed, ALLOWED_ITEM_INFO_FRAMES, {
        kind: objects && objects.primaryStationery
      });
      if (flag) {
        flag.message = stationeryLabel(objects) +
          ' visible — treated as exam materials, not a phone or tablet';
        flags.push(flag);
      }
    }

    // hands alone — info briefly, warning when sustained; rarely the top signal
    if (reasons.indexOf('hands_in_lap') >= 0 && reasons.indexOf('phone_risk') < 0) {
      if (countHands >= WARNING_FRAMES) {
        flag = this._makeFlag('hands_in_lap', 'warning', countHands, WARNING_FRAMES, {
          hand_count: handCount(hands)
        });
        if (flag) flags.push(flag);
      } else if (warnHandsBrief >= 4) {
        flag = this._makeFlag('hands_in_lap', 'info', warnHandsBrief, 4, {
          hand_count: handCount(hands)
        });
        if (flag) flags.push(flag);
      }
    } else if (reasons.indexOf('hands_in_lap') >= 0 && countHands >= WARNING_FRAMES) {
      // Still record hands as contributing when phone_risk is active
      flag = this._makeFlag('hands_in_lap', 'warning', countHands, WARNING_FRAMES, {
        hand_count: handCount(hands)
      });
      if (flag) flags.push(flag);
    }

    if (!flags.length) {
      return emptyResult();
    }

    flags.sort(function (a, b) {
      var d = (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0);
      if (d !== 0) return d;
      d = (FLAG_PRIORITY[b.id] || 0) - (FLAG_PRIORITY[a.id] || 0);
      if (d !== 0) return d;
      return (b.confidence || 0) - (a.confidence || 0);
    });

    var top = flags[0];
    // Overall status follows top flag; info alone does not raise the badge
    var status = top.severity === 'info' ? 'ok' : top.severity;
    return {
      status: status,
      messages: flags
        .filter(function (f) { return f.severity !== 'info' || f.id === top.id; })
        .map(function (f) { return f.message; }),
      color: STATUS_COLORS[status] || STATUS_COLORS.ok,
      flags: flags
    };
  };

  /**
   * Log a non-ok status transition. Prefer passing flags from update().
   * Signature: logEvent(status, messages, flags?)
   */
  CheatingDetector.prototype.logEvent = function (status, messages, flags) {
    if (status === 'ok') return;
    var entry = {
      time: new Date().toISOString(),
      status: status,
      messages: (messages || []).slice(),
      flags: []
    };
    if (flags && flags.length) {
      entry.flags = flags.map(function (f) {
        var out = {
          id: f.id,
          severity: f.severity,
          confidence: f.confidence,
          startedAt: f.startedAt,
          message: f.message
        };
        if (f.meta) out.meta = f.meta;
        return out;
      });
    }
    this.events.push(entry);
  };

  CheatingDetector.prototype.getReport = function () {
    var score = 100;
    var suspicious = 0;
    var warnings = 0;

    this.events.forEach(function (e) {
      var phoneSus = (e.flags || []).some(function (f) {
        return f.id === 'phone_risk' && f.severity === 'suspicious';
      });
      if (phoneSus || e.status === 'suspicious') {
        suspicious += 1;
        score -= phoneSus ? 12 : 8;
      } else if (e.status === 'warning') {
        warnings += 1;
        score -= 2;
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

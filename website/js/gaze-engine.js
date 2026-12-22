/**
 * Side Note — WebGazer wrapper: calibration, smoothing, validation.
 */
(function (global) {
  'use strict';

  // Adaptive EMA: quieter when stable, snappier on real saccades
  var SMOOTH_ALPHA_STABLE = 0.14;
  var SMOOTH_ALPHA_SACCADE = 0.42;
  var SACCADE_PX = 90;
  /** Ignore one-frame teleport jumps unless confirmed by the next sample */
  var OUTLIER_JUMP_FRAC = 0.32;
  var CAL_BURST_SAMPLES = 6;
  var CAL_BURST_GAP_MS = 130;
  var CAL_SETTLE_MS = 450;
  var CAL_POINTS = [
    [0.08, 0.08], [0.5, 0.08], [0.92, 0.08],
    [0.08, 0.5], [0.5, 0.5], [0.92, 0.5],
    [0.08, 0.92], [0.5, 0.92], [0.92, 0.92]
  ];
  var RECENTER_POINTS = [
    [0.18, 0.5], [0.5, 0.5], [0.82, 0.5]
  ];
  // Seat-angle compensation: subtract the gaze jump explained by head/face
  // moving away from the pose captured at calibration (or last recenter).
  var K_YAW = 0.92;
  var K_PITCH = 1.05;
  var K_TX = 0.32;
  var K_TY = 0.28;
  var K_SCALE = 0.18;
  var DRIFT_WARN = 1.35;
  var DRIFT_HIGH = 2.55;

  var state = {
    active: false,
    calibrating: false,
    validating: false,
    smoothX: null,
    smoothY: null,
    latestGaze: null,
    listener: null,
    rafId: null,
    lastFaceTime: 0,
    lastDeliverMs: 0,
    trainingPoints: 0,
    pendingOutlier: null,
    poseBaseline: null,
    recentering: false
  };

  function hasWebGazer() {
    return typeof global.webgazer !== 'undefined';
  }

  function boundGaze(raw) {
    if (!raw || typeof raw.x !== 'number' || typeof raw.y !== 'number') return null;
    if (isNaN(raw.x) || isNaN(raw.y)) return null;
    if (global.webgazer && global.webgazer.util && typeof global.webgazer.util.bound === 'function') {
      return global.webgazer.util.bound({ x: raw.x, y: raw.y });
    }
    return {
      x: Math.max(0, Math.min(raw.x, global.innerWidth)),
      y: Math.max(0, Math.min(raw.y, global.innerHeight))
    };
  }

  function smoothGaze(raw) {
    var b = boundGaze(raw);
    if (!b) return null;

    if (state.smoothX == null) {
      state.smoothX = b.x;
      state.smoothY = b.y;
      state.pendingOutlier = null;
      return { x: state.smoothX, y: state.smoothY, raw: b };
    }

    var jump = Math.sqrt(
      Math.pow(b.x - state.smoothX, 2) + Math.pow(b.y - state.smoothY, 2)
    );
    var maxDim = Math.max(global.innerWidth || 1, global.innerHeight || 1);
    var outlierThresh = OUTLIER_JUMP_FRAC * maxDim;

    // One-frame teleport → hold last smooth until a second sample agrees
    if (jump > outlierThresh) {
      if (
        !state.pendingOutlier ||
        Math.sqrt(
          Math.pow(b.x - state.pendingOutlier.x, 2) +
          Math.pow(b.y - state.pendingOutlier.y, 2)
        ) > outlierThresh * 0.5
      ) {
        state.pendingOutlier = { x: b.x, y: b.y };
        return { x: state.smoothX, y: state.smoothY, raw: b, held: true };
      }
      // Confirmed jump (saccade) — accept and catch up quickly
      state.pendingOutlier = null;
    } else {
      state.pendingOutlier = null;
    }

    var alpha = jump >= SACCADE_PX ? SMOOTH_ALPHA_SACCADE : SMOOTH_ALPHA_STABLE;
    state.smoothX = state.smoothX + alpha * (b.x - state.smoothX);
    state.smoothY = state.smoothY + alpha * (b.y - state.smoothY);
    return { x: state.smoothX, y: state.smoothY, raw: b };
  }

  function resetSmoothing() {
    state.smoothX = null;
    state.smoothY = null;
    state.pendingOutlier = null;
  }

  function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
  }

  function capturePose() {
    if (typeof global.SideNoteFace === 'undefined' || !global.SideNoteFace.getFaceGeometry) {
      return null;
    }
    if (typeof global.SideNoteFace.isFaceVisible === 'function' &&
        !global.SideNoteFace.isFaceVisible(2200)) {
      return null;
    }
    var g = global.SideNoteFace.getFaceGeometry();
    if (!g || typeof g.cx !== 'number') return null;
    return {
      cx: g.cx,
      cy: g.cy,
      w: g.width,
      h: g.height,
      pitch: g.pitch || 0,
      yaw: g.yaw || 0,
      roll: g.roll || 0,
      irisX: g.hasIris ? g.irisOffsetX : null,
      irisY: g.hasIris ? g.irisOffsetY : null
    };
  }

  function lockPoseBaseline() {
    var pose = capturePose();
    if (pose) state.poseBaseline = pose;
    return state.poseBaseline;
  }

  function clearPoseBaseline() {
    state.poseBaseline = null;
  }

  function poseDriftParts(cur) {
    var base = state.poseBaseline;
    if (!base || !cur) return null;
    var faceW = Math.max(base.w, 0.05);
    var faceH = Math.max(base.h, 0.05);
    return {
      dyaw: cur.yaw - base.yaw,
      dpitch: cur.pitch - base.pitch,
      droll: cur.roll - base.roll,
      dtx: (cur.cx - base.cx) / faceW,
      dty: (cur.cy - base.cy) / faceH,
      dscale: (faceH / Math.max(cur.h, 0.02)) - 1,
      dirisX: (cur.irisX != null && base.irisX != null) ? (cur.irisX - base.irisX) : null,
      dirisY: (cur.irisY != null && base.irisY != null) ? (cur.irisY - base.irisY) : null
    };
  }

  function getPoseDrift() {
    var cur = capturePose();
    var parts = poseDriftParts(cur);
    if (!parts) {
      return { ready: false, score: 0, level: 'unknown' };
    }
    var irisMove = 0;
    if (parts.dirisX != null && parts.dirisY != null) {
      irisMove = Math.sqrt(parts.dirisX * parts.dirisX + parts.dirisY * parts.dirisY);
    }
    var score =
      Math.abs(parts.dyaw) / 0.07 +
      Math.abs(parts.dpitch) / 0.08 +
      Math.abs(parts.droll) / 0.16 +
      Math.sqrt(parts.dtx * parts.dtx + parts.dty * parts.dty) * 1.15 +
      Math.abs(parts.dscale) * 2.4;
    var level = 'ok';
    if (score >= DRIFT_HIGH) level = 'high';
    else if (score >= DRIFT_WARN) level = 'warn';
    return {
      ready: true,
      score: Math.round(score * 100) / 100,
      level: level,
      irisMove: Math.round(irisMove * 1000) / 1000,
      dyaw: parts.dyaw,
      dpitch: parts.dpitch,
      droll: parts.droll
    };
  }

  /**
   * WebGazer maps eye appearance → screen point at the calibration pose.
   * Rotating the chair / leaning moves the eyes in the camera, so the same
   * on-screen look produces a different crop and the mapping jumps.
   *
   * Subtract the component explained by head pose + face translation. If the
   * iris still sits near the calibration look (same gaze-in-head), apply the
   * full correction; if the eyes actually moved, ease off so real glances
   * still register.
   */
  function compensateGaze(raw) {
    var b = boundGaze(raw);
    if (!b || !state.poseBaseline) return b;

    var cur = capturePose();
    var parts = poseDriftParts(cur);
    if (!parts) return b;

    var irisStable = 1;
    if (parts.dirisX != null && parts.dirisY != null) {
      var irisMove = Math.sqrt(parts.dirisX * parts.dirisX + parts.dirisY * parts.dirisY);
      irisStable = 1 - clamp(irisMove / 0.22, 0, 1);
    }
    var strength = 0.38 + 0.62 * irisStable;

    var sw = global.innerWidth || 1;
    var sh = global.innerHeight || 1;
    var corrX = (parts.dyaw * K_YAW + parts.dtx * K_TX) * sw * strength;
    var corrY = (parts.dpitch * K_PITCH + parts.dty * K_TY) * sh * strength;
    var maxX = sw * 0.38;
    var maxY = sh * 0.38;
    corrX = clamp(corrX, -maxX, maxX);
    corrY = clamp(corrY, -maxY, maxY);

    var x = b.x - corrX;
    var y = b.y - corrY;

    if (Math.abs(parts.droll) > 0.025) {
      var cx = sw / 2;
      var cy = sh / 2;
      var ang = -parts.droll * strength;
      var cos = Math.cos(ang);
      var sin = Math.sin(ang);
      var rx = x - cx;
      var ry = y - cy;
      x = cx + rx * cos - ry * sin;
      y = cy + rx * sin + ry * cos;
    }

    if (Math.abs(parts.dscale) > 0.04) {
      var s = 1 - clamp(parts.dscale * K_SCALE * strength, -0.22, 0.22);
      var cx2 = sw / 2;
      var cy2 = sh / 2;
      x = cx2 + (x - cx2) * s;
      y = cy2 + (y - cy2) * s;
    }

    return boundGaze({ x: x, y: y }) || b;
  }

  function maybeCompensate(raw) {
    if (state.calibrating || state.recentering) return boundGaze(raw);
    return compensateGaze(raw);
  }

  function median(nums) {
    if (!nums || !nums.length) return null;
    var sorted = nums.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2) return sorted[mid];
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /** Trimmed mean — drop highest/lowest when n≥5 for stabler validation error */
  function robustAverage(nums) {
    if (!nums || !nums.length) return null;
    if (nums.length < 5) {
      return nums.reduce(function (a, n) { return a + n; }, 0) / nums.length;
    }
    var sorted = nums.slice().sort(function (a, b) { return a - b; });
    var trimmed = sorted.slice(1, sorted.length - 1);
    return trimmed.reduce(function (a, n) { return a + n; }, 0) / trimmed.length;
  }

  function markFaceSeen() {
    state.lastFaceTime = Date.now();
  }

  function isFaceVisible(maxAgeMs) {
    maxAgeMs = maxAgeMs == null ? 2200 : maxAgeMs;
    return state.lastFaceTime > 0 && (Date.now() - state.lastFaceTime) < maxAgeMs;
  }

  function deliverToListener(raw) {
    if (!state.active || state.calibrating || state.recentering || !state.listener) return;
    var b = maybeCompensate(raw);
    if (!b) return;

    state.latestGaze = b;
    markFaceSeen();

    var now = Date.now();
    if (now - state.lastDeliverMs < 16) return;
    state.lastDeliverMs = now;

    var s = smoothGaze(b);
    if (s) state.listener(s);
  }

  function readPrediction() {
    if (!hasWebGazer()) return Promise.resolve(null);

    var wg = global.webgazer;
    if (typeof wg.getCurrentPrediction !== 'function') {
      return Promise.resolve(state.latestGaze);
    }

    try {
      var result = wg.getCurrentPrediction();
      if (result && typeof result.then === 'function') {
        return result.then(function (p) {
          var b = maybeCompensate(p);
          if (b) {
            state.latestGaze = b;
            markFaceSeen();
          }
          return b || null;
        }).catch(function () {
          return null;
        });
      }
      var b = maybeCompensate(result);
      if (b) {
        state.latestGaze = b;
        markFaceSeen();
      }
      return Promise.resolve(b || null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function onGazeData(data) {
    if (!state.active) return;
    var b = boundGaze(data);
    if (b) {
      state.latestGaze = b;
      markFaceSeen();
    }
    if (!state.calibrating && !state.validating && !state.recentering) {
      deliverToListener(data);
    }
  }

  function styleWebGazerPreview() {
    var ids = ['webgazerVideoContainer', 'webgazerVideoFeed', 'webgazerCanvas'];
    ids.forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.style.setProperty('position', 'fixed', 'important');
      el.style.setProperty('bottom', '16px', 'important');
      el.style.setProperty('left', '16px', 'important');
      el.style.setProperty('top', 'auto', 'important');
      el.style.setProperty('right', 'auto', 'important');
      el.style.setProperty('width', '160px', 'important');
      el.style.setProperty('height', 'auto', 'important');
      el.style.setProperty('border-radius', '8px', 'important');
      el.style.setProperty('border', '2px solid rgba(196,120,74,0.4)', 'important');
      el.style.setProperty('z-index', '9990', 'important');
      el.style.setProperty('opacity', '0.85', 'important');
      el.style.setProperty('pointer-events', 'none', 'important');
    });
  }

  function getVideoElement() {
    return (
      document.getElementById('webgazerVideoFeed') ||
      document.querySelector('#webgazerVideoContainer video') ||
      document.querySelector('video#webgazerVideoFeed') ||
      null
    );
  }

  /** True when WebGazer's video has at least one live, enabled track. */
  function isCameraLive() {
    var video = getVideoElement();
    if (!video) return false;
    var stream = video.srcObject;
    if (!stream || typeof stream.getVideoTracks !== 'function') {
      // Fallback: video element still playing frames
      return !!(video.readyState >= 2 && !video.paused && video.videoWidth > 0);
    }
    var tracks = stream.getVideoTracks();
    if (!tracks.length) return false;
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i];
      // ended / permanently muted = unavailable; ignore transient mute flicker by
      // requiring readyState !== 'live' or enabled === false as the hard fail.
      if (t && t.readyState === 'live' && t.enabled !== false) {
        return true;
      }
    }
    return false;
  }

  var cameraWatch = {
    pollId: null,
    tracks: [],
    handlers: [],
    onChange: null,
    lastLive: null,
    permStatus: null
  };

  function detachTrackHandlers() {
    cameraWatch.handlers.forEach(function (h) {
      try {
        h.track.removeEventListener('ended', h.onEnded);
        h.track.removeEventListener('mute', h.onMute);
        h.track.removeEventListener('unmute', h.onUnmute);
      } catch (e) {}
    });
    cameraWatch.handlers = [];
    cameraWatch.tracks = [];
  }

  function attachTrackHandlers(stream) {
    detachTrackHandlers();
    if (!stream || typeof stream.getVideoTracks !== 'function') return;
    stream.getVideoTracks().forEach(function (track) {
      var onEnded = function () { emitCameraChange(); };
      var onMute = function () { emitCameraChange(); };
      var onUnmute = function () { emitCameraChange(); };
      track.addEventListener('ended', onEnded);
      track.addEventListener('mute', onMute);
      track.addEventListener('unmute', onUnmute);
      cameraWatch.handlers.push({ track: track, onEnded: onEnded, onMute: onMute, onUnmute: onUnmute });
      cameraWatch.tracks.push(track);
    });
  }

  function emitCameraChange() {
    if (!cameraWatch.onChange) return;
    var live = isCameraLive();
    // Grace: while gaze is active but video not mounted yet, don't flip to "lost"
    if (!live && state.active && cameraWatch.lastLive !== true) {
      var video = getVideoElement();
      if (!video) return;
    }
    if (cameraWatch.lastLive === live) return;
    cameraWatch.lastLive = live;
    try {
      cameraWatch.onChange(live);
    } catch (e) {}
  }

  /**
   * Watch WebGazer camera health. Calls onChange(isLive) when availability flips.
   * Covers track ended, mute, permission revoke, and a light poll backup.
   */
  function watchCamera(onChange) {
    unwatchCamera();
    cameraWatch.onChange = typeof onChange === 'function' ? onChange : null;
    cameraWatch.lastLive = null;

    var video = getVideoElement();
    if (video && video.srcObject) {
      attachTrackHandlers(video.srcObject);
    }

    cameraWatch.pollId = global.setInterval(function () {
      var v = getVideoElement();
      if (v && v.srcObject && cameraWatch.tracks.indexOf((v.srcObject.getVideoTracks() || [])[0]) < 0) {
        attachTrackHandlers(v.srcObject);
      }
      emitCameraChange();
    }, 1000);

    if (global.navigator && global.navigator.permissions && typeof global.navigator.permissions.query === 'function') {
      try {
        global.navigator.permissions.query({ name: 'camera' }).then(function (status) {
          cameraWatch.permStatus = status;
          var onPerm = function () {
            if (status.state === 'denied') {
              if (cameraWatch.lastLive !== false) {
                cameraWatch.lastLive = false;
                if (cameraWatch.onChange) cameraWatch.onChange(false);
              }
            } else {
              emitCameraChange();
            }
          };
          status.addEventListener('change', onPerm);
          cameraWatch.permOnChange = onPerm;
          onPerm();
        }).catch(function () {});
      } catch (e) {}
    }

    emitCameraChange();
  }

  function unwatchCamera() {
    if (cameraWatch.pollId != null) {
      global.clearInterval(cameraWatch.pollId);
      cameraWatch.pollId = null;
    }
    detachTrackHandlers();
    if (cameraWatch.permStatus && cameraWatch.permOnChange) {
      try {
        cameraWatch.permStatus.removeEventListener('change', cameraWatch.permOnChange);
      } catch (e) {}
    }
    cameraWatch.permStatus = null;
    cameraWatch.permOnChange = null;
    cameraWatch.onChange = null;
    cameraWatch.lastLive = null;
  }

  function setWebGazerDebug(show) {
    if (!hasWebGazer()) return;
    var wg = global.webgazer;
    if (typeof wg.showPredictionPoints === 'function') wg.showPredictionPoints(!!show);
    if (wg.params) wg.params.showGazeDot = !!show;
  }

  function configureWebGazer() {
    var wg = global.webgazer;
    if (!wg) return;

    // WebGazer defaults saveDataAcrossSessions=true; corrupted IndexedDB
    // data can throw "t is not a function" inside begin()/clearData().
    if (typeof wg.saveDataAcrossSessions === 'function') {
      try { wg.saveDataAcrossSessions(false); } catch (e0) {}
    }
    if (wg.params) {
      wg.params.saveDataAcrossSessions = false;
      // Default "./mediapipe/face_mesh" is not shipped — begin() then dies in
      // TFFaceMesh.init with "t is not a function" after the camera preview appears.
      wg.params.faceMeshSolutionPath =
        global.SIDE_NOTE_WEBGZER_FACE_MESH_CDN ||
        'https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4.1633559619';
      wg.params.showVideo = true;
      wg.params.showFaceOverlay = false;
      wg.params.showFaceFeedbackBox = true;
      wg.params.showGazeDot = false;
      wg.params.moveTickSize = 50;
    }

    if (typeof wg.setRegression === 'function') {
      // weightedRidge uses recent points more — better after multi-sample bursts
      try { wg.setRegression('weightedRidge'); } catch (e1) {
        try { wg.setRegression('ridge'); } catch (e2) {}
      }
    }
    if (typeof wg.setTracker === 'function') {
      try { wg.setTracker('TFFacemesh'); } catch (e) {}
    }
    if (typeof wg.applyKalmanFilter === 'function') {
      try { wg.applyKalmanFilter(true); } catch (e) {}
    }
    setWebGazerDebug(false);
    if (typeof wg.showVideo === 'function') wg.showVideo(true);
    else if (typeof wg.showVideoPreview === 'function') wg.showVideoPreview(true);

    global.setTimeout(styleWebGazerPreview, 500);
    global.setTimeout(styleWebGazerPreview, 2000);
  }

  function disableMouseCalibration() {
    if (hasWebGazer() && typeof global.webgazer.removeMouseEventListeners === 'function') {
      global.webgazer.removeMouseEventListeners();
    }
  }

  /**
   * Record a training pair at screen position (px, py).
   * Must run getCurrentPrediction first so WebGazer has fresh eye features.
   */
  function recordTrainingPoint(px, py) {
    if (!hasWebGazer()) return Promise.resolve(false);
    var wg = global.webgazer;
    if (typeof wg.recordScreenPosition !== 'function') return Promise.resolve(false);

    return readPrediction().then(function () {
      try {
        wg.recordScreenPosition(px, py, 'click');
        state.trainingPoints += 1;
        return true;
      } catch (e) {
        return false;
      }
    });
  }

  function recordBurst(px, py, count) {
    var recorded = 0;
    function step(i) {
      if (i >= count) return Promise.resolve(recorded);
      return recordTrainingPoint(px, py).then(function (ok) {
        if (ok) recorded += 1;
        return waitMs(CAL_BURST_GAP_MS).then(function () { return step(i + 1); });
      });
    }
    return step(0);
  }

  function clearTrainingData() {
    var wg = global.webgazer;
    if (!wg) return Promise.resolve();
    state.latestGaze = null;
    state.trainingPoints = 0;
    state.lastFaceTime = 0;
    state.poseBaseline = null;
    resetSmoothing();
    disableMouseCalibration();
    if (typeof wg.saveDataAcrossSessions === 'function') {
      try { wg.saveDataAcrossSessions(false); } catch (e0) {}
    }
    if (wg.params) wg.params.saveDataAcrossSessions = false;
    if (typeof wg.clearData === 'function') {
      try {
        return Promise.resolve(wg.clearData()).catch(function () {
          return null;
        });
      } catch (e) {
        return Promise.resolve();
      }
    }
    return Promise.resolve();
  }

  function waitForWebGazer(maxAttempts, intervalMs) {
    maxAttempts = maxAttempts || 80;
    intervalMs = intervalMs || 200;
    return new Promise(function (resolve, reject) {
      var attempts = 0;
      function tick() {
        if (hasWebGazer()) return resolve(global.webgazer);
        attempts += 1;
        if (attempts >= maxAttempts) {
          return reject(new Error('WebGazer failed to load. Open http://localhost:8000/demo.html in Chrome or Edge.'));
        }
        global.setTimeout(tick, intervalMs);
      }
      tick();
    });
  }

  function waitForVideoReady(timeoutMs) {
    timeoutMs = timeoutMs || 10000;
    return new Promise(function (resolve) {
      var waited = 0;
      var tick = global.setInterval(function () {
        var wg = global.webgazer;
        if (wg && typeof wg.isReady === 'function' && wg.isReady()) {
          global.clearInterval(tick);
          resolve(true);
          return;
        }
        waited += 200;
        if (waited >= timeoutMs) {
          global.clearInterval(tick);
          resolve(false);
        }
      }, 200);
    });
  }

  function start(onGaze) {
    if (state.active) {
      state.listener = onGaze || state.listener;
      return Promise.resolve();
    }
    return waitForWebGazer().then(function () {
      configureWebGazer();
      state.listener = onGaze || null;

      var wg = global.webgazer;
      if (typeof wg.setGazeListener !== 'function' || typeof wg.begin !== 'function') {
        throw new Error('WebGazer loaded incorrectly. Hard-refresh the page and try Chrome or Edge.');
      }

      wg.setGazeListener(onGazeData);

      // begin([onFail]) — onFail must be a function; omit and use promise catch
      var beginResult;
      try {
        beginResult = wg.begin();
      } catch (err) {
        var msg = (err && err.message) ? err.message : String(err);
        if (/is not a function/i.test(msg) || /Failed to fetch|Load failed|404/i.test(msg)) {
          throw new Error(
            'Eye tracker face model failed to load. Check your network (jsDelivr CDN), hard-refresh, and try again in Chrome.'
          );
        }
        throw err;
      }

      return Promise.resolve(beginResult).then(function () {
        return waitForVideoReady(12000);
      }).then(function (ready) {
        if (!ready) {
          throw new Error('Camera not ready. Allow camera access and try again.');
        }
        state.active = true;
        resetSmoothing();
        disableMouseCalibration();

        function loop() {
          if (!state.active) return;
          readPrediction().then(function (b) {
            if (b) {
              state.latestGaze = b;
              markFaceSeen();
            }
          });
          state.rafId = global.requestAnimationFrame(loop);
        }
        state.rafId = global.requestAnimationFrame(loop);
      }).catch(function (err) {
        var msg = (err && err.message) ? err.message : String(err);
        if (/is not a function/i.test(msg) || /Failed to fetch|Load failed|404/i.test(msg)) {
          throw new Error(
            'Eye tracker face model failed to load. Check your network (jsDelivr CDN), hard-refresh, and try again in Chrome.'
          );
        }
        throw err;
      });
    });
  }

  function stop() {
    state.active = false;
    state.validating = false;
    if (state.rafId != null) {
      global.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    try {
      if (hasWebGazer()) global.webgazer.end();
    } catch (e) {}
    resetSmoothing();
    state.latestGaze = null;
    state.lastFaceTime = 0;
    unwatchCamera();
  }

  function waitMs(ms) {
    return new Promise(function (resolve) { global.setTimeout(resolve, ms); });
  }

  /**
   * 9-point calibration: look at circle, click it (or press Space).
   * Records training at the circle center, not the mouse position.
   */
  function runCalibration(overlayEl, onProgress) {
    if (!overlayEl) return Promise.reject(new Error('Calibration overlay missing'));

    state.calibrating = true;
    var completed = 0;
    var cancelled = false;
    var totalSamples = 0;

    return clearTrainingData().then(function () {
      setWebGazerDebug(false);
      return waitForVideoReady(8000);
    }).then(function (ready) {
      if (!ready) {
        throw new Error('Camera not ready. Check permissions and reload the page.');
      }
      return showPoint(0);
    }).then(function () {
      overlayEl.classList.remove('visible');
      overlayEl.innerHTML = '';
      state.calibrating = false;
      resetSmoothing();
      lockPoseBaseline();
      return {
        pointsCompleted: completed,
        cancelled: cancelled,
        totalSamples: totalSamples,
        trainingPoints: state.trainingPoints
      };
    }).catch(function (err) {
      overlayEl.classList.remove('visible');
      overlayEl.innerHTML = '';
      state.calibrating = false;
      throw err;
    });

    function showPoint(index) {
      if (cancelled || index >= CAL_POINTS.length) return Promise.resolve();

      var nx = CAL_POINTS[index][0];
      var ny = CAL_POINTS[index][1];
      var px = nx * global.innerWidth;
      var py = ny * global.innerHeight;

      overlayEl.innerHTML =
        '<div class="cal-backdrop">' +
          '<div class="cal-instructions">' +
            '<h2>Point ' + (index + 1) + ' of ' + CAL_POINTS.length + '</h2>' +
            '<p><strong>Look at the circle</strong>, then <strong>click it</strong> (or press Space).</p>' +
            '<p id="calPhase" class="cal-tip">Keep your head still — move only your eyes to the circle.</p>' +
            '<p id="calSamples" class="cal-tip" style="font-size:0.8rem"></p>' +
          '</div>' +
          '<button type="button" class="cal-target" id="calTarget" aria-label="Calibration point ' + (index + 1) + '" style="left:' + px + 'px;top:' + py + 'px;">' +
            '<span class="cal-target-ring"></span>' +
            '<span class="cal-target-core"></span>' +
          '</button>' +
          '<button type="button" class="btn btn-secondary cal-skip" id="calCancel">Cancel</button>' +
        '</div>';
      overlayEl.classList.add('visible');

      var phaseEl = document.getElementById('calPhase');
      var samplesEl = document.getElementById('calSamples');
      var target = document.getElementById('calTarget');
      var cancelBtn = document.getElementById('calCancel');

      return new Promise(function (resolve) {
        var done = false;

        function cleanup() {
          target.removeEventListener('click', onConfirm);
          cancelBtn.removeEventListener('click', onCancel);
          global.removeEventListener('keydown', onKey);
        }

        function finishPoint(samples) {
          if (done) return;
          done = true;
          cleanup();
          totalSamples += samples;
          completed += 1;
          if (onProgress) onProgress(completed, CAL_POINTS.length);
          waitMs(350).then(function () {
            resolve(showPoint(index + 1));
          });
        }

        function onConfirm(e) {
          if (e) {
            e.preventDefault();
            e.stopPropagation();
          }
          if (phaseEl) phaseEl.textContent = 'Hold still… settling on the circle';
          if (samplesEl) samplesEl.textContent = 'Keep looking — recording starts in a moment';
          if (target) target.disabled = true;

          waitMs(CAL_SETTLE_MS).then(function () {
            if (phaseEl) phaseEl.textContent = 'Recording… keep looking at the circle';
            if (samplesEl) samplesEl.textContent = 'Saving samples…';
            return recordBurst(px, py, CAL_BURST_SAMPLES);
          }).then(function (n) {
            if (n === 0) {
              if (phaseEl) phaseEl.textContent = 'Could not read your eyes — face the camera and try again';
              if (samplesEl) samplesEl.textContent = 'Make sure your face is lit and visible in the preview';
              if (target) target.disabled = false;
              done = false;
              return;
            }
            if (n < 3) {
              if (phaseEl) phaseEl.textContent = 'Only ' + n + ' samples — try again, eyes on the circle';
              if (samplesEl) samplesEl.textContent = 'Better lighting / face the camera, then click again';
              if (target) target.disabled = false;
              done = false;
              return;
            }
            if (samplesEl) samplesEl.textContent = n + ' samples saved for this point';
            finishPoint(n);
          });
        }

        function onCancel() {
          if (done) return;
          cancelled = true;
          done = true;
          cleanup();
          resolve();
        }

        function onKey(e) {
          if (e.code === 'Space' || e.key === ' ') {
            e.preventDefault();
            onConfirm();
          }
        }

        target.addEventListener('click', onConfirm);
        cancelBtn.addEventListener('click', onCancel);
        global.addEventListener('keydown', onKey);
      });
    }
  }

  /**
   * Accuracy gate threshold (px). Override with window.SIDE_NOTE_ACCURACY_THRESHOLD_PX.
   * Default 160 — tighter than the old 180 after denser calibration bursts.
   */
  function getPassThresholdPx() {
    var configured = global.SIDE_NOTE_ACCURACY_THRESHOLD_PX;
    if (typeof configured === 'number' && isFinite(configured) && configured > 0) {
      return configured;
    }
    return 160;
  }

  function warmupAfterCalibration(ms) {
    ms = ms || 3000;
    resetSmoothing();
    return new Promise(function (resolve) {
      var waited = 0;
      var tick = global.setInterval(function () {
        readPrediction();
        waited += 200;
        if (waited >= ms) {
          global.clearInterval(tick);
          resolve();
        }
      }, 200);
    });
  }

  function runValidation(overlayEl) {
    var testPoints = CAL_POINTS.slice();
    var errors = [];
    var passThreshold = getPassThresholdPx();
    state.validating = true;

    function sampleAtPoint(index) {
      if (index >= testPoints.length) return Promise.resolve();

      var nx = testPoints[index][0];
      var ny = testPoints[index][1];
      var px = nx * global.innerWidth;
      var py = ny * global.innerHeight;

      overlayEl.innerHTML =
        '<div class="cal-backdrop validation-mode">' +
          '<div class="cal-instructions">' +
            '<h2>Check ' + (index + 1) + ' / ' + testPoints.length + '</h2>' +
            '<p>Look at the <strong>green dot</strong> (don\'t click).</p>' +
            '<p id="valPhase" class="cal-tip">Move your eyes to the dot…</p>' +
            '<p id="valLive" class="cal-tip" style="font-size:0.8rem"></p>' +
          '</div>' +
          '<div class="val-target" style="left:' + px + 'px;top:' + py + 'px;"></div>' +
          '<div id="valGazeDot" class="val-gaze-dot"></div>' +
        '</div>';
      overlayEl.classList.add('visible');

      var phaseEl = document.getElementById('valPhase');
      var liveEl = document.getElementById('valLive');
      var gazeDot = document.getElementById('valGazeDot');
      resetSmoothing();

      return waitMs(1100).then(function () {
        if (phaseEl) phaseEl.textContent = 'Hold steady — measuring…';
        var samples = [];
        var start = Date.now();
        var SAMPLE_MS = 2200;

        return new Promise(function (done) {
          var interval = global.setInterval(function () {
            var elapsed = Date.now() - start;

            readPrediction().then(function (b) {
              if (b) {
                if (gazeDot) {
                  gazeDot.style.display = 'block';
                  gazeDot.style.left = b.x + 'px';
                  gazeDot.style.top = b.y + 'px';
                }
                var err = Math.sqrt(Math.pow(b.x - px, 2) + Math.pow(b.y - py, 2));
                if (liveEl) liveEl.textContent = 'Offset: ' + Math.round(err) + ' px';
                if (elapsed > 600) {
                  var s = smoothGaze(b);
                  if (s && !s.held) samples.push(s);
                }
              } else if (liveEl && elapsed > 800) {
                liveEl.textContent = 'No gaze yet — face the camera';
              }
            });

            if (elapsed > SAMPLE_MS) {
              global.clearInterval(interval);
              if (samples.length >= 3) {
                var xs = samples.map(function (s) { return s.x; });
                var ys = samples.map(function (s) { return s.y; });
                var mx = median(xs);
                var my = median(ys);
                errors.push(Math.sqrt(Math.pow(mx - px, 2) + Math.pow(my - py, 2)));
              } else {
                errors.push(null);
              }
              done();
            }
          }, 40);
        });
      }).then(function () {
        return waitMs(250).then(function () { return sampleAtPoint(index + 1); });
      });
    }

    return sampleAtPoint(0).then(function () {
      overlayEl.classList.remove('visible');
      overlayEl.innerHTML = '';
      state.validating = false;
      resetSmoothing();

      var validErrors = errors.filter(function (e) { return e != null; });
      var avg = robustAverage(validErrors);
      var med = median(validErrors);
      var pointsUnderThreshold = validErrors.filter(function (e) { return e < passThreshold; }).length;

      return {
        errors: errors,
        avgErrorPx: avg,
        medianErrorPx: med,
        passThresholdPx: passThreshold,
        pointsMeasured: validErrors.length,
        pointsUnderThreshold: pointsUnderThreshold,
        // Hard gate: enough points, robust avg under threshold, majority of points good
        passed:
          validErrors.length >= 6 &&
          avg != null &&
          avg <= passThreshold &&
          pointsUnderThreshold >= 5,
        noTracking: validErrors.length === 0
      };
    });
  }

  /**
   * Fast 3-point recenter after the student rotates their seat.
   * Adds training samples at the current pose (does not wipe calibration)
   * then re-locks the pose baseline.
   */
  function runRecenter(overlayEl, onProgress) {
    if (!overlayEl) return Promise.reject(new Error('Recenter overlay missing'));

    state.recentering = true;
    var completed = 0;
    var cancelled = false;
    var totalSamples = 0;
    var points = RECENTER_POINTS;

    overlayEl.classList.add('visible');
    setWebGazerDebug(false);

    function showPoint(index) {
      if (cancelled || index >= points.length) return Promise.resolve();

      var nx = points[index][0];
      var ny = points[index][1];
      var px = nx * global.innerWidth;
      var py = ny * global.innerHeight;

      overlayEl.innerHTML =
        '<div class="cal-backdrop">' +
          '<div class="cal-instructions">' +
            '<h2>Recenter ' + (index + 1) + ' of ' + points.length + '</h2>' +
            '<p><strong>Look at the circle</strong>, then <strong>click it</strong> (or press Space).</p>' +
            '<p id="calPhase" class="cal-tip">Sit how you are now — this retunes gaze for the new seat angle.</p>' +
            '<p id="calSamples" class="cal-tip" style="font-size:0.8rem"></p>' +
          '</div>' +
          '<button type="button" class="cal-target" id="calTarget" aria-label="Recenter point ' + (index + 1) + '" style="left:' + px + 'px;top:' + py + 'px;">' +
            '<span class="cal-target-ring"></span>' +
            '<span class="cal-target-core"></span>' +
          '</button>' +
          '<button type="button" class="btn btn-secondary cal-skip" id="calCancel">Skip</button>' +
        '</div>';

      var phaseEl = document.getElementById('calPhase');
      var samplesEl = document.getElementById('calSamples');
      var target = document.getElementById('calTarget');
      var cancelBtn = document.getElementById('calCancel');

      return new Promise(function (resolve) {
        var done = false;

        function cleanup() {
          target.removeEventListener('click', onConfirm);
          cancelBtn.removeEventListener('click', onCancel);
          global.removeEventListener('keydown', onKey);
        }

        function finishPoint(samples) {
          if (done) return;
          done = true;
          cleanup();
          totalSamples += samples;
          completed += 1;
          if (onProgress) onProgress(completed, points.length);
          waitMs(280).then(function () {
            resolve(showPoint(index + 1));
          });
        }

        function onConfirm(e) {
          if (e) {
            e.preventDefault();
            e.stopPropagation();
          }
          if (phaseEl) phaseEl.textContent = 'Hold still…';
          if (target) target.disabled = true;
          waitMs(380).then(function () {
            if (phaseEl) phaseEl.textContent = 'Recording… keep looking at the circle';
            return recordBurst(px, py, 5);
          }).then(function (n) {
            if (n < 2) {
              if (phaseEl) phaseEl.textContent = 'Could not read your eyes — face the camera and try again';
              if (target) target.disabled = false;
              done = false;
              return;
            }
            finishPoint(n);
          });
        }

        function onCancel() {
          if (done) return;
          cancelled = true;
          done = true;
          cleanup();
          resolve();
        }

        function onKey(e) {
          if (e.code === 'Space' || e.key === ' ') {
            e.preventDefault();
            onConfirm();
          }
        }

        target.addEventListener('click', onConfirm);
        cancelBtn.addEventListener('click', onCancel);
        global.addEventListener('keydown', onKey);
      });
    }

    return showPoint(0).then(function () {
      overlayEl.classList.remove('visible');
      overlayEl.innerHTML = '';
      state.recentering = false;
      resetSmoothing();
      lockPoseBaseline();
      return {
        pointsCompleted: completed,
        cancelled: cancelled,
        totalSamples: totalSamples,
        trainingPoints: state.trainingPoints
      };
    }).catch(function (err) {
      overlayEl.classList.remove('visible');
      overlayEl.innerHTML = '';
      state.recentering = false;
      throw err;
    });
  }

  global.SideNoteGaze = {
    waitForWebGazer: waitForWebGazer,
    configureWebGazer: configureWebGazer,
    clearTrainingData: clearTrainingData,
    start: start,
    stop: stop,
    runCalibration: runCalibration,
    runValidation: runValidation,
    runRecenter: runRecenter,
    warmupAfterCalibration: warmupAfterCalibration,
    readPrediction: readPrediction,
    getPassThresholdPx: getPassThresholdPx,
    boundGaze: boundGaze,
    smoothGaze: smoothGaze,
    resetSmoothing: resetSmoothing,
    lockPoseBaseline: lockPoseBaseline,
    clearPoseBaseline: clearPoseBaseline,
    getPoseDrift: getPoseDrift,
    compensateGaze: compensateGaze,
    styleWebGazerPreview: styleWebGazerPreview,
    getVideoElement: getVideoElement,
    isCameraLive: isCameraLive,
    watchCamera: watchCamera,
    unwatchCamera: unwatchCamera,
    isFaceVisible: isFaceVisible,
    isActive: function () { return state.active; },
    getTrainingPointCount: function () { return state.trainingPoints; }
  };
})(window);

/**
 * Side Note — MediaPipe Face Mesh wrapper.
 *
 * Exposes face presence + rough head pitch/yaw for the cheating detector.
 * Uses the WebGazer video element when available (no second camera stream).
 *
 * API: window.SideNoteFace
 *   .waitForReady() → Promise
 *   .start(videoEl?) → Promise
 *   .stop()
 *   .isFaceVisible(maxAgeMs?) → boolean
 *   .getHeadPose() → { pitch, yaw, roll } | null
 *   .getFacesCount() → number
 *   .getLastLandmarks() → landmarks[] | null
 *   .getFaceGeometry() → { cx, cy, width, height, pitch, yaw, roll, irisOffsetX, irisOffsetY, hasIris } | null
 *   .isReady() → boolean
 *
 * Pitch/yaw are unitless rough estimates (~-0.5…0.5), not degrees:
 *   pitch > 0 → face angled down (chin toward chest)
 *   yaw   > 0 → face turned toward image +x (depends on mirrored preview)
 */
(function (global) {
  'use strict';

  var DEFAULT_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4.1633559619/';
  var FRAME_GAP_MS = 80; // ~12 Hz — presence/pose; leave CPU for Hands + WebGazer
  /** How long a Face Mesh hit stays “visible” (MediaPipe can stall under load). */
  var DEFAULT_FACE_MAX_AGE_MS = 2200;

  // MediaPipe Face Mesh landmark indices
  var IDX = {
    nose: 1,
    chin: 152,
    forehead: 10,
    leftEyeOuter: 33,
    rightEyeOuter: 263,
    leftCheek: 234,
    rightCheek: 454,
    leftEyeInner: 133,
    rightEyeInner: 362,
    leftIris: 468,
    rightIris: 473
  };

  var state = {
    faceMesh: null,
    ready: false,
    active: false,
    video: null,
    rafId: null,
    lastSendMs: 0,
    lastFaceTime: 0,
    facesCount: 0,
    headPose: null,
    landmarks: null,
    geometry: null,
    initPromise: null,
    busy: false
  };

  function cdnBase() {
    var base = global.SIDE_NOTE_FACE_MESH_CDN || DEFAULT_CDN;
    return base.charAt(base.length - 1) === '/' ? base : base + '/';
  }

  function hasFaceMeshCtor() {
    return typeof global.FaceMesh === 'function';
  }

  function findVideoElement(preferred) {
    if (preferred && preferred.tagName === 'VIDEO') return preferred;
    if (global.SideNoteGaze && typeof global.SideNoteGaze.getVideoElement === 'function') {
      var fromGaze = global.SideNoteGaze.getVideoElement();
      if (fromGaze) return fromGaze;
    }
    return (
      document.getElementById('webgazerVideoFeed') ||
      document.querySelector('#webgazerVideoContainer video') ||
      document.querySelector('video')
    );
  }

  /** WebGazer mounts video asynchronously after begin() — wait until it has frames. */
  function waitForVideoElement(preferred, timeoutMs) {
    timeoutMs = timeoutMs || 8000;
    return new Promise(function (resolve, reject) {
      var started = Date.now();
      function tick() {
        var video = findVideoElement(preferred);
        if (
          video &&
          video.readyState >= 2 &&
          (video.videoWidth > 0 || video.videoHeight > 0)
        ) {
          resolve(video);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          if (video) {
            // Element exists but never produced frames — still try (WebGazer may catch up)
            resolve(video);
            return;
          }
          reject(new Error('No video element found for Face Mesh'));
          return;
        }
        global.setTimeout(tick, 200);
      }
      tick();
    });
  }

  function estimateHeadPose(landmarks) {
    if (!landmarks || landmarks.length < 455) return null;

    var nose = landmarks[IDX.nose];
    var chin = landmarks[IDX.chin];
    var forehead = landmarks[IDX.forehead];
    var leftEye = landmarks[IDX.leftEyeOuter];
    var rightEye = landmarks[IDX.rightEyeOuter];
    var leftCheek = landmarks[IDX.leftCheek];
    var rightCheek = landmarks[IDX.rightCheek];
    if (!nose || !chin || !forehead || !leftEye || !rightEye) return null;

    var eyeMidX = (leftEye.x + rightEye.x) / 2;
    var eyeMidY = (leftEye.y + rightEye.y) / 2;

    var faceWidth = Math.abs((rightCheek && rightCheek.x) - (leftCheek && leftCheek.x));
    if (!faceWidth || faceWidth < 0.01) {
      faceWidth = Math.abs(rightEye.x - leftEye.x) || 0.01;
    }
    var faceHeight = Math.abs(chin.y - forehead.y) || 0.01;

    // Rough yaw: nose offset from eye midline, normalized by face width
    var yaw = (nose.x - eyeMidX) / faceWidth;

    // Rough pitch: where nose sits between forehead and chin (0.45 ≈ neutral)
    var noseAlong = (nose.y - forehead.y) / faceHeight;
    var pitch = noseAlong - 0.45;

    // Rough roll: eye line tilt
    var roll = Math.atan2(rightEye.y - leftEye.y, rightEye.x - leftEye.x);

    return {
      pitch: Math.round(pitch * 1000) / 1000,
      yaw: Math.round(yaw * 1000) / 1000,
      roll: Math.round(roll * 1000) / 1000
    };
  }

  function irisOffsets(landmarks) {
    if (!landmarks || landmarks.length < 478) {
      return { x: null, y: null, hasIris: false };
    }

    function one(centerIdx, innerIdx, outerIdx) {
      var c = landmarks[centerIdx];
      var inner = landmarks[innerIdx];
      var outer = landmarks[outerIdx];
      if (!c || !inner || !outer) return null;
      var w = Math.abs(outer.x - inner.x) || 0.02;
      var h = Math.abs(outer.y - inner.y) || w * 0.45;
      var midX = (inner.x + outer.x) / 2;
      var midY = (inner.y + outer.y) / 2;
      return {
        x: (c.x - midX) / w,
        y: (c.y - midY) / Math.max(h, w * 0.35)
      };
    }

    var L = one(IDX.leftIris, IDX.leftEyeInner, IDX.leftEyeOuter);
    var R = one(IDX.rightIris, IDX.rightEyeInner, IDX.rightEyeOuter);
    if (!L && !R) return { x: null, y: null, hasIris: false };
    if (!L) return { x: R.x, y: R.y, hasIris: true };
    if (!R) return { x: L.x, y: L.y, hasIris: true };
    return {
      x: (L.x + R.x) / 2,
      y: (L.y + R.y) / 2,
      hasIris: true
    };
  }

  function computeGeometry(landmarks, pose) {
    if (!landmarks || !pose) return null;
    var pts = [
      landmarks[IDX.forehead],
      landmarks[IDX.chin],
      landmarks[IDX.leftCheek],
      landmarks[IDX.rightCheek],
      landmarks[IDX.leftEyeOuter],
      landmarks[IDX.rightEyeOuter]
    ];
    var minX = 1;
    var minY = 1;
    var maxX = 0;
    var maxY = 0;
    var i;
    for (i = 0; i < pts.length; i++) {
      if (!pts[i]) continue;
      if (pts[i].x < minX) minX = pts[i].x;
      if (pts[i].y < minY) minY = pts[i].y;
      if (pts[i].x > maxX) maxX = pts[i].x;
      if (pts[i].y > maxY) maxY = pts[i].y;
    }
    var width = Math.max(0.04, maxX - minX);
    var height = Math.max(0.05, maxY - minY);
    var iris = irisOffsets(landmarks);
    return {
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
      width: width,
      height: height,
      pitch: pose.pitch,
      yaw: pose.yaw,
      roll: pose.roll,
      irisOffsetX: iris.hasIris ? iris.x : null,
      irisOffsetY: iris.hasIris ? iris.y : null,
      hasIris: iris.hasIris
    };
  }

  function onResults(results) {
    var faces = results && results.multiFaceLandmarks ? results.multiFaceLandmarks : [];
    state.facesCount = faces.length;

    if (faces.length > 0) {
      state.lastFaceTime = Date.now();
      state.landmarks = faces[0];
      state.headPose = estimateHeadPose(faces[0]);
      state.geometry = computeGeometry(faces[0], state.headPose);
    } else {
      state.landmarks = null;
      state.headPose = null;
      state.geometry = null;
    }
  }

  function waitForReady(timeoutMs) {
    timeoutMs = timeoutMs || 15000;
    if (state.ready && state.faceMesh) return Promise.resolve(true);
    if (hasFaceMeshCtor() && !state.initPromise) return init();

    return new Promise(function (resolve, reject) {
      var started = Date.now();
      (function poll() {
        if (hasFaceMeshCtor()) {
          init().then(resolve).catch(reject);
          return;
        }
        if (global._faceMeshSource === 'none') {
          reject(new Error('MediaPipe Face Mesh failed to load'));
          return;
        }
        if (Date.now() - started > timeoutMs) {
          reject(new Error('Timed out waiting for MediaPipe Face Mesh'));
          return;
        }
        global.setTimeout(poll, 100);
      })();
    });
  }

  function init() {
    if (state.initPromise) return state.initPromise;
    if (!hasFaceMeshCtor()) {
      return Promise.reject(new Error('FaceMesh constructor not available'));
    }

    state.initPromise = new Promise(function (resolve, reject) {
      try {
        var faceMesh = new global.FaceMesh({
          locateFile: function (file) {
            return cdnBase() + file;
          }
        });

        faceMesh.setOptions({
          maxNumFaces: 2,
          refineLandmarks: true, // iris centers — seat-angle gaze compensation
          minDetectionConfidence: 0.4,
          minTrackingConfidence: 0.4
        });
        faceMesh.onResults(onResults);

        state.faceMesh = faceMesh;
        state.ready = true;
        resolve(true);
      } catch (err) {
        state.initPromise = null;
        reject(err);
      }
    });

    return state.initPromise;
  }

  function tick() {
    if (!state.active) return;

    var now = Date.now();
    var video = state.video;

    if (
      !state.busy &&
      state.faceMesh &&
      video &&
      video.readyState >= 2 &&
      now - state.lastSendMs >= FRAME_GAP_MS
    ) {
      state.lastSendMs = now;
      state.busy = true;
      state.faceMesh
        .send({ image: video })
        .catch(function () { /* drop frame on transient errors */ })
        .then(function () {
          state.busy = false;
        });
    }

    state.rafId = global.requestAnimationFrame(tick);
  }

  function start(videoEl) {
    return waitForReady().then(function () {
      return waitForVideoElement(videoEl, 8000);
    }).then(function (video) {
      state.video = video;
      state.active = true;
      state.lastSendMs = 0;

      if (state.rafId) {
        global.cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }
      state.rafId = global.requestAnimationFrame(tick);
      return true;
    });
  }

  function stop() {
    state.active = false;
    if (state.rafId) {
      global.cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    state.busy = false;
  }

  function isFaceVisible(maxAgeMs) {
    maxAgeMs = maxAgeMs == null ? DEFAULT_FACE_MAX_AGE_MS : maxAgeMs;
    return state.lastFaceTime > 0 && (Date.now() - state.lastFaceTime) < maxAgeMs;
  }

  function getLastFaceAgeMs() {
    if (!state.lastFaceTime) return null;
    return Date.now() - state.lastFaceTime;
  }

  function isActive() {
    return !!state.active;
  }

  function getHeadPose() {
    return state.headPose ? {
      pitch: state.headPose.pitch,
      yaw: state.headPose.yaw,
      roll: state.headPose.roll
    } : null;
  }

  function getFacesCount() {
    return state.facesCount;
  }

  function getLastLandmarks() {
    return state.landmarks;
  }

  function getFaceGeometry() {
    return state.geometry ? {
      cx: state.geometry.cx,
      cy: state.geometry.cy,
      width: state.geometry.width,
      height: state.geometry.height,
      pitch: state.geometry.pitch,
      yaw: state.geometry.yaw,
      roll: state.geometry.roll,
      irisOffsetX: state.geometry.irisOffsetX,
      irisOffsetY: state.geometry.irisOffsetY,
      hasIris: state.geometry.hasIris
    } : null;
  }

  function isReady() {
    return !!(state.ready && state.faceMesh);
  }

  global.SideNoteFace = {
    waitForReady: waitForReady,
    init: init,
    start: start,
    stop: stop,
    isFaceVisible: isFaceVisible,
    getLastFaceAgeMs: getLastFaceAgeMs,
    getHeadPose: getHeadPose,
    getFacesCount: getFacesCount,
    getLastLandmarks: getLastLandmarks,
    getFaceGeometry: getFaceGeometry,
    isReady: isReady,
    isActive: isActive
  };
})(window);

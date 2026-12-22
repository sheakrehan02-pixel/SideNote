/**
 * Side Note — Object detector for extra devices vs exam stationery.
 *
 * Electronics (flagged): phone, tablet / iPad, laptop, second screen.
 * Stationery (info only): paper, book, pencil/pen — never treated as a cheat device.
 *
 * Primary: MediaPipe Tasks EfficientDet-Lite (COCO). Fallback: brightness /
 * shape heuristics for paper, pencils, and dark rectangles near hands.
 *
 * API: window.SideNoteObjects
 *   .waitForReady() → Promise
 *   .start(videoEl?) → Promise
 *   .stop()
 *   .getObjects() → summary | null
 *   .isReady() → boolean
 */
(function (global) {
  'use strict';

  var WASM_CDN =
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
  var MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';
  var FRAME_GAP_MS = 220;
  var STALE_MS = 1600;
  var SCAN_W = 160;
  var SCAN_H = 90;

  var ALLOWLIST = [
    'cell phone', 'laptop', 'tv', 'book', 'remote', 'keyboard', 'mouse', 'scissors'
  ];

  var ELECTRONIC_LABELS = {
    'cell phone': 'phone',
    'laptop': 'laptop',
    'tv': 'monitor',
    'remote': 'phone'
  };

  var STATIONERY_LABELS = {
    'book': 'paper',
    'scissors': 'stationery',
    'mouse': 'desk',
    'keyboard': 'desk'
  };

  var state = {
    detector: null,
    ready: false,
    modelReady: false,
    active: false,
    video: null,
    rafId: null,
    lastSendMs: 0,
    lastTime: 0,
    lastSummary: emptySummary(),
    initPromise: null,
    busy: false,
    overlay: null,
    scanCanvas: null,
    scanCtx: null,
    vision: null
  };

  function emptySummary() {
    return {
      electronics: [],
      stationery: [],
      hasElectronic: false,
      hasPhone: false,
      hasTablet: false,
      hasStationery: false,
      primaryElectronic: null,
      primaryStationery: null,
      inHand: false,
      method: null
    };
  }

  function modelUrl() {
    return global.SIDE_NOTE_OBJECT_DETECTOR_MODEL || MODEL_URL;
  }

  function wasmPath() {
    return global.SIDE_NOTE_TASKS_VISION_WASM || WASM_CDN;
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

  function waitForVideoElement(preferred, timeoutMs) {
    timeoutMs = timeoutMs || 8000;
    return new Promise(function (resolve, reject) {
      var started = Date.now();
      function tick() {
        var video = findVideoElement(preferred);
        if (video) {
          resolve(video);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          reject(new Error('No video element found for object detection'));
          return;
        }
        global.setTimeout(tick, 200);
      }
      tick();
    });
  }

  function hasTasksCtor() {
    return typeof global.ObjectDetector === 'function' &&
      typeof global.FilesetResolver === 'function';
  }

  function faceBoxNorm() {
    if (typeof global.SideNoteFace === 'undefined' || !global.SideNoteFace.getFaceGeometry) {
      return null;
    }
    var g = global.SideNoteFace.getFaceGeometry();
    if (!g) return null;
    return {
      x: g.cx - g.width / 2,
      y: g.cy - g.height / 2,
      w: g.width,
      h: g.height
    };
  }

  function handPoints() {
    if (typeof global.SideNoteHands === 'undefined' || !global.SideNoteHands.getLastLandmarks) {
      return [];
    }
    var multi = global.SideNoteHands.getLastLandmarks();
    if (!multi || !multi.length) return [];
    var pts = [];
    for (var h = 0; h < multi.length; h++) {
      var lm = multi[h];
      if (!lm) continue;
      // Wrist + index/middle tips are enough for "held in hand"
      var idxs = [0, 4, 8, 12];
      for (var i = 0; i < idxs.length; i++) {
        if (lm[idxs[i]]) pts.push({ x: lm[idxs[i]].x, y: lm[idxs[i]].y });
      }
    }
    return pts;
  }

  function boxOverlapHand(bbox, pts, pad) {
    if (!pts.length) return false;
    pad = pad == null ? 0.04 : pad;
    var x0 = bbox.x - pad;
    var y0 = bbox.y - pad;
    var x1 = bbox.x + bbox.w + pad;
    var y1 = bbox.y + bbox.h + pad;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].x >= x0 && pts[i].x <= x1 && pts[i].y >= y0 && pts[i].y <= y1) {
        return true;
      }
    }
    return false;
  }

  function overlapsFace(bbox, face, extra) {
    if (!face) return false;
    extra = extra || 0.04;
    var ax0 = bbox.x;
    var ay0 = bbox.y;
    var ax1 = bbox.x + bbox.w;
    var ay1 = bbox.y + bbox.h;
    var bx0 = face.x - extra;
    var by0 = face.y - extra;
    var bx1 = face.x + face.w + extra;
    var by1 = face.y + face.h + extra;
    return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
  }

  function areaOf(bbox) {
    return Math.max(0, bbox.w) * Math.max(0, bbox.h);
  }

  function aspectOf(bbox) {
    if (!bbox.h) return 0;
    return bbox.w / bbox.h;
  }

  /**
   * Phones are small-to-medium filled rectangles. iPads/tablets are larger.
   * Never promote a book-sized bright sheet into a device.
   */
  function refineElectronicKind(kind, bbox) {
    var area = areaOf(bbox);
    var aspect = aspectOf(bbox);
    var phoneLike = aspect >= 0.38 && aspect <= 0.78 || aspect >= 1.28 && aspect <= 2.6;
    if (kind === 'phone') {
      if (area >= 0.07 && phoneLike) return 'tablet';
      return 'phone';
    }
    if (kind === 'laptop') {
      if (area < 0.12 && phoneLike) return 'tablet';
      return 'laptop';
    }
    if (kind === 'monitor') {
      if (area < 0.2 && phoneLike) return 'tablet';
      return 'monitor';
    }
    return kind;
  }

  function bboxFromDetection(det, vw, vh) {
    var bb = det && det.boundingBox;
    if (!bb || !vw || !vh) return null;
    var x = (bb.originX || 0) / vw;
    var y = (bb.originY || 0) / vh;
    var w = (bb.width || 0) / vw;
    var h = (bb.height || 0) / vh;
    if (w < 0.012 || h < 0.012) return null;
    return {
      x: Math.max(0, x),
      y: Math.max(0, y),
      w: Math.min(1, w),
      h: Math.min(1, h)
    };
  }

  function topCategory(det) {
    var cats = det && det.categories;
    if (!cats || !cats.length) return null;
    var best = cats[0];
    for (var i = 1; i < cats.length; i++) {
      if ((cats[i].score || 0) > (best.score || 0)) best = cats[i];
    }
    return {
      label: String(best.categoryName || best.displayName || '').toLowerCase(),
      score: best.score || 0
    };
  }

  function ensureScanCanvas() {
    if (state.scanCanvas) return;
    state.scanCanvas = document.createElement('canvas');
    state.scanCanvas.width = SCAN_W;
    state.scanCanvas.height = SCAN_H;
    state.scanCtx = state.scanCanvas.getContext('2d', { willReadFrequently: true });
  }

  /**
   * Connected-component blobs for bright paper and thin dark pencils.
   * Runs on a tiny downscale so it stays cheap next to Face Mesh / Hands.
   */
  function heuristicBlobs(video, face) {
    ensureScanCanvas();
    var ctx = state.scanCtx;
    if (!ctx || !video.videoWidth) return { paper: [], pencils: [], phones: [] };

    ctx.drawImage(video, 0, 0, SCAN_W, SCAN_H);
    var img;
    try {
      img = ctx.getImageData(0, 0, SCAN_W, SCAN_H);
    } catch (e) {
      return { paper: [], pencils: [], phones: [] };
    }

    var data = img.data;
    var n = SCAN_W * SCAN_H;
    var tag = new Uint8Array(n); // 1 paper, 2 dark, 3 filled-dark (phone-like)
    var i;
    var facePx = null;
    if (face) {
      facePx = {
        x0: Math.floor(face.x * SCAN_W) - 4,
        y0: Math.floor(face.y * SCAN_H) - 4,
        x1: Math.ceil((face.x + face.w) * SCAN_W) + 4,
        y1: Math.ceil((face.y + face.h) * SCAN_H) + 4
      };
    }

    for (i = 0; i < n; i++) {
      var y = (i / SCAN_W) | 0;
      var x = i - y * SCAN_W;
      if (y < SCAN_H * 0.18) continue; // skip ceiling / wall above desk
      if (facePx && x >= facePx.x0 && x <= facePx.x1 && y >= facePx.y0 && y <= facePx.y1) {
        continue;
      }
      var o = i * 4;
      var r = data[o];
      var g = data[o + 1];
      var b = data[o + 2];
      var maxc = r > g ? (r > b ? r : b) : (g > b ? g : b);
      var minc = r < g ? (r < b ? r : b) : (g < b ? g : b);
      var sat = maxc === 0 ? 0 : (maxc - minc) / maxc;
      var v = maxc;
      if (v > 188 && sat < 0.16 && (maxc - minc) < 42) {
        tag[i] = 1;
      } else if (v < 92 && sat < 0.28) {
        tag[i] = 2;
      }
    }

    function components(want) {
      var seen = new Uint8Array(n);
      var out = [];
      var stack = [];
      for (var p = 0; p < n; p++) {
        if (tag[p] !== want || seen[p]) continue;
        stack.length = 0;
        stack.push(p);
        seen[p] = 1;
        var minX = SCAN_W;
        var minY = SCAN_H;
        var maxX = 0;
        var maxY = 0;
        var count = 0;
        while (stack.length) {
          var q = stack.pop();
          var qy = (q / SCAN_W) | 0;
          var qx = q - qy * SCAN_W;
          count += 1;
          if (qx < minX) minX = qx;
          if (qy < minY) minY = qy;
          if (qx > maxX) maxX = qx;
          if (qy > maxY) maxY = qy;
          var nb = [q - 1, q + 1, q - SCAN_W, q + SCAN_W];
          for (var k = 0; k < 4; k++) {
            var nq = nb[k];
            if (nq < 0 || nq >= n || seen[nq] || tag[nq] !== want) continue;
            if (k < 2) {
              var ny = (nq / SCAN_W) | 0;
              if (ny !== qy) continue;
            }
            seen[nq] = 1;
            stack.push(nq);
          }
        }
        var bw = maxX - minX + 1;
        var bh = maxY - minY + 1;
        if (bw < 3 || bh < 3) continue;
        var fill = count / (bw * bh);
        out.push({
          x: minX / SCAN_W,
          y: minY / SCAN_H,
          w: bw / SCAN_W,
          h: bh / SCAN_H,
          area: count / n,
          aspect: bw / bh,
          fill: fill
        });
      }
      return out;
    }

    var paperBlobs = components(1).filter(function (b) {
      return b.area >= 0.018 && b.area <= 0.42 &&
        b.aspect >= 0.55 && b.aspect <= 1.85 &&
        b.fill >= 0.42 &&
        b.y > 0.22;
    });

    var dark = components(2);
    var pencils = dark.filter(function (b) {
      var long = b.aspect >= 3.6 || b.aspect <= 1 / 3.6;
      return long && b.area >= 0.0018 && b.area <= 0.028 && b.fill >= 0.28;
    });
    var phones = dark.filter(function (b) {
      var phoneAspect = (b.aspect >= 0.4 && b.aspect <= 0.72) ||
        (b.aspect >= 1.38 && b.aspect <= 2.4);
      return phoneAspect && b.area >= 0.01 && b.area <= 0.2 &&
        b.fill >= 0.55 && b.y > 0.28;
    });

    return { paper: paperBlobs, pencils: pencils, phones: phones };
  }

  function summarize(detections, video) {
    var vw = video.videoWidth || 1;
    var vh = video.videoHeight || 1;
    var face = faceBoxNorm();
    var hands = handPoints();
    var electronics = [];
    var stationery = [];
    var seenModelStationery = false;
    var i;

    if (detections && detections.length) {
      for (i = 0; i < detections.length; i++) {
        var cat = topCategory(detections[i]);
        var bbox = bboxFromDetection(detections[i], vw, vh);
        if (!cat || !bbox) continue;
        if (cat.score < 0.4) continue;
        if (overlapsFace(bbox, face, 0.02) && ELECTRONIC_LABELS[cat.label] === 'phone') {
          // Tiny "phone" on a face is usually a glasses / ear false positive
          if (areaOf(bbox) < 0.03) continue;
        }

        if (ELECTRONIC_LABELS[cat.label]) {
          var kind = refineElectronicKind(ELECTRONIC_LABELS[cat.label], bbox);
          electronics.push({
            label: cat.label,
            kind: kind,
            score: Math.round(cat.score * 100) / 100,
            bbox: bbox,
            inHand: boxOverlapHand(bbox, hands, 0.05),
            source: 'model'
          });
        } else if (STATIONERY_LABELS[cat.label]) {
          seenModelStationery = true;
          stationery.push({
            label: cat.label,
            kind: STATIONERY_LABELS[cat.label],
            score: Math.round(cat.score * 100) / 100,
            bbox: bbox,
            source: 'model'
          });
        }
      }
    }

    var blobs = heuristicBlobs(video, face);
    for (i = 0; i < blobs.paper.length; i++) {
      stationery.push({
        label: 'paper',
        kind: 'paper',
        score: 0.58,
        bbox: {
          x: blobs.paper[i].x,
          y: blobs.paper[i].y,
          w: blobs.paper[i].w,
          h: blobs.paper[i].h
        },
        source: 'heuristic'
      });
    }
    for (i = 0; i < blobs.pencils.length; i++) {
      stationery.push({
        label: 'pencil',
        kind: 'pencil',
        score: 0.52,
        bbox: {
          x: blobs.pencils[i].x,
          y: blobs.pencils[i].y,
          w: blobs.pencils[i].w,
          h: blobs.pencils[i].h
        },
        source: 'heuristic'
      });
    }

    // Heuristic phone/tablet only when the model missed AND a hand is nearby
    if (!electronics.length) {
      for (i = 0; i < blobs.phones.length; i++) {
        var pb = blobs.phones[i];
        var box = { x: pb.x, y: pb.y, w: pb.w, h: pb.h };
        if (!boxOverlapHand(box, hands, 0.08)) continue;
        if (overlapsFace(box, face, 0.03)) continue;
        electronics.push({
          label: pb.area >= 0.07 ? 'tablet' : 'cell phone',
          kind: pb.area >= 0.07 ? 'tablet' : 'phone',
          score: 0.5,
          bbox: box,
          inHand: true,
          source: 'heuristic'
        });
      }
    }

    // Paper/pencil must never be reported as electronics
    electronics = electronics.filter(function (el) {
      for (var s = 0; s < stationery.length; s++) {
        var st = stationery[s];
        if (st.kind !== 'paper' && st.kind !== 'pencil' && st.kind !== 'book') continue;
        var ix = Math.max(el.bbox.x, st.bbox.x);
        var iy = Math.max(el.bbox.y, st.bbox.y);
        var ax = Math.min(el.bbox.x + el.bbox.w, st.bbox.x + st.bbox.w);
        var ay = Math.min(el.bbox.y + el.bbox.h, st.bbox.y + st.bbox.h);
        var overlap = Math.max(0, ax - ix) * Math.max(0, ay - iy);
        if (overlap > 0.55 * areaOf(el.bbox) && st.kind === 'paper') return false;
      }
      return true;
    });

    var primaryEl = null;
    var hasPhone = false;
    var hasTablet = false;
    var inHand = false;
    for (i = 0; i < electronics.length; i++) {
      if (electronics[i].kind === 'phone') hasPhone = true;
      if (electronics[i].kind === 'tablet') hasTablet = true;
      if (electronics[i].inHand) inHand = true;
      if (!primaryEl) primaryEl = electronics[i].kind;
      if (electronics[i].kind === 'phone') primaryEl = 'phone';
      else if (electronics[i].kind === 'tablet' && primaryEl !== 'phone') primaryEl = 'tablet';
    }

    var primarySt = null;
    for (i = 0; i < stationery.length; i++) {
      if (stationery[i].kind === 'pencil') {
        primarySt = 'pencil';
        break;
      }
      if (stationery[i].kind === 'paper' || stationery[i].kind === 'book') {
        primarySt = stationery[i].kind === 'book' ? 'paper' : stationery[i].kind;
      } else if (!primarySt) {
        primarySt = stationery[i].kind;
      }
    }

    return {
      electronics: electronics,
      stationery: stationery,
      hasElectronic: electronics.length > 0,
      hasPhone: hasPhone,
      hasTablet: hasTablet,
      hasStationery: stationery.length > 0,
      primaryElectronic: primaryEl,
      primaryStationery: primarySt,
      inHand: inHand,
      method: (detections && detections.length) || seenModelStationery ? 'model+heuristic' : 'heuristic'
    };
  }

  function ensureOverlay() {
    if (state.overlay && state.overlay.parentNode) return state.overlay;
    var canvas = document.createElement('canvas');
    canvas.id = 'objectOverlay';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(canvas);
    state.overlay = canvas;
    return canvas;
  }

  function drawOverlay(summary, video) {
    var canvas = ensureOverlay();
    var rect = video.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    canvas.style.position = 'fixed';
    canvas.style.left = Math.round(rect.left) + 'px';
    canvas.style.top = Math.round(rect.top) + 'px';
    canvas.style.width = Math.round(rect.width) + 'px';
    canvas.style.height = Math.round(rect.height) + 'px';
    canvas.style.zIndex = '9992';
    canvas.style.pointerEvents = 'none';
    canvas.style.borderRadius = '8px';
    var dpr = global.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    function paint(list, color, labelFn) {
      for (var i = 0; i < list.length; i++) {
        var b = list[i].bbox;
        var x = b.x * rect.width;
        var y = b.y * rect.height;
        var w = b.w * rect.width;
        var h = b.h * rect.height;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = color;
        ctx.font = '10px DM Sans, sans-serif';
        ctx.fillText(labelFn(list[i]), x + 3, Math.max(10, y - 3));
      }
    }

    paint(summary.electronics || [], '#c46a6a', function (el) {
      return el.kind + (el.inHand ? ' (hand)' : '');
    });
    paint(summary.stationery || [], '#7a9e6a', function (st) {
      return st.kind;
    });
  }

  function clearOverlay() {
    if (!state.overlay) return;
    var ctx = state.overlay.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, state.overlay.width, state.overlay.height);
  }

  function onDetections(result, video) {
    var dets = result && result.detections ? result.detections : [];
    state.lastSummary = summarize(dets, video);
    state.lastTime = Date.now();
    if (state.active) drawOverlay(state.lastSummary, video);
  }

  function createDetector(vision, delegate) {
    return global.ObjectDetector.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: modelUrl(),
        delegate: delegate
      },
      runningMode: 'VIDEO',
      scoreThreshold: 0.42,
      maxResults: 8,
      categoryAllowlist: ALLOWLIST
    });
  }

  function init() {
    if (state.initPromise) return state.initPromise;
    state.ready = true; // heuristics work even if the model never loads

    if (!hasTasksCtor()) {
      state.initPromise = Promise.resolve(false);
      return state.initPromise;
    }

    state.initPromise = global.FilesetResolver.forVisionTasks(wasmPath())
      .then(function (vision) {
        state.vision = vision;
        return createDetector(vision, 'GPU').catch(function () {
          return createDetector(vision, 'CPU');
        });
      })
      .then(function (det) {
        state.detector = det;
        state.modelReady = true;
        return true;
      })
      .catch(function (err) {
        state.modelReady = false;
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[SideNote] Object detector model unavailable — paper/pencil heuristics only', err);
        }
        return false;
      });

    return state.initPromise;
  }

  function waitForReady(timeoutMs) {
    timeoutMs = timeoutMs || 20000;
    if (state.initPromise) return state.initPromise;
    if (hasTasksCtor()) return init();

    return new Promise(function (resolve) {
      var started = Date.now();
      (function poll() {
        if (hasTasksCtor()) {
          init().then(resolve);
          return;
        }
        if (global._objectDetectorSource === 'none' || Date.now() - started > timeoutMs) {
          state.ready = true;
          resolve(false);
          return;
        }
        global.setTimeout(poll, 150);
      })();
    });
  }

  function tick() {
    if (!state.active) return;

    var now = Date.now();
    var video = state.video;

    if (
      !state.busy &&
      video &&
      video.readyState >= 2 &&
      now - state.lastSendMs >= FRAME_GAP_MS
    ) {
      state.lastSendMs = now;
      state.busy = true;
      var run = Promise.resolve(null);
      if (state.detector && typeof state.detector.detectForVideo === 'function') {
        try {
          run = Promise.resolve(state.detector.detectForVideo(video, now));
        } catch (e) {
          run = Promise.resolve(null);
        }
      }
      run.then(function (result) {
        onDetections(result, video);
      }).catch(function () {
        onDetections(null, video);
      }).then(function () {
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
      ensureOverlay();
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
    clearOverlay();
  }

  function getObjects() {
    if (!state.ready) return null;
    if (!state.lastTime || (Date.now() - state.lastTime) > STALE_MS) {
      return emptySummary();
    }
    return state.lastSummary;
  }

  function isReady() {
    return !!state.ready;
  }

  global.SideNoteObjects = {
    waitForReady: waitForReady,
    init: init,
    start: start,
    stop: stop,
    getObjects: getObjects,
    isReady: isReady,
    isModelReady: function () { return !!state.modelReady; }
  };
})(window);

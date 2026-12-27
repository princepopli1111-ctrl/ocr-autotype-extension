/*
 * OCR AutoTyper — offscreen document.
 *
 * The one long-lived extension page. It:
 *   - hosts the OCR engine (worker pool, models) so they are created once and reused,
 *   - crops the configured regions out of a screenshot or a live tab-capture frame,
 *   - skips regions whose pixels have not changed since the last look,
 *   - writes to the clipboard on behalf of the popup / content script.
 */
/* global OCREngine, OCRPre, MediaStreamTrackProcessor */
'use strict';

const regionState = new Map(); // `${tabId}:${key}` -> { hash, sig, result }
const streams = new Map(); // tabId -> stream state
let lastUse = Date.now();
const IDLE_CLOSE_MS = 10 * 60 * 1000;

const work = { canvas: null, ctx: null };

function workContext(w, h) {
  if (!work.canvas) {
    work.canvas = new OffscreenCanvas(w, h);
    work.ctx = work.canvas.getContext('2d', { willReadFrequently: true });
  }
  if (work.canvas.width !== w || work.canvas.height !== h) {
    work.canvas.width = w;
    work.canvas.height = h;
  }
  return work.ctx;
}

function quickHash(data) {
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < u32.length; i++) {
    a = Math.imul(a ^ u32[i], 0x01000193);
    a ^= a >>> 15;
    b = Math.imul(b + u32[i], 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0) + ':' + (b >>> 0) + ':' + u32.length;
}

async function decode(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

function publicResult(key, r, extra) {
  return Object.assign({
    key,
    text: r.text,
    confidence: r.confidence,
    mean: r.mean,
    flags: r.flags,
    notes: r.notes,
    chars: r.chars,
    lines: r.lines,
    blank: r.blank,
    cached: r.cached,
    ocrMs: Math.round(r.ms * 100) / 100,
  }, extra || {});
}

/** OCR one crop, skipping the work when the pixels are the same as last time. */
async function ocrCrop(tabId, key, img, opts, options, force) {
  const stateKey = tabId + ':' + key;
  const prev = regionState.get(stateKey);
  const optSig = (opts.charset || 'ascii') + '|' + (opts.allowed || '') + '|' + (options.verify !== false) + '|' + (options.strictness || 'standard');
  const hash = quickHash(img.data);
  if (!force && prev && prev.optSig === optSig) {
    if (prev.hash === hash) return { key, unchanged: true };
  }
  const an = OCRPre.analyze(img);
  if (!force && prev && prev.optSig === optSig && !OCRPre.hasChanged(prev.sig, an)) {
    prev.hash = hash; // same content, slightly different noise
    return { key, unchanged: true };
  }
  const result = await OCREngine.recognize(img, {
    charset: opts.charset,
    allowed: opts.allowed,
    verify: options.verify !== false,
    strictness: options.strictness || 'standard',
    analysis: an,
  });
  regionState.set(stateKey, { hash, optSig, sig: { w: an.w, h: an.h, gray: an.gray }, result });
  return publicResult(key, result);
}

/**
 * Crop + OCR several viewport regions out of one source image.
 * `source` covers the whole viewport; region rects are in CSS pixels.
 */
async function ocrRegions(tabId, source, srcW, srcH, msg) {
  const sx = srcW / msg.vw;
  const sy = srcH / msg.vh;
  const ctx = workContext(srcW, srcH);
  ctx.drawImage(source, 0, 0, srcW, srcH);
  // The page asked for proof that this picture is newer than its latest layout change.
  if (msg.marker && !markerVisible(ctx, msg.marker, sx, sy, srcW, srcH)) return { ok: true, stale: true };
  const options = msg.options || {};
  const jobs = msg.regions.map((region) => {
    const x = Math.max(0, Math.floor(region.x * sx));
    const y = Math.max(0, Math.floor(region.y * sy));
    const w = Math.min(srcW - x, Math.ceil(region.w * sx));
    const h = Math.min(srcH - y, Math.ceil(region.h * sy));
    if (w < 2 || h < 2) return Promise.resolve({ key: region.key, error: 'region-outside-view' });
    let img;
    try {
      img = ctx.getImageData(x, y, w, h);
    } catch (err) {
      return Promise.resolve({ key: region.key, error: String(err && err.message) });
    }
    return ocrCrop(tabId, region.key, img, region, options, region.force).catch((err) => ({
      key: region.key,
      error: String((err && err.message) || err),
    }));
  });
  const results = await Promise.all(jobs);
  return { ok: true, results, scale: sx };
}

/**
 * The page paints a small strip of black / white cells — [dark, light, bit2, bit1, bit0, dark] —
 * and tells us which number it encodes. A frame that shows that number was composed
 * after the strip was painted, so it also shows the layout the page measured.
 */
function markerVisible(ctx, m, sx, sy, srcW, srcH) {
  const lum = [];
  for (let i = 0; i < 6; i++) {
    const x = Math.floor((m.x + (i + 0.5) * m.cell) * sx);
    const y = Math.floor((m.y + m.cell / 2) * sy);
    if (x < 0 || y < 0 || x >= srcW || y >= srcH) return false;
    const d = ctx.getImageData(x, y, 1, 1).data;
    lum.push(0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2]);
  }
  if (lum[1] - lum[0] < 90 || lum[1] - lum[5] < 90) return false; // strip not there (yet)
  const mid = (lum[0] + lum[1]) / 2;
  const n = (lum[2] > mid ? 4 : 0) + (lum[3] > mid ? 2 : 0) + (lum[4] > mid ? 1 : 0);
  return n === m.n;
}

// ------------------------------------------------------------ live stream
function stopStream(tabId) {
  const s = streams.get(tabId);
  if (!s) return;
  streams.delete(tabId);
  s.stopped = true;
  try {
    if (s.reader) s.reader.cancel().catch(() => {});
  } catch (e) { /* ignore */ }
  try {
    if (s.frame) s.frame.close();
  } catch (e) { /* ignore */ }
  try {
    s.stream.getTracks().forEach((t) => t.stop());
  } catch (e) { /* ignore */ }
}

async function startStream(msg) {
  const tabId = msg.tabId;
  stopStream(tabId);
  const g = msg.geometry || {};
  const width = Math.max(64, Math.round((g.vw || 1280) * (g.dpr || 1)));
  const height = Math.max(64, Math.round((g.vh || 720) * (g.dpr || 1)));
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: msg.streamId,
        minWidth: width,
        maxWidth: width,
        minHeight: height,
        maxHeight: height,
        maxFrameRate: 30,
      },
    },
  });
  const track = stream.getVideoTracks()[0];
  const s = { stream, track, reader: null, frame: null, frames: 0, at: 0, atEpoch: 0, stopped: false, vw: g.vw, vh: g.vh };
  streams.set(tabId, s);
  track.addEventListener('ended', () => {
    if (streams.get(tabId) === s) stopStream(tabId);
  });
  if (typeof MediaStreamTrackProcessor === 'undefined') {
    stopStream(tabId);
    return { ok: false, error: 'MediaStreamTrackProcessor unavailable' };
  }
  const processor = new MediaStreamTrackProcessor({ track });
  s.reader = processor.readable.getReader();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await s.reader.read();
        if (done || s.stopped) {
          if (value) value.close();
          break;
        }
        if (s.frame) s.frame.close();
        s.frame = value; // keep only the newest frame
        s.frames++;
        s.at = performance.now();
        s.atEpoch = Date.now();
      }
    } catch (e) {
      // stream ended
    } finally {
      if (streams.get(tabId) === s) stopStream(tabId);
    }
  })();
  return { ok: true, streaming: true };
}

async function ocrFromStream(msg) {
  const s = streams.get(msg.tabId);
  if (!s || !s.frame) return { ok: true, needShot: true };
  const frame = s.frame;
  const fw = frame.displayWidth;
  const fh = frame.displayHeight;
  // The stream was sized for a given viewport; if the viewport changed, the
  // picture is letter-boxed and coordinates no longer line up.
  const ratioStream = fw / fh;
  const ratioView = msg.vw / msg.vh;
  if (Math.abs(ratioStream - ratioView) / ratioView > 0.01) return { ok: true, needShot: true, streamStale: true };
  let clone;
  try {
    clone = frame.clone(); // the reader may replace/close `frame` while we work
  } catch (e) {
    return { ok: true, needShot: true };
  }
  try {
    const res = await ocrRegions(msg.tabId, clone, fw, fh, msg);
    res.frameAgeMs = Math.round(performance.now() - s.at);
    res.frameAt = s.atEpoch; // lets the page reject a frame older than its latest layout change
    return res;
  } finally {
    clone.close();
  }
}

// --------------------------------------------------------------- clipboard
function copyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (e) {
    ok = false;
  }
  ta.remove();
  return ok;
}

// ---------------------------------------------------------------- messages
async function handle(msg) {
  switch (msg.type) {
    case 'INIT': {
      await OCREngine.init({
        workerUrl: chrome.runtime.getURL('offscreen/ocr-worker.js'),
        workers: msg.workers,
        verify: msg.verify !== false,
      });
      return { ok: true, info: OCREngine.info() };
    }
    case 'STATUS':
      return { ok: true, running: true, info: OCREngine.info(), streams: Array.from(streams.keys()), regions: regionState.size };
    case 'OCR_SHOT': {
      const bitmap = await decode(msg.dataUrl);
      try {
        return await ocrRegions(msg.tabId, bitmap, bitmap.width, bitmap.height, msg);
      } finally {
        bitmap.close();
      }
    }
    case 'OCR_STREAM':
      return ocrFromStream(msg);
    case 'OCR_IMAGE': {
      const bitmap = await decode(msg.dataUrl);
      try {
        const ctx = workContext(bitmap.width, bitmap.height);
        ctx.clearRect(0, 0, bitmap.width, bitmap.height);
        ctx.drawImage(bitmap, 0, 0);
        const img = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
        const result = await ocrCrop(msg.tabId, msg.key, img, msg.opts || {}, msg.options || {}, msg.force);
        return { ok: true, result };
      } finally {
        bitmap.close();
      }
    }
    case 'STREAM_START':
      return startStream(msg);
    case 'STREAM_STOP':
      stopStream(msg.tabId);
      return { ok: true };
    case 'FORGET': {
      const prefix = msg.tabId + ':';
      if (msg.keys && msg.keys.length) {
        for (const k of msg.keys) regionState.delete(prefix + k);
      } else {
        for (const k of Array.from(regionState.keys())) if (k.startsWith(prefix)) regionState.delete(k);
      }
      if (msg.stream) stopStream(msg.tabId);
      return { ok: true };
    }
    case 'COPY':
      return { ok: copyText(String(msg.text == null ? '' : msg.text)) };
    default:
      return { ok: false, error: 'unknown offscreen message: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  lastUse = Date.now();
  handle(msg).then(sendResponse, (err) => {
    sendResponse({ ok: false, error: String((err && err.message) || err) });
  });
  return true;
});

// Start loading the engine right away: the first real request should not wait for it.
OCREngine.init({ workerUrl: chrome.runtime.getURL('offscreen/ocr-worker.js') }).catch((e) => {
  console.warn('[OCR AutoTyper] OCR engine failed to start', e);
});

// Free the memory when nothing has used the engine for a while.
setInterval(() => {
  if (Date.now() - lastUse > IDLE_CLOSE_MS && streams.size === 0) window.close();
}, 60 * 1000);

/*
 * OCR AutoTyper — service worker.
 *
 * Deliberately thin and stateless (MV3 may stop it at any time). It only does
 * what a content script cannot:
 *   - owns the offscreen document that hosts the OCR engine,
 *   - takes screenshots of the visible tab (rate limited by Chrome to 2/s),
 *   - starts the optional live tab-capture stream (no rate limit, much faster),
 *   - injects the content scripts into tabs that were open before install.
 * All automation state lives in the page's content script.
 */
'use strict';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const CONTENT_FILES = [
  'content/core.js',
  'content/storage.js',
  'content/mapping.js',
  'content/recognizer.js',
  'content/typer.js',
  'content/automation.js',
  'content/picker.js',
  'content/ui.js',
  'content/content.js',
];
// chrome.tabs.captureVisibleTab is limited to 2 calls per second per extension.
const CAPTURE_MIN_GAP_MS = 510;

let creatingOffscreen = null;
let lastCaptureAt = 0;
let captureChain = Promise.resolve();
const streamRetryAt = new Map(); // tabId -> time of the last automatic stream restart

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ['WORKERS', 'USER_MEDIA', 'CLIPBOARD'],
        justification:
          'Runs the on-device OCR engine in WebAssembly workers, reads frames of the tab being automated, and copies recognised text to the clipboard.',
      })
      .catch((err) => {
        // A parallel call may have won the race.
        if (!/single offscreen|already/i.test(String(err && err.message))) throw err;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function toOffscreen(message) {
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage(Object.assign({ target: 'offscreen' }, message));
  if (response === undefined) throw new Error('OCR engine did not answer');
  return response;
}

/** Screenshot of the visible tab, serialised and spaced to respect Chrome's quota. */
function captureVisible(windowId) {
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = lastCaptureAt + CAPTURE_MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastCaptureAt = Date.now();
      try {
        return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      } catch (err) {
        const text = String(err && err.message);
        if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(text) && attempt < 2) {
          await sleep(CAPTURE_MIN_GAP_MS);
          continue;
        }
        throw err;
      }
    }
    throw new Error('screenshot failed');
  };
  const p = captureChain.then(run, run);
  captureChain = p.catch(() => {});
  return p;
}

async function startStream(tabId, geometry) {
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  return toOffscreen({ type: 'STREAM_START', tabId, streamId, geometry });
}

/** OCR a set of viewport regions of the sender's tab. */
async function ocrRegions(msg, tab) {
  if (!tab) return { ok: false, error: 'no-tab' };
  const t0 = Date.now();
  // 1) Live stream available? Then no screenshot is needed at all.
  let res = msg.forceShot ? null : await toOffscreen({
    type: 'OCR_STREAM',
    tabId: tab.id,
    regions: msg.regions,
    vw: msg.vw,
    vh: msg.vh,
    options: msg.options,
    marker: msg.marker,
  });
  if (res && res.ok && res.stale) {
    // The newest frame is older than the page's latest layout change: the page asks again.
    res.via = 'stream';
    return res;
  }
  if (res && res.ok && !res.needShot) {
    res.captureMs = 0;
    res.via = 'stream';
    res.totalMs = Date.now() - t0;
    return res;
  }
  if (res && res.streamStale) {
    // The viewport changed size under the stream: restart it (best effort, at most every 3 s).
    const last = streamRetryAt.get(tab.id) || 0;
    if (Date.now() - last > 3000) {
      streamRetryAt.set(tab.id, Date.now());
      startStream(tab.id, { vw: msg.vw, vh: msg.vh, dpr: msg.dpr }).catch(() => {});
    }
  }
  // 2) Screenshot path. captureVisibleTab captures whatever tab is in front,
  //    so it must be ours — before and after the capture.
  let live = await chrome.tabs.get(tab.id).catch(() => null);
  if (!live || !live.active) return { ok: false, error: 'tab-not-active' };
  const dataUrl = await captureVisible(live.windowId);
  const shotAt = Date.now();
  const captureMs = shotAt - t0;
  live = await chrome.tabs.get(tab.id).catch(() => null);
  if (!live || !live.active) return { ok: false, error: 'tab-not-active' };
  res = await toOffscreen({
    type: 'OCR_SHOT',
    tabId: tab.id,
    dataUrl,
    regions: msg.regions,
    vw: msg.vw,
    vh: msg.vh,
    options: msg.options,
  });
  if (res) {
    res.captureMs = captureMs;
    res.frameAt = shotAt;
    res.via = 'screenshot';
    res.totalMs = Date.now() - t0;
  }
  return res;
}

async function ensureContent(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'PING' });
    if (pong && pong.ok) return { ok: true, injected: false };
  } catch (e) {
    // Not there yet (tab was open before the extension was installed / reloaded).
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    return { ok: true, injected: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message) };
  }
}

async function handle(msg, sender) {
  switch (msg.type) {
    case 'ENGINE_INIT':
      return toOffscreen({ type: 'INIT', workers: msg.workers, verify: msg.verify });
    case 'ENGINE_STATUS':
      if (!(await chrome.offscreen.hasDocument())) return { ok: true, running: false };
      return toOffscreen({ type: 'STATUS' });
    case 'OCR_REGIONS':
      return ocrRegions(msg, sender.tab);
    case 'OCR_IMAGE':
      return toOffscreen({
        type: 'OCR_IMAGE',
        tabId: sender.tab ? sender.tab.id : -1,
        key: msg.key,
        dataUrl: msg.dataUrl,
        opts: msg.opts,
        options: msg.options,
        force: msg.force,
      });
    case 'FORGET':
      if (await chrome.offscreen.hasDocument()) {
        return toOffscreen({ type: 'FORGET', tabId: sender.tab ? sender.tab.id : msg.tabId, keys: msg.keys });
      }
      return { ok: true };
    case 'COPY':
      return toOffscreen({ type: 'COPY', text: msg.text });
    case 'STREAM_START': {
      // Must be reached from a user gesture on the extension (popup button): that
      // is what grants the tab-capture permission for this tab.
      const tabId = msg.tabId || (sender.tab && sender.tab.id);
      try {
        const res = await startStream(tabId, msg.geometry);
        return res;
      } catch (err) {
        return { ok: false, error: String(err && err.message) };
      }
    }
    case 'STREAM_STOP': {
      const tabId = msg.tabId || (sender.tab && sender.tab.id);
      if (await chrome.offscreen.hasDocument()) return toOffscreen({ type: 'STREAM_STOP', tabId });
      return { ok: true };
    }
    case 'ENSURE_CONTENT':
      return ensureContent(msg.tabId);
    case 'WHOAMI':
      return { ok: true, tabId: sender.tab ? sender.tab.id : null };
    default:
      return { ok: false, error: 'unknown message: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'bg') return false;
  handle(msg, sender).then(sendResponse, (err) => {
    sendResponse({ ok: false, error: String((err && err.message) || err) });
  });
  return true; // async response
});

// Drop per-tab OCR state and streams when a tab goes away.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  streamRetryAt.delete(tabId);
  try {
    if (await chrome.offscreen.hasDocument()) {
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'FORGET', tabId, stream: true });
    }
  } catch (e) {
    // offscreen document already gone
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason !== 'install') return;
  const stored = await chrome.storage.local.get('settings');
  if (!stored.settings) await chrome.storage.local.set({ settings: {} });
});

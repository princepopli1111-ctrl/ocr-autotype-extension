/*
 * OCR AutoTyper — content script entry point.
 *
 * Wires the modules together, resumes automation after a reload when it was
 * running (or when the site is set to start automatically), and answers the
 * popup's commands.
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.booted) return;
  OAT.booted = true;
  const { bus, Storage, Automation, UI } = OAT;

  function showHudIfWanted() {
    if (Automation.settings.showHud !== false) UI.showHud();
  }

  async function start() {
    const snap = await Automation.start();
    if (Automation.status === 'running') showHudIfWanted();
    return snap;
  }

  const commands = {
    PING: () => ({ ok: true }),

    GET_STATE: () => ({ ok: true, state: Automation.snapshot(), ui: UI.mode }),

    START: async () => ({ ok: true, state: await start() }),

    PAUSE: () => {
      Automation.pause();
      return { ok: true, state: Automation.snapshot() };
    },

    RESUME: () => {
      Automation.resume();
      return { ok: true, state: Automation.snapshot() };
    },

    STOP: () => {
      Automation.stop();
      return { ok: true, state: Automation.snapshot() };
    },

    START_CONFIG: async () => {
      await UI.openConfig();
      return { ok: true };
    },

    CLEAR_CONFIG: async () => {
      UI.closeConfig(true);
      UI.hideHud();
      await Automation.clearConfig();
      return { ok: true, state: Automation.snapshot() };
    },

    SET_AUTOSTART: async (msg) => {
      Automation.site.autoStart = !!msg.value;
      await Automation.saveSite();
      return { ok: true, state: Automation.snapshot() };
    },

    REPROCESS: (msg) => {
      Automation.reprocess(msg.key || null);
      return { ok: true };
    },

    RETRY_FAILED: () => ({ ok: true, count: Automation.retryFailed() }),

    OVERWRITE: (msg) => ({ ok: true, count: Automation.overwrite(msg.key || null) }),

    ACKNOWLEDGE: (msg) => {
      Automation.acknowledge(msg.key || null);
      return { ok: true };
    },

    APPROVE: (msg) => {
      Automation.approve(msg.key, msg.text);
      return { ok: true };
    },

    SKIP: (msg) => {
      Automation.skip(msg.key);
      return { ok: true };
    },

    RETRY_STREAM: async () => ({ ok: await Automation.retryStream() }),

    SHOW_HUD: () => {
      UI.showHud();
      return { ok: true };
    },
  };

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.target !== 'content') return false;
      const fn = commands[msg.type];
      if (!fn) {
        sendResponse({ ok: false, error: 'unknown command: ' + msg.type });
        return false;
      }
      Promise.resolve()
        .then(() => fn(msg))
        .then(sendResponse, (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
      return true; // answered asynchronously
    });
  } catch (e) {
    return; // extension context is gone; nothing to do on this page
  }

  bus.on('settings-changed', (settings) => {
    if (settings.showHud === false) UI.hideHud();
    else if (Automation.status !== 'idle') UI.showHud();
  });

  // Another tab of the same site changed the mappings: pick them up when we are not busy with them.
  bus.on('site-changed', () => {
    if (Automation.status === 'idle' && UI.mode !== 'config') Automation.load();
  });

  (async function boot() {
    const site = await Automation.load();
    const resume = Storage.getRunningFlag() || site.autoStart;
    if (resume && site.mappings.length) {
      await start();
    } else {
      Storage.setRunningFlag(false);
      // A stream left over from the page that was in this tab before is of no use now.
      OAT.send({ type: 'STREAM_STOP' });
    }
  })();
})();

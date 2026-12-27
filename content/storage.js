/*
 * OCR AutoTyper — configuration storage module.
 *
 * chrome.storage.local layout:
 *   settings            global preferences (speed, thresholds, typing behaviour)
 *   site:<origin>       mappings remembered for one website
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.Storage) return;

  const DEFAULT_SETTINGS = {
    autoType: true, // Mode A: type into the mapped field. Off => Mode B: clipboard only.
    autoCopy: false, // copy every new recognition to the clipboard
    confidenceThreshold: 80, // below this a reading counts as uncertain
    lowConfidenceAction: 'type', // 'type' = type it straight away and mark it for a check, 'hold' = ask first
    strictness: 'standard', // look-alike guard: relaxed | standard | strict
    speed: 'balanced', // turbo | balanced | careful
    pollMs: 0, // 0 = use the speed preset's interval; otherwise a custom interval for visual checks
    typingDelay: 0, // ms between characters; 0 = instant
    overwrite: false, // may we replace text we did not type ourselves?
    refill: false, // re-enter the text when the field gets emptied while the source is unchanged
    focusField: true, // focus the field while typing, like a person would
    liveCapture: true, // use the live tab stream when available (much faster than screenshots)
    showHud: true,
    autoSubmit: true, // once every mapped field is filled: press Enter, or click the site's chosen button
    submitUncertain: true, // submit even when an entry was typed from an uncertain reading
    version: 2,
  };

  const SPEED_PRESETS = {
    // `workers` is an upper bound: the engine never uses more than (CPU cores - 1).
    turbo: { verify: false, pollMs: 40, workers: 4, confirm: 0 },
    balanced: { verify: true, pollMs: 100, workers: 4, confirm: 0 },
    careful: { verify: true, pollMs: 250, workers: 2, confirm: 1 },
  };

  function siteKey() {
    if (location.protocol === 'file:') return 'site:file://' + location.pathname;
    return 'site:' + location.origin;
  }

  function get(key) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(key, (items) => {
          if (chrome.runtime.lastError) resolve(undefined);
          else resolve(items ? items[key] : undefined);
        });
      } catch (e) {
        resolve(undefined);
      }
    });
  }

  function set(key, value) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => resolve(!chrome.runtime.lastError));
      } catch (e) {
        resolve(false);
      }
    });
  }

  function remove(key) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(key, () => resolve(!chrome.runtime.lastError));
      } catch (e) {
        resolve(false);
      }
    });
  }

  function emptySite() {
    return { version: 1, mappings: [], autoStart: false, updatedAt: 0 };
  }

  OAT.Storage = {
    DEFAULT_SETTINGS,
    SPEED_PRESETS,
    siteKey,

    async getSettings() {
      const stored = (await get('settings')) || {};
      const merged = Object.assign({}, DEFAULT_SETTINGS, stored);
      if (Object.keys(stored).length && (stored.version || 1) < 2) {
        // Version 2: uncertain readings are typed at once and marked, instead of waiting for a click.
        // Applied once to settings saved by the first version; a later choice of "Ask me first" is kept.
        merged.lowConfidenceAction = 'type';
        merged.version = 2;
        await set('settings', merged);
      }
      return merged;
    },

    async saveSettings(patch) {
      const merged = Object.assign(await this.getSettings(), patch || {});
      await set('settings', merged);
      return merged;
    },

    /** Effective engine/monitor parameters for a settings object. */
    tuning(settings) {
      const preset = SPEED_PRESETS[settings.speed] || SPEED_PRESETS.balanced;
      return {
        verify: preset.verify,
        workers: preset.workers,
        confirm: preset.confirm,
        pollMs: settings.pollMs > 0 ? settings.pollMs : preset.pollMs,
      };
    },

    async getSite() {
      const stored = await get(siteKey());
      if (!stored || !Array.isArray(stored.mappings)) return emptySite();
      return Object.assign(emptySite(), stored);
    },

    async saveSite(site) {
      site.updatedAt = Date.now();
      await set(siteKey(), site);
      return site;
    },

    async clearSite() {
      await remove(siteKey());
      return emptySite();
    },

    /** Tab-scoped "automation is running" marker so a reload / in-site navigation resumes. */
    setRunningFlag(on) {
      try {
        if (on) sessionStorage.setItem('__ocr_autotyper_running', '1');
        else sessionStorage.removeItem('__ocr_autotyper_running');
      } catch (e) { /* storage blocked on this page */ }
    },

    getRunningFlag() {
      try {
        return sessionStorage.getItem('__ocr_autotyper_running') === '1';
      } catch (e) {
        return false;
      }
    },
  };

  // Keep every open tab in step when settings change in the popup.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.settings) OAT.bus.emit('settings-changed', Object.assign({}, DEFAULT_SETTINGS, changes.settings.newValue || {}));
      if (changes[siteKey()]) OAT.bus.emit('site-changed', changes[siteKey()].newValue || emptySite());
    });
  } catch (e) { /* extension context gone */ }
})();

/*
 * OCR AutoTyper — toolbar popup.
 *
 * A remote control for the content script of the active tab: it sends commands,
 * shows the live state (polled a few times per second while the popup is open)
 * and edits the global settings in chrome.storage.local.
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  const { Storage } = OAT;
  const $ = (id) => document.getElementById(id);

  let tab = null;
  let reachable = false;
  let state = null;
  let settings = Object.assign({}, Storage.DEFAULT_SETTINGS);
  let pollTimer = 0;
  let clearArmed = 0;

  const SPEED_HINTS = {
    turbo: 'One OCR model, looks every 40 ms. Fastest, with fewer cross-checks.',
    balanced: 'Two OCR models must agree, looks every 100 ms.',
    careful: 'Two models plus a second look before typing. Slowest, safest.',
  };
  const STRICT_HINTS = {
    relaxed: 'No shape checks: trust the OCR unless its two models disagree.',
    standard: 'Hold a reading when O/0, I/l/1, S/5 or B/8 cannot be told apart from shape or context.',
    strict: 'Hold every look-alike character unless its shape alone settles it.',
  };
  const LOW_HINTS = {
    type: 'Typed straight away, never waits for you. Such entries are listed under “to check”.',
    hold: 'Waits until you press “Type it” for every uncertain reading.',
  };
  const STATUS_TAGS = {
    waiting: ['waiting', ''], typing: ['typing', 'ok'], typed: ['typed', 'ok'], sent: ['sent', 'ok'], ready: ['read', 'ok'],
    review: ['asks you', 'warn'], empty: ['empty', ''], blocked: ['blocked', 'warn'], failed: ['failed', 'bad'],
    skipped: ['skipped', ''], hidden: ['paused', 'warn'], offscreen: ['not visible', 'warn'], error: ['error', 'bad'],
    'no-source': ['no text', 'bad'], 'no-dest': ['no field', 'bad'],
  };

  // ------------------------------------------------------------ messaging
  function toContent(message) {
    return new Promise((resolve) => {
      if (!tab) return resolve(null);
      try {
        chrome.tabs.sendMessage(tab.id, Object.assign({ target: 'content' }, message), (res) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(res || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function findTab() {
    const forced = Number(new URLSearchParams(location.search).get('tabId'));
    if (forced) {
      try {
        return await chrome.tabs.get(forced);
      } catch (e) {
        return null;
      }
    }
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  }

  // -------------------------------------------------------------- display
  function fmtLatency(ms) {
    if (ms == null) return '—';
    if (ms < 1) return ms.toFixed(2) + ' ms';
    if (ms < 10) return ms.toFixed(1) + ' ms';
    if (ms < 1000) return Math.round(ms) + ' ms';
    return (ms / 1000).toFixed(2) + ' s';
  }

  function readingMethod(s) {
    const kinds = new Set(s.items.map((i) => i.kind));
    if (!kinds.size) return '—';
    const parts = [];
    if (kinds.has('dom')) parts.push('Page text');
    if (kinds.has('pixels')) parts.push('Image OCR');
    if (kinds.has('shot')) {
      parts.push(s.capture === 'stream' ? 'Live screen OCR' : s.status === 'idle' ? 'Screen OCR' : 'Screenshot OCR');
    }
    return parts.join(' · ');
  }

  function setNotice(text) {
    const el = $('notice');
    el.hidden = !text;
    el.textContent = text || '';
  }

  function setNum(id, n) {
    const el = $(id);
    el.textContent = String(n);
    el.classList.toggle('nonzero', n > 0);
  }

  /** Could not be typed, or cannot be read until the user does something. */
  const isFailing = (item) => item.problem || item.status === 'offscreen' || item.status === 'hidden';
  /** Typed from an uncertain reading, or (in "ask me first" mode) waiting for a decision. */
  const isToCheck = (item) => item.review || item.flagged;

  function button(text, title, onclick, cls) {
    const b = document.createElement('button');
    b.className = cls || 'link';
    b.textContent = text;
    if (title) b.title = title;
    b.addEventListener('click', onclick);
    return b;
  }

  function rowNode(item, withAction) {
    const li = document.createElement('li');
    const t = document.createElement('div');
    t.className = 't';
    const waited = item.waited >= 1000 ? ` · waited ${fmtLatency(item.waited)} for the field` : '';
    const where = item.label + (item.detail ? ' — ' + item.detail : '') + waited;
    t.title = (item.text ? item.text + '\n' : '') + where;
    t.textContent = item.text ? item.text.replace(/\n/g, ' ⏎ ') : '—';
    const small = document.createElement('small');
    small.textContent = where;
    t.append(small);
    const [label, tone] = item.flagged ? ['check', 'warn'] : STATUS_TAGS[item.status] || [item.status, ''];
    const tag = document.createElement('span');
    tag.className = 'tag ' + tone;
    tag.textContent = label;
    let action = document.createElement('span');
    if (withAction) {
      if (item.review) action = button('Type it', 'Type this text as it was read', () => command('APPROVE', { key: item.key }));
      else if (item.canOverwrite) action = button('Overwrite', 'Replace what is in the field with this text', () => command('OVERWRITE', { key: item.key }));
      else if (item.problem) action = button('Retry', 'Read again and type again', () => command('REPROCESS', { key: item.key }));
      else if (item.flagged) action = button('OK', 'I checked it — remove from this list', () => command('ACKNOWLEDGE', { key: item.key }));
    }
    const copy = button('Copy', 'Copy this text', () => copyToClipboard(item.text, copy));
    copy.disabled = !item.text;
    li.append(t, tag, action, copy);
    return li;
  }

  function fill(list, nodes) {
    const top = list.scrollTop;
    list.replaceChildren(...nodes);
    list.scrollTop = top;
  }

  function renderItems(items) {
    $('itemsBox').hidden = !items.length;
    $('itemsCount').textContent = String(items.length);
    fill($('items'), items.slice(0, 60).map((item) => rowNode(item, false)));
  }

  /** Failed entries and entries to check, with why and what to do about them. */
  function renderIssues(s, failing, toCheck) {
    const box = $('issuesBox');
    const all = failing.concat(toCheck.filter((i) => failing.indexOf(i) === -1));
    box.hidden = !all.length;
    if (!all.length) return;
    box.classList.toggle('issues', failing.length > 0);
    $('issuesTitle').textContent = failing.length
      ? `Failed ${failing.length}` + (toCheck.length ? ` · to check ${toCheck.length}` : '')
      : `To check ${toCheck.length}`;
    const retry = $('btnRetryFailed');
    retry.hidden = !s.stats.problems;
    retry.textContent = `Retry failed (${s.stats.problems})`;
    $('btnAckAll').hidden = !toCheck.some((i) => i.flagged);

    const reasons = $('reasons');
    reasons.hidden = !failing.length;
    if (failing.length) {
      const counts = new Map();
      for (const item of failing) {
        const why = (item.detail || (STATUS_TAGS[item.status] || [item.status])[0]).replace(/“[^”]*”/g, '“…”');
        counts.set(why, (counts.get(why) || 0) + 1);
      }
      reasons.replaceChildren(...Array.from(counts).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([why, n]) => {
        const line = document.createElement('div');
        const b = document.createElement('b');
        b.textContent = n + ' × ';
        line.append(b, why);
        return line;
      }));
    }
    fill($('issues'), all.slice(0, 40).map((item) => rowNode(item, true)));
  }

  function render() {
    const s = state;
    const pill = $('status');
    const on = reachable && !!s;
    const status = on ? s.status : 'off';
    pill.className = 'pill ' + (status === 'running' ? 'running' : status === 'paused' ? 'paused' : status === 'off' ? 'off' : 'idle');
    pill.textContent = status === 'running' ? 'Running' : status === 'paused' ? 'Paused' : status === 'off' ? 'Unavailable' : 'Idle';

    $('btnConfig').disabled = !on || s.dead;
    $('btnStart').disabled = !on || s.dead || s.status !== 'idle' || !s.mappings;
    $('btnPause').disabled = !on || s.status !== 'running';
    $('btnResume').disabled = !on || s.status !== 'paused';
    $('btnStop').disabled = !on || s.status === 'idle';
    $('btnClear').disabled = !on || !s.mappings;
    $('autoStart').disabled = !on || !s.mappings;

    if (!on) {
      $('btnCopyAll').disabled = true;
      $('btnCopyLast').disabled = true;
      $('itemsBox').hidden = true;
      $('issuesBox').hidden = true;
      return;
    }

    const st = s.stats;
    const failing = s.items.filter(isFailing);
    const toCheck = s.items.filter(isToCheck);
    $('site').textContent = s.site;
    setNum('sSources', s.sources);
    setNum('sDests', s.destinations);
    setNum('sDone', st.completed);
    setNum('sFailed', failing.length);
    setNum('sHeld', toCheck.length);
    $('sRate').textContent = st.successRate == null ? '—' : st.successRate + '%';
    $('sLatency').textContent = fmtLatency(st.avgLatency);
    $('sLast').textContent = fmtLatency(st.lastLatency);
    const optional = (wrap, id, show, text) => {
      $(wrap).hidden = !show;
      if (show) $(id).textContent = text;
    };
    optional('fMin', 'sMin', st.minLatency != null, fmtLatency(st.minLatency));
    optional('fMax', 'sMax', st.maxLatency != null, fmtLatency(st.maxLatency));
    optional('fWait', 'sWait', st.maxWait >= 1000, fmtLatency(st.maxWait));
    optional('fRecovered', 'sRecovered', st.recovered > 0, String(st.recovered));
    optional('fCleared', 'sCleared', st.cleared > 0, String(st.cleared));
    optional('fSubmitted', 'sSubmitted', settings.autoSubmit !== false, String(st.submitted || 0));
    $('submitHint').textContent = s.submitButton
      ? 'When every field is filled: clicks “' + s.submitButton + '” (change it in Setup)'
      : 'When every field is filled: presses Enter. To click a button instead, pick it in Setup';
    $('sConf').textContent = st.avgConfidence != null ? st.avgConfidence + '%' : st.lastConfidence == null ? '—' : st.lastConfidence + '%';
    $('sRetries').textContent = String((st.retries || 0) + (st.autoRetries || 0));
    $('sCapture').textContent = readingMethod(s);
    renderIssues(s, failing, toCheck);

    const last = $('lastText');
    last.textContent = s.stats.lastText || 'Nothing recognised yet';
    last.classList.toggle('empty', !s.stats.lastText);
    $('btnCopyLast').disabled = !s.stats.lastText;
    $('btnCopyAll').disabled = !s.items.some((i) => i.text);
    $('autoStart').checked = !!s.autoStart;
    renderItems(s.items);

    if (s.dead) setNotice('The extension was reloaded. Refresh the page to continue.');
    else if (s.message) setNotice(s.message);
    else if (!s.mappings) setNotice('Nothing is set up on this site yet. Press “Start Configuration”, click a text, then click the field it belongs in.');
    else setNotice('');
  }

  function renderSettings() {
    $('autoType').checked = !!settings.autoType;
    $('autoSubmit').checked = settings.autoSubmit !== false;
    $('submitUncertain').checked = settings.submitUncertain !== false;
    $('submitUncertain').disabled = settings.autoSubmit === false;
    $('autoCopy').checked = !!settings.autoCopy;
    $('overwrite').checked = !!settings.overwrite;
    $('refill').checked = !!settings.refill;
    $('liveCapture').checked = !!settings.liveCapture;
    $('showHud').checked = settings.showHud !== false;
    $('threshold').value = String(settings.confidenceThreshold);
    $('thresholdOut').textContent = settings.confidenceThreshold + '%';
    $('typingDelay').value = String(settings.typingDelay);
    $('pollMs').value = String(settings.pollMs);
    segment('lowAction', settings.lowConfidenceAction);
    segment('speed', settings.speed);
    segment('strictness', settings.strictness);
    $('lowHint').textContent = LOW_HINTS[settings.lowConfidenceAction] || '';
    $('speedHint').textContent = SPEED_HINTS[settings.speed] || '';
    $('strictHint').textContent = STRICT_HINTS[settings.strictness] || '';
  }

  function segment(id, value) {
    for (const b of $(id).querySelectorAll('button')) {
      const on = b.dataset.v === value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  // -------------------------------------------------------------- actions
  async function save(patch) {
    settings = await Storage.saveSettings(patch);
    renderSettings();
  }

  async function copyToClipboard(text, button) {
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (e) {
      const res = await OAT.send({ type: 'COPY', text });
      ok = !!(res && res.ok);
    }
    if (button) {
      const before = button.dataset.label || button.textContent;
      button.dataset.label = before;
      button.textContent = ok ? 'Copied ✓' : 'Copy failed';
      setTimeout(() => {
        button.textContent = before;
      }, 1100);
    }
  }

  async function command(type, extra) {
    const res = await toContent(Object.assign({ type }, extra || {}));
    if (res && res.state) {
      state = res.state;
      render();
    } else {
      await poll();
    }
    return res;
  }

  async function poll() {
    const res = await toContent({ type: 'GET_STATE' });
    if (res && res.ok) {
      reachable = true;
      state = res.state;
    } else if (reachable) {
      reachable = false; // the page navigated away or was closed
    }
    render();
  }

  function bind() {
    $('btnConfig').addEventListener('click', async () => {
      await toContent({ type: 'START_CONFIG' });
      window.close(); // get out of the way: the next clicks belong to the page
    });
    $('btnStart').addEventListener('click', () => command('START'));
    $('btnPause').addEventListener('click', () => command('PAUSE'));
    $('btnResume').addEventListener('click', () => command('RESUME'));
    $('btnStop').addEventListener('click', () => command('STOP'));
    $('btnRetype').addEventListener('click', () => command('REPROCESS'));
    $('btnRetryFailed').addEventListener('click', () => command('RETRY_FAILED'));
    $('btnAckAll').addEventListener('click', () => command('ACKNOWLEDGE'));

    // Remember which sections the user keeps open.
    for (const id of ['itemsBox', 'settingsBox']) {
      const box = $(id);
      try {
        if (localStorage.getItem('open.' + id) === '1') box.open = true;
      } catch (e) { /* storage unavailable: sections simply start closed */ }
      box.addEventListener('toggle', () => {
        try {
          localStorage.setItem('open.' + id, box.open ? '1' : '0');
        } catch (e) { /* ignore */ }
      });
    }
    $('btnCopyAll').addEventListener('click', () => {
      const text = state ? state.items.map((i) => i.text).filter(Boolean).join('\n') : '';
      copyToClipboard(text, $('btnCopyAll'));
    });
    $('btnCopyLast').addEventListener('click', () => copyToClipboard(state && state.stats.lastText, $('btnCopyLast')));

    const clear = $('btnClear');
    clear.addEventListener('click', async () => {
      if (!clearArmed) {
        clear.classList.add('armed');
        clear.textContent = 'Click again to clear';
        clearArmed = setTimeout(() => {
          clearArmed = 0;
          clear.classList.remove('armed');
          clear.textContent = 'Clear Configuration';
        }, 3000);
        return;
      }
      clearTimeout(clearArmed);
      clearArmed = 0;
      clear.classList.remove('armed');
      clear.textContent = 'Clear Configuration';
      await command('CLEAR_CONFIG');
    });

    const toggles = ['autoType', 'autoSubmit', 'submitUncertain', 'autoCopy', 'overwrite', 'refill', 'liveCapture', 'showHud'];
    for (const id of toggles) {
      $(id).addEventListener('change', (e) => save({ [id]: e.target.checked }));
    }
    $('autoStart').addEventListener('change', (e) => command('SET_AUTOSTART', { value: e.target.checked }));

    $('threshold').addEventListener('input', (e) => {
      $('thresholdOut').textContent = e.target.value + '%';
    });
    $('threshold').addEventListener('change', (e) => save({ confidenceThreshold: Number(e.target.value) }));

    const number = (id, key, max) => {
      $(id).addEventListener('change', (e) => {
        const v = Math.min(max, Math.max(0, Math.round(Number(e.target.value) || 0)));
        save({ [key]: v });
      });
    };
    number('typingDelay', 'typingDelay', 500);
    number('pollMs', 'pollMs', 5000);

    const seg = (id, key) => {
      $(id).addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (b) save({ [key]: b.dataset.v });
      });
    };
    seg('lowAction', 'lowConfidenceAction');
    seg('speed', 'speed');
    seg('strictness', 'strictness');
  }

  // ----------------------------------------------------------------- boot
  async function boot() {
    bind();
    settings = await Storage.getSettings();
    renderSettings();
    render();

    tab = await findTab();
    const url = (tab && tab.url) || '';
    if (!tab || !/^(https?|file):/i.test(url)) {
      $('site').textContent = url ? new URL(url).protocol + '//…' : '';
      setNotice('This page cannot be automated. Open a normal web page (browser pages and the Chrome Web Store are off limits to extensions).');
      return;
    }
    const ensured = await OAT.send({ type: 'ENSURE_CONTENT', tabId: tab.id });
    if (!ensured || !ensured.ok) {
      $('site').textContent = url.replace(/^https?:\/\//, '').slice(0, 60);
      setNotice(/^file:/i.test(url)
        ? 'To use this on local files: open chrome://extensions, choose Details on OCR AutoTyper, turn on “Allow access to file URLs”, then reload this page.'
        : 'Chrome does not allow extensions to run on this page.');
      return;
    }
    // Freshly injected scripts need a moment to load their configuration.
    for (let i = 0; i < 20 && !reachable; i++) {
      await poll();
      if (!reachable) await new Promise((r) => setTimeout(r, 60));
    }
    pollTimer = setInterval(poll, 250);
    // Opening this popup is what lets Chrome grant live capture: upgrade a run that
    // is still limping along on screenshots (for example after a page reload).
    if (state && state.status !== 'idle' && state.capture === 'screenshot' && settings.liveCapture) {
      toContent({ type: 'RETRY_STREAM' });
    }
    // The site has sources that need OCR: start loading the engine while the user decides.
    if (state && state.items.some((i) => i.kind !== 'dom')) {
      const tuning = Storage.tuning(settings);
      OAT.send({ type: 'ENGINE_INIT', workers: tuning.workers, verify: tuning.verify });
    }
  }

  window.addEventListener('unload', () => clearInterval(pollTimer));
  boot();
})();

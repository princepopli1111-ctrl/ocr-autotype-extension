/*
 * OCR AutoTyper — automation module.
 *
 * The monitoring loop. For every source -> destination pair it:
 *   1. notices that the source changed  (MutationObserver for page text,
 *      pixel hash / frame polling for images, canvas and screen regions),
 *   2. gets the exact text              (DOM read or OCR),
 *   3. compares it with what it saw last (so nothing is typed twice),
 *   4. holds uncertain readings for review instead of guessing,
 *   5. types the text into the mapped field and verifies the field took it.
 *
 * Each pair is independent: its own last text, status, confidence and latency.
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.Automation) return;
  const { util, bus, Storage, Mapping, Recognizer, Typer } = OAT;

  const A = {
    status: 'idle', // idle | running | paused
    settings: Object.assign({}, Storage.DEFAULT_SETTINGS),
    tuning: Storage.tuning(Storage.DEFAULT_SETTINGS),
    site: { version: 1, mappings: [], autoStart: false },
    ctxs: [], // resolved pairs: { key, mapping, src, dst, index, kind, state }
    states: new Map(), // key -> runtime state of a pair
    dirty: true,
    stats: null,
    capture: 'none', // how screen regions are captured: none | stream | screenshot
    engine: null,
    observer: null,
    tickTimer: 0,
    pix: { timer: 0, soon: 0, since: 0, lastAt: 0, all: false },
    shot: { timer: 0, soon: 0, since: 0, busy: false, again: false, burst: 0 },
    sync: { n: 0, pending: false, since: 0, moveSeen: 0 }, // layout-change handshake with the live stream
    inDomCheck: false,
    lastMoveAt: 0,
    lastChangeEpoch: 0, // wall-clock time of the last page change we saw (mutation, scroll, resize)
    emitTimer: 0,
    message: '',
  };

  function freshStats() {
    return {
      completed: 0,
      failed: 0,
      held: 0,
      skipped: 0,
      lastText: '',
      lastConfidence: null,
      lastLatency: null,
      avgLatency: null,
      lastVia: '',
      lastBreakdown: null,
      latencies: [],
      minLatency: null,
      maxLatency: null,
      reads: 0, // new texts recognised
      confSum: 0, // OCR readings only
      confN: 0,
      retries: 0, // entries the user sent round again after a problem
      autoRetries: 0, // typing attempts repeated automatically
      recovered: 0, // failed entries that were typed correctly later
      cleared: 0, // entries the page emptied by itself after taking the text
      submitted: 0, // times the filled fields were sent (Enter or the chosen button)
      maxWait: 0, // longest time an entry waited for its field to become usable
      startedAt: Date.now(),
    };
  }
  A.stats = freshStats();

  // Sending the filled fields: only once everything mapped on the page is in place.
  A.submit = { dirty: false, timer: 0, lastAt: 0, lastSig: null, note: '' };
  const SUBMIT_KEY = '__ocr_autotyper_last_submit';

  // States in which an entry needs someone to do something before it can be typed.
  const PROBLEM = { failed: 1, error: 1, blocked: 1, 'no-dest': 1, 'no-source': 1 };

  /** An entry failed: count it once, until it is typed successfully. */
  function countFailure(st) {
    if (st.failCounted) return;
    st.failCounted = true;
    A.stats.failed++;
  }

  function newState(key, mapping, index) {
    return {
      key,
      mappingId: mapping.id,
      index,
      srcText: null, // last text seen at the source (null = never read)
      typedText: null, // last text we put into the destination
      probe: undefined,
      pixelHash: null,
      tainted: false,
      force: false,
      status: 'waiting',
      detail: '',
      confidence: null,
      flags: [],
      notes: [],
      chars: null,
      via: '',
      latency: null,
      pending: null, // { text, t0, counted, low }
      parked: null, // { text, t0, low } recognised while automatic typing was off
      review: null, // { text } waiting for the user's decision
      candidate: null, // reading waiting for a confirming second look
      typing: false,
      failCounted: false, // this entry is included in stats.failed
      leftText: null, // what a failed attempt of ours left in the field
      blockedBy: '', // '' | 'field' (disabled, hidden, missing) | 'notEmpty'
      cleared: false, // the page emptied the field itself after taking our text
      flagged: false, // typed from an uncertain reading: worth a look
      waited: 0, // ms the last entry waited for its field
      attempts: 0,
      changedAt: 0,
    };
  }

  function setStatus(st, status, detail) {
    if (st.status === status && st.detail === (detail || '')) return;
    st.status = status;
    st.detail = detail || '';
    st.changedAt = Date.now();
    emitSoon();
  }

  function emitSoon() {
    if (A.emitTimer) return;
    A.emitTimer = setTimeout(() => {
      A.emitTimer = 0;
      bus.emit('state', snapshot());
    }, 40);
  }

  // ----------------------------------------------------------- resolution
  function kindOf(mapping, st) {
    const s = mapping.source;
    if (s.type === 'region') return 'shot';
    if (s.read === 'pixels') return st.tainted ? 'shot' : 'pixels';
    return s.read === 'shot' ? 'shot' : 'dom';
  }

  function resolve() {
    A.dirty = false;
    const next = [];
    const alive = new Set();
    for (const mapping of A.site.mappings) {
      if (mapping.enabled === false) continue;
      let instances;
      try {
        instances = Mapping.instances(mapping);
      } catch (err) {
        instances = [];
      }
      for (const inst of instances) {
        let st = A.states.get(inst.key);
        if (!st) {
          st = newState(inst.key, mapping, inst.index);
          A.states.set(inst.key, st);
        }
        st.index = inst.index;
        alive.add(inst.key);
        next.push({ key: inst.key, mapping, src: inst.src, dst: inst.dst, index: inst.index, kind: kindOf(mapping, st), state: st });
      }
    }
    const gone = [];
    for (const key of Array.from(A.states.keys())) {
      if (!alive.has(key)) {
        A.states.delete(key);
        gone.push(key);
      }
    }
    if (gone.length) OAT.send({ type: 'FORGET', keys: gone });
    A.ctxs = next;
    return next;
  }

  function labelOf(ctx) {
    const m = ctx.mapping;
    const n = A.site.mappings.indexOf(m) + 1;
    const base = m.label || 'Mapping ' + n;
    return m.repeat ? `${base} · row ${ctx.index + 1}` : base;
  }

  // -------------------------------------------------------------- reading
  function sourceOpts(ctx) {
    const s = ctx.mapping.source;
    return { charset: s.charset || 'ascii', allowed: s.allowed || '' };
  }

  function toReading(r, via, captureMs) {
    return {
      text: r.text || '',
      confidence: r.confidence == null ? 0 : r.confidence,
      flags: r.flags || [],
      notes: r.notes || [],
      chars: r.chars || null,
      via,
      ocrMs: r.ocrMs || 0,
      captureMs: captureMs || 0,
      cached: !!r.cached,
    };
  }

  /** A source produced a reading. Decide whether it is new, trustworthy, and where it goes. */
  function handleReading(ctx, reading, t0) {
    const st = ctx.state;
    if (A.tuning.confirm > 0 && reading.via !== 'dom' && !st.force) {
      // Careful mode: act only once a second look shows the same pixels.
      st.candidate = { reading, t0 };
      if (reading.via === 'pixels') requestPixels(0);
      else {
        A.shot.again = true;
        requestShot(false, 0);
      }
      return;
    }
    commitReading(ctx, reading, t0);
  }

  function commitReading(ctx, reading, t0) {
    const st = ctx.state;
    const forced = st.force;
    st.force = false;
    st.candidate = null;
    const text = Recognizer.extract(reading.text, ctx.mapping.source);
    st.confidence = reading.confidence;
    st.flags = reading.flags;
    st.notes = reading.notes;
    st.chars = reading.chars;
    st.via = reading.via;

    if (text === '') {
      if (st.srcText !== '') {
        if (st.srcText !== null) A.submit.lastSig = null;
        st.srcText = '';
        st.pending = null;
        st.review = null;
        setStatus(st, 'empty', 'source is empty');
      }
      return;
    }
    if (text === st.srcText && !forced) return; // same text as before: never type twice

    if (st.srcText !== null) A.submit.lastSig = null; // the page moved on by itself
    st.srcText = text;
    st.review = null;
    A.stats.lastText = text;
    A.stats.lastConfidence = reading.confidence;
    A.stats.lastVia = reading.via;
    A.stats.reads++;
    if (reading.via !== 'dom') {
      A.stats.confSum += reading.confidence;
      A.stats.confN++;
    }
    st.breakdown = { via: reading.via, captureMs: reading.captureMs, ocrMs: reading.ocrMs, cached: reading.cached };

    const low = reading.confidence < A.settings.confidenceThreshold;
    if (low && A.settings.lowConfidenceAction === 'hold') {
      st.pending = null;
      st.review = { text, t0 };
      A.stats.held++;
      const why = reading.notes && reading.notes.length ? reading.notes[0] : 'confidence ' + reading.confidence + '%';
      setStatus(st, 'review', why);
      emitSoon();
      return;
    }
    deliver(ctx, text, t0, low);
  }

  function deliver(ctx, text, t0, low) {
    const st = ctx.state;
    if (A.settings.autoCopy) copyText(text);
    if (!A.settings.autoType) {
      st.pending = null;
      // Kept so the text is typed as soon as automatic typing is switched back on.
      st.parked = { text, t0, low: !!low };
      setStatus(st, 'ready', 'recognised — typing is off');
      emitSoon();
      return;
    }
    st.parked = null;
    st.pending = { text, t0, counted: false, low: !!low, forceOverwrite: false };
    tryType(ctx);
  }

  /** Automatic typing was switched on: type what was recognised while it was off. */
  function releaseHeld() {
    if (!A.settings.autoType) return;
    for (const ctx of A.ctxs) {
      const st = ctx.state;
      if (st.status !== 'ready' || !st.parked) continue;
      const held = st.parked;
      st.parked = null;
      st.pending = { text: held.text, t0: util.now(), counted: false, low: held.low, forceOverwrite: false };
      tryType(ctx);
    }
  }

  // --------------------------------------------------------------- typing
  const AUTO_RETRY_MS = [250, 900]; // a failed attempt is repeated by itself after these pauses

  // Time an entry spends waiting for its field (disabled, hidden, missing, not empty)
  // is tracked separately: it is not processing time.
  function waitStart(pending) {
    if (!pending.waitFrom) pending.waitFrom = util.now();
  }

  function waitEnd(pending) {
    if (pending.waitFrom) {
      pending.waited = (pending.waited || 0) + (util.now() - pending.waitFrom);
      pending.waitFrom = 0;
    }
  }

  /** One entry reached its field: the numbers. */
  function recordTyped(st, pending, method, at, cleared) {
    st.waited = pending ? pending.waited || 0 : 0;
    st.attempts = pending ? (pending.attempt || 0) + 1 : 1;
    A.stats.completed++;
    if (cleared) A.stats.cleared++;
    if (st.waited > A.stats.maxWait) A.stats.maxWait = st.waited;
    if (st.failCounted) {
      st.failCounted = false;
      A.stats.failed = Math.max(0, A.stats.failed - 1);
      A.stats.recovered++;
    }
    if (pending && method !== 'already') {
      const latency = Math.max(0, (at || util.now()) - pending.t0 - st.waited);
      st.latency = latency;
      A.stats.lastLatency = latency;
      if (A.stats.minLatency == null || latency < A.stats.minLatency) A.stats.minLatency = latency;
      if (A.stats.maxLatency == null || latency > A.stats.maxLatency) A.stats.maxLatency = latency;
      A.stats.latencies.push(latency);
      if (A.stats.latencies.length > 50) A.stats.latencies.shift();
      A.stats.avgLatency = A.stats.latencies.reduce((a, b) => a + b, 0) / A.stats.latencies.length;
      A.stats.lastBreakdown = st.breakdown || null;
    }
  }

  function finishTyped(ctx, value, method, at, cleared) {
    const st = ctx.state;
    const pending = st.pending;
    st.typedText = value;
    st.pending = null;
    st.leftText = null;
    st.blockedBy = '';
    st.cleared = !!cleared;
    st.flagged = !!(pending && pending.low);
    recordTyped(st, pending, method, at, cleared);
    const detail = st.flagged ? 'typed from an uncertain reading — please check'
      : cleared ? 'entered — the page then emptied the field itself'
        : method === 'already' ? 'field already had this text' : '';
    setStatus(st, cleared ? 'sent' : 'typed', detail);
    bus.emit('typed', { el: ctx.dst });
    if (!cleared) {
      st.typedAt = util.now();
      A.submit.dirty = true;
      scheduleSubmit();
    }
    emitSoon();
  }

  // ----------------------------------------------------------- submitting
  function scheduleSubmit() {
    clearTimeout(A.submit.timer);
    if (A.status !== 'running' || !A.settings.autoSubmit) return;
    A.submit.timer = setTimeout(trySubmit, 60);
  }

  function submitNote(text) {
    if (A.submit.note === text) return;
    A.submit.note = text;
    A.message = text;
    emitSoon();
  }

  /** Every mapped field is filled: press Enter in the last one, or click the chosen button. */
  function trySubmit() {
    const S = A.submit;
    if (!S.dirty || A.status !== 'running' || !A.settings.autoSubmit) return;
    let last = null;
    const parts = [];
    for (const ctx of A.ctxs) {
      const st = ctx.state;
      // Something is still being read, typed or waited for: not yet.
      if (st.pending || st.typing || st.reading || st.candidate || st.review) return;
      if (st.status === 'waiting' || st.status === 'typing' || st.status === 'ready' || st.status === 'offscreen'
        || st.status === 'hidden' || PROBLEM[st.status]) return;
      if (st.flagged && !A.settings.submitUncertain) {
        submitNote('Not submitted: an entry is marked “to check”. Press OK on it, or allow uncertain entries in Settings.');
        return;
      }
      if (st.status === 'typed') {
        parts.push(ctx.key + '=' + st.typedText);
        if (ctx.dst && ctx.dst.isConnected && (!last || st.typedAt > last.state.typedAt)) last = ctx;
      }
    }
    if (!last) {
      S.dirty = false; // nothing of ours is in a field (the page took it all by itself)
      return;
    }
    const wait = 400 - (util.now() - S.lastAt);
    if (S.lastAt && wait > 0) {
      S.timer = setTimeout(trySubmit, wait);
      return;
    }
    // After a reload that shows the same thing again, sending it again would loop forever.
    const sig = parts.join('\n');
    if (S.lastSig === sig) {
      S.dirty = false;
      submitNote('Not submitted again: the page shows the same text as the last submission.');
      return;
    }
    const button = A.site.submitButton ? OAT.locator.resolve(A.site.submitButton) : null;
    const res = A.site.submitButton ? Typer.clickButton(button) : Typer.pressEnter(last.dst);
    if (!res.ok) {
      submitNote('Not submitted yet: ' + res.reason + '.'); // tried again on the next check
      return;
    }
    S.dirty = false;
    S.lastAt = util.now();
    S.lastSig = sig;
    try {
      sessionStorage.setItem(SUBMIT_KEY, sig);
    } catch (e) { /* storage unavailable */ }
    A.stats.submitted++;
    if (S.note) submitNote('');
    emitSoon();
  }

  async function tryType(ctx) {
    const st = ctx.state;
    if (!st.pending || st.typing || A.status !== 'running') return;
    const pending = st.pending;
    if (pending.retryAt && util.now() < pending.retryAt) return; // an automatic retry is already scheduled
    const text = pending.text;
    const el = ctx.dst;
    const can = Typer.canType(el);
    if (!can.ok) {
      waitStart(pending);
      st.blockedBy = 'field';
      setStatus(st, el && el.isConnected ? 'blocked' : 'no-dest', can.reason);
      return;
    }
    const wanted = Typer.fit(el, text);
    const current = Typer.currentValue(el);
    if (current === wanted) {
      waitEnd(pending);
      finishTyped(ctx, wanted, 'already', 0);
      return;
    }
    // Never replace text someone else put there, unless explicitly allowed.
    if (current !== '' && !A.settings.overwrite && !pending.forceOverwrite && current !== st.typedText && current !== st.leftText) {
      waitStart(pending);
      if (!pending.counted) {
        pending.counted = true;
        A.stats.skipped++;
      }
      st.blockedBy = 'notEmpty';
      setStatus(st, 'blocked', 'field is not empty — clear it, or press Overwrite');
      return;
    }
    waitEnd(pending);
    st.blockedBy = '';
    st.typing = true;
    setStatus(st, 'typing', pending.attempt ? 'attempt ' + (pending.attempt + 1) : '');
    let res;
    try {
      res = await Typer.type(el, text, {
        delay: A.settings.typingDelay,
        focus: A.settings.focusField,
        shouldAbort: () => A.status !== 'running' || st.pending !== pending,
      });
    } catch (err) {
      res = { ok: false, value: '', method: 'none', reason: String((err && err.message) || err) };
    }
    st.typing = false;
    if (st.pending !== pending) {
      // The source moved on while we were typing (a page that takes the text and shows
      // the next one does exactly that): this entry is done, go again with the newer text.
      if (res.ok) {
        st.typedText = res.value;
        st.leftText = null;
        recordTyped(st, pending, res.method, res.at, res.cleared);
        bus.emit('typed', { el: ctx.dst });
      }
      if (st.pending) tryType(ctx);
      return;
    }
    if (res.ok) {
      finishTyped(ctx, res.value, res.method, res.at, res.cleared);
      return;
    }
    if (res.aborted) {
      setStatus(st, 'waiting', '');
      return;
    }
    st.leftText = res.value || null;
    const attempt = pending.attempt || 0;
    if (attempt < AUTO_RETRY_MS.length) {
      // Try again by itself: the page may have been busy re-drawing the field.
      const pause = AUTO_RETRY_MS[attempt];
      pending.attempt = attempt + 1;
      pending.retryAt = util.now() + pause;
      A.stats.autoRetries++;
      if (res.replaced) A.dirty = true;
      setStatus(st, 'typing', `retrying (${attempt + 1}/${AUTO_RETRY_MS.length}) — ${res.reason || 'typing failed'}`);
      setTimeout(() => {
        if (st.pending !== pending) return;
        pending.retryAt = 0;
        if (A.status !== 'running') return; // carried on by the next check after resume
        if (A.dirty) resolve();
        const current = A.ctxs.find((c) => c.state === st);
        if (current) tryType(current);
      }, pause);
      return;
    }
    st.pending = null;
    countFailure(st);
    setStatus(st, 'failed', res.reason || 'typing failed');
  }

  function retryPending() {
    for (const ctx of A.ctxs) {
      const st = ctx.state;
      if (st.pending && !st.typing) {
        if (!st.pending.counted && util.now() - st.pending.t0 > 10000 && (st.status === 'no-dest' || st.status === 'blocked')) {
          st.pending.counted = true;
          countFailure(st);
        }
        tryType(ctx);
      } else if (A.settings.refill && st.status === 'typed' && !st.cleared && st.srcText && ctx.dst && ctx.dst.isConnected
        && Typer.currentValue(ctx.dst) === '') {
        // The field was emptied (or replaced by a fresh one) while the source still shows the text.
        st.pending = { text: st.srcText, t0: util.now(), counted: false, low: false, forceOverwrite: false };
        tryType(ctx);
      }
    }
  }

  // ------------------------------------------------------------ DOM check
  function domCheck(t0) {
    if (A.status !== 'running' || A.inDomCheck) return;
    A.inDomCheck = true;
    try {
      if (A.dirty) resolve();
      for (const ctx of A.ctxs) {
        if (ctx.kind !== 'dom') continue;
        const st = ctx.state;
        if (!ctx.src || !ctx.src.isConnected) {
          if (!st.pending) setStatus(st, 'no-source', 'source element not found');
          continue;
        }
        const probe = Recognizer.domProbe(ctx.src);
        if (probe === st.probe && !st.force) continue; // nothing changed
        st.probe = probe;
        const text = Recognizer.readDom(ctx.src);
        handleReading(ctx, { text, confidence: 100, flags: [], notes: [], chars: null, via: 'dom', ocrMs: 0, captureMs: 0 }, t0);
      }
      retryPending();
    } finally {
      A.inDomCheck = false;
    }
  }

  // -------------------------------------------------------- visual checks
  // Two independent loops, so a slow screen capture never holds up image sources:
  //   pixels  <img>/<canvas> pixels read directly; one OCR in flight per source
  //   shot    one capture for all screen regions
  const settled = () => util.now() - A.lastMoveAt > 120;
  const SYNC_GIVE_UP_MS = 450; // no synchronised live frame by then: take a screenshot instead
  const has = (kind) => A.ctxs.some((c) => c.kind === kind);
  const ocrOptions = () => ({ verify: A.tuning.verify, strictness: A.settings.strictness });

  function confirmStable(ctx) {
    const st = ctx.state;
    if (st.candidate) {
      const c = st.candidate;
      st.candidate = null;
      commitReading(ctx, c.reading, c.t0);
    }
  }

  function ocrError(ctx, error) {
    const st = ctx.state;
    st.pixelHash = null;
    st.errorAt = util.now();
    const nice = /extension-reloaded/.test(error) ? 'extension was reloaded — refresh this page'
      : /tab-not-active/.test(error) ? 'tab is in the background'
        : 'OCR error: ' + error;
    setStatus(st, /tab-not-active/.test(error) ? 'hidden' : 'error', nice);
  }

  /** Images and canvases: read their pixels directly — no screenshot needed. */
  function pixelCycle() {
    const L = A.pix;
    clearTimeout(L.soon);
    L.soon = 0;
    clearTimeout(L.timer);
    if (A.status !== 'running') return;
    const now = util.now();
    const t0 = L.since || now; // when the change was first noticed
    L.since = 0;
    L.lastAt = now;
    const everything = L.all; // also re-read <img> sources whose address did not change
    L.all = false;
    try {
      if (A.dirty) resolve();
      const options = ocrOptions();
      for (const ctx of A.ctxs) {
        if (ctx.kind !== 'pixels') continue;
        const st = ctx.state;
        const el = ctx.src;
        if (!el || !el.isConnected) {
          if (!st.pending) setStatus(st, 'no-source', 'source element not found');
          continue;
        }
        if (st.reading) {
          if (now - st.readingAt < 60000) { // a long queue is not a lost answer: never send it twice
            st.readAgain = true; // look again as soon as the current answer is in
            continue;
          }
          st.reading = false; // that answer is never coming
        }
        if (st.errorAt && now - st.errorAt < 1000) continue; // do not hammer a failing source
        if (el.tagName === 'IMG') {
          // An <img> only changes when its address does, or when a load event says so.
          const address = el.currentSrc || el.src || '';
          if (!everything && !st.force && st.pixelHash && st.imgAddress === address) {
            confirmStable(ctx);
            continue;
          }
          st.imgAddress = address;
        }
        const grab = Recognizer.grabPixels(el, st.force ? null : st.pixelHash);
        if (grab.tainted) {
          st.tainted = true; // cross-origin pixels: fall back to the screen
          ctx.kind = 'shot';
          requestShot(false);
          continue;
        }
        if (grab.notReady) {
          st.imgAddress = null;
          continue;
        }
        if (grab.unchanged) {
          confirmStable(ctx);
          continue;
        }
        st.pixelHash = grab.hash;
        st.reading = true;
        st.readingAt = now;
        OAT.send({
          type: 'OCR_IMAGE', key: ctx.key, dataUrl: grab.dataUrl, opts: sourceOpts(ctx), options, force: true,
        }).then((res) => {
          st.reading = false;
          if (A.status === 'idle' || A.states.get(ctx.key) !== st) return;
          if (!res || !res.ok) ocrError(ctx, (res && res.error) || 'no answer');
          else if (res.result.error) ocrError(ctx, res.result.error);
          else {
            st.errorAt = 0;
            handleReading(ctx, toReading(res.result, 'pixels', 0), t0);
          }
          if (st.readAgain) {
            st.readAgain = false;
            requestPixels();
          }
        });
      }
    } catch (err) {
      console.warn('[OCR AutoTyper] image check failed', err);
    }
    schedulePixels();
  }

  /** Resolves once the browser has painted the page as it is laid out right now. */
  function painted() {
    return new Promise((done) => {
      let over = false;
      const finish = () => {
        if (!over) {
          over = true;
          done();
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 120); // animation frames pause in background tabs
    });
  }

  const sameRect = (a, b) => !!a && !!b && Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1
    && Math.abs(a.w - b.w) <= 1 && Math.abs(a.h - b.h) <= 1;

  /** Screen regions: one capture (live frame or screenshot) for all of them. */
  async function shotCycle() {
    const L = A.shot;
    clearTimeout(L.soon);
    L.soon = 0;
    clearTimeout(L.timer);
    if (A.status !== 'running') return;
    if (L.busy) {
      L.again = true;
      return;
    }
    L.busy = true;
    L.again = false;
    const t0 = L.since || util.now();
    L.since = 0;
    try {
      if (A.dirty) resolve();
      if (!has('shot')) return;
      // Right after a page change, measure only once that change has reached the screen.
      if (Date.now() - A.lastChangeEpoch < 100) {
        await painted();
        if (A.status !== 'running') return;
        if (A.dirty) resolve();
      }
      const shots = A.ctxs.filter((c) => c.kind === 'shot');
      if (!shots.length) return;
      if (document.visibilityState !== 'visible') {
        for (const ctx of shots) if (!ctx.state.pending) setStatus(ctx.state, 'hidden', 'tab is in the background');
        return;
      }
      if (!settled()) {
        L.again = true; // the page is scrolling / resizing: look when it stops
        return;
      }
      const regions = [];
      const rects = new Map();
      const byKey = new Map();
      let moved = A.sync.moveSeen !== A.lastMoveAt; // the page scrolled or was resized
      A.sync.moveSeen = A.lastMoveAt;
      for (const ctx of shots) {
        const rect = Recognizer.shotRect(ctx);
        if (!rect) {
          if (!ctx.state.pending) setStatus(ctx.state, 'no-source', 'source not found on the page');
          continue;
        }
        if (!util.inViewport(rect)) {
          if (!ctx.state.pending) setStatus(ctx.state, 'offscreen', 'source is not fully visible — scroll it into view');
          continue;
        }
        const st = ctx.state;
        // A source that moved or resized: a live frame from before that moment shows
        // the old layout and must not be cut with the new box.
        if (!sameRect(st.rect, rect)) moved = true;
        st.rect = rect;
        rects.set(ctx.key, rect);
        byKey.set(ctx.key, ctx);
        const o = sourceOpts(ctx);
        const reread = st.reread;
        st.reread = false;
        regions.push({
          key: ctx.key, x: rect.x, y: rect.y, w: rect.w, h: rect.h, charset: o.charset, allowed: o.allowed,
          force: st.force || reread || st.srcText === null,
        });
      }
      if (!regions.length) return;

      // Live frames arrive on their own clock. After a layout change, paint a small
      // marker and use only a frame that shows it: that frame is provably newer.
      let marker = null;
      let forceShot = false;
      const S = A.sync;
      if (A.capture === 'stream' && OAT.UI && OAT.UI.syncMark) {
        if (moved) {
          S.n = (S.n + 1) % 8;
          if (!S.pending) S.since = util.now();
          S.pending = true;
        }
        if (S.pending) {
          if (util.now() - S.since > SYNC_GIVE_UP_MS) forceShot = true;
          else marker = OAT.UI.syncMark(S.n, Array.from(rects.values()));
        }
      }
      const res = await OAT.send({
        type: 'OCR_REGIONS', regions, vw: window.innerWidth, vh: window.innerHeight,
        dpr: window.devicePixelRatio || 1, options: ocrOptions(), marker, forceShot,
      });
      if (A.status === 'idle') return;
      if (res && res.ok && res.stale) {
        for (const r of regions) byKey.get(r.key).state.reread = true;
        L.again = true; // the synchronised frame has not arrived yet
        return;
      }
      if (S.pending && res && res.ok) {
        S.pending = false;
        if (OAT.UI && OAT.UI.syncMarkOff) OAT.UI.syncMarkOff();
      }
      if (!res || !res.ok) {
        for (const r of regions) ocrError(byKey.get(r.key), (res && res.error) || 'no answer');
        return;
      }
      if (res.via && A.capture !== res.via) {
        A.capture = res.via;
        emitSoon();
      }
      for (const r of res.results || []) {
        const ctx = byKey.get(r.key);
        if (!ctx || A.states.get(ctx.key) !== ctx.state) continue;
        if (r.error) {
          ocrError(ctx, r.error);
          continue;
        }
        // The capture is only valid if the source did not move meanwhile.
        const st = ctx.state;
        if (!sameRect(Recognizer.shotRect(ctx), rects.get(r.key))) {
          st.reread = true;
          L.again = true;
          continue;
        }

        if (r.unchanged) {
          if (ctx.state.status === 'hidden' || ctx.state.status === 'offscreen' || ctx.state.status === 'error') {
            setStatus(ctx.state, ctx.state.typedText != null ? 'typed' : 'waiting', '');
          }
          confirmStable(ctx);
          continue;
        }
        handleReading(ctx, toReading(r, res.via || 'screenshot', res.captureMs), t0);
      }
      retryPending();
    } catch (err) {
      console.warn('[OCR AutoTyper] screen check failed', err);
    } finally {
      L.busy = false;
      scheduleShot();
    }
  }

  function schedulePixels() {
    const L = A.pix;
    clearTimeout(L.timer);
    if (A.status !== 'running' || !has('pixels')) return;
    L.timer = setTimeout(pixelCycle, A.tuning.pollMs);
  }

  function scheduleShot() {
    const L = A.shot;
    clearTimeout(L.timer);
    if (A.status !== 'running' || !has('shot')) return;
    let delay = A.tuning.pollMs;
    if (L.again) delay = 16;
    else if (L.burst > 0) {
      // Right after a page change the new picture may still be on its way to us.
      L.burst--;
      delay = 16;
    }
    L.timer = setTimeout(shotCycle, delay);
  }

  function requestPixels(since) {
    const L = A.pix;
    if (A.status !== 'running' || !has('pixels')) return;
    if (since && !L.since) L.since = since;
    if (L.soon) return;
    // Canvas pixels are readable the moment the page has drawn them.
    L.soon = setTimeout(pixelCycle, Math.max(0, L.lastAt + 12 - util.now()));
  }

  function requestShot(burst, since) {
    const L = A.shot;
    if (A.status !== 'running' || !has('shot')) return;
    if (since && !L.since) L.since = since;
    if (burst) L.burst = 6;
    if (L.soon) return;
    L.soon = setTimeout(shotCycle, 0); // the cycle itself waits for the next paint
  }

  /** Something on the page changed: look again right away. */
  function requestVisual(since, everything) {
    if (A.status !== 'running') return;
    if (everything) A.pix.all = true;
    requestPixels(since);
    requestShot(true, since);
  }

  // ------------------------------------------------------------ observers
  function onMutations(records) {
    if (A.status !== 'running') return;
    const t0 = util.now();
    let structural = false;
    let textual = false;
    let visual = false;
    for (const r of records) {
      const target = r.target;
      if (target && target.id === 'ocr-autotyper-root') continue;
      A.lastChangeEpoch = Date.now();
      if (r.type === 'childList') {
        structural = true;
        textual = true;
        visual = true;
      } else if (r.type === 'characterData') {
        textual = true;
        visual = true;
      } else {
        visual = true;
      }
    }
    if (structural) A.dirty = true;
    if (textual) domCheck(t0);
    else if (visual) retryPending(); // a field may just have become enabled / visible
    if (visual) requestVisual(t0, false);
  }

  function onFieldEvent() {
    if (A.status !== 'running') return;
    // Source inputs changed, or the user cleared a blocked destination.
    domCheck(util.now());
  }

  function onMove() {
    A.lastMoveAt = util.now();
    A.lastChangeEpoch = Date.now();
  }

  function onLoadCapture(e) {
    if (e.target && e.target.tagName === 'IMG') requestVisual(util.now(), true);
  }

  function onVisibility() {
    if (document.visibilityState === 'visible' && A.status === 'running') {
      A.lastMoveAt = 0;
      requestVisual(0, true);
      domCheck(util.now());
    }
  }

  function attach() {
    if (A.observer) return;
    A.observer = new MutationObserver(onMutations);
    A.observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'href', 'class', 'style', 'hidden', 'disabled', 'readonly', 'value'],
    });
    document.addEventListener('input', onFieldEvent, true);
    document.addEventListener('change', onFieldEvent, true);
    document.addEventListener('load', onLoadCapture, true);
    window.addEventListener('scroll', onMove, { capture: true, passive: true });
    window.addEventListener('resize', onMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    A.tickTimer = setInterval(tick, 500);
  }

  function detach() {
    if (A.observer) {
      A.observer.disconnect();
      A.observer = null;
    }
    document.removeEventListener('input', onFieldEvent, true);
    document.removeEventListener('change', onFieldEvent, true);
    document.removeEventListener('load', onLoadCapture, true);
    window.removeEventListener('scroll', onMove, { capture: true });
    window.removeEventListener('resize', onMove);
    document.removeEventListener('visibilitychange', onVisibility);
    clearInterval(A.tickTimer);
    stopLoops();
  }

  function stopLoops() {
    for (const L of [A.pix, A.shot]) {
      clearTimeout(L.timer);
      clearTimeout(L.soon);
      L.soon = 0;
      L.since = 0;
    }
    A.sync.pending = false;
    if (OAT.UI && OAT.UI.syncMarkOff) OAT.UI.syncMarkOff();
  }

  /** Safety net: catches changes that fire no event (e.g. a script setting input.value). */
  function tick() {
    if (A.status !== 'running') return;
    A.dirty = true;
    domCheck(util.now());
    // Keeps the visual loops alive when sources appear later, and re-reads <img> sources.
    requestVisual(0, true);
    if (A.submit.dirty) scheduleSubmit();
    emitSoon();
  }

  // -------------------------------------------------------------- control
  async function copyText(text) {
    try {
      if (document.hasFocus() && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through to the extension-side copy */ }
    const res = await OAT.send({ type: 'COPY', text });
    return !!(res && res.ok);
  }

  async function prepareEngine() {
    const needsOcr = A.ctxs.some((c) => c.kind !== 'dom');
    if (!needsOcr) {
      A.capture = 'none';
      return;
    }
    const res = await OAT.send({ type: 'ENGINE_INIT', workers: A.tuning.workers, verify: A.tuning.verify });
    A.engine = res && res.ok ? res.info : null;
    if (!res || !res.ok) A.message = 'OCR engine failed to start: ' + ((res && res.error) || 'unknown error');
    if (A.ctxs.some((c) => c.kind === 'shot' || c.kind === 'pixels')) {
      A.capture = 'screenshot';
      if (A.settings.liveCapture && A.ctxs.some((c) => c.kind === 'shot')) {
        const s = await OAT.send({
          type: 'STREAM_START',
          geometry: { vw: window.innerWidth, vh: window.innerHeight, dpr: window.devicePixelRatio || 1 },
        });
        if (s && s.ok) A.capture = 'stream';
      }
    }
  }

  const Automation = (OAT.Automation = {
    get status() {
      return A.status;
    },
    get site() {
      return A.site;
    },
    get settings() {
      return A.settings;
    },

    async load() {
      A.settings = await Storage.getSettings();
      A.tuning = Storage.tuning(A.settings);
      A.site = await Storage.getSite();
      A.dirty = true;
      return A.site;
    },

    async saveSite() {
      await Storage.saveSite(A.site);
      A.dirty = true;
      emitSoon();
    },

    async setSettings(patch) {
      const before = A.tuning;
      A.settings = await Storage.saveSettings(patch);
      A.tuning = Storage.tuning(A.settings);
      if (A.status !== 'idle' && (before.verify !== A.tuning.verify || before.workers !== A.tuning.workers)) {
        OAT.send({ type: 'ENGINE_INIT', workers: A.tuning.workers, verify: A.tuning.verify });
      }
      if (A.status === 'running') {
        retryPending();
        schedulePixels();
        scheduleShot();
      }
      emitSoon();
      return A.settings;
    },

    applySettings(settings) {
      A.settings = settings;
      A.tuning = Storage.tuning(settings);
      emitSoon();
    },

    async start() {
      if (A.status === 'running') return snapshot();
      await this.load();
      if (!A.site.mappings.length) {
        A.message = 'Nothing is configured for this site yet.';
        emitSoon();
        return snapshot();
      }
      A.message = '';
      A.states.clear();
      A.stats = freshStats();
      A.submit.dirty = false;
      A.submit.lastAt = 0;
      A.submit.note = '';
      try {
        A.submit.lastSig = sessionStorage.getItem(SUBMIT_KEY);
      } catch (e) {
        A.submit.lastSig = null;
      }
      resolve();
      A.status = 'running';
      Storage.setRunningFlag(true);
      attach();
      emitSoon();
      // Page text needs no engine: handle it right now, start the OCR side in parallel.
      domCheck(util.now());
      await prepareEngine();
      if (A.status === 'running') {
        pixelCycle();
        shotCycle();
      }
      emitSoon();
      return snapshot();
    },

    pause() {
      if (A.status !== 'running') return;
      A.status = 'paused';
      stopLoops();
      emitSoon();
    },

    resume() {
      if (A.status !== 'paused') return;
      A.status = 'running';
      A.dirty = true;
      A.pix.all = true;
      domCheck(util.now());
      pixelCycle();
      shotCycle();
      emitSoon();
    },

    stop() {
      if (A.status === 'idle') return;
      A.status = 'idle';
      detach();
      Storage.setRunningFlag(false);
      for (const st of A.states.values()) {
        st.pending = null;
        st.candidate = null;
      }
      clearTimeout(A.submit.timer);
      A.submit.dirty = false;
      try {
        sessionStorage.removeItem(SUBMIT_KEY); // stopping by hand ends the "same as last time" guard
      } catch (e) { /* ignore */ }
      OAT.send({ type: 'STREAM_STOP' });
      A.capture = 'none';
      emitSoon();
    },

    /**
     * Try to switch screen reading from screenshots to the live stream. Chrome only
     * allows that right after the user opened the extension's popup on this tab.
     */
    async retryStream() {
      if (A.status === 'idle' || A.capture === 'stream' || !A.settings.liveCapture || !has('shot')) return false;
      const s = await OAT.send({
        type: 'STREAM_START',
        geometry: { vw: window.innerWidth, vh: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      });
      if (!s || !s.ok) return false;
      A.capture = 'stream';
      emitSoon();
      return true;
    },

    /** Read again and re-type, even though the source text is the same. */
    reprocess(key, onlyProblems) {
      let n = 0;
      for (const ctx of A.ctxs) {
        if (key && ctx.key !== key) continue;
        const st = ctx.state;
        const problem = !!PROBLEM[st.status];
        if (onlyProblems && !problem) continue;
        if (problem) A.stats.retries++;
        st.force = true;
        st.probe = undefined;
        st.pixelHash = null;
        st.review = null;
        st.errorAt = 0;
        n++;
      }
      if (!n) return 0;
      if (A.status === 'running') {
        A.pix.all = true;
        domCheck(util.now());
        pixelCycle();
        shotCycle();
      }
      emitSoon();
      return n;
    },

    /** Send every entry that failed or is blocked round again. @returns {number} how many */
    retryFailed() {
      return this.reprocess(null, true);
    },

    /**
     * The user allows replacing what is in the field, for this entry (or every blocked one).
     * @returns {number} how many entries this applied to
     */
    overwrite(key) {
      let n = 0;
      for (const ctx of A.ctxs) {
        if (key && ctx.key !== key) continue;
        const st = ctx.state;
        if (!st.pending || st.blockedBy !== 'notEmpty') continue;
        st.pending.forceOverwrite = true;
        A.stats.retries++;
        n++;
        tryType(ctx);
      }
      emitSoon();
      return n;
    },

    /** The user has looked at an entry typed from an uncertain reading (or at all of them). */
    acknowledge(key) {
      for (const ctx of A.ctxs) {
        if (!key || ctx.key === key) ctx.state.flagged = false;
      }
      if (A.submit.dirty) scheduleSubmit();
      emitSoon();
    },

    /** Accept a held reading (optionally corrected by the user) and type it. */
    approve(key, text) {
      const ctx = A.ctxs.find((c) => c.key === key);
      if (!ctx || !ctx.state.review) return;
      const st = ctx.state;
      const value = text != null && text !== '' ? String(text) : st.review.text;
      st.review = null;
      st.srcText = st.srcText == null ? value : st.srcText;
      st.pending = { text: value, t0: util.now(), counted: false, low: false, forceOverwrite: false };
      if (A.settings.autoCopy) copyText(value);
      tryType(ctx);
      emitSoon();
    },

    skip(key) {
      const ctx = A.ctxs.find((c) => c.key === key);
      if (!ctx) return;
      ctx.state.review = null;
      ctx.state.pending = null;
      setStatus(ctx.state, 'skipped', 'skipped by you');
    },

    async copy(key) {
      const ctx = A.ctxs.find((c) => c.key === key);
      const text = ctx ? (ctx.state.review ? ctx.state.review.text : ctx.state.srcText) || '' : '';
      return text ? copyText(text) : false;
    },

    async copyAll() {
      const lines = A.ctxs.map((c) => (c.state.review ? c.state.review.text : c.state.srcText) || '').filter(Boolean);
      if (!lines.length) return false;
      return copyText(lines.join('\n'));
    },

    copyText,

    async clearConfig() {
      this.stop();
      A.site = await Storage.clearSite();
      A.states.clear();
      A.ctxs = [];
      A.dirty = true;
      OAT.send({ type: 'FORGET' });
      emitSoon();
    },

    /**
     * One-off reading of a mapping's source (used by the configuration preview / Test button).
     * @returns {Promise<{ok:boolean, text?:string, raw?:string, confidence?:number, flags?:string[], notes?:string[], via?:string, error?:string}>}
     */
    async readOnce(mapping) {
      const inst = Mapping.instances(mapping)[0];
      if (!inst) return { ok: false, error: 'source not found' };
      const source = mapping.source;
      const fake = { tainted: false };
      let kind = kindOf(mapping, fake);
      const options = { verify: A.tuning.verify, strictness: A.settings.strictness };
      const opts = { charset: source.charset || 'ascii', allowed: source.allowed || '' };
      const done = (r, via) => ({
        ok: true,
        raw: r.text,
        text: Recognizer.extract(r.text, source),
        confidence: r.confidence,
        flags: r.flags || [],
        notes: r.notes || [],
        chars: r.chars || null,
        via,
        ocrMs: r.ocrMs,
      });
      if (kind === 'dom') {
        if (!inst.src) return { ok: false, error: 'source element not found' };
        return done({ text: Recognizer.readDom(inst.src), confidence: 100 }, 'dom');
      }
      await OAT.send({ type: 'ENGINE_INIT', workers: A.tuning.workers, verify: A.tuning.verify });
      if (kind === 'pixels') {
        if (!inst.src) return { ok: false, error: 'source element not found' };
        const grab = Recognizer.grabPixels(inst.src, null);
        if (grab.dataUrl) {
          const res = await OAT.send({ type: 'OCR_IMAGE', key: 'test:' + mapping.id, dataUrl: grab.dataUrl, opts, options, force: true });
          if (!res || !res.ok || res.result.error) return { ok: false, error: (res && (res.error || (res.result && res.result.error))) || 'OCR failed' };
          return done(res.result, 'pixels');
        }
        if (grab.notReady) return { ok: false, error: 'image has not loaded yet' };
        kind = 'shot';
      }
      const ctx = { mapping, src: inst.src };
      const rect = Recognizer.shotRect(ctx);
      if (!rect) return { ok: false, error: 'source not found on the page' };
      if (!util.inViewport(rect)) return { ok: false, error: 'source is not fully visible — scroll it into view' };
      // Our own overlays must not be in the picture.
      if (OAT.UI && OAT.UI.hideForCapture) await OAT.UI.hideForCapture();
      let res;
      try {
        res = await OAT.send({
          type: 'OCR_REGIONS',
          regions: [{ key: 'test:' + mapping.id, x: rect.x, y: rect.y, w: rect.w, h: rect.h, charset: opts.charset, allowed: opts.allowed, force: true }],
          vw: window.innerWidth,
          vh: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
          options,
        });
      } finally {
        if (OAT.UI && OAT.UI.showAfterCapture) OAT.UI.showAfterCapture();
      }
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'capture failed' };
      const r = res.results && res.results[0];
      if (!r || r.error) return { ok: false, error: (r && r.error) || 'OCR failed' };
      return done(r, res.via || 'screenshot');
    },

    /** Screen rectangles currently being captured (the on-page panel keeps clear of them). */
    captureRects() {
      const out = [];
      for (const ctx of A.ctxs) {
        if (ctx.kind !== 'shot') continue;
        const rect = Recognizer.shotRect(ctx);
        if (rect) out.push(rect);
      }
      return out;
    },

    snapshot,
  });

  function snapshot() {
    if (A.dirty && A.status !== 'running') {
      try {
        resolve();
      } catch (e) { /* page not ready */ }
    }
    const items = A.ctxs.map((ctx) => {
      const st = ctx.state;
      return {
        key: ctx.key,
        mappingId: ctx.mapping.id,
        label: labelOf(ctx),
        kind: ctx.kind,
        text: st.review ? st.review.text : st.srcText || '',
        typed: st.typedText,
        status: st.status,
        detail: st.detail,
        confidence: st.confidence,
        flags: st.flags,
        notes: st.notes,
        chars: st.chars,
        via: st.via,
        latency: st.latency,
        review: !!st.review,
        problem: !!PROBLEM[st.status],
        flagged: !!st.flagged && (st.status === 'typed' || st.status === 'sent'),
        canOverwrite: st.status === 'blocked' && st.blockedBy === 'notEmpty' && !!st.pending,
        waited: st.waited || 0,
        attempts: st.attempts || 0,
        hasSource: ctx.mapping.source.type === 'region' ? true : !!ctx.src,
        hasDest: !!(ctx.dst && ctx.dst.isConnected),
      };
    });
    const s = A.stats;
    return {
      status: A.status,
      dead: OAT.dead,
      message: A.message,
      site: Storage.siteKey().replace(/^site:/, ''),
      mappings: A.site.mappings.length,
      sources: items.length,
      destinations: items.filter((i) => i.hasDest).length,
      autoStart: !!A.site.autoStart,
      submitButton: A.site.submitButton ? (A.site.submitButton.label || 'chosen button') : '',
      capture: A.capture,
      stats: {
        completed: s.completed,
        failed: s.failed,
        held: items.filter((i) => i.review).length,
        skipped: s.skipped,
        problems: items.filter((i) => i.problem).length,
        flagged: items.filter((i) => i.flagged).length,
        retries: s.retries,
        autoRetries: s.autoRetries,
        recovered: s.recovered,
        cleared: s.cleared,
        submitted: s.submitted,
        maxWait: s.maxWait,
        reads: s.reads,
        successRate: s.completed + s.failed ? Math.round((s.completed / (s.completed + s.failed)) * 100) : null,
        lastText: s.lastText,
        lastConfidence: s.lastConfidence,
        avgConfidence: s.confN ? Math.round(s.confSum / s.confN) : null,
        lastLatency: s.lastLatency,
        avgLatency: s.avgLatency,
        minLatency: s.minLatency,
        maxLatency: s.maxLatency,
        startedAt: s.startedAt,
        lastVia: s.lastVia,
        lastBreakdown: s.lastBreakdown,
      },
      settings: A.settings,
      tuning: A.tuning,
      items,
    };
  }

  bus.on('settings-changed', (settings) => {
    const before = A.tuning;
    Automation.applySettings(settings);
    if (A.status !== 'idle' && (before.verify !== A.tuning.verify || before.workers !== A.tuning.workers)) {
      OAT.send({ type: 'ENGINE_INIT', workers: A.tuning.workers, verify: A.tuning.verify });
    }
    if (A.status === 'running') {
      releaseHeld();
      retryPending();
      schedulePixels();
      scheduleShot();
      if (A.submit.dirty) scheduleSubmit();
    }
  });

  bus.on('dead', () => {
    A.status = 'idle';
    detach();
    A.message = 'The extension was reloaded. Refresh this page to continue.';
    bus.emit('state', snapshot());
  });

  window.addEventListener('pagehide', () => {
    if (A.status !== 'idle') OAT.send({ type: 'FORGET' });
  });
})();

/*
 * OCR AutoTyper — OCR engine module.
 *
 * Pixels in, exact text + per-character confidence out.
 *
 *   crop ──► analyse & segment lines ──► line tensors ──► worker pool
 *                                                         ├─ primary  (PP-OCRv5 English)
 *                                                         └─ verifier (PP-OCRv4 English, independent model)
 *        ◄── merge: agree => trusted, disagree => flagged
 *        ◄── look-alike guard (I/l/1, O/0, case twins)
 *
 * Exactness rules:
 *   - No dictionary, no spell-check, no case folding, no normalisation. Ever.
 *   - A character both models read the same way is trusted; a character they
 *     read differently is flagged, not guessed.
 *   - Known content types (digits only, letters only, ...) constrain the
 *     decoder itself, which removes O/0 and I/l/1 confusion at the source.
 *
 * Speed:
 *   - Workers and models are created once and reused.
 *   - Identical pixels are answered from a cache in microseconds.
 *   - Primary and verifier run in parallel on different workers.
 *
 * Classic script, loaded in the offscreen document. Exposes `OCREngine`.
 */
(function (root) {
  'use strict';

  const Pre = root.OCRPre;
  const Guard = root.OCRLookalike;

  const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const LOWER = 'abcdefghijklmnopqrstuvwxyz';
  const DIGITS = '0123456789';
  const PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
  const CHARSETS = {
    ascii: UPPER + LOWER + DIGITS + PUNCT, // English letters, digits, punctuation (default)
    full: '', // everything the primary model knows (adds symbols such as © € ™)
    alnum: UPPER + LOWER + DIGITS,
    letters: UPPER + LOWER,
    upper: UPPER,
    lower: LOWER,
    digits: DIGITS,
    upperdigits: UPPER + DIGITS,
    lowerdigits: LOWER + DIGITS,
  };
  const VERIFIER_CHARS = new Set(Array.from(UPPER + LOWER + DIGITS + PUNCT + ' '));

  const pool = {
    slots: [],
    high: [],
    low: [],
    pending: new Map(),
    nextId: 1,
    wanted: 0,
    workerUrl: '',
    models: ['primary'],
    growing: null,
    jobs: 0,
    failed: null,
  };

  // ---------------------------------------------------------------- caching
  const lineCache = new Map(); // model|allowed|hash -> decoded chars
  const cropCache = new Map(); // options|hash -> final result
  const LINE_CACHE_MAX = 600;
  const CROP_CACHE_MAX = 300;
  const stats = { lineHits: 0, cropHits: 0, runs: 0 };

  /** Two independent 32-bit hashes over a word view => 64-bit key (collisions are not an option). */
  function hashWords(u32, salt) {
    let a = 0x811c9dc5 ^ salt;
    let b = 0x9e3779b9 + salt;
    for (let i = 0; i < u32.length; i++) {
      const v = u32[i];
      a = Math.imul(a ^ v, 0x01000193);
      a ^= a >>> 15;
      b = Math.imul(b + v, 0x85ebca6b);
      b ^= b >>> 13;
    }
    return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36) + '.' + u32.length;
  }

  function cacheGet(map, key) {
    const v = map.get(key);
    if (v === undefined) return undefined;
    map.delete(key);
    map.set(key, v); // refresh LRU position
    return v;
  }

  function cacheSet(map, key, value, max) {
    map.set(key, value);
    if (map.size > max) map.delete(map.keys().next().value);
  }

  // ------------------------------------------------------------ worker pool
  function pump() {
    for (const slot of pool.slots) {
      if (slot.busy || slot.dead || !slot.ready) continue;
      const job = pool.high.shift() || pool.low.shift();
      if (!job) return;
      slot.busy = true;
      const id = pool.nextId++;
      pool.pending.set(id, { job, slot });
      slot.worker.postMessage(Object.assign({ id }, job.msg), job.transfer || []);
    }
  }

  function settle(slot, msg) {
    const entry = pool.pending.get(msg.id);
    if (!entry) return;
    pool.pending.delete(msg.id);
    slot.busy = false;
    if (msg.ok) entry.job.resolve(msg);
    else entry.job.reject(new Error(msg.error || 'OCR worker error'));
    pump();
  }

  function failSlot(slot, reason) {
    slot.dead = true;
    for (const [id, entry] of Array.from(pool.pending)) {
      if (entry.slot === slot) {
        pool.pending.delete(id);
        entry.job.reject(new Error(reason));
      }
    }
    pool.slots = pool.slots.filter((s) => s !== slot);
    try {
      slot.worker.terminate();
    } catch (e) { /* already gone */ }
  }

  function spawn() {
    return new Promise((resolve, reject) => {
      const worker = new Worker(pool.workerUrl);
      const slot = { worker, busy: true, ready: false, dead: false };
      const loadId = pool.nextId++;
      const warmId = pool.nextId++;
      let stage = 'load';
      worker.onmessage = (e) => {
        const msg = e.data;
        if (!slot.ready) {
          if (msg.id === loadId) {
            if (!msg.ok) {
              failSlot(slot, msg.error);
              reject(new Error(msg.error));
              return;
            }
            // Warm-up run so the first real request is not the slow one.
            stage = 'warm';
            const dims = [1, 3, 48, 160];
            const data = new Float32Array(3 * 48 * 160);
            worker.postMessage({ id: warmId, type: 'run', model: 'primary', data, dims, allowed: '' }, [data.buffer]);
            return;
          }
          if (msg.id === warmId) {
            slot.ready = true;
            slot.busy = false;
            resolve(slot);
            pump();
            return;
          }
        }
        settle(slot, msg);
      };
      worker.onerror = (e) => {
        const reason = 'OCR worker crashed during ' + stage + ': ' + ((e && e.message) || 'unknown error');
        const wasReady = slot.ready;
        failSlot(slot, reason);
        if (!wasReady) reject(new Error(reason));
      };
      pool.slots.push(slot);
      worker.postMessage({ id: loadId, type: 'load', models: pool.models });
    });
  }

  /**
   * Create or resize the worker pool. Safe to call repeatedly.
   * @param {{workerUrl?:string, workers?:number, verify?:boolean}} opts
   */
  function init(opts) {
    opts = opts || {};
    if (opts.workerUrl) pool.workerUrl = opts.workerUrl;
    if (opts.verify && pool.models.indexOf('verifier') === -1) {
      pool.models = ['primary', 'verifier'];
      // Workers that are already up load the verifier lazily on first use.
    }
    const cores = (root.navigator && root.navigator.hardwareConcurrency) || 4;
    const ceiling = Math.max(1, Math.min(6, cores - 1));
    if (opts.workers) pool.wanted = Math.max(1, Math.min(opts.workers, ceiling));
    if (!pool.wanted) pool.wanted = Math.min(2, ceiling);

    const step = async () => {
      // Shrink: retire idle extras.
      while (pool.slots.length > pool.wanted) {
        const idle = pool.slots.find((s) => s.ready && !s.busy);
        if (!idle) break;
        failSlot(idle, 'retired');
      }
      const alive = pool.slots.filter((s) => !s.dead).length;
      const missing = pool.wanted - alive;
      if (missing <= 0) return;
      if (alive === 0) {
        // The first worker alone: it compiles the WebAssembly module once.
        await spawn();
        const rest = pool.wanted - 1;
        // The others can start in the background; requests already flow.
        for (let i = 0; i < rest; i++) spawn().catch((e) => console.warn('[OCR AutoTyper] extra OCR worker failed', e));
      } else {
        for (let i = 0; i < missing; i++) spawn().catch((e) => console.warn('[OCR AutoTyper] extra OCR worker failed', e));
      }
    };
    pool.growing = (pool.growing || Promise.resolve()).catch(() => {}).then(step);
    pool.growing.then(() => {
      pool.failed = null;
    }, (e) => {
      pool.failed = String((e && e.message) || e);
    });
    return pool.growing;
  }

  function dispatch(msg, transfer, priority) {
    return new Promise((resolve, reject) => {
      const job = { msg, transfer, resolve, reject };
      (priority ? pool.high : pool.low).push(job);
      pump();
    });
  }

  async function ensureReady() {
    if (pool.slots.some((s) => s.ready)) return;
    try {
      await (pool.growing || init());
    } catch (e) { /* retried below */ }
    if (!pool.slots.some((s) => s.ready)) {
      // One retry: the previous attempt may have failed transiently.
      await init();
    }
    if (!pool.slots.some((s) => s.ready)) throw new Error(pool.failed || 'OCR engine could not start');
  }

  // ----------------------------------------------------------- recognition
  function runLine(model, tensor, key, allowed, priority) {
    const cacheKey = model + '|' + allowed + '|' + key;
    const hit = cacheGet(lineCache, cacheKey);
    if (hit) {
      stats.lineHits++;
      return Promise.resolve(hit);
    }
    stats.runs++;
    const data = tensor.data;
    return dispatch({ type: 'run', model, data, dims: tensor.dims, allowed }, [data.buffer], priority).then((res) => {
      pool.jobs++;
      res.chars.steps = res.steps; // time steps of the model output, to locate characters
      cacheSet(lineCache, cacheKey, res.chars, LINE_CACHE_MAX);
      return res.chars;
    });
  }

  /**
   * @param {Array} raw  [char, p, runnerUp, runnerUpP, timeStep] per character
   * @param {{ox:number,k:number,TW:number}} [geo]  when given, each character gets `x`:
   *        the horizontal position in the image where the model saw it
   */
  function toChars(raw, geo) {
    const stride = geo && raw.steps ? geo.TW / raw.steps : 0;
    const chars = raw.map((c) => ({
      ch: c[0], p: c[1], alt: c[2], altP: c[3],
      x: stride ? geo.ox + (c[4] + 0.5) * stride * geo.k : undefined,
    }));
    while (chars.length && chars[0].ch === ' ') chars.shift();
    while (chars.length && chars[chars.length - 1].ch === ' ') chars.pop();
    return chars;
  }

  const textOf = (chars) => chars.map((c) => c.ch).join('');

  /** Indices of `a` that are not part of the longest common subsequence with `b`. */
  function unmatched(a, b) {
    const n = a.length;
    const m = b.length;
    const dp = new Uint16Array((n + 1) * (m + 1));
    const w = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    const out = [];
    let i = 0;
    let j = 0;
    let gapBefore = false;
    while (i < n) {
      if (j < m && a[i] === b[j]) {
        if (gapBefore) out.push(i); // b had extra characters right before this one
        gapBefore = false;
        i++;
        j++;
      } else if (j < m && dp[i * w + j + 1] > dp[(i + 1) * w + j]) {
        j++;
        gapBefore = true;
      } else {
        out.push(i);
        i++;
      }
    }
    if (j < m && n) out.push(n - 1);
    return out;
  }

  /** Combine the two models' readings of one line piece. */
  function merge(primary, verifier, flags, notes) {
    if (!verifier) return primary;
    const a = textOf(primary);
    const b = textOf(verifier);
    if (a === b) {
      for (let i = 0; i < primary.length; i++) {
        if (verifier[i].p > primary[i].p) primary[i].p = verifier[i].p;
      }
      return primary;
    }
    if (!a.length) {
      // The primary saw nothing but the verifier did: surface it, flagged.
      flags.add('models-disagree');
      notes.push(`second model read "${b}" where the first read nothing`);
      for (const c of verifier) {
        c.p = Math.min(c.p, 0.5);
        c.doubt = true;
      }
      return verifier;
    }
    if (a.length === b.length) {
      // The models differ only on O versus 0: let the glyph geometry arbitrate
      // (see settleDisputes) instead of giving up on the whole reading.
      let onlyRound = true;
      for (let i = 0; i < a.length && onlyRound; i++) {
        if (a[i] !== b[i] && !('O0'.indexOf(a[i]) !== -1 && 'O0'.indexOf(b[i]) !== -1)) onlyRound = false;
      }
      if (onlyRound) {
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) primary[i].dispute = b[i];
        return primary;
      }
    }
    flags.add('models-disagree');
    notes.push(`second model read "${b}"`);
    const bad = unmatched(a, b);
    if (!bad.length) {
      for (const c of primary) c.p = Math.min(c.p, 0.5);
    }
    for (const i of bad) {
      primary[i].p = Math.min(primary[i].p, 0.5);
      primary[i].doubt = true;
    }
    return primary;
  }

  /**
   * O/0 disagreements between the models, after the look-alike guard has looked
   * at the glyph shapes: decisive geometry settles it (two of three sources then
   * agree); anything else stays an open disagreement and is flagged.
   */
  function settleDisputes(chars, flags, notes) {
    for (const c of chars) {
      if (!c.dispute) continue;
      if (c.shapeStrong) {
        c.p = Math.max(c.p, 0.9);
      } else {
        flags.add('models-disagree');
        notes.push(`one model read "${c.ch}", the other "${c.dispute}"`);
        c.p = Math.min(c.p, 0.5);
        c.doubt = true;
      }
    }
  }

  /**
   * Recognise the text in a crop.
   *
   * @param {ImageData} img
   * @param {{charset?:string, allowed?:string, verify?:boolean, strictness?:'relaxed'|'standard'|'strict',
   *          priority?:boolean, noCache?:boolean, analysis?:object}} opts
   * @returns {Promise<{text:string, confidence:number, mean:number, flags:string[], notes:string[],
   *                    chars:Array<[string,number,number]>, lines:number, blank:boolean, cached:boolean, ms:number}>}
   */
  async function recognize(img, opts) {
    opts = opts || {};
    const t0 = performance.now();
    const charset = opts.charset || 'ascii';
    const allowed = charset === 'custom' ? String(opts.allowed || '') : (CHARSETS[charset] != null ? CHARSETS[charset] : CHARSETS.ascii);
    const verify = opts.verify !== false;
    const strictness = opts.strictness || 'standard';

    // Whole-crop cache: identical pixels + identical options => identical answer.
    let cropKey = '';
    if (!opts.noCache && img.data) {
      const u32 = new Uint32Array(img.data.buffer, img.data.byteOffset, img.data.byteLength >> 2);
      cropKey = [allowed, verify ? 1 : 0, strictness, img.width, hashWords(u32, img.width)].join('|');
      const hit = cacheGet(cropCache, cropKey);
      if (hit) {
        stats.cropHits++;
        return Object.assign({}, hit, { cached: true, ms: performance.now() - t0 });
      }
    }

    const an = opts.analysis || Pre.analyze(img);
    if (an.blank) {
      const blank = {
        text: '', confidence: 100, mean: 100, flags: [], notes: [], chars: [], lines: 0, blank: true, cached: false,
      };
      if (cropKey) cacheSet(cropCache, cropKey, blank, CROP_CACHE_MAX);
      return Object.assign({}, blank, { ms: performance.now() - t0 });
    }
    await ensureReady();

    // Queue every line piece on both models at once; the pool runs them in parallel.
    const lines = an.bands.map((band) => {
      const pieces = Pre.splitLongBand(an, band, 34).map((piece) => {
        const tensor = Pre.lineTensor(an, piece);
        const key = hashWords(new Uint32Array(tensor.data.buffer, 0, tensor.dims[2] * tensor.dims[3]), tensor.dims[3]);
        const copy = verify ? { data: tensor.data.slice(), dims: tensor.dims } : null;
        return {
          geo: { ox: tensor.geo.ox, k: tensor.geo.k, TW: tensor.dims[3] },
          primary: runLine('primary', tensor, key, allowed, true),
          verifier: verify ? runLine('verifier', copy, key, allowed, false) : null,
        };
      });
      return { band, pieces };
    });

    const flags = new Set();
    const notes = [];
    const outLines = [];
    for (const line of lines) {
      let chars = [];
      for (let i = 0; i < line.pieces.length; i++) {
        const piece = line.pieces[i];
        const primary = toChars(await piece.primary, piece.geo);
        let verifier = null;
        if (piece.verifier) {
          const raw = toChars(await piece.verifier);
          // The verifier only knows ASCII: skip the comparison if the primary used more.
          if (primary.every((c) => VERIFIER_CHARS.has(c.ch))) verifier = raw;
        }
        const merged = merge(primary, verifier, flags, notes);
        if (i > 0 && chars.length && merged.length) chars.push({ ch: ' ', p: 1 });
        chars = chars.concat(merged);
      }
      outLines.push({ band: line.band, chars });
    }

    const nonEmpty = outLines.filter((l) => l.chars.length);
    for (const line of nonEmpty) {
      const g = Guard.guard(line.chars, an, line.band, strictness, nonEmpty.length === 1);
      for (const f of g.flags) flags.add(f);
      for (const n of g.notes) notes.push(n);
      settleDisputes(line.chars, flags, notes);
    }

    // Assemble text; a clearly larger vertical gap is a blank line.
    let text = '';
    const chars = [];
    let min = 1;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < nonEmpty.length; i++) {
      const line = nonEmpty[i];
      if (i > 0) {
        const gap = line.band.y0 - nonEmpty[i - 1].band.y1 - 1;
        const sep = gap >= an.lineH * 1.4 ? '\n\n' : '\n';
        text += sep;
        for (const s of sep) chars.push([s, 100, 0]);
      }
      for (const c of line.chars) {
        text += c.ch;
        chars.push([c.ch, Math.round(c.p * 100), c.doubt ? 1 : c.fixed ? 2 : 0]);
        if (c.ch !== ' ') {
          if (c.p < min) min = c.p;
          sum += c.p;
          count++;
        }
      }
    }
    if (!count) min = 0;

    const result = {
      text,
      confidence: Math.round(min * 100),
      mean: count ? Math.round((sum / count) * 100) : 0,
      flags: Array.from(flags),
      notes: notes.slice(0, 6),
      chars,
      lines: nonEmpty.length,
      blank: false,
      cached: false,
    };
    if (cropKey) cacheSet(cropCache, cropKey, result, CROP_CACHE_MAX);
    return Object.assign({}, result, { ms: performance.now() - t0 });
  }

  function clearCache() {
    lineCache.clear();
    cropCache.clear();
  }

  function info() {
    return {
      workers: pool.slots.filter((s) => s.ready).length,
      wanted: pool.wanted,
      busy: pool.slots.filter((s) => s.busy).length,
      queued: pool.high.length + pool.low.length,
      jobs: pool.jobs,
      cache: { lines: lineCache.size, crops: cropCache.size, lineHits: stats.lineHits, cropHits: stats.cropHits },
      error: pool.failed,
    };
  }

  function terminate() {
    for (const slot of pool.slots.slice()) failSlot(slot, 'terminated');
    pool.growing = null;
  }

  root.OCREngine = { init, recognize, info, terminate, clearCache, CHARSETS };
})(typeof self !== 'undefined' ? self : this);

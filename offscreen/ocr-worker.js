/*
 * OCR AutoTyper — recognition worker.
 *
 * One of these runs per pool slot. It hosts ONNX Runtime (WebAssembly, SIMD)
 * and the PP-OCR text-line recognisers, and does constrained CTC decoding.
 * Everything is loaded from the extension package; nothing leaves the machine.
 */
/* global ort, importScripts */
'use strict';

importScripts('../vendor/onnxruntime/ort.wasm.min.js');

const BASE = new URL('..', self.location.href).href; // extension root
ort.env.wasm.wasmPaths = BASE + 'vendor/onnxruntime/';
ort.env.wasm.numThreads = 1; // parallelism comes from the worker pool
ort.env.wasm.proxy = false;
ort.env.logLevel = 'error';

const MODELS = {
  primary: { model: 'models/en_PP-OCRv5_mobile_rec.onnx', dict: 'models/en_PP-OCRv5_dict.txt' },
  verifier: { model: 'models/en_PP-OCRv4_mobile_rec.onnx', dict: 'models/en_PP-OCRv4_dict.txt' },
};

const loaded = {}; // name -> Promise<{session, chars, input, output, masks}>

function loadModel(name) {
  if (loaded[name]) return loaded[name];
  const def = MODELS[name];
  if (!def) return Promise.reject(new Error('unknown model ' + name));
  loaded[name] = (async () => {
    const [session, dictText] = await Promise.all([
      ort.InferenceSession.create(BASE + def.model, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
      fetch(BASE + def.dict).then((r) => {
        if (!r.ok) throw new Error('cannot load ' + def.dict);
        return r.text();
      }),
    ]);
    const list = dictText.replace(/\r/g, '').split('\n');
    while (list.length && list[list.length - 1] === '') list.pop();
    // Class 0 is the CTC blank, the last class is the space character.
    const chars = [''].concat(list, [' ']);
    return {
      session,
      chars,
      input: session.inputNames[0],
      output: session.outputNames[0],
      masks: new Map(),
    };
  })();
  loaded[name].catch(() => {
    delete loaded[name];
  });
  return loaded[name];
}

/** Class indices the decoder may emit for a given allowed-character string ('' = everything). */
function allowedIndices(model, allowed) {
  let idx = model.masks.get(allowed);
  if (idx) return idx;
  const out = [];
  if (!allowed) {
    for (let i = 1; i < model.chars.length; i++) out.push(i);
  } else {
    const set = new Set(Array.from(allowed));
    set.add(' ');
    for (let i = 1; i < model.chars.length; i++) if (set.has(model.chars[i])) out.push(i);
  }
  idx = Int32Array.from(out);
  model.masks.set(allowed, idx);
  return idx;
}

/**
 * Greedy CTC decoding restricted to the allowed classes.
 * Returns one entry per character: [char, probability, runner-up char, runner-up probability].
 */
function decode(probs, dims, model, allowed) {
  const T = dims[1];
  const C = dims[2];
  const idx = allowedIndices(model, allowed);
  const chars = [];
  let prev = 0;
  let cur = null;
  for (let t = 0; t < T; t++) {
    const base = t * C;
    const pBlank = probs[base];
    let best = 0;
    let bestP = pBlank;
    let second = 0;
    let secondP = 0;
    let mass = pBlank;
    for (let j = 0; j < idx.length; j++) {
      const c = idx[j];
      const p = probs[base + c];
      mass += p;
      if (p > bestP) {
        second = best;
        secondP = bestP;
        best = c;
        bestP = p;
      } else if (p > secondP) {
        second = c;
        secondP = p;
      }
    }
    if (mass <= 0) mass = 1;
    if (best !== 0) {
      const p = bestP / mass;
      // Runner-up among real characters (the blank is not an alternative reading).
      let altC = second;
      let altP = secondP;
      if (altC === 0) {
        altC = 0;
        altP = 0;
        for (let j = 0; j < idx.length; j++) {
          const c = idx[j];
          if (c === best) continue;
          const q = probs[base + c];
          if (q > altP) {
            altP = q;
            altC = c;
          }
        }
      }
      altP /= mass;
      // (Two classes can stand for the same character, e.g. the space.)
      const continues = cur && prev !== 0 && (best === prev || model.chars[best] === model.chars[prev]);
      if (!continues) {
        cur = [model.chars[best], p, altC ? model.chars[altC] : '', altP, t];
        chars.push(cur);
      } else if (p > cur[1]) {
        cur[1] = p;
        cur[2] = altC ? model.chars[altC] : '';
        cur[3] = altP;
        cur[4] = t;
      }
    } else {
      cur = null;
    }
    prev = best;
  }
  return { chars, steps: T };
}

self.onmessage = async (event) => {
  const msg = event.data;
  try {
    if (msg.type === 'load') {
      for (const name of msg.models) await loadModel(name);
      self.postMessage({ id: msg.id, ok: true });
      return;
    }
    if (msg.type === 'run') {
      const model = await loadModel(msg.model);
      const tensor = new ort.Tensor('float32', msg.data, msg.dims);
      const t0 = performance.now();
      const result = await model.session.run({ [model.input]: tensor });
      const out = result[model.output];
      const decoded = decode(out.data, out.dims, model, msg.allowed || '');
      self.postMessage({ id: msg.id, ok: true, chars: decoded.chars, steps: decoded.steps, ms: performance.now() - t0 });
      return;
    }
    self.postMessage({ id: msg.id, ok: false, error: 'unknown message ' + msg.type });
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String((err && err.message) || err) });
  }
};

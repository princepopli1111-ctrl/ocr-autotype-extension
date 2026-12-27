/*
 * OCR AutoTyper — text recognition module (page side).
 *
 * Decides, per source, the cheapest way to get the exact text:
 *   'dom'     read the text straight from the page  (exact, microseconds, no OCR)
 *   'pixels'  read <img>/<canvas> pixels directly and OCR them (no screenshot)
 *   'shot'    OCR the source's area of the screen (live stream, else screenshot)
 * and never alters the characters it gets back.
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.Recognizer) return;
  const { util } = OAT;

  let scratch = null;
  const MAX_SIDE = 2400;

  function fnv(data) {
    const u32 = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
    let a = 0x811c9dc5;
    let b = 0x9e3779b9;
    for (let i = 0; i < u32.length; i++) {
      a = Math.imul(a ^ u32[i], 0x01000193);
      a ^= a >>> 15;
      b = Math.imul(b + u32[i], 0x85ebca6b);
    }
    return (a >>> 0) + ':' + (b >>> 0) + ':' + u32.length;
  }

  OAT.Recognizer = {
    /**
     * Exact text of a DOM source.
     * @returns {string}
     */
    readDom(el) {
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return el.value;
      if (tag === 'SELECT') {
        const opt = el.selectedOptions && el.selectedOptions[0];
        return opt ? opt.text : '';
      }
      // innerText = what is rendered (honours line breaks, hidden parts, text-transform).
      let text = el.innerText;
      if (text == null || (text === '' && el.textContent)) text = el.textContent || '';
      return text.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
    },

    /** Cheap "did anything change?" probe for DOM sources (no layout). */
    domProbe(el) {
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return el.value;
      if (tag === 'SELECT') return String(el.selectedIndex);
      return el.textContent;
    },

    /**
     * Apply the mapping's extraction rule and trim outer whitespace.
     * The characters themselves are never changed.
     */
    extract(text, source) {
      let out = String(text == null ? '' : text);
      if (source.extract === 'afterColon') {
        const i = out.indexOf(':');
        if (i !== -1) out = out.slice(i + 1);
      } else if (source.extract === 'regex' && source.regex) {
        try {
          const m = new RegExp(source.regex).exec(out);
          out = m ? (m[1] !== undefined ? m[1] : m[0]) : '';
        } catch (e) {
          // invalid pattern: fall back to the full text
        }
      }
      return out.replace(/^[\s\u00a0]+|[\s\u00a0]+$/g, '');
    },

    /**
     * Pixels of an <img>/<canvas> as a PNG data URL, unless nothing changed.
     * @returns {{dataUrl:string, hash:string}|{unchanged:true}|{tainted:true}|{notReady:true}}
     */
    grabPixels(el, lastHash) {
      let sw;
      let sh;
      if (el.tagName === 'IMG') {
        if (!el.complete || !el.naturalWidth) return { notReady: true };
        sw = el.naturalWidth;
        sh = el.naturalHeight;
        // Vector images have no intrinsic pixel grid worth reading: use their displayed size.
        if (/\.svg(\?|#|$)/i.test(el.currentSrc || el.src || '')) {
          const r = el.getBoundingClientRect();
          const dpr = window.devicePixelRatio || 1;
          sw = Math.max(1, Math.round(r.width * dpr * 2));
          sh = Math.max(1, Math.round(r.height * dpr * 2));
        }
      } else if (el.tagName === 'CANVAS') {
        sw = el.width;
        sh = el.height;
      } else {
        return { tainted: true };
      }
      if (!sw || !sh) return { notReady: true };
      const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * scale));
      const h = Math.max(1, Math.round(sh * scale));
      if (!scratch) scratch = document.createElement('canvas');
      if (scratch.width !== w || scratch.height !== h) {
        scratch.width = w;
        scratch.height = h;
      }
      const ctx = scratch.getContext('2d', { willReadFrequently: true });
      try {
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(el, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        const hash = fnv(data);
        if (hash === lastHash) return { unchanged: true };
        return { dataUrl: scratch.toDataURL('image/png'), hash };
      } catch (err) {
        // Cross-origin image without CORS: its pixels are off limits. Use the screen instead.
        scratch = null;
        return { tainted: true };
      }
    },

    /** Viewport rectangle to capture for a screen-OCR source, or null when it is not on the page. */
    shotRect(ctx) {
      const source = ctx.mapping.source;
      if (source.type === 'region') return OAT.Mapping.regionRect(source);
      if (!ctx.src || !util.isRendered(ctx.src)) return null;
      return util.contentRect(ctx.src);
    },
  };
})();

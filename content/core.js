/*
 * OCR AutoTyper — content core: namespace, messaging, element locators, small utilities.
 * Every other content module hangs off `globalThis.__OCR_AUTOTYPER__`.
 */
(function () {
  'use strict';
  if (globalThis.__OCR_AUTOTYPER__) return; // already injected into this page

  const OAT = (globalThis.__OCR_AUTOTYPER__ = { version: '1.0.0', dead: false });

  // ------------------------------------------------------------ event bus
  const listeners = new Map();
  OAT.bus = {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type).delete(fn);
    },
    emit(type, payload) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try {
          fn(payload);
        } catch (err) {
          console.warn('[OCR AutoTyper]', type, 'listener failed', err);
        }
      }
    },
  };

  // ------------------------------------------------------------ messaging
  /** Message the service worker. Never rejects: failures come back as { ok:false, error }. */
  OAT.send = function send(message) {
    if (OAT.dead) return Promise.resolve({ ok: false, error: 'extension-reloaded' });
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(Object.assign({ target: 'bg' }, message), (response) => {
          const err = chrome.runtime.lastError;
          if (err) {
            const text = String(err.message || err);
            if (/context invalidated|Extension context/i.test(text)) markDead();
            resolve({ ok: false, error: text });
          } else {
            resolve(response || { ok: false, error: 'no response' });
          }
        });
      } catch (err) {
        // The extension was reloaded or removed while this page stayed open.
        markDead();
        resolve({ ok: false, error: 'extension-reloaded' });
      }
    });
  };

  function markDead() {
    if (OAT.dead) return;
    OAT.dead = true;
    OAT.bus.emit('dead');
  }

  // ------------------------------------------------------------ utilities
  const util = (OAT.util = {});

  util.uid = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  util.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  util.clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  util.now = () => performance.now();

  util.cssString = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number', 'date',
    'datetime-local', 'month', 'time', 'week']);

  /** Kind of destination an element can be: 'input' | 'textarea' | 'select' | 'editable' | ''. */
  util.fieldKind = function fieldKind(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return 'textarea';
    if (tag === 'SELECT') return 'select';
    if (tag === 'INPUT') return TEXT_INPUT_TYPES.has((el.getAttribute('type') || '').toLowerCase()) ? 'input' : '';
    if (el.isContentEditable) return 'editable';
    return '';
  };

  util.isRendered = function isRendered(el) {
    if (!el || !el.isConnected) return false;
    if (el.getClientRects().length === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };

  /** Viewport rectangle of an element's content box (borders excluded). */
  util.contentRect = function contentRect(el) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const bl = parseFloat(cs.borderLeftWidth) || 0;
    const br = parseFloat(cs.borderRightWidth) || 0;
    const bt = parseFloat(cs.borderTopWidth) || 0;
    const bb = parseFloat(cs.borderBottomWidth) || 0;
    let x = r.left + bl;
    let y = r.top + bt;
    let w = r.width - bl - br;
    let h = r.height - bt - bb;
    const replaced = /^(IMG|CANVAS|VIDEO|SVG)$/i.test(el.tagName);
    if (replaced) {
      const pl = parseFloat(cs.paddingLeft) || 0;
      const pr = parseFloat(cs.paddingRight) || 0;
      const pt = parseFloat(cs.paddingTop) || 0;
      const pb = parseFloat(cs.paddingBottom) || 0;
      x += pl;
      y += pt;
      w -= pl + pr;
      h -= pt + pb;
    }
    return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  };

  util.inViewport = function inViewport(rect) {
    return rect.x >= -0.5 && rect.y >= -0.5 && rect.x + rect.w <= window.innerWidth + 0.5
      && rect.y + rect.h <= window.innerHeight + 0.5 && rect.w >= 2 && rect.h >= 2;
  };

  /** Short human description of an element, for lists. */
  util.describe = function describe(el) {
    if (!el) return 'missing element';
    const tag = el.tagName.toLowerCase();
    const bits = [tag];
    if (el.id) bits.push('#' + el.id);
    const name = el.getAttribute('name');
    if (name) bits.push(`[name=${name}]`);
    const ph = el.getAttribute('placeholder') || el.getAttribute('aria-label');
    if (ph) bits.push(`“${ph.slice(0, 24)}”`);
    return bits.join('');
  };

  util.shorten = (s, n) => {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };

  // ------------------------------------------------------------- locators
  const STABLE_ATTRS = ['name', 'data-testid', 'data-test', 'data-qa', 'data-cy', 'aria-label', 'placeholder', 'for'];

  function looksGenerated(id) {
    return id.length > 40 || /\d{4,}/.test(id) || /[:.]/.test(id);
  }

  function uniqueAttrSelector(el) {
    const tag = el.tagName.toLowerCase();
    const candidates = [];
    if (el.id && !looksGenerated(el.id)) candidates.push('#' + CSS.escape(el.id));
    for (const attr of STABLE_ATTRS) {
      const v = el.getAttribute(attr);
      if (v && v.length <= 80) candidates.push(`${tag}[${attr}="${util.cssString(v)}"]`);
    }
    for (const sel of candidates) {
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch (e) { /* invalid selector, try the next */ }
    }
    return '';
  }

  function structuralSelector(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1) {
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      if (node === document.documentElement) {
        parts.unshift('html');
        break;
      }
      if (node !== el) {
        const anchor = uniqueAttrSelector(node);
        if (anchor) {
          parts.unshift(anchor);
          break;
        }
      }
      const parent = node.parentElement;
      if (!parent) break;
      const tag = node.tagName.toLowerCase();
      const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
      node = parent;
    }
    return parts.join(' > ');
  }

  OAT.locator = {
    /** Build a locator that can find this element again on a later visit. */
    build(el) {
      const css = uniqueAttrSelector(el) || structuralSelector(el);
      return {
        css,
        tag: el.tagName.toLowerCase(),
        hints: {
          id: el.id || '',
          name: el.getAttribute('name') || '',
          placeholder: el.getAttribute('placeholder') || '',
          aria: el.getAttribute('aria-label') || '',
          type: el.getAttribute('type') || '',
        },
      };
    },

    /** Find the element a locator points at, or null. */
    resolve(loc) {
      if (!loc) return null;
      let el = null;
      try {
        el = document.querySelector(loc.css);
      } catch (e) {
        el = null;
      }
      if (el && el.tagName.toLowerCase() === loc.tag) return el;
      const h = loc.hints || {};
      const tries = [];
      if (h.id) tries.push('#' + CSS.escape(h.id));
      if (h.name) tries.push(`${loc.tag}[name="${util.cssString(h.name)}"]`);
      if (h.placeholder) tries.push(`${loc.tag}[placeholder="${util.cssString(h.placeholder)}"]`);
      if (h.aria) tries.push(`${loc.tag}[aria-label="${util.cssString(h.aria)}"]`);
      for (const sel of tries) {
        try {
          const found = document.querySelectorAll(sel);
          if (found.length === 1 && found[0].tagName.toLowerCase() === loc.tag) return found[0];
        } catch (e) { /* next */ }
      }
      return null;
    },
  };

  // Stable ids for elements we have seen (used to key repeated rows).
  const elementIds = new WeakMap();
  let elementSeq = 0;
  util.elementId = function elementId(el) {
    let id = elementIds.get(el);
    if (!id) {
      id = ++elementSeq;
      elementIds.set(el, id);
    }
    return id;
  };
})();

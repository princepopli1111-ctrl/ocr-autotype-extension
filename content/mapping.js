/*
 * OCR AutoTyper — field mapping module.
 *
 * A mapping ties one source (where the text is shown) to one destination
 * (where it must be typed). Mappings are stored per website and resolved to
 * live elements on every check, so they survive re-renders.
 *
 *   source.type 'element'  an element on the page
 *       read 'dom'     its text is read straight from the DOM (exact, instant)
 *       read 'pixels'  <img>/<canvas> pixels are OCR'd directly
 *       read 'shot'    the element's area on screen is captured and OCR'd
 *   source.type 'region'   a rectangle the user dragged, anchored to the
 *                          smallest element that contains it (always 'shot')
 *
 * A mapping can repeat: configure one row, and every similar row (including
 * rows that appear later) gets its own independent source -> destination pair.
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.Mapping) return;
  const { util, locator } = OAT;

  const VISUAL_TAGS = /^(IMG|CANVAS|SVG|VIDEO|PICTURE|OBJECT|EMBED)$/i;

  /** Best way to read a freshly picked source element. */
  function decideRead(el) {
    if (/^(IMG|CANVAS)$/i.test(el.tagName)) return 'pixels';
    if (VISUAL_TAGS.test(el.tagName)) return 'shot';
    if (/^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) return 'dom';
    const text = (el.innerText || el.textContent || '').trim();
    if (text) return 'dom';
    // No DOM text: the text is painted some other way (background image, pseudo element...).
    return 'shot';
  }

  const cls = (el) => el.getAttribute('class') || '';

  function similar(a, b) {
    return a.tagName === b.tagName && cls(a) === cls(b);
  }

  /** Steps from `root` down to `el`: [[tag, index among same-tag siblings], ...]. */
  function relPath(root, el) {
    const steps = [];
    let node = el;
    while (node && node !== root) {
      const parent = node.parentElement;
      if (!parent) return null;
      const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
      steps.unshift([node.tagName.toLowerCase(), same.indexOf(node)]);
      node = parent;
    }
    return node === root ? steps : null;
  }

  function follow(root, steps) {
    let node = root;
    for (const [tag, index] of steps) {
      const same = Array.from(node.children).filter((c) => c.tagName.toLowerCase() === tag);
      node = same[index];
      if (!node) return null;
    }
    return node;
  }

  /** Nearest ancestor-or-self (below `limit`) that has at least one similar sibling. */
  function repeatingAncestor(el, limit) {
    let node = el;
    for (let depth = 0; node && node !== limit && node !== document.body && depth < 8; depth++) {
      const parent = node.parentElement;
      if (!parent) return null;
      const group = Array.from(parent.children).filter((c) => similar(c, node));
      if (group.length >= 2) return { row: node, parent, group };
      node = parent;
    }
    return null;
  }

  function rowsOf(parent, tag, rowClass) {
    return Array.from(parent.children).filter((c) => c.tagName.toLowerCase() === tag && cls(c) === rowClass);
  }

  /**
   * Is this source/destination pair one row of a repeating structure?
   * @returns {null|object} a `repeat` descriptor (with `count`) or null
   */
  function detectRepeat(srcEl, dstEl) {
    if (!srcEl || !dstEl || srcEl === dstEl) return null;
    let lca = srcEl.parentElement;
    while (lca && !lca.contains(dstEl)) lca = lca.parentElement;
    if (!lca) return null;

    // Pattern A — rows: each row holds its own text and its own field.
    let row = lca;
    for (let depth = 0; row && row !== document.body && row !== document.documentElement && depth < 6; depth++) {
      const parent = row.parentElement;
      if (!parent) break;
      const group = Array.from(parent.children).filter((c) => similar(c, row));
      if (group.length >= 2) {
        const srcRel = relPath(row, srcEl);
        const dstRel = relPath(row, dstEl);
        if (srcRel && dstRel) {
          const ok = group.filter((r) => {
            const s = follow(r, srcRel);
            const d = follow(r, dstRel);
            return s && d && s.tagName === srcEl.tagName && util.fieldKind(d);
          });
          if (ok.length >= 2) {
            return {
              kind: 'rows',
              parent: locator.build(parent),
              rowTag: row.tagName.toLowerCase(),
              rowClass: cls(row),
              srcRel,
              dstRel,
              count: ok.length,
            };
          }
        }
      }
      row = parent;
    }

    // Pattern B — parallel lists: N texts in one group, N fields in another, paired by position.
    const s = repeatingAncestor(srcEl, lca);
    const d = repeatingAncestor(dstEl, lca);
    if (s && d && s.parent !== d.parent && s.group.length === d.group.length
      && s.group.indexOf(s.row) === d.group.indexOf(d.row)) {
      const srcRel = relPath(s.row, srcEl);
      const dstRel = relPath(d.row, dstEl);
      if (srcRel && dstRel) {
        let ok = 0;
        for (let i = 0; i < s.group.length; i++) {
          const a = follow(s.group[i], srcRel);
          const b = follow(d.group[i], dstRel);
          if (a && b && a.tagName === srcEl.tagName && util.fieldKind(b)) ok++;
        }
        if (ok >= 2) {
          return {
            kind: 'parallel',
            srcParent: locator.build(s.parent),
            srcTag: s.row.tagName.toLowerCase(),
            srcClass: cls(s.row),
            dstParent: locator.build(d.parent),
            dstTag: d.row.tagName.toLowerCase(),
            dstClass: cls(d.row),
            srcRel,
            dstRel,
            count: ok,
          };
        }
      }
    }
    return null;
  }

  /** Smallest element that fully contains a viewport rectangle. */
  function anchorFor(rect) {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const stack = document.elementsFromPoint(cx, cy).filter((el) => !el.closest || !el.closest('#ocr-autotyper-root'));
    let node = stack[0] || null;
    while (node && node !== document.body && node !== document.documentElement) {
      const r = node.getBoundingClientRect();
      if (r.left <= rect.x + 1 && r.top <= rect.y + 1 && r.right >= rect.x + rect.w - 1 && r.bottom >= rect.y + rect.h - 1
        && r.width > 0 && r.height > 0) return node;
      node = node.parentElement;
    }
    return null;
  }

  OAT.Mapping = {
    decideRead,
    detectRepeat,

    /** New mapping whose source is an element. */
    fromElement(srcEl, dstEl) {
      const read = decideRead(srcEl);
      const dstType = (dstEl.getAttribute('type') || '').toLowerCase();
      const numeric = dstType === 'number' || dstEl.getAttribute('inputmode') === 'numeric';
      return {
        id: util.uid(),
        label: '',
        enabled: true,
        source: {
          type: 'element',
          locator: locator.build(srcEl),
          read,
          charset: numeric && read !== 'dom' ? 'digits' : 'ascii',
          allowed: '',
          extract: 'full',
          regex: '',
        },
        dest: { locator: locator.build(dstEl) },
        repeat: null,
      };
    },

    /** New mapping whose source is a dragged rectangle (viewport coordinates). */
    fromRegion(rect, dstEl) {
      const anchor = anchorFor(rect);
      const region = {
        page: { x: rect.x + window.scrollX, y: rect.y + window.scrollY, w: rect.w, h: rect.h },
        anchor: null,
      };
      if (anchor) {
        const r = anchor.getBoundingClientRect();
        region.anchor = locator.build(anchor);
        region.fx = (rect.x - r.left) / r.width;
        region.fy = (rect.y - r.top) / r.height;
        region.fw = rect.w / r.width;
        region.fh = rect.h / r.height;
      }
      const dstType = (dstEl.getAttribute('type') || '').toLowerCase();
      return {
        id: util.uid(),
        label: '',
        enabled: true,
        source: {
          type: 'region',
          region,
          read: 'shot',
          charset: dstType === 'number' ? 'digits' : 'ascii',
          allowed: '',
          extract: 'full',
          regex: '',
        },
        dest: { locator: locator.build(dstEl) },
        repeat: null,
      };
    },

    /** Current viewport rectangle of a region source, or null. */
    regionRect(source) {
      const g = source.region;
      if (!g) return null;
      if (g.anchor) {
        const el = locator.resolve(g.anchor);
        if (el && el.isConnected) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            return { x: r.left + g.fx * r.width, y: r.top + g.fy * r.height, w: g.fw * r.width, h: g.fh * r.height };
          }
        }
        return null;
      }
      return { x: g.page.x - window.scrollX, y: g.page.y - window.scrollY, w: g.page.w, h: g.page.h };
    },

    /**
     * Resolve a mapping to its live pairs.
     * @returns {Array<{key:string, mapping:object, src:Element|null, dst:Element|null, index:number}>}
     */
    instances(mapping) {
      const out = [];
      const rep = mapping.repeat;
      if (rep && mapping.source.type === 'element') {
        if (rep.kind === 'rows') {
          const parent = locator.resolve(rep.parent);
          if (parent) {
            rowsOf(parent, rep.rowTag, rep.rowClass).forEach((row, i) => {
              const src = follow(row, rep.srcRel);
              const dst = follow(row, rep.dstRel);
              // A row without both parts is not "built like" the configured one.
              if (!src || !dst || !util.fieldKind(dst)) return;
              out.push({ key: mapping.id + '#' + util.elementId(row), mapping, src, dst, index: i });
            });
          }
        } else if (rep.kind === 'parallel') {
          const sp = locator.resolve(rep.srcParent);
          const dp = locator.resolve(rep.dstParent);
          if (sp && dp) {
            const sRows = rowsOf(sp, rep.srcTag, rep.srcClass);
            const dRows = rowsOf(dp, rep.dstTag, rep.dstClass);
            for (let i = 0; i < sRows.length; i++) {
              const src = follow(sRows[i], rep.srcRel);
              const dst = dRows[i] ? follow(dRows[i], rep.dstRel) : null;
              if (!src || !dst || !util.fieldKind(dst)) continue;
              out.push({ key: mapping.id + '#' + util.elementId(sRows[i]), mapping, src, dst, index: i });
            }
          }
        }
        if (out.length) return out;
        // The repeating container is not on the page (yet): fall back to the single pair.
      }
      out.push({
        key: mapping.id,
        mapping,
        src: mapping.source.type === 'element' ? locator.resolve(mapping.source.locator) : null,
        dst: locator.resolve(mapping.dest.locator),
        index: 0,
      });
      return out;
    },

    /** Human readable summary of a mapping's source. */
    describeSource(mapping) {
      const s = mapping.source;
      const how = { dom: 'page text', pixels: 'image OCR', shot: 'screen OCR' }[s.read] || s.read;
      if (s.type === 'region') return 'region · ' + how;
      const el = locator.resolve(s.locator);
      return (el ? util.describe(el) : s.locator.tag) + ' · ' + how;
    },
  };
})();

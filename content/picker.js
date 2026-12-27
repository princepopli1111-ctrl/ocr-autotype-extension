/*
 * OCR AutoTyper — on-page pickers used by configuration mode.
 *
 *   Picker.element({ kind })  click an element (source text or destination field)
 *   Picker.region()           drag a rectangle around text that is not an element of its own
 *
 * Both resolve with null when cancelled (Esc or the Cancel button).
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.Picker) return;
  const { util } = OAT;

  const FIELD_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
  let cancelCurrent = null;

  function isOurs(event) {
    const host = OAT.UI.host();
    return event.composedPath().indexOf(host) !== -1;
  }

  /** The text field a click on `el` most plausibly means. */
  function toField(el) {
    if (!el) return null;
    if (util.fieldKind(el)) return el;
    const label = el.closest('label');
    if (label && label.control && util.fieldKind(label.control)) return label.control;
    const editable = el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
    if (editable) return editable;
    const inside = Array.from(el.querySelectorAll(FIELD_SELECTOR)).filter((f) => util.fieldKind(f));
    return inside.length === 1 ? inside[0] : null;
  }

  OAT.Picker = {
    toField,

    cancel() {
      if (cancelCurrent) cancelCurrent();
    },

    /**
     * @param {{kind:'source'|'dest', hint:string}} opts
     * @returns {Promise<Element|null>}
     */
    element(opts) {
      this.cancel();
      const ui = OAT.UI;
      return new Promise((resolve) => {
        const box = ui.hoverBox();
        ui.banner(opts.hint, () => finish(null));
        let current = null;

        const targetAt = (x, y) => {
          const top = document.elementFromPoint(x, y);
          if (!top || top === ui.host()) return null;
          return opts.kind === 'dest' ? toField(top) || top : top;
        };

        const draw = () => {
          if (!current || !current.isConnected) {
            box.style.display = 'none';
            return;
          }
          const r = current.getBoundingClientRect();
          const valid = opts.kind !== 'dest' || !!util.fieldKind(current);
          box.className = 'hover ' + (valid ? opts.kind : 'invalid');
          box.style.display = 'block';
          box.style.left = r.left - 2 + 'px';
          box.style.top = r.top - 2 + 'px';
          box.style.width = r.width + 4 + 'px';
          box.style.height = r.height + 4 + 'px';
        };

        const onMove = (e) => {
          if (isOurs(e)) {
            current = null;
          } else {
            current = targetAt(e.clientX, e.clientY);
          }
          draw();
        };
        const swallow = (e) => {
          if (isOurs(e)) return;
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
        };
        const onClick = (e) => {
          if (isOurs(e)) return;
          swallow(e);
          const el = targetAt(e.clientX, e.clientY);
          if (!el) return;
          if (opts.kind === 'dest' && !util.fieldKind(el)) {
            ui.toast('That is not a text field — click an input, textarea or editable box.', 'warn');
            return;
          }
          finish(el);
        };
        const onKey = (e) => {
          if (e.key === 'Escape') {
            swallow(e);
            finish(null);
          }
        };
        const onScroll = () => draw();

        function finish(result) {
          window.removeEventListener('mousemove', onMove, true);
          window.removeEventListener('click', onClick, true);
          for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'contextmenu']) {
            window.removeEventListener(t, swallow, true);
          }
          window.removeEventListener('keydown', onKey, true);
          window.removeEventListener('scroll', onScroll, true);
          box.style.display = 'none';
          ui.banner(null);
          cancelCurrent = null;
          resolve(result);
        }
        cancelCurrent = () => finish(null);

        window.addEventListener('mousemove', onMove, true);
        window.addEventListener('click', onClick, true);
        for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'contextmenu']) {
          window.addEventListener(t, swallow, true);
        }
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('scroll', onScroll, true);
      });
    },

    /**
     * Drag a rectangle. Resolves with a viewport rect { x, y, w, h } or null.
     * @returns {Promise<{x:number,y:number,w:number,h:number}|null>}
     */
    region(hint) {
      this.cancel();
      const ui = OAT.UI;
      return new Promise((resolve) => {
        const surface = ui.dragSurface();
        const box = ui.hoverBox();
        ui.banner(hint, () => finish(null));
        let start = null;

        const rectFrom = (e) => {
          const x = Math.min(start.x, e.clientX);
          const y = Math.min(start.y, e.clientY);
          return { x, y, w: Math.abs(e.clientX - start.x), h: Math.abs(e.clientY - start.y) };
        };
        const draw = (r) => {
          box.className = 'hover source';
          box.style.display = 'block';
          box.style.left = r.x + 'px';
          box.style.top = r.y + 'px';
          box.style.width = r.w + 'px';
          box.style.height = r.h + 'px';
        };
        const onDown = (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          start = { x: e.clientX, y: e.clientY };
          draw({ x: start.x, y: start.y, w: 0, h: 0 });
        };
        const onMove = (e) => {
          if (start) draw(rectFrom(e));
        };
        const onUp = (e) => {
          if (!start) return;
          const r = rectFrom(e);
          start = null;
          if (r.w < 6 || r.h < 6) {
            box.style.display = 'none';
            ui.toast('Drag a rectangle around the text (it was too small).', 'warn');
            return;
          }
          finish(r);
        };
        const onKey = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(null);
          }
        };

        function finish(result) {
          surface.removeEventListener('mousedown', onDown);
          surface.removeEventListener('mousemove', onMove);
          surface.removeEventListener('mouseup', onUp);
          window.removeEventListener('keydown', onKey, true);
          surface.style.display = 'none';
          box.style.display = 'none';
          ui.banner(null);
          cancelCurrent = null;
          resolve(result);
        }
        cancelCurrent = () => finish(null);

        surface.style.display = 'block';
        surface.addEventListener('mousedown', onDown);
        surface.addEventListener('mousemove', onMove);
        surface.addEventListener('mouseup', onUp);
        window.addEventListener('keydown', onKey, true);
      });
    },
  };
})();

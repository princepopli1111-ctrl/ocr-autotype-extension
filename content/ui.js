/*
 * OCR AutoTyper — on-page interface (lives in a closed shadow root, so the
 * page's styles and ours never touch).
 *
 *   Setup panel   add / test / tune / delete mappings, then start
 *   Status panel  live per-mapping status while automation runs: recognised
 *                 text, confidence, review of uncertain readings, quick copy
 *   Overlays      numbered outlines of sources and destinations during setup
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.UI) return;
  const { util, bus, Automation, Mapping, Recognizer } = OAT;

  const CSS_TEXT = `
:host { all: initial; }
* { box-sizing: border-box; }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 1; }
.hover { position: fixed; display: none; border: 2px solid #0ea5e9; background: rgba(14,165,233,.14); border-radius: 4px; pointer-events: none; z-index: 4; }
.hover.dest { border-color: #10b981; background: rgba(16,185,129,.16); }
.hover.invalid { border-color: #ef4444; background: rgba(239,68,68,.10); }
.mark { position: fixed; border: 2px dashed #0ea5e9; border-radius: 4px; pointer-events: none; }
.mark.dest { border: 2px solid #10b981; }
.mark b { position: absolute; left: -2px; top: -19px; font: 700 11px/17px system-ui, "Segoe UI", sans-serif; color: #fff; background: #0284c7; padding: 0 6px; border-radius: 4px; white-space: nowrap; }
.mark.dest b { background: #059669; color: #fff; }
.flash { position: fixed; border: 2px solid #10b981; border-radius: 5px; pointer-events: none; animation: oatflash .5s ease-out forwards; }
@keyframes oatflash { from { opacity: 1; box-shadow: 0 0 0 0 rgba(16,185,129,.55); } to { opacity: 0; box-shadow: 0 0 0 10px rgba(16,185,129,0); } }
.sync { position: fixed; display: none; width: 24px; height: 4px; pointer-events: none; z-index: 9; }
.sync i { float: left; width: 4px; height: 4px; }
.drag { position: fixed; inset: 0; display: none; cursor: crosshair; pointer-events: auto; background: rgba(15,23,42,.10); z-index: 3; }
.banner { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); display: none; align-items: center; gap: 12px; max-width: 92vw; padding: 8px 9px 8px 16px; background: #fff; color: #0f172a; font: 500 13px/1.35 system-ui, "Segoe UI", sans-serif; border: 1px solid #cbd5e1; border-radius: 999px; box-shadow: 0 10px 30px rgba(15,23,42,.18); pointer-events: auto; z-index: 7; }
.banner button { all: unset; cursor: pointer; padding: 4px 12px; border-radius: 999px; background: #eef2f7; color: #334155; font: 600 12px/1.4 system-ui, sans-serif; }
.banner button:hover { background: #e2e8f0; }
.toast { position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); display: none; max-width: 86vw; padding: 9px 16px; background: #fff; color: #0f172a; font: 500 13px/1.35 system-ui, "Segoe UI", sans-serif; border: 1px solid #dbe2ea; border-left: 3px solid #0284c7; border-radius: 8px; box-shadow: 0 10px 30px rgba(15,23,42,.18); pointer-events: none; z-index: 8; }
.toast.warn { border-left-color: #d97706; }
.toast.ok { border-left-color: #059669; }
.panel { position: fixed; right: 16px; bottom: 16px; width: 372px; max-width: calc(100vw - 24px); max-height: min(78vh, 640px); display: none; flex-direction: column; background: #fff; color: #0f172a; font: 13px/1.42 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; border: 1px solid #d5dde7; border-radius: 12px; box-shadow: 0 14px 40px rgba(15,23,42,.18), 0 2px 6px rgba(15,23,42,.08); pointer-events: auto; z-index: 6; overflow: hidden; color-scheme: light; }
.panel.min { width: auto; }
.panel.hud { width: 356px; max-height: min(56vh, 440px); }
.head { display: flex; align-items: center; gap: 6px; padding: 7px 8px 7px 12px; background: #f6f8fb; border-bottom: 1px solid #e3e8ef; cursor: move; user-select: none; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: #94a3b8; flex: none; }
.dot.running { background: #10b981; box-shadow: 0 0 0 3px rgba(16,185,129,.2); }
.dot.paused { background: #f59e0b; }
.title { font-weight: 650; letter-spacing: .1px; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.title small { font-weight: 500; color: #64748b; margin-left: 6px; }
.title .n { font-variant-numeric: tabular-nums; }
.ib { all: unset; cursor: pointer; min-width: 24px; height: 24px; padding: 0 6px; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; color: #475569; font: 600 12px/1 system-ui, sans-serif; }
.ib:hover { background: #e2e8f0; color: #0f172a; }
.ib:focus-visible, .btn:focus-visible, .tab:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid #0284c7; outline-offset: 1px; }
.body { padding: 10px 12px 12px; overflow: auto; }
.hud .body { padding: 2px 12px 8px; }
.muted { color: #64748b; }
.steps { margin: 2px 0 10px; padding: 0 0 0 18px; color: #334155; }
.steps li { margin: 3px 0; }
.row { display: flex; gap: 8px; align-items: center; }
.grow { flex: 1; min-width: 0; }
.btn { all: unset; cursor: pointer; padding: 7px 12px; border-radius: 8px; background: #eef2f7; color: #0f172a; font: 600 12.5px/1.2 system-ui, "Segoe UI", sans-serif; text-align: center; white-space: nowrap; }
.btn:hover { background: #e2e8f0; }
.btn.primary { background: #0284c7; color: #fff; }
.btn.primary:hover { background: #0369a1; }
.btn.good { background: #059669; color: #fff; }
.btn.good:hover { background: #047857; }
.btn.small { padding: 4px 9px; font-size: 12px; border-radius: 6px; }
.btn.grow { flex: 1; }
.btn[disabled] { opacity: .45; cursor: default; }
.sect { margin: 12px 0 6px; font: 650 11px/1 system-ui, sans-serif; letter-spacing: .6px; text-transform: uppercase; color: #64748b; }
.card { background: #f8fafc; border: 1px solid #e3e8ef; border-radius: 10px; padding: 8px 9px; margin: 6px 0; }
.card .top { display: flex; align-items: center; gap: 6px; }
.num { flex: none; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 6px; background: #0284c7; color: #fff; font: 700 11px/20px system-ui, sans-serif; text-align: center; }
.name { flex: 1; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.path { margin-top: 5px; color: #64748b; font-size: 12px; word-break: break-word; }
.path .arrow { color: #059669; font-weight: 700; margin: 0 4px; }
.warn { color: #b45309; }
.bad { color: #dc2626; }
.ok { color: #059669; }
.read { margin-top: 6px; padding: 5px 8px; background: #eef2f7; border-radius: 6px; font: 13px/1.45 ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace; white-space: pre-wrap; word-break: break-word; color: #0f172a; }
.read .low { color: #b45309; }
.read .doubt { color: #c2410c; text-decoration: underline wavy #ea580c; text-underline-offset: 3px; }
.read .fixed { color: #0369a1; }
.meta { margin-top: 4px; font-size: 11.5px; color: #64748b; }
.chip { display: inline-block; flex: none; padding: 1px 7px; border-radius: 999px; background: #eef2f7; color: #475569; font: 600 11px/17px system-ui, sans-serif; white-space: nowrap; }
.chip.ok { background: #d1fae5; color: #047857; }
.chip.warn { background: #fef3c7; color: #92400e; }
.chip.bad { background: #fee2e2; color: #b91c1c; }
.meta .chip { margin-right: 4px; }
.opts { margin-top: 8px; padding-top: 8px; border-top: 1px dashed #d5dde7; display: grid; grid-template-columns: 96px 1fr; gap: 6px 8px; align-items: center; }
.opts label { color: #64748b; font-size: 12px; }
input[type="text"], select { all: unset; box-sizing: border-box; width: 100%; padding: 5px 8px; background: #fff; border: 1px solid #cbd5e1; border-radius: 6px; color: #0f172a; font: 12.5px/1.3 system-ui, "Segoe UI", sans-serif; }
select { cursor: pointer; }
select option { background: #fff; color: #0f172a; }
.offer { margin-top: 7px; padding: 6px 8px; border-radius: 6px; background: #e0f2fe; border: 1px solid #bae6fd; font-size: 12px; display: flex; align-items: center; gap: 8px; }
.offer span { flex: 1; }
.check { display: flex; align-items: center; gap: 7px; margin: 10px 0 4px; color: #334155; cursor: pointer; }
.check input { width: 15px; height: 15px; accent-color: #0284c7; margin: 0; }
.foot { display: flex; gap: 8px; margin-top: 10px; }
.foot.pinned { flex: none; margin: 0; padding: 9px 12px 10px; border-top: 1px solid #e3e8ef; background: #fff; }
.kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 1px; background: #e3e8ef; border-bottom: 1px solid #e3e8ef; }
.kpi { background: #fff; padding: 7px 2px 6px; text-align: center; min-width: 0; }
.kpi b { display: block; font: 650 15px/1.15 system-ui, "Segoe UI", sans-serif; font-variant-numeric: tabular-nums; color: #0f172a; white-space: nowrap; }
.kpi span { display: block; margin-top: 2px; font-size: 10.5px; color: #64748b; white-space: nowrap; }
.kpi.ok b { color: #059669; }
.kpi.bad b { color: #dc2626; }
.kpi.warn b { color: #b45309; }
.facts { display: flex; flex-wrap: wrap; gap: 1px 10px; padding: 5px 12px; font-size: 11.5px; color: #64748b; border-bottom: 1px solid #e3e8ef; }
.facts b { color: #334155; font-weight: 600; font-variant-numeric: tabular-nums; }
.bar { display: flex; align-items: center; gap: 6px; padding: 6px 12px 4px; }
.tabs { display: inline-flex; padding: 2px; gap: 2px; background: #eef2f7; border-radius: 7px; }
.tab { all: unset; cursor: pointer; padding: 3px 9px; border-radius: 5px; font: 600 11.5px/1.3 system-ui, sans-serif; color: #64748b; white-space: nowrap; }
.tab.on { background: #fff; color: #0f172a; box-shadow: 0 1px 2px rgba(15,23,42,.16); }
.tab .n { font-variant-numeric: tabular-nums; }
.tab.alert .n { color: #dc2626; }
.tab.caution .n { color: #b45309; }
.spacer { flex: 1; }
.why { margin: 6px 0 2px; padding: 6px 9px; border-radius: 7px; background: #fef2f2; border: 1px solid #fecaca; color: #7f1d1d; font-size: 12px; line-height: 1.45; }
.why b { font-variant-numeric: tabular-nums; }
.row.tight { margin: 6px 0 2px; }
.allgood { padding: 8px 0 4px; color: #059669; font-weight: 600; font-size: 12.5px; }
.item { padding: 5px 0; border-bottom: 1px solid #eef2f7; }
.item:last-child { border-bottom: 0; }
.item .line { display: flex; align-items: center; gap: 5px; }
.item .text { flex: 1; min-width: 0; font: 12.5px/1.4 ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace; color: #0f172a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item .text.multi { white-space: pre-wrap; word-break: break-word; }
.item .text .low { color: #b45309; }
.item .text .doubt { color: #c2410c; text-decoration: underline wavy #ea580c; text-underline-offset: 3px; }
.item .text .fixed { color: #0369a1; }
.item .lat { flex: none; font-size: 11px; color: #64748b; font-variant-numeric: tabular-nums; }
.item .sub { margin-top: 1px; font-size: 11.5px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item.attn .sub { white-space: normal; }
.review { margin-top: 5px; display: flex; gap: 6px; }
.review input { flex: 1; font-family: ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace; border-color: #d97706; }
.note { margin: 8px 0 0; padding: 7px 9px; border-radius: 7px; background: #fffbeb; border: 1px solid #fde68a; color: #92400e; font-size: 12px; }
`;

  let host = null;
  let root = null;
  let layer = null;
  let hoverEl = null;
  let dragEl = null;
  let bannerEl = null;
  let toastEl = null;
  let syncEl = null;
  let panel = null;
  let toastTimer = 0;
  let mode = 'none'; // none | config | hud
  let minimized = false;
  let userMoved = false;
  let marksRaf = 0;
  let expanded = null; // mapping id with its options open
  const previews = new Map(); // mapping id -> last test result
  let lastSnapshot = null;
  let picking = false;

  // ---------------------------------------------------------------- helpers
  function h(tag, props) {
    const el = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const v = props[key];
        if (v == null || v === false) continue;
        if (key === 'class') el.className = v;
        else if (key === 'text') el.textContent = v;
        else if (key.slice(0, 2) === 'on') el.addEventListener(key.slice(2), v);
        else if (key === 'value') el.value = v;
        else if (key === 'checked') el.checked = !!v;
        else if (key === 'disabled') el.disabled = !!v;
        else el.setAttribute(key, v === true ? '' : String(v));
      }
    }
    for (let i = 2; i < arguments.length; i++) {
      const kid = arguments[i];
      if (kid == null || kid === false) continue;
      if (Array.isArray(kid)) kid.forEach((k) => k != null && k !== false && el.append(k));
      else el.append(kid);
    }
    return el;
  }

  function ensure() {
    if (host && host.isConnected) return;
    // A panel left behind by a previous copy of this extension (before it was reloaded).
    const stale = document.getElementById('ocr-autotyper-root');
    if (stale) stale.remove();
    host = document.createElement('div');
    host.id = 'ocr-autotyper-root';
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
    root = host.attachShadow({ mode: 'closed' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      root.adoptedStyleSheets = [sheet];
    } catch (e) {
      const style = document.createElement('style');
      style.textContent = CSS_TEXT;
      root.append(style);
    }
    layer = h('div', { class: 'layer' });
    hoverEl = h('div', { class: 'hover' });
    dragEl = h('div', { class: 'drag' });
    bannerEl = h('div', { class: 'banner' });
    toastEl = h('div', { class: 'toast', role: 'status' });
    panel = h('div', { class: 'panel' });
    syncEl = h('div', { class: 'sync' }, h('i'), h('i'), h('i'), h('i'), h('i'), h('i'));
    root.append(layer, dragEl, hoverEl, panel, bannerEl, toastEl, syncEl);
    (document.body || document.documentElement).append(host);
  }

  function toast(text, kind) {
    ensure();
    toastEl.className = 'toast ' + (kind || '');
    toastEl.textContent = text;
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.style.display = 'none';
    }, 3200);
  }

  function banner(text, onCancel) {
    ensure();
    bannerEl.replaceChildren();
    if (!text) {
      bannerEl.style.display = 'none';
      return;
    }
    bannerEl.append(h('span', { text }), h('button', { text: 'Cancel (Esc)', onclick: () => onCancel && onCancel() }));
    bannerEl.style.display = 'flex';
  }

  function fmtLatency(ms) {
    if (ms == null) return '—';
    if (ms < 1) return ms.toFixed(2) + ' ms';
    if (ms < 10) return ms.toFixed(1) + ' ms';
    if (ms < 1000) return Math.round(ms) + ' ms';
    return (ms / 1000).toFixed(2) + ' s';
  }

  /** Recognised text with uncertain characters marked. */
  function textNodes(text, chars, threshold) {
    if (!chars || !chars.length || chars.map((c) => c[0]).join('') !== text) return [document.createTextNode(text)];
    const out = [];
    let plain = '';
    const flush = () => {
      if (plain) {
        out.push(document.createTextNode(plain));
        plain = '';
      }
    };
    for (const [ch, pct, flag] of chars) {
      const cls = flag === 1 ? 'doubt' : flag === 2 ? 'fixed' : pct < threshold && ch.trim() ? 'low' : '';
      if (!cls) {
        plain += ch;
      } else {
        flush();
        out.push(h('span', { class: cls, text: ch, title: `${pct}%` }));
      }
    }
    flush();
    return out;
  }

  // ------------------------------------------------------------- dragging
  function makeDraggable(handle) {
    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('.ib, .btn')) return;
      e.preventDefault();
      const r = panel.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      const move = (ev) => {
        const x = util.clamp(ev.clientX - dx, 4, window.innerWidth - r.width - 4);
        const y = util.clamp(ev.clientY - dy, 4, window.innerHeight - 40);
        panel.style.left = x + 'px';
        panel.style.top = y + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        userMoved = true;
      };
      const up = () => {
        window.removeEventListener('mousemove', move, true);
        window.removeEventListener('mouseup', up, true);
      };
      window.addEventListener('mousemove', move, true);
      window.addEventListener('mouseup', up, true);
    });
  }

  /** Keep the panel off the areas being captured (it would end up in the OCR picture). */
  function avoidCaptureAreas() {
    if (mode !== 'hud' || userMoved || !panel || panel.style.display === 'none') return;
    const rects = Automation.captureRects();
    if (!rects.length) return;
    const pr = panel.getBoundingClientRect();
    const w = pr.width;
    const ht = pr.height;
    const m = 16;
    const corners = [
      { left: window.innerWidth - w - m, top: window.innerHeight - ht - m },
      { left: m, top: window.innerHeight - ht - m },
      { left: window.innerWidth - w - m, top: m },
      { left: m, top: m },
    ];
    const hits = (c) => rects.some((r) => !(r.x + r.w + 6 < c.left || r.x - 6 > c.left + w || r.y + r.h + 6 < c.top || r.y - 6 > c.top + ht));
    const current = { left: pr.left, top: pr.top };
    if (!hits(current)) return;
    const free = corners.find((c) => !hits(c));
    if (free) {
      panel.style.left = free.left + 'px';
      panel.style.top = free.top + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    } else if (!minimized) {
      minimized = true;
      renderHud(lastSnapshot || Automation.snapshot());
    }
  }

  // ---------------------------------------------------------------- marks
  function drawMarks() {
    marksRaf = 0;
    if (mode !== 'config' || picking) {
      layer.replaceChildren();
      return;
    }
    const boxes = [];
    Automation.site.mappings.forEach((mapping, i) => {
      let instances = [];
      try {
        instances = Mapping.instances(mapping).slice(0, 30);
      } catch (e) {
        instances = [];
      }
      for (const inst of instances) {
        const tag = String(i + 1) + (mapping.repeat ? '.' + (inst.index + 1) : '');
        let sr = null;
        if (mapping.source.type === 'region') sr = Mapping.regionRect(mapping.source);
        else if (inst.src && inst.src.isConnected) {
          const r = inst.src.getBoundingClientRect();
          sr = { x: r.left, y: r.top, w: r.width, h: r.height };
        }
        if (sr) boxes.push({ r: sr, cls: 'mark', tag: 'text ' + tag });
        if (inst.dst && inst.dst.isConnected) {
          const r = inst.dst.getBoundingClientRect();
          boxes.push({ r: { x: r.left, y: r.top, w: r.width, h: r.height }, cls: 'mark dest', tag: 'field ' + tag });
        }
      }
    });
    const nodes = boxes.map((b) => {
      const el = h('div', { class: b.cls }, h('b', { text: b.tag }));
      el.style.left = b.r.x - 3 + 'px';
      el.style.top = b.r.y - 3 + 'px';
      el.style.width = b.r.w + 6 + 'px';
      el.style.height = b.r.h + 6 + 'px';
      return el;
    });
    layer.replaceChildren(...nodes);
    marksRaf = requestAnimationFrame(drawMarks);
  }

  function startMarks() {
    if (!marksRaf) marksRaf = requestAnimationFrame(drawMarks);
  }

  function flash(el) {
    if (!el || !el.isConnected || mode === 'none') return;
    if (Automation.captureRects().length) return; // never paint over something being read
    const r = el.getBoundingClientRect();
    const f = h('div', { class: 'flash' });
    f.style.left = r.left - 2 + 'px';
    f.style.top = r.top - 2 + 'px';
    f.style.width = r.width + 4 + 'px';
    f.style.height = r.height + 4 + 'px';
    layer.append(f);
    setTimeout(() => f.remove(), 520);
  }

  // ---------------------------------------------------------- setup panel
  const READ_LABELS = { dom: 'Page text (exact, instant)', pixels: 'Image pixels (OCR)', shot: 'Screen capture (OCR)' };
  const CHARSET_LABELS = [
    ['ascii', 'Letters, digits, punctuation'],
    ['alnum', 'Letters and digits'],
    ['letters', 'Letters only'],
    ['upper', 'UPPERCASE letters only'],
    ['lower', 'lowercase letters only'],
    ['digits', 'Digits only'],
    ['upperdigits', 'UPPERCASE + digits'],
    ['lowerdigits', 'lowercase + digits'],
    ['full', 'Anything (adds symbols like © € ™)'],
    ['custom', 'Only these characters…'],
  ];

  function select(options, value, onchange) {
    const el = h('select', { onchange: (e) => onchange(e.target.value) });
    for (const [v, label] of options) el.append(h('option', { value: v, text: label }));
    el.value = value;
    return el;
  }

  async function save() {
    await Automation.saveSite();
  }

  async function runTest(mapping) {
    previews.set(mapping.id, { busy: true });
    renderConfig();
    const res = await Automation.readOnce(mapping);
    previews.set(mapping.id, res);
    if (mode === 'config') renderConfig();
  }

  function previewNode(mapping) {
    let res = previews.get(mapping.id);
    if (!res && mapping.source.read === 'dom') {
      // Page text costs nothing to preview.
      const inst = Mapping.instances(mapping)[0];
      if (inst && inst.src) {
        const raw = Recognizer.readDom(inst.src);
        res = { ok: true, text: Recognizer.extract(raw, mapping.source), confidence: 100, flags: [], notes: [], via: 'dom' };
      }
    }
    if (!res) return h('div', { class: 'meta', text: 'Press Test to see what is read here.' });
    if (res.busy) return h('div', { class: 'meta', text: 'Reading…' });
    if (!res.ok) return h('div', { class: 'meta bad', text: 'Could not read: ' + res.error });
    const threshold = Automation.settings.confidenceThreshold;
    const wrap = h('div');
    const read = h('div', { class: 'read' });
    if (res.text === '') read.append(h('span', { class: 'muted', text: '(no text found)' }));
    else read.append(...textNodes(res.text, mapping.source.extract === 'full' ? res.chars : null, threshold));
    wrap.append(read);
    const meta = h('div', { class: 'meta' });
    if (res.via === 'dom') meta.append(h('span', { class: 'chip ok', text: 'exact · page text' }));
    else {
      meta.append(h('span', { class: 'chip ' + (res.confidence >= threshold ? 'ok' : 'warn'), text: res.confidence + '% confidence' }));
      if (res.ocrMs != null) meta.append(h('span', { class: 'chip', text: fmtLatency(res.ocrMs) + ' OCR' }));
      if (res.notes && res.notes.length) meta.append(document.createTextNode(res.notes[0]));
    }
    wrap.append(meta);
    return wrap;
  }

  function optionsNode(mapping) {
    const s = mapping.source;
    const grid = h('div', { class: 'opts' });
    const add = (label, control) => grid.append(h('label', { text: label }), control);

    add('Name', h('input', {
      type: 'text', value: mapping.label || '', placeholder: 'optional',
      onchange: (e) => {
        mapping.label = e.target.value.trim();
        save().then(renderConfig);
      },
    }));

    if (s.type === 'element') {
      add('Read as', select(Object.entries(READ_LABELS), s.read, (v) => {
        s.read = v;
        previews.delete(mapping.id);
        save().then(() => (v === 'dom' ? renderConfig() : runTest(mapping)));
      }));
    }
    if (s.read !== 'dom') {
      add('Expect', select(CHARSET_LABELS, s.charset || 'ascii', (v) => {
        s.charset = v;
        save().then(() => runTest(mapping));
      }));
      if (s.charset === 'custom') {
        add('Characters', h('input', {
          type: 'text', value: s.allowed || '', placeholder: 'e.g. ABCDEF0123456789-',
          onchange: (e) => {
            s.allowed = e.target.value;
            save().then(() => runTest(mapping));
          },
        }));
      }
    }
    add('Type', select([
      ['full', 'The whole text'],
      ['afterColon', 'Only what follows the first “:”'],
      ['regex', 'A pattern (regular expression)…'],
    ], s.extract || 'full', (v) => {
      s.extract = v;
      const prev = previews.get(mapping.id);
      if (prev && prev.ok) prev.text = Recognizer.extract(prev.raw != null ? prev.raw : prev.text, s);
      save().then(renderConfig);
    }));
    if (s.extract === 'regex') {
      add('Pattern', h('input', {
        type: 'text', value: s.regex || '', placeholder: 'e.g. Code:\\s*(\\S+)',
        onchange: (e) => {
          s.regex = e.target.value;
          const prev = previews.get(mapping.id);
          if (prev && prev.ok && prev.raw != null) prev.text = Recognizer.extract(prev.raw, s);
          save().then(renderConfig);
        },
      }));
    }
    const actions = h('div', { class: 'row' },
      h('button', { class: 'btn small', text: 'Re-pick text', onclick: () => repick(mapping, 'source') }),
      h('button', { class: 'btn small', text: 'Re-pick field', onclick: () => repick(mapping, 'dest') }));
    add('Change', actions);
    return grid;
  }

  function cardNode(mapping, i) {
    const card = h('div', { class: 'card' });
    const inst = (() => {
      try {
        return Mapping.instances(mapping);
      } catch (e) {
        return [];
      }
    })();
    const first = inst[0] || {};
    const dstOk = first.dst && first.dst.isConnected;
    const srcOk = mapping.source.type === 'region' ? !!Mapping.regionRect(mapping.source) : !!first.src;
    card.append(h('div', { class: 'top' },
      h('span', { class: 'num', text: String(i + 1) }),
      h('span', { class: 'name', text: mapping.label || 'Mapping ' + (i + 1) }),
      h('button', { class: 'btn small', text: 'Test', title: 'Read this source now', onclick: () => runTest(mapping) }),
      h('button', {
        class: 'ib', text: '⚙', title: 'Options', 'aria-label': 'Options',
        onclick: () => {
          expanded = expanded === mapping.id ? null : mapping.id;
          renderConfig();
        },
      }),
      h('button', {
        class: 'ib', text: '✕', title: 'Delete this mapping', 'aria-label': 'Delete mapping',
        onclick: () => {
          const list = Automation.site.mappings;
          list.splice(list.indexOf(mapping), 1);
          previews.delete(mapping.id);
          save().then(renderConfig);
        },
      })));
    const path = h('div', { class: 'path' });
    path.append(h('span', { class: srcOk ? '' : 'bad', text: srcOk ? Mapping.describeSource(mapping) : 'text not found on this page' }));
    path.append(h('span', { class: 'arrow', text: '→' }));
    path.append(h('span', { class: dstOk ? '' : 'bad', text: dstOk ? util.describe(first.dst) : 'field not found on this page' }));
    if (mapping.repeat) path.append(h('span', { class: 'chip ok', text: inst.length + ' rows' }));
    card.append(path);
    card.append(previewNode(mapping));

    if (!mapping.repeat && mapping.repeatCandidate && mapping.repeatCandidate.count >= 2) {
      card.append(h('div', { class: 'offer' },
        h('span', { text: `Found ${mapping.repeatCandidate.count} rows built like this one.` }),
        h('button', {
          class: 'btn small primary', text: `Apply to all ${mapping.repeatCandidate.count}`,
          onclick: () => {
            mapping.repeat = mapping.repeatCandidate;
            save().then(renderConfig);
          },
        })));
    } else if (mapping.repeat) {
      card.append(h('div', { class: 'offer' },
        h('span', { text: 'Applies to every similar row, including rows that appear later.' }),
        h('button', {
          class: 'btn small', text: 'Only this one',
          onclick: () => {
            mapping.repeat = null;
            save().then(renderConfig);
          },
        })));
    }
    if (expanded === mapping.id) card.append(optionsNode(mapping));
    return card;
  }

  async function withPanelHidden(fn) {
    picking = true;
    panel.style.display = 'none';
    layer.replaceChildren();
    try {
      return await fn();
    } finally {
      picking = false;
      panel.style.display = 'flex';
      startMarks();
    }
  }

  async function addMapping(viaRegion) {
    const mapping = await withPanelHidden(async () => {
      if (viaRegion) {
        const rect = await OAT.Picker.region('Step 1 of 2 — drag a box around the text to read');
        if (!rect) return null;
        const dst = await OAT.Picker.element({ kind: 'dest', hint: 'Step 2 of 2 — click the field this text should be typed into' });
        if (!dst) return null;
        return Mapping.fromRegion(rect, dst);
      }
      const src = await OAT.Picker.element({ kind: 'source', hint: 'Step 1 of 2 — click the text (or image) to read' });
      if (!src) return null;
      const dst = await OAT.Picker.element({ kind: 'dest', hint: 'Step 2 of 2 — click the field this text should be typed into' });
      if (!dst) return null;
      if (dst === src || dst.contains(src)) {
        toast('The text and the field must be two different things.', 'warn');
        return null;
      }
      const m = Mapping.fromElement(src, dst);
      const rep = Mapping.detectRepeat(src, dst);
      if (rep) m.repeatCandidate = rep;
      return m;
    });
    if (!mapping) {
      renderConfig();
      return;
    }
    Automation.site.mappings.push(mapping);
    await save();
    renderConfig();
    if (mapping.source.read !== 'dom') runTest(mapping);
    toast('Mapping ' + Automation.site.mappings.length + ' added.', 'ok');
  }

  /** Choose the page's own "send" button; without one, Enter is pressed in the last field. */
  async function pickSubmit() {
    const el = await withPanelHidden(() => OAT.Picker.element({ kind: 'source', hint: 'Click the button that sends the form (Submit, Next, OK…)' }));
    if (el) {
      const btn = el.closest('button, input[type="submit"], input[type="button"], [role="button"], a') || el;
      const loc = OAT.locator.build(btn);
      loc.label = util.shorten((btn.innerText || btn.value || btn.getAttribute('aria-label') || btn.tagName.toLowerCase()).trim(), 24);
      Automation.site.submitButton = loc;
      await save();
      toast('After typing, “' + loc.label + '” will be clicked.', 'ok');
    }
    renderConfig();
  }

  async function repick(mapping, what) {
    const done = await withPanelHidden(async () => {
      if (what === 'dest') {
        const dst = await OAT.Picker.element({ kind: 'dest', hint: 'Click the field this text should be typed into' });
        if (!dst) return false;
        mapping.dest.locator = OAT.locator.build(dst);
        mapping.repeat = null;
        mapping.repeatCandidate = null;
        return true;
      }
      if (mapping.source.type === 'region') {
        const rect = await OAT.Picker.region('Drag a box around the text to read');
        if (!rect) return false;
        const dst = OAT.locator.resolve(mapping.dest.locator);
        const fresh = Mapping.fromRegion(rect, dst || document.body);
        mapping.source.region = fresh.source.region;
        return true;
      }
      const src = await OAT.Picker.element({ kind: 'source', hint: 'Click the text (or image) to read' });
      if (!src) return false;
      mapping.source.locator = OAT.locator.build(src);
      mapping.source.read = Mapping.decideRead(src);
      mapping.repeat = null;
      const dst = OAT.locator.resolve(mapping.dest.locator);
      mapping.repeatCandidate = dst ? Mapping.detectRepeat(src, dst) : null;
      return true;
    });
    if (done) {
      previews.delete(mapping.id);
      await save();
      if (mapping.source.read !== 'dom') runTest(mapping);
    }
    renderConfig();
  }

  function renderConfig() {
    if (mode !== 'config') return;
    const site = Automation.site;
    const head = h('div', { class: 'head' },
      h('span', { class: 'dot' }),
      h('span', { class: 'title', text: 'OCR AutoTyper' }, h('small', { text: 'Setup' })),
      h('button', { class: 'ib', text: '✕', title: 'Close setup', 'aria-label': 'Close setup', onclick: () => UI.closeConfig() }));
    makeDraggable(head);
    const body = h('div', { class: 'body' });

    if (!site.mappings.length) {
      body.append(h('ol', { class: 'steps' },
        h('li', { text: 'Click the text (or image) the page shows.' }),
        h('li', { text: 'Click the field it should be typed into.' }),
        h('li', { text: 'Repeat for every pair, then press Start.' })));
    }
    body.append(h('div', { class: 'row' },
      h('button', { class: 'btn primary grow', text: '+ Add mapping', title: 'Click the text, then click its field', onclick: () => addMapping(false) }),
      h('button', { class: 'btn', text: 'Draw a region', title: 'For text that is not an element of its own', onclick: () => addMapping(true) })));

    if (site.mappings.length) {
      body.append(h('div', { class: 'sect', text: `Mappings (${site.mappings.length})` }));
      site.mappings.forEach((m, i) => body.append(cardNode(m, i)));
    } else {
      body.append(h('p', { class: 'muted', text: 'Nothing is mapped on this site yet.' }));
    }

    const auto = h('input', {
      type: 'checkbox', checked: !!site.autoStart,
      onchange: (e) => {
        site.autoStart = e.target.checked;
        save();
      },
    });
    body.append(h('label', { class: 'check' }, auto, h('span', { text: 'Start automatically whenever I open this site' })));

    // What happens once every field is filled.
    body.append(h('div', { class: 'sect', text: 'After typing' }));
    if (Automation.settings.autoSubmit === false) {
      body.append(h('p', { class: 'muted', text: 'Nothing: submitting is switched off (popup → Settings).' }));
    } else {
      body.append(h('div', { class: 'row' },
        h('span', { class: 'grow', text: site.submitButton ? 'Clicks “' + (site.submitButton.label || 'the chosen button') + '”' : 'Presses Enter in the last field' }),
        h('button', { class: 'btn small', text: site.submitButton ? 'Change' : 'Pick a button', title: 'Choose the page’s Submit / Next button', onclick: pickSubmit }),
        site.submitButton ? h('button', {
          class: 'btn small', text: 'Use Enter',
          onclick: async () => {
            site.submitButton = null;
            await save();
            renderConfig();
          },
        }) : null));
    }
    // Always in view, whatever the length of the list above.
    const foot = h('div', { class: 'foot pinned' },
      h('button', {
        class: 'btn good grow', text: 'Start automation', disabled: !site.mappings.length,
        onclick: async () => {
          await save();
          UI.closeConfig(true);
          await Automation.start();
          UI.showHud();
        },
      }),
      h('button', { class: 'btn', text: 'Done', title: 'Save and close', onclick: () => UI.closeConfig() }));
    if (Automation.status !== 'idle') {
      body.append(h('div', { class: 'note', text: 'Automation is paused while you edit the setup.' }));
    }

    const scroll = panel.querySelector('.body');
    const top = scroll ? scroll.scrollTop : 0;
    panel.className = 'panel';
    panel.replaceChildren(head, body, foot);
    panel.style.display = picking ? 'none' : 'flex';
    body.scrollTop = top;
  }

  // --------------------------------------------------------- status panel
  const STATUS_TEXT = {
    waiting: ['waiting', ''],
    typing: ['typing…', 'ok'],
    typed: ['typed', 'ok'],
    sent: ['sent', 'ok'],
    ready: ['read', 'ok'],
    review: ['asks you', 'warn'],
    empty: ['empty', ''],
    blocked: ['blocked', 'warn'],
    failed: ['failed', 'bad'],
    skipped: ['skipped', ''],
    hidden: ['paused', 'warn'],
    offscreen: ['not visible', 'warn'],
    error: ['error', 'bad'],
    'no-source': ['no text', 'bad'],
    'no-dest': ['no field', 'bad'],
  };

  const ATTENTION = { failed: 1, error: 1, 'no-dest': 2, 'no-source': 2, blocked: 3, offscreen: 3, hidden: 3, typing: 4 };

  let view = 'failed'; // failed | check | all
  let viewPicked = false; // until the user picks a tab, show the one that has something in it

  /** Could not be typed, or cannot be read until the user does something. */
  const isFailing = (item) => item.problem || item.status === 'offscreen' || item.status === 'hidden';
  /** Typed from an uncertain reading, or (in "ask me first" mode) waiting for a decision. */
  const isToCheck = (item) => item.review || item.flagged;

  function itemNode(item, snap) {
    const threshold = snap.settings.confidenceThreshold;
    const attention = isFailing(item) || isToCheck(item);
    const node = h('div', { class: 'item' + (attention ? ' attn' : '') });
    const [label, tone] = item.flagged ? ['check', 'warn'] : STATUS_TEXT[item.status] || [item.status, ''];
    const waited = item.waited >= 1000 ? ` · waited ${fmtLatency(item.waited)} for the field` : '';
    const where = item.label + (item.detail ? ' — ' + item.detail : '') + waited;
    const text = h('div', { class: 'text' + (item.text.indexOf('\n') !== -1 ? ' multi' : ''), title: item.text ? item.text + '\n' + where : where });
    if (item.text) text.append(...textNodes(item.text, item.chars, threshold));
    else text.append(h('span', { class: 'muted', text: '—' }));

    let action;
    if (item.canOverwrite) {
      action = h('button', {
        class: 'btn small', text: 'Overwrite', title: 'Replace what is in the field with this text',
        onclick: () => Automation.overwrite(item.key),
      });
    } else if (item.problem) {
      action = h('button', {
        class: 'btn small', text: 'Retry', title: 'Read again and type again',
        onclick: () => Automation.reprocess(item.key),
      });
    } else if (item.flagged) {
      action = h('button', {
        class: 'btn small', text: 'OK', title: 'I checked it — remove from this list',
        onclick: () => Automation.acknowledge(item.key),
      });
    } else {
      action = h('button', {
        class: 'ib', text: '↻', title: 'Read again and re-type', 'aria-label': 'Reprocess',
        onclick: () => Automation.reprocess(item.key),
      });
    }
    node.append(h('div', { class: 'line' },
      text,
      !attention && item.latency != null ? h('span', { class: 'lat', text: fmtLatency(item.latency) }) : null,
      attention && item.confidence != null && item.kind !== 'dom' && item.confidence < threshold
        ? h('span', { class: 'chip warn', text: item.confidence + '%', title: 'OCR confidence' }) : null,
      h('span', { class: 'chip ' + tone, text: label }),
      action,
      h('button', {
        class: 'ib', text: '⧉', title: 'Copy this text', 'aria-label': 'Copy text',
        onclick: async () => toast((await Automation.copy(item.key)) ? 'Copied.' : 'Nothing to copy yet.', 'ok'),
      })));
    if (attention) node.append(h('div', { class: 'sub', text: where }));
    if (item.review) {
      const input = h('input', { type: 'text', value: item.text, 'aria-label': 'Correct the text if needed' });
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') Automation.approve(item.key, input.value);
      });
      node.append(h('div', { class: 'review' },
        input,
        h('button', { class: 'btn small good', text: 'Type it', onclick: () => Automation.approve(item.key, input.value) }),
        h('button', { class: 'btn small', text: 'Skip', onclick: () => Automation.skip(item.key) })));
    }
    return node;
  }

  function kpi(value, label, tone, title) {
    return h('div', { class: 'kpi ' + (tone || ''), title }, h('b', { text: value }), h('span', { text: label }));
  }

  function fact(label, value, title) {
    return h('span', { title }, label + ' ', h('b', { text: value }));
  }

  /** "3 × field is not empty · 1 × no field": why entries are failing, most common first. */
  function reasonsNode(items) {
    const counts = new Map();
    for (const item of items) {
      const why = (item.detail || (STATUS_TEXT[item.status] || [item.status])[0]).replace(/“[^”]*”/g, '“…”');
      counts.set(why, (counts.get(why) || 0) + 1);
    }
    const top = Array.from(counts).sort((a, b) => b[1] - a[1]).slice(0, 3);
    return h('div', { class: 'why' }, top.map(([why, n]) => h('div', null, h('b', { text: n + ' × ' }), why)));
  }

  function renderHud(snap) {
    if (mode !== 'hud' || !snap) return;
    lastSnapshot = snap;
    // Do not rebuild while the user is typing a correction.
    const active = root.activeElement;
    if (active && active.tagName === 'INPUT' && panel.contains(active)) return;

    const s = snap.stats;
    const running = snap.status === 'running';
    const paused = snap.status === 'paused';
    const statusText = snap.dead ? 'Reload needed' : running ? 'Running' : paused ? 'Paused' : 'Stopped';
    const failing = snap.items.filter(isFailing);
    const toCheck = snap.items.filter(isToCheck);
    if (!viewPicked) view = failing.length || !toCheck.length ? 'failed' : 'check';

    const head = h('div', { class: 'head' },
      h('span', { class: 'dot ' + (running ? 'running' : paused ? 'paused' : ''), title: statusText }),
      minimized
        ? h('span', { class: 'title', title: `${statusText} — typed · failed · to check · average time` },
          h('span', { class: 'n ok', text: s.completed + ' ✓' }), '  ',
          h('span', { class: 'n ' + (failing.length ? 'bad' : 'muted'), text: failing.length + ' ✗' }), '  ',
          h('span', { class: 'n ' + (toCheck.length ? 'warn' : 'muted'), text: toCheck.length + ' ?' }),
          h('small', { text: fmtLatency(s.avgLatency) }))
        : h('span', { class: 'title', title: 'OCR AutoTyper', text: statusText }),
      !minimized && running ? h('button', { class: 'ib', text: 'Pause', onclick: () => Automation.pause() }) : null,
      !minimized && paused ? h('button', { class: 'ib', text: 'Resume', onclick: () => Automation.resume() }) : null,
      !minimized && !running && !paused && !snap.dead
        ? h('button', { class: 'ib', text: 'Start', onclick: () => Automation.start() }) : null,
      !minimized && (running || paused) ? h('button', { class: 'ib', text: 'Stop', onclick: () => Automation.stop() }) : null,
      !minimized ? h('button', { class: 'ib', text: 'Setup', title: 'Edit mappings', onclick: () => UI.openConfig() }) : null,
      h('button', {
        class: 'ib', text: minimized ? '▢' : '–', title: minimized ? 'Expand' : 'Minimise', 'aria-label': minimized ? 'Expand' : 'Minimise',
        onclick: () => {
          minimized = !minimized;
          renderHud(lastSnapshot);
        },
      }),
      !minimized && !running && !paused
        ? h('button', { class: 'ib', text: '✕', title: 'Close', 'aria-label': 'Close', onclick: () => UI.hideHud() }) : null);
    makeDraggable(head);

    if (minimized) {
      panel.className = 'panel min';
      panel.replaceChildren(head);
      panel.style.display = 'flex';
      return;
    }

    // Analytics: five numbers, then the details in one quiet line.
    const kpis = h('div', { class: 'kpis' },
      kpi(String(s.completed), 'Typed', s.completed ? 'ok' : '', 'Entries typed and verified'),
      kpi(String(failing.length), 'Failed', failing.length ? 'bad' : '', 'Entries that could not be typed or read (drops when a retry works)'),
      kpi(String(toCheck.length), 'To check', toCheck.length ? 'warn' : '', 'Typed from an uncertain reading — worth a look'),
      kpi(s.successRate == null ? '—' : s.successRate + '%', 'Success', s.successRate != null && s.successRate < 100 ? 'warn' : '', 'Typed ÷ (typed + failed)'),
      kpi(fmtLatency(s.avgLatency), 'Avg time', '', 'Average time from the text appearing to the field holding it (waiting for a field is not counted)'));
    const screenRead = snap.items.some((i) => i.kind === 'shot'); // only these need a picture of the screen
    const via = screenRead ? { stream: 'live capture', screenshot: 'screenshots', none: '' }[snap.capture] || '' : '';
    const facts = h('div', { class: 'facts' },
      fact('last', fmtLatency(s.lastLatency)),
      s.minLatency != null ? fact('fastest', fmtLatency(s.minLatency)) : null,
      s.maxLatency != null ? fact('slowest', fmtLatency(s.maxLatency)) : null,
      s.maxWait >= 1000 ? fact('longest wait', fmtLatency(s.maxWait), 'Longest time an entry waited for its field to become usable') : null,
      s.avgConfidence != null ? fact('confidence', s.avgConfidence + '%', 'Average OCR confidence') : null,
      fact('retries', String(s.retries + s.autoRetries), `${s.autoRetries} automatic, ${s.retries} by you`),
      s.recovered ? fact('recovered', String(s.recovered), 'Failed entries that were typed after a retry') : null,
      s.cleared ? fact('emptied by page', String(s.cleared), 'The page took the text and emptied the field itself') : null,
      snap.settings.autoSubmit !== false ? fact('submitted', String(s.submitted), 'Times the filled fields were sent: ' + (snap.submitButton ? 'clicks “' + snap.submitButton + '”' : 'presses Enter')) : null,
      via ? h('span', { text: via }) : null);

    const tab = (id, label, n, tone) => h('button', {
      class: 'tab' + (view === id ? ' on' : '') + (n && tone ? ' ' + tone : ''), 'aria-pressed': String(view === id),
      onclick: () => {
        view = id;
        viewPicked = true;
        renderHud(lastSnapshot);
      },
    }, label + ' ', h('span', { class: 'n', text: String(n) }));
    const overwritable = snap.items.filter((i) => i.canOverwrite).length;
    let bulk = null;
    if (view === 'check' && toCheck.some((i) => i.flagged)) {
      bulk = h('button', { class: 'btn small', text: 'All OK', title: 'I checked them — empty this list', onclick: () => Automation.acknowledge(null) });
    } else if (s.problems) {
      bulk = h('button', {
        class: 'btn small primary', text: `Retry failed (${s.problems})`, title: 'Read and type every failed or blocked entry again',
        onclick: () => {
          const n = Automation.retryFailed();
          toast(n ? `Retrying ${n} ${n === 1 ? 'entry' : 'entries'}…` : 'Nothing to retry.', 'ok');
        },
      });
    }
    const bar = h('div', { class: 'bar' },
      h('div', { class: 'tabs' },
        tab('failed', 'Failed', failing.length, 'alert'),
        tab('check', 'Check', toCheck.length, 'caution'),
        tab('all', 'All', snap.items.length, '')),
      h('span', { class: 'spacer' }),
      bulk,
      h('button', {
        class: 'ib', text: '⧉', title: 'Copy all recognised text', 'aria-label': 'Copy all recognised text',
        onclick: async () => toast((await Automation.copyAll()) ? 'Copied all recognised text.' : 'Nothing to copy yet.', 'ok'),
      }));

    const body = h('div', { class: 'body' });
    if (snap.message) body.append(h('div', { class: 'note', text: snap.message }));
    const shown = view === 'all' ? snap.items : view === 'check' ? toCheck : failing;
    if (!snap.items.length) {
      body.append(h('p', { class: 'muted', text: 'No mappings on this page.' }));
    } else if (!shown.length) {
      body.append(h('div', { class: 'allgood', text: view === 'check' ? '✓ Nothing to check.' : '✓ No failures.' }));
    } else {
      if (view === 'failed') {
        body.append(reasonsNode(failing));
        if (overwritable > 1) {
          body.append(h('div', { class: 'row tight' },
            h('button', {
              class: 'btn small', text: `Overwrite all ${overwritable}`, title: 'Replace what is in those fields',
              onclick: () => Automation.overwrite(null),
            })));
        }
      }
      // What needs the user comes first; the rest keeps the page's order.
      const rank = (item) => (item.review ? 0 : ATTENTION[item.status] || 9);
      const list = shown.map((item, i) => ({ item, i })).sort((x, y) => rank(x.item) - rank(y.item) || x.i - y.i);
      list.slice(0, 60).forEach(({ item }) => body.append(itemNode(item, snap)));
      if (list.length > 60) body.append(h('p', { class: 'muted', text: `…and ${list.length - 60} more.` }));
    }
    if (snap.capture === 'screenshot' && running && screenRead) {
      body.append(h('div', { class: 'note', text: snap.settings.liveCapture
        ? 'Reading the screen by screenshot (Chrome allows 2 per second). Click the extension icon once to switch to fast live capture.'
        : 'Reading the screen by screenshot (Chrome allows 2 per second). Turn on “Live capture” in the popup for faster reading.' }));
    }

    const scroll = panel.querySelector('.body');
    const top = scroll ? scroll.scrollTop : 0;
    panel.className = 'panel hud';
    panel.replaceChildren(head, kpis, facts, bar, body);
    panel.style.display = 'flex';
    body.scrollTop = top;
    avoidCaptureAreas();
  }

  // ----------------------------------------------------------------- API
  let resumeAfterConfig = false;

  const UI = (OAT.UI = {
    host: () => host,
    hoverBox: () => {
      ensure();
      return hoverEl;
    },
    dragSurface: () => {
      ensure();
      return dragEl;
    },
    banner,
    toast,

    get mode() {
      return mode;
    },

    async openConfig() {
      ensure();
      if (Automation.status === 'running') {
        Automation.pause();
        resumeAfterConfig = true;
      }
      if (Automation.status === 'idle') await Automation.load();
      mode = 'config';
      minimized = false;
      if (!userMoved) {
        panel.style.left = 'auto';
        panel.style.top = 'auto';
        panel.style.right = '16px';
        panel.style.bottom = '16px';
      }
      renderConfig();
      startMarks();
    },

    closeConfig(silent) {
      if (mode !== 'config') return;
      OAT.Picker.cancel();
      mode = 'none';
      layer.replaceChildren();
      panel.style.display = 'none';
      if (silent) {
        resumeAfterConfig = false;
        return;
      }
      if (Automation.status !== 'idle') {
        // Mappings may have changed: pick them up, then carry on.
        Automation.load().then(() => {
          if (resumeAfterConfig) Automation.resume();
          resumeAfterConfig = false;
          UI.showHud();
        });
      }
    },

    showHud() {
      ensure();
      if (mode === 'config') return;
      mode = 'hud';
      renderHud(Automation.snapshot());
    },

    hideHud() {
      if (mode !== 'hud') return;
      mode = 'none';
      panel.style.display = 'none';
    },

    /**
     * Paint the layout-sync marker: six 4 px cells [dark, light, bit2, bit1, bit0, dark]
     * in a corner that no captured area touches. The OCR side accepts a live video
     * frame only when it shows this number (see markerVisible in offscreen.js).
     * @returns {{x:number, y:number, cell:number, n:number}} where it is, in viewport pixels
     */
    syncMark(n, rects) {
      ensure();
      const W = 24;
      const H = 4;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const corners = [[0, vh - H], [0, 0], [vw - W, vh - H], [vw - W, 0]];
      const clear = (c) => !rects.some((r) => !(r.x > c[0] + W + 2 || r.x + r.w < c[0] - 2 || r.y > c[1] + H + 2 || r.y + r.h < c[1] - 2));
      const at = corners.find(clear) || corners[0];
      const bits = [0, 1, (n >> 2) & 1, (n >> 1) & 1, n & 1, 0];
      const cells = syncEl.children;
      for (let i = 0; i < 6; i++) cells[i].style.background = bits[i] ? '#fff' : '#000';
      syncEl.style.left = at[0] + 'px';
      syncEl.style.top = at[1] + 'px';
      syncEl.style.display = 'block';
      return { x: at[0], y: at[1], cell: 4, n };
    },

    syncMarkOff() {
      if (syncEl) syncEl.style.display = 'none';
    },

    /** Take our overlays out of the picture before a screen capture. */
    async hideForCapture() {
      if (!host) return;
      host.style.visibility = 'hidden';
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await util.sleep(90);
    },

    showAfterCapture() {
      if (host) host.style.visibility = 'visible';
    },
  });

  bus.on('state', (snap) => {
    if (mode === 'hud') renderHud(snap);
  });
  bus.on('typed', ({ el }) => flash(el));
  window.addEventListener('resize', () => {
    if (mode === 'hud') avoidCaptureAreas();
  });
})();

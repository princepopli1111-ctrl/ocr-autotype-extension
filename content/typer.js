/*
 * OCR AutoTyper — typing module.
 *
 * Puts text into a field the way the page expects it, then reads the field
 * back to prove the page accepted exactly that text.
 *
 *   - Plain inputs / textareas: native value setter + beforeinput/input/change
 *     (this is what makes React, Vue, Angular, Svelte controlled inputs update).
 *   - contenteditable editors: insertText command, with a DOM fallback.
 *   - <select>: picks the option whose text or value matches exactly.
 *
 * The text is passed through untouched: no trimming, casing or normalisation
 * (only single-line inputs get their line breaks replaced by spaces, because
 * such a field cannot hold a line break).
 */
(function () {
  'use strict';
  const OAT = globalThis.__OCR_AUTOTYPER__;
  if (!OAT || OAT.Typer) return;
  const { util } = OAT;

  function valueSetter(el) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    return desc && desc.set ? desc.set : null;
  }

  function setNative(el, value) {
    const setter = valueSetter(el);
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function keyEvent(el, type, ch) {
    const code = ch.length === 1 ? ch.toUpperCase().charCodeAt(0) : 0;
    el.dispatchEvent(new KeyboardEvent(type, {
      key: ch,
      code: /[a-z]/i.test(ch) ? 'Key' + ch.toUpperCase() : /[0-9]/.test(ch) ? 'Digit' + ch : '',
      keyCode: code,
      which: code,
      bubbles: true,
      cancelable: true,
      composed: true,
    }));
  }

  function beforeInput(el, data, inputType) {
    return el.dispatchEvent(new InputEvent('beforeinput', {
      data, inputType, bubbles: true, cancelable: true, composed: true,
    }));
  }

  function inputEvent(el, data, inputType) {
    el.dispatchEvent(new InputEvent('input', { data, inputType, bubbles: true, cancelable: false, composed: true }));
  }

  function changeEvent(el) {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function caretToEnd(el) {
    try {
      const n = el.value.length;
      el.setSelectionRange(n, n);
    } catch (e) { /* this input type has no selection */ }
  }

  function editableText(el) {
    return (el.innerText || '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').replace(/\n$/, '');
  }

  OAT.Typer = {
    /** What the field holds right now. */
    currentValue(el) {
      const kind = util.fieldKind(el);
      if (kind === 'editable') return editableText(el);
      if (kind === 'select') {
        const opt = el.selectedOptions && el.selectedOptions[0];
        return opt ? opt.text : '';
      }
      return kind ? el.value : '';
    },

    /** The text as this kind of field can hold it. */
    fit(el, text) {
      const kind = util.fieldKind(el);
      if (kind === 'input' || kind === 'select') return text.replace(/\s*\n+\s*/g, ' ');
      return text;
    },

    /**
     * Press Enter in a field, the way a person does to send what they typed.
     * A scripted key press reaches the page's own key handlers but does not make the
     * browser send the form, so that part is done directly (with the form's validation).
     * @returns {{ok:boolean, how?:string, reason?:string}}
     */
    pressEnter(el) {
      if (!el || !el.isConnected) return { ok: false, reason: 'the field is gone' };
      try {
        el.focus({ preventScroll: true });
      } catch (e) { /* not focusable */ }
      const key = (type) => el.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true,
      }));
      let how = 'Enter key';
      const proceed = key('keydown') && key('keypress');
      const form = el.tagName === 'INPUT' ? el.form : null;
      if (proceed && form && form.isConnected) {
        try {
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.submit();
          how = 'form';
        } catch (e) { /* the page's key handlers have had their chance */ }
      }
      if (el.isConnected) key('keyup');
      return { ok: true, how };
    },

    /** Click a button the user chose as the site's "submit". */
    clickButton(el) {
      if (!el || !el.isConnected) return { ok: false, reason: 'the submit button was not found' };
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, reason: 'the submit button is disabled' };
      if (!util.isRendered(el)) return { ok: false, reason: 'the submit button is hidden' };
      el.click();
      return { ok: true, how: 'button' };
    },

    /** Can we type here at all? */
    canType(el) {
      if (!el || !el.isConnected) return { ok: false, reason: 'destination field not found' };
      const kind = util.fieldKind(el);
      if (!kind) return { ok: false, reason: 'destination is not a text field' };
      if (el.disabled) return { ok: false, reason: 'destination field is disabled' };
      if (el.readOnly) return { ok: false, reason: 'destination field is read-only' };
      if (!util.isRendered(el)) return { ok: false, reason: 'destination field is hidden' };
      return { ok: true, kind };
    },

    /**
     * Type `text` into `el` and verify.
     * @param {{delay?:number, focus?:boolean, shouldAbort?:()=>boolean}} opts
     * @returns {Promise<{ok:boolean, value:string, method:string, at?:number, reason?:string, aborted?:boolean}>}
     */
    async type(el, text, opts) {
      opts = opts || {};
      const can = this.canType(el);
      if (!can.ok) return { ok: false, value: '', method: 'none', reason: can.reason };
      const kind = can.kind;
      const wanted = this.fit(el, text);
      const delay = Math.max(0, opts.delay || 0);
      let method = 'native';

      if (opts.focus !== false) {
        try {
          el.focus({ preventScroll: true });
        } catch (e) { /* not focusable */ }
      }

      if (kind === 'select') {
        const options = Array.from(el.options);
        const hit = options.find((o) => o.text === wanted) || options.find((o) => o.value === wanted);
        if (!hit) return { ok: false, value: this.currentValue(el), method: 'select', reason: 'no option matches the text exactly' };
        el.selectedIndex = hit.index;
        inputEvent(el, null, 'insertReplacementText');
        changeEvent(el);
        return { ok: true, value: hit.text, method: 'select', at: util.now() };
      }

      if (kind === 'editable') {
        method = 'insertText';
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        let done = false;
        try {
          done = document.execCommand('insertText', false, wanted);
        } catch (e) {
          done = false;
        }
        if (!done || editableText(el) !== wanted) {
          method = 'dom';
          if (beforeInput(el, wanted, 'insertText')) {
            el.textContent = wanted;
            inputEvent(el, wanted, 'insertText');
          }
        }
        const at = util.now();
        await util.sleep(20);
        const now = editableText(el);
        return now === wanted
          ? { ok: true, value: now, method, at }
          : { ok: false, value: now, method, reason: 'the editor did not accept the text' };
      }

      // <input> / <textarea>
      const before = el.value;
      const gone = () => ({ ok: false, value: '', method, reason: 'the page replaced the field while typing', replaced: true });
      // `entered`: the field held exactly our text at the moment we put it there. If it
      // is empty afterwards, the page took the text and emptied the field itself (forms
      // that move on by themselves, typing tests) — that is not a failed entry.
      let entered = false;
      if (delay === 0) {
        const last = wanted.slice(-1);
        if (last) keyEvent(el, 'keydown', last);
        if (beforeInput(el, wanted, 'insertText')) {
          setNative(el, wanted);
          entered = el.value === wanted;
          caretToEnd(el);
          inputEvent(el, wanted, 'insertText');
        }
        if (last) keyEvent(el, 'keyup', last);
      } else {
        setNative(el, '');
        inputEvent(el, null, 'deleteContentBackward');
        let typed = '';
        let all = '';
        for (const ch of Array.from(wanted)) {
          if (opts.shouldAbort && opts.shouldAbort()) {
            return { ok: false, value: el.value, method, reason: 'source changed while typing', aborted: true };
          }
          if (!el.isConnected) return gone();
          keyEvent(el, 'keydown', ch);
          keyEvent(el, 'keypress', ch);
          if (beforeInput(el, ch, 'insertText')) {
            typed += ch;
            all += ch;
            setNative(el, typed);
            entered = all === wanted && el.value === typed;
            caretToEnd(el);
            inputEvent(el, ch, 'insertText');
            // Carry on from what the field shows now, as a person's next key press would.
            if (el.isConnected) typed = el.value;
          }
          keyEvent(el, 'keyup', ch);
          await util.sleep(delay);
        }
      }
      if (!el.isConnected) return gone();
      changeEvent(el);
      const at = util.now(); // the text is in the field from here on
      if (!el.isConnected) return gone();

      const taken = () => entered && el.value === '';
      if (el.value !== wanted && !taken() && (!entered || el.value === before)) {
        // Our edit did not reach the field (the page cancelled it or put the old text
        // back). Second method: let the browser itself perform the edit (needs page focus).
        try {
          el.focus({ preventScroll: true });
          el.select();
          if (document.execCommand('insertText', false, wanted)) method = 'insertText';
        } catch (e) { /* stays failed below */ }
      }
      // Verify once more shortly after: some frameworks re-render or re-format the value a moment later.
      await util.sleep(25);
      if (!el.isConnected) return gone();
      const value = el.value;
      if (value === wanted) return { ok: true, value, method, at };
      if (taken()) return { ok: true, value: '', method, at, cleared: true };
      let reason = 'the field shows “' + util.shorten(value, 30) + '” instead';
      if (el.maxLength > 0 && wanted.length > el.maxLength) reason = `text is longer than the field allows (${el.maxLength})`;
      else if (el.type === 'number' && value === '') reason = 'a number field rejected non-numeric text';
      return { ok: false, value, method, reason };
    },
  };
})();

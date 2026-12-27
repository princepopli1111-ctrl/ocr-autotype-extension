/*
 * OCR AutoTyper — look-alike guard.
 *
 * Some glyphs are (nearly) the same picture in many fonts:
 *     I  l  1  |        O  0        S  5  8  B        c/C  o/O  s/S  v/V  w/W  x/X  z/Z ...
 * A neural recogniser decides those from context and can be confidently
 * wrong. This module refuses to accept such a character on the recogniser's
 * word alone. For every look-alike it asks two independent questions:
 *
 *   1. Shape   — does the glyph's geometry settle it?
 *                  a "1" with a flag is not a plain bar;
 *                  a bar taller than the capitals is "l";
 *                  a slashed/dotted round glyph is "0";
 *                  of two round glyphs with the same height, the wider is "O";
 *                  "8"/"B" have enclosed counters, "S"/"5" have none.
 *   2. Context — is the reading the natural one where it stands?
 *                  "l" inside a lowercase word, "0" inside a number, "I" inside CAPITALS.
 *
 * A character that neither question supports is flagged, never guessed.
 * The only automatic correction is O <-> 0, and only on decisive geometry.
 *
 * Classic script, loaded in the offscreen document. Exposes `OCRLookalike`.
 */
(function (root) {
  'use strict';

  const BAR = 'Il1|';
  const ROUND = 'O0';
  const HOLES = 'S58B';
  // Upper/lower pairs with the same shape: only size tells them apart.
  const CASE_TWINS = 'cCoOsSuUvVwWxXzZpP';

  const isLower = (c) => !!c && c >= 'a' && c <= 'z';
  const isUpper = (c) => !!c && c >= 'A' && c <= 'Z';
  const isDigit = (c) => !!c && c >= '0' && c <= '9';
  const isAlnum = (c) => isLower(c) || isUpper(c) || isDigit(c);

  /** Is this reading the natural one given its neighbours? */
  function contextSupports(chars, i, soleChar) {
    if (soleChar) return false; // a lone glyph has no context at all
    const ch = chars[i].ch;
    const prev = i > 0 ? chars[i - 1].ch : '';
    const next = i < chars.length - 1 ? chars[i + 1].ch : '';
    switch (ch) {
      case 'l':
        if (isDigit(prev) || isDigit(next)) return false;
        if (isLower(next)) return true; // "la", "Al-pha"
        return !isAlnum(next) && isLower(prev); // word-final after lowercase: "Mohal(i)", "all"
      case 'I':
        if (isDigit(prev) || isDigit(next)) return false;
        if (!isAlnum(prev)) return true; // word start ("India", "IS") or the word "I"
        if (isUpper(prev)) return isUpper(next) || !isAlnum(next);
        return false;
      case '1':
      case '0':
        if (isDigit(prev) || isDigit(next)) return true; // inside a number
        return !isLower(prev) && !isUpper(prev) && !isLower(next) && !isUpper(next); // "Level 0", "#1"
      case 'O':
        if (isDigit(prev) || isDigit(next)) return false;
        if (!isAlnum(prev)) return isAlnum(next); // "Order", "OK" — but not a lone "O"
        if (isUpper(prev)) return isUpper(next) || !isAlnum(next);
        return false;
      case '|':
        return !isAlnum(prev) && !isAlnum(next);
      default:
        return true;
    }
  }

  /** @returns {'support'|'ambiguous'|'contradict'} */
  function barShape(ch, run, ctx) {
    const plainBar = run.fill >= 0.86 && run.w <= Math.max(2, run.h * 0.34);
    if (ch === '1') return plainBar ? 'contradict' : 'support';
    if (ch === '|') return 'ambiguous';
    if (!plainBar) return 'support'; // serifs / hooks: the recogniser had real features to go on
    if (ctx.capH) {
      const taller = run.h >= ctx.capH * 1.07 && run.h - ctx.capH >= 1;
      if (ch === 'l') return taller ? 'support' : 'ambiguous';
      if (ch === 'I') return taller ? 'contradict' : 'ambiguous';
    }
    return 'ambiguous';
  }

  /** Slashed / dotted zero: the mark crosses the counter (3 strokes on the middle row) or splits it in two. */
  function isMarkedZero(run, an) {
    const Pre = root.OCRPre;
    return run.w >= 5 && (Pre.middleStrokes(an, run) >= 3 || Pre.countHoles(an, run) >= 2);
  }

  /**
   * Some glyphs touch, so runs and characters cannot be paired one to one. The
   * recogniser reports where it saw each character; a run that holds exactly one
   * character is that character's own glyph and can still be measured.
   * Only used when the pairing is consistent everywhere: every character lies in
   * a run, every run holds a character, in reading order.
   * @returns {Array<object|null>|null} per glyph: its run, or null when it touches a neighbour
   */
  function standaloneRuns(chars, glyphs, plain) {
    if (!plain.length || plain.length > glyphs.length) return null;
    const owner = [];
    const load = new Array(plain.length).fill(0);
    let last = 0;
    for (const ci of glyphs) {
      const x = chars[ci].x;
      if (typeof x !== 'number') return null;
      let at = -1;
      for (let r = last; r < plain.length; r++) {
        if (x >= plain[r].x0 - 0.5 && x <= plain[r].x1 + 0.5) {
          at = r;
          break;
        }
      }
      if (at < 0) return null; // a character between runs: positions are not trustworthy here
      owner.push(at);
      load[at]++;
      last = at;
    }
    if (load.some((n) => n === 0)) return null;
    return owner.map((r, k) => {
      if (load[r] !== 1) return null;
      const run = plain[r];
      const ch = chars[glyphs[k]].ch;
      // Sanity: a stroke character cannot own a wide run, a round one cannot own a sliver.
      if (BAR.indexOf(ch) !== -1 && run.w > run.h * 0.62) return null;
      if (ROUND.indexOf(ch) !== -1 && (run.w < run.h * 0.4 || run.w > run.h * 1.35)) return null;
      return run;
    });
  }

  /**
   * Is there another round glyph, read as the same character, that is clearly a
   * different glyph? Two prints of one glyph can differ by a pixel in width
   * (sub-pixel placement) but never in height, so a difference in both, with
   * distinctly different proportions, means two different characters.
   * The rounder of the two is the one in doubt when read as "0", the slimmer when read as "O".
   */
  function differentTwin(run, ch, ctx) {
    const aspect = run.w / run.h;
    for (let i = 0; i < ctx.rounds.length; i++) {
      const peer = ctx.rounds[i];
      if (peer === run || ctx.roundCh[i] !== ch) continue;
      if (peer.h === run.h || Math.abs(peer.h - run.h) > Math.max(1, run.h * 0.12)) continue;
      const pa = peer.w / peer.h;
      if (ch === '0' && run.w > peer.w && aspect >= pa * 1.2) return true;
      if (ch === 'O' && run.w < peer.w && pa >= aspect * 1.2) return true;
    }
    return false;
  }

  /** @returns {{is:string, strong:boolean}} what the geometry says a round glyph is ('' = cannot tell) */
  function roundShape(run, ctx, an) {
    if (ctx.marked.indexOf(run) !== -1) return { is: '0', strong: true };
    const aspect = run.w / run.h;
    for (const peer of ctx.rounds) {
      if (peer === run || Math.abs(peer.h - run.h) > Math.max(1, run.h * 0.12)) continue;
      const pa = peer.w / peer.h;
      if (pa >= aspect * 1.2 && peer.w - run.w >= 2) return { is: '0', strong: true };
      if (aspect >= pa * 1.2 && run.w - peer.w >= 2) return { is: 'O', strong: true };
    }
    if (aspect >= 0.86 && (!ctx.capH || run.h >= ctx.capH * 0.9)) return { is: 'O', strong: false };
    return { is: '', strong: false };
  }

  /**
   * Check one recognised line. `chars` is updated in place.
   *
   * @param {Array<{ch:string,p:number}>} chars  recognised characters (spaces included)
   * @param {object} an    analysis from OCRPre.analyze
   * @param {object} band  the line's band
   * @param {'relaxed'|'standard'|'strict'} level
   * @param {boolean} soleLine  true when this line is the whole text
   * @returns {{flags:string[], notes:string[]}}
   */
  function guard(chars, an, band, level, soleLine) {
    const Pre = root.OCRPre;
    const flags = new Set();
    const notes = [];
    const glyphs = [];
    for (let i = 0; i < chars.length; i++) if (chars[i].ch !== ' ') glyphs.push(i);
    if (!glyphs.length) return { flags: [], notes };

    if (level !== 'relaxed') {
      const suspects = glyphs.filter((i) => {
        const c = chars[i].ch;
        return BAR.indexOf(c) !== -1 || ROUND.indexOf(c) !== -1 || HOLES.indexOf(c) !== -1;
      });
      if (suspects.length) {
        // Map characters to glyph runs: all of them when the counts line up exactly,
        // otherwise only the characters whose glyph stands alone.
        let runs = null;
        let partial = false;
        try {
          const all = Pre.glyphRunsFor(an, band, glyphs.length);
          if (all.length === glyphs.length) runs = all;
          else {
            runs = standaloneRuns(chars, glyphs, Pre.glyphRuns(an, band));
            partial = true;
          }
        } catch (e) {
          runs = null;
        }
        // approx: the glyphs touched and had to be cut apart — measurements are rough.
        const ctx = { capH: 0, rounds: [], roundCh: [], marked: [], approx: !!runs && runs.some((r) => r && r.approx) };
        if (runs) {
          glyphs.forEach((ci, k) => {
            if (!runs[k]) return;
            const c = chars[ci].ch;
            // Capital / digit height reference from characters that are not themselves in doubt.
            if ((isUpper(c) && 'IOJQ'.indexOf(c) === -1) || (isDigit(c) && c !== '0' && c !== '1')) {
              if (runs[k].h > ctx.capH) ctx.capH = runs[k].h;
            }
            if (ROUND.indexOf(c) !== -1) {
              ctx.rounds.push(runs[k]);
              ctx.roundCh.push(c);
              if (isMarkedZero(runs[k], an)) ctx.marked.push(runs[k]);
            }
          });
        }
        const sole = soleLine && glyphs.length === 1;
        const doubt = (ci, note) => {
          flags.add('lookalike');
          chars[ci].p = Math.min(chars[ci].p, 0.55);
          chars[ci].doubt = true;
          notes.push(note);
        };

        for (const ci of suspects) {
          const k = glyphs.indexOf(ci);
          const ch = chars[ci].ch;
          const run = runs ? runs[k] : null;

          if (HOLES.indexOf(ch) !== -1) {
            if (!run || run.h < 7 || ctx.approx) continue;
            const holes = Pre.countHoles(an, run);
            if ((ch === 'S' || ch === '5') && holes > 0) doubt(ci, `"${ch}" has an enclosed loop — could be 8 or B`);
            else if ((ch === '8' || ch === 'B') && holes === 0) doubt(ci, `"${ch}" has no enclosed loops — could be S or 5`);
            continue;
          }

          const context = level !== 'strict' && contextSupports(chars, ci, sole);

          if (ROUND.indexOf(ch) !== -1) {
            const shape = run ? roundShape(run, ctx, an) : { is: '', strong: false };
            // How sure the recogniser was that this glyph is one of the pair O / 0 at all.
            const other = ch === 'O' ? '0' : 'O';
            const pairMass = chars[ci].p + (chars[ci].alt === other ? chars[ci].altP || 0 : 0);
            if (shape.is && shape.is !== ch && shape.strong && ctx.approx) {
              doubt(ci, `"${ch}" is shaped like "${shape.is}", but the glyphs touch — cannot be sure`);
            } else if (shape.is && shape.is !== ch && shape.strong) {
              notes.push(`"${ch}" corrected to "${shape.is}" by glyph shape`);
              chars[ci].ch = shape.is;
              // The geometry picks between the two; the recogniser must still vouch for the pair.
              chars[ci].p = pairMass >= 0.8 ? 0.88 : Math.min(Math.max(chars[ci].p, 0.5), 0.88);
              chars[ci].fixed = true;
              chars[ci].shapeStrong = true;
              flags.add('shape-corrected');
            } else if (shape.is === ch && shape.strong) {
              if (!ctx.approx) {
                chars[ci].shapeStrong = true; // the geometry itself says so
                if (pairMass >= 0.8) chars[ci].p = Math.max(chars[ci].p, 0.9);
              }
            } else if (run && differentTwin(run, ch, ctx)) {
              // Two visibly different round glyphs were both read as the same character.
              doubt(ci, `"${ch}" is not shaped like the other "${ch}" here — one of them may be ${ch === 'O' ? '0 (zero)' : 'O (letter)'}`);
            } else if (ch === '0' && run && ctx.marked.some((m) => m !== run && Math.abs(m.h - run.h) <= Math.max(1, run.h * 0.12))) {
              // This font marks its zeros with a slash or dot, and this one has none.
              doubt(ci, '"0" has no slash or dot, unlike the other zeros here — could be O (letter)');
            } else if (shape.is !== ch && !context) {
              doubt(ci, `"${ch}" could also be ${ch === 'O' ? '0 (zero)' : 'O (letter)'}`);
            }
            continue;
          }

          // Bar class.
          const shape = run && !ctx.approx ? barShape(ch, run, ctx) : 'ambiguous';
          // With only some glyphs measurable, a stroke's shape alone is not enough: in serif
          // faces "l" and "1" are both footed bars. The neighbours have to agree as well.
          if (shape === 'support' && (!partial || context)) continue;
          if (shape === 'ambiguous' && context) continue;
          doubt(ci, `"${ch}" could also be another of I / l / 1`);
        }
      }
    }

    // Case twins with nothing in the line to measure them against.
    const letters = glyphs.map((i) => chars[i].ch).filter((c) => isAlnum(c));
    const hasReference = letters.some((c) => isDigit(c) || CASE_TWINS.indexOf(c) === -1);
    if (letters.length && !hasReference) {
      flags.add('case-ambiguous');
      notes.push('upper/lower case cannot be told apart from shape alone here');
      for (const i of glyphs) {
        if (CASE_TWINS.indexOf(chars[i].ch) !== -1) {
          chars[i].p = Math.min(chars[i].p, 0.6);
          chars[i].doubt = true;
        }
      }
    }
    return { flags: Array.from(flags), notes };
  }

  root.OCRLookalike = { guard, contextSupports, CASE_TWINS };
})(typeof self !== 'undefined' ? self : this);

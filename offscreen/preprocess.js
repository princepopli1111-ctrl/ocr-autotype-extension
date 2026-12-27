/*
 * OCR AutoTyper — image preprocessing module.
 *
 * Turns a raw crop of the screen into clean single-line images the recogniser
 * reads reliably:
 *
 *   grayscale (best-contrast channel)  ->  polarity fix (dark text on white)
 *   ->  Otsu threshold + despeckle (layout analysis only)
 *   ->  line segmentation (row projection, valley splitting, rule removal)
 *   ->  per line: tight crop, contrast stretch, optional median denoise,
 *       smooth rescale to the model's input height, normalise to a tensor.
 *
 * Nothing here changes what the text says; it only makes pixels easier to read.
 * Classic script, loaded in the offscreen document. Exposes `OCRPre`.
 */
(function (root) {
  'use strict';

  function makeCanvas(w, h) {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  /** Otsu threshold on a 256-bin histogram, with class statistics. */
  function otsu(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0;
    let wB = 0;
    let best = -1;
    let thr = 127;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) {
        best = between;
        thr = t;
      }
    }
    let w0 = 0;
    let s0 = 0;
    for (let i = 0; i <= thr; i++) {
      w0 += hist[i];
      s0 += i * hist[i];
    }
    const w1 = total - w0;
    return {
      thr,
      w0,
      w1,
      m0: w0 ? s0 / w0 : 0,
      m1: w1 ? (sum - s0) / w1 : 255,
      variance: best / (total * total || 1),
    };
  }

  function percentileIn(hist, from, to, frac) {
    let total = 0;
    for (let i = from; i <= to; i++) total += hist[i];
    if (!total) return from;
    const target = total * frac;
    let acc = 0;
    for (let i = from; i <= to; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return to;
  }

  /**
   * Did the picture change in a way that matters? Tolerates capture noise
   * (video / JPEG artefacts) but reacts to any real glyph change.
   */
  function hasChanged(prev, cur) {
    if (!prev || prev.w !== cur.w || prev.h !== cur.h) return true;
    const a = prev.gray;
    const b = cur.gray;
    const n = a.length;
    const limit = Math.max(3, Math.round(n * 0.0004));
    let diff = 0;
    for (let i = 0; i < n; i++) {
      const d = a[i] - b[i];
      if (d > 26 || d < -26) {
        if (++diff >= limit) return true;
      }
    }
    return false;
  }

  /** Split a band where two text rows are separated only by a sparse valley. */
  function splitBand(band, rowInk) {
    const h = band.y1 - band.y0 + 1;
    if (h < 14) return [band];
    let peak = 0;
    for (let y = band.y0; y <= band.y1; y++) if (rowInk[y] > peak) peak = rowInk[y];
    if (!peak) return [band];
    const hi = peak * 0.5;
    const lo = peak * 0.1;
    // Find a low row with a dense zone above and below it.
    let seenHigh = false;
    let cut = -1;
    let cutVal = Infinity;
    let candidate = -1;
    let candidateVal = Infinity;
    for (let y = band.y0; y <= band.y1; y++) {
      const v = rowInk[y];
      if (v >= hi) {
        if (seenHigh && candidate >= 0 && candidateVal < cutVal) {
          cut = candidate;
          cutVal = candidateVal;
        }
        seenHigh = true;
        candidate = -1;
        candidateVal = Infinity;
      } else if (seenHigh && v <= lo && v < candidateVal) {
        candidate = y;
        candidateVal = v;
      }
    }
    if (cut < 0) return [band];
    const top = { y0: band.y0, y1: cut - 1 };
    const bottom = { y0: cut + 1, y1: band.y1 };
    const minPart = Math.max(5, h * 0.22);
    if (top.y1 - top.y0 + 1 < minPart || bottom.y1 - bottom.y0 + 1 < minPart) return [band];
    return splitBand(top, rowInk).concat(splitBand(bottom, rowInk));
  }

  /**
   * Analyse a crop: find the text, its polarity and its lines.
   * @param {ImageData} img
   */
  function analyze(img) {
    const w = img.width;
    const h = img.height;
    const d = img.data;
    const n = w * h;
    const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    const luma = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      let r = d[p];
      let g = d[p + 1];
      let b = d[p + 2];
      const a = d[p + 3];
      if (a < 255) {
        // Composite transparent pixels over white.
        const ia = 255 - a;
        r = ((r * a + 255 * ia + 127) / 255) | 0;
        g = ((g * a + 255 * ia + 127) / 255) | 0;
        b = ((b * a + 255 * ia + 127) / 255) | 0;
        d[p] = r;
        d[p + 1] = g;
        d[p + 2] = b;
      }
      const l = (r * 77 + g * 150 + b * 29) >> 8;
      luma[i] = l;
      hist[0][l]++;
      hist[1][r]++;
      hist[2][g]++;
      hist[3][b]++;
    }

    // Use the channel that separates text from background best (coloured
    // text on a coloured background can vanish in plain luminance).
    let best = 0;
    const stats = hist.map((hh) => otsu(hh, n));
    for (let c = 1; c < 4; c++) {
      if (stats[c].variance > stats[best].variance * 1.35) best = c;
    }
    let gray = luma;
    if (best !== 0) {
      gray = new Uint8Array(n);
      for (let i = 0, p = best - 1; i < n; i++, p += 4) gray[i] = d[p];
    }
    const st = stats[best];
    const contrast = st.m1 - st.m0;
    const blank = { blank: true, w, h, gray: luma, contrast };
    if (contrast < 18 || Math.min(st.w0, st.w1) < 4) return blank;

    // Polarity: the majority class is the background. Normalise to dark-on-light.
    const inverted = st.w0 > st.w1;
    const norm = new Uint8Array(n);
    if (inverted) {
      for (let i = 0; i < n; i++) norm[i] = 255 - gray[i];
    } else {
      norm.set(gray);
    }
    const thr = inverted ? 254 - st.thr : st.thr; // ink <=> norm <= thr
    const nh = new Uint32Array(256);
    for (let i = 0; i < n; i++) nh[norm[i]]++;
    // Contrast stretch end points: ink core -> black, paper -> white.
    const lo = percentileIn(nh, 0, thr, 0.2);
    const hi = percentileIn(nh, Math.min(255, thr + 1), 255, 0.35);
    if (hi - lo < 12) return blank;

    // Ink mask.
    const mask = new Uint8Array(n);
    let inkCount = 0;
    for (let i = 0; i < n; i++) {
      if (norm[i] <= thr) {
        mask[i] = 1;
        inkCount++;
      }
    }
    // Despeckle: isolated ink pixels are noise, not glyphs.
    let specks = 0;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        if (!mask[i]) continue;
        const up = y > 0;
        const dn = y < h - 1;
        const lf = x > 0;
        const rt = x < w - 1;
        if ((lf && mask[i - 1]) || (rt && mask[i + 1]) || (up && mask[i - w]) || (dn && mask[i + w])
          || (up && lf && mask[i - w - 1]) || (up && rt && mask[i - w + 1])
          || (dn && lf && mask[i + w - 1]) || (dn && rt && mask[i + w + 1])) continue;
        mask[i] = 2; // mark, clear after the scan so neighbours are judged on the original
        specks++;
      }
    }
    const noisy = specks > 12 && specks > inkCount * 0.04;
    if (specks) {
      for (let i = 0; i < n; i++) {
        if (mask[i] === 2) {
          // Keep lone pixels only on clean images (they can be a tiny dot of an "i").
          mask[i] = noisy ? 0 : 1;
        }
      }
    }

    const rowInk = new Uint32Array(h);
    const colInk = new Uint32Array(w);
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        if (mask[i]) {
          rowInk[y]++;
          colInk[x]++;
        }
      }
    }

    // Drop box borders hugging the edge of the crop (they are not text).
    const edgeY = Math.max(4, Math.round(h * 0.1));
    const edgeX = Math.max(4, Math.round(w * 0.1));
    const dropRow = new Uint8Array(h);
    const dropCol = new Uint8Array(w);
    let dropped = false;
    if (w >= 24) {
      for (let y = 0; y < h; y++) {
        if ((y < edgeY || y >= h - edgeY) && rowInk[y] >= w * 0.9) {
          dropRow[y] = 1;
          dropped = true;
        }
      }
    }
    if (h >= 24) {
      for (let x = 0; x < w; x++) {
        if ((x < edgeX || x >= w - edgeX) && colInk[x] >= h * 0.9) {
          dropCol[x] = 1;
          dropped = true;
        }
      }
    }
    if (dropped) {
      rowInk.fill(0);
      for (let y = 0, i = 0; y < h; y++) {
        for (let x = 0; x < w; x++, i++) {
          if (!mask[i]) continue;
          if (dropRow[y] || dropCol[x]) {
            mask[i] = 0;
            norm[i] = 255;
          } else {
            rowInk[y]++;
          }
        }
      }
    }

    // Text bands = runs of rows containing ink.
    let bands = [];
    let start = -1;
    for (let y = 0; y <= h; y++) {
      const on = y < h && rowInk[y] > 0;
      if (on && start < 0) start = y;
      else if (!on && start >= 0) {
        bands.push({ y0: start, y1: y - 1 });
        start = -1;
      }
    }
    if (!bands.length) return blank;

    // Lines whose descenders/ascenders touch: split at the sparse valley.
    bands = bands.reduce((acc, b) => acc.concat(splitBand(b, rowInk)), []);

    // Merge dots / accents / punctuation slivers into the line they belong to.
    const maxH = bands.reduce((m, b) => Math.max(m, b.y1 - b.y0 + 1), 0);
    let merged = true;
    while (merged && bands.length > 1) {
      merged = false;
      for (let i = 0; i < bands.length; i++) {
        const b = bands[i];
        const bh = b.y1 - b.y0 + 1;
        if (bh >= maxH * 0.45) continue;
        const prev = bands[i - 1];
        const next = bands[i + 1];
        const gPrev = prev ? b.y0 - prev.y1 - 1 : Infinity;
        const gNext = next ? next.y0 - b.y1 - 1 : Infinity;
        if (Math.min(gPrev, gNext) <= maxH * 0.6) {
          if (gPrev <= gNext) prev.y1 = b.y1;
          else next.y0 = b.y0;
          bands.splice(i, 1);
          merged = true;
          break;
        }
      }
    }

    // Horizontal extent of every line.
    for (const b of bands) {
      let bx0 = w;
      let bx1 = -1;
      for (let y = b.y0; y <= b.y1; y++) {
        const row = y * w;
        for (let x = 0; x < bx0; x++) {
          if (mask[row + x]) {
            bx0 = x;
            break;
          }
        }
        for (let x = w - 1; x > bx1; x--) {
          if (mask[row + x]) {
            bx1 = x;
            break;
          }
        }
      }
      b.x0 = bx0;
      b.x1 = bx1;
    }
    bands = bands.filter((b) => b.x1 >= b.x0);
    if (!bands.length) return blank;

    // Remove separator rules / underlines that sit next to real text.
    if (bands.length > 1) {
      const widest = bands.reduce((m, b) => Math.max(m, b.x1 - b.x0 + 1), 0);
      const tallest = bands.reduce((m, b) => Math.max(m, b.y1 - b.y0 + 1), 0);
      const kept = bands.filter((b) => {
        const bh = b.y1 - b.y0 + 1;
        const bw = b.x1 - b.x0 + 1;
        if (bh > Math.max(2, tallest * 0.18) || bw < widest * 0.6 || bw < bh * 8) return true;
        let ink = 0;
        for (let y = b.y0; y <= b.y1; y++) ink += rowInk[y];
        return ink < bw * bh * 0.85; // solid thin bar => a rule, not text
      });
      if (kept.length) bands = kept;
    }

    const heights = bands.map((b) => b.y1 - b.y0 + 1).sort((a, b) => a - b);
    const lineH = heights[heights.length >> 1];
    for (let i = 0; i < bands.length; i++) {
      bands[i].gapTop = i === 0 ? Infinity : bands[i].y0 - bands[i - 1].y1 - 1;
      bands[i].gapBottom = i === bands.length - 1 ? Infinity : bands[i + 1].y0 - bands[i].y1 - 1;
    }

    return {
      blank: false,
      w,
      h,
      gray: luma,
      norm,
      mask,
      lo,
      hi,
      bands,
      lines: bands.length,
      lineH,
      inverted,
      noisy,
      contrast,
    };
  }

  function median3(src, w, h) {
    const out = new Uint8ClampedArray(src.length);
    const win = new Uint8Array(9);
    for (let y = 0; y < h; y++) {
      const ym = y > 0 ? y - 1 : y;
      const yp = y < h - 1 ? y + 1 : y;
      for (let x = 0; x < w; x++) {
        const xm = x > 0 ? x - 1 : x;
        const xp = x < w - 1 ? x + 1 : x;
        win[0] = src[ym * w + xm];
        win[1] = src[ym * w + x];
        win[2] = src[ym * w + xp];
        win[3] = src[y * w + xm];
        win[4] = src[y * w + x];
        win[5] = src[y * w + xp];
        win[6] = src[yp * w + xm];
        win[7] = src[yp * w + x];
        win[8] = src[yp * w + xp];
        for (let i = 0; i < 5; i++) {
          let m = i;
          for (let j = i + 1; j < 9; j++) if (win[j] < win[m]) m = j;
          const t = win[i];
          win[i] = win[m];
          win[m] = t;
        }
        out[y * w + x] = win[4];
      }
    }
    return out;
  }

  /**
   * Very long lines are cut at word gaps so each piece stays within the
   * recogniser's comfortable aspect ratio.
   */
  function splitLongBand(an, band, maxAspect) {
    const bh = band.y1 - band.y0 + 1;
    const bw = band.x1 - band.x0 + 1;
    if (bw <= bh * maxAspect) return [band];
    const col = new Uint8Array(bw);
    for (let y = band.y0; y <= band.y1; y++) {
      const row = y * an.w + band.x0;
      for (let x = 0; x < bw; x++) if (an.mask[row + x]) col[x] = 1;
    }
    // Widest blank gap in the middle half.
    const from = Math.floor(bw * 0.25);
    const to = Math.ceil(bw * 0.75);
    let bestStart = -1;
    let bestLen = 0;
    let runStart = -1;
    for (let x = from; x <= to; x++) {
      const empty = x < to && !col[x];
      if (empty && runStart < 0) runStart = x;
      else if (!empty && runStart >= 0) {
        if (x - runStart > bestLen) {
          bestLen = x - runStart;
          bestStart = runStart;
        }
        runStart = -1;
      }
    }
    if (bestLen < Math.max(2, bh * 0.2)) return [band];
    const cut = bestStart + (bestLen >> 1);
    const left = Object.assign({}, band, { x1: band.x0 + cut - 1 });
    const right = Object.assign({}, band, { x0: band.x0 + cut + 1 });
    // Trim to ink.
    let l1 = left.x1;
    while (l1 > left.x0 && !col[l1 - band.x0]) l1--;
    left.x1 = l1;
    let r0 = right.x0;
    while (r0 < right.x1 && !col[r0 - band.x0]) r0++;
    right.x0 = r0;
    return splitLongBand(an, left, maxAspect).concat(splitLongBand(an, right, maxAspect));
  }

  /**
   * Build the recogniser input for one text line.
   * @returns {{data:Float32Array, dims:number[], width:number, geo:{ox:number,k:number}}} CHW float tensor in [-1, 1]
   */
  function lineTensor(an, band, opts) {
    opts = opts || {};
    const H = opts.height || 48;
    const minW = opts.minWidth == null ? 160 : opts.minWidth;
    const bh = band.y1 - band.y0 + 1;
    const bw = band.x1 - band.x0 + 1;
    const padY = Math.max(1, Math.round(bh * 0.18));
    const padX = Math.max(1, Math.round(bh * 0.25));
    const tw = bw + padX * 2;
    const th = bh + padY * 2;
    // Never let a neighbouring line leak into this one.
    const availTop = Math.min(padY, Math.floor((band.gapTop === Infinity ? padY * 2 : band.gapTop) / 2), band.y0);
    const availBottom = Math.min(padY, Math.floor((band.gapBottom === Infinity ? padY * 2 : band.gapBottom) / 2), an.h - 1 - band.y1);

    const src = makeCanvas(tw, th);
    const sctx = src.getContext('2d');
    const tile = sctx.createImageData(tw, th);
    const td = tile.data;
    td.fill(255);
    const k = 255 / Math.max(1, an.hi - an.lo);
    const sy0 = band.y0 - availTop;
    const sy1 = band.y1 + availBottom;
    const sx0 = Math.max(0, band.x0 - padX);
    const sx1 = Math.min(an.w - 1, band.x1 + padX);
    let tileGray = null;
    if (an.noisy) tileGray = new Uint8ClampedArray(tw * th).fill(255);
    for (let y = sy0; y <= sy1; y++) {
      const ty = y - (band.y0 - padY);
      let i = y * an.w + sx0;
      let p = (ty * tw + (sx0 - (band.x0 - padX))) * 4;
      for (let x = sx0; x <= sx1; x++, i++, p += 4) {
        let v = (an.norm[i] - an.lo) * k;
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        if (tileGray) tileGray[p >> 2] = v;
        else td[p] = td[p + 1] = td[p + 2] = v;
      }
    }
    if (tileGray) {
      // Noise reduction for noisy captures (video frames, JPEG): 3x3 median.
      const den = median3(tileGray, tw, th);
      for (let i = 0, p = 0; i < den.length; i++, p += 4) td[p] = td[p + 1] = td[p + 2] = den[i];
    }
    sctx.putImageData(tile, 0, 0);

    const W = Math.max(8, Math.min(3200, Math.round((tw * H) / th)));
    const out = makeCanvas(W, H);
    const octx = out.getContext('2d', { willReadFrequently: true });
    octx.fillStyle = '#fff';
    octx.fillRect(0, 0, W, H);
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(src, 0, 0, tw, th, 0, 0, W, H);
    const px = octx.getImageData(0, 0, W, H).data;

    const TW = Math.max(minW, W);
    const plane = H * TW;
    const data = new Float32Array(3 * plane); // zero = the model's padding value
    for (let y = 0; y < H; y++) {
      const rowOut = y * TW;
      const rowIn = y * W * 4;
      for (let x = 0; x < W; x++) {
        const v = px[rowIn + x * 4] / 127.5 - 1;
        data[rowOut + x] = v;
        data[plane + rowOut + x] = v;
        data[2 * plane + rowOut + x] = v;
      }
    }
    // geo maps a horizontal position in the tensor back to the image: x = ox + tensorX * k
    return { data, dims: [1, 3, H, TW], width: W, geo: { ox: band.x0 - padX, k: tw / W } };
  }

  /**
   * Glyph runs of one line (column projection), with the shape facts the
   * look-alike guard needs.
   */
  function glyphRuns(an, band) {
    const w = an.w;
    const bw = band.x1 - band.x0 + 1;
    const col = new Uint32Array(bw);
    for (let y = band.y0; y <= band.y1; y++) {
      const row = y * w + band.x0;
      for (let x = 0; x < bw; x++) if (an.mask[row + x]) col[x]++;
    }
    const runs = [];
    let start = -1;
    for (let x = 0; x <= bw; x++) {
      const on = x < bw && col[x] > 0;
      if (on && start < 0) start = x;
      else if (!on && start >= 0) {
        runs.push({ x0: band.x0 + start, x1: band.x0 + x - 1 });
        start = -1;
      }
    }
    for (const r of runs) measureRun(an, band, r);
    return runs;
  }

  /** Fill in a run's vertical extent, size and ink density. */
  function measureRun(an, band, r) {
    const w = an.w;
    let y0 = band.y1;
    let y1 = band.y0;
    let ink = 0;
    for (let y = band.y0; y <= band.y1; y++) {
      const row = y * w;
      let any = false;
      for (let x = r.x0; x <= r.x1; x++) {
        if (an.mask[row + x]) {
          ink++;
          any = true;
        }
      }
      if (any) {
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (y1 < y0) {
      y0 = band.y0;
      y1 = band.y0;
    }
    r.y0 = y0;
    r.y1 = y1;
    r.w = r.x1 - r.x0 + 1;
    r.h = y1 - y0 + 1;
    r.fill = ink / (r.w * r.h);
    return r;
  }

  /**
   * Glyph runs for a line known to hold `count` characters. When glyphs touch
   * (fewer runs than characters — common for light text on a dark background)
   * the over-wide runs are cut at a weak bridge between glyphs. Runs obtained
   * that way carry `approx: true`: good enough to raise a doubt, never to
   * justify a correction.
   */
  function glyphRunsFor(an, band, count) {
    const runs = glyphRuns(an, band);
    if (!runs.length || runs.length >= count) return runs;
    const w = an.w;
    const avg = runs.reduce((s, r) => s + r.w, 0) / count;
    const parts = runs.map((r) => Math.max(1, Math.round(r.w / avg)));
    if (parts.reduce((s, k) => s + k, 0) !== count) return runs;
    const coreLevel = an.lo + (an.hi - an.lo) * 0.35; // darker than this is solid ink
    const out = [];
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      const k = parts[i];
      if (k === 1) {
        out.push(r);
        continue;
      }
      const cuts = [];
      for (let j = 1; j < k; j++) {
        const target = r.x0 + (j * r.w) / k;
        const reach = Math.max(1, (r.w / k) * 0.22);
        let best = -1;
        let bestScore = Infinity;
        for (let x = Math.ceil(target - reach); x <= Math.floor(target + reach); x++) {
          if (x <= r.x0 || x >= r.x1) continue;
          // A bridge between two glyphs is one short blob of faint ink (their soft
          // edges meeting). Two blobs, or solid ink, are the strokes of a single glyph.
          let ink = 0;
          let core = 0;
          let blobs = 0;
          let on = false;
          for (let y = r.y0; y <= r.y1; y++) {
            const i = y * w + x;
            const m = an.mask[i] !== 0;
            if (m) {
              ink++;
              if (an.norm[i] <= coreLevel) core++;
              if (!on) blobs++;
            }
            on = m;
          }
          if (blobs > 1 || core > 1 || ink > Math.max(3, r.h * 0.5)) continue;
          const score = core * 100 + ink;
          if (score < bestScore || (score === bestScore && Math.abs(x - target) < Math.abs(best - target))) {
            bestScore = score;
            best = x;
          }
        }
        if (best < 0) return runs; // no clean bridge: leave the line as it is
        cuts.push(best);
      }
      let from = r.x0;
      for (const c of cuts.concat([r.x1 + 1])) {
        if (c - 1 < from) return runs;
        out.push(measureRun(an, band, { x0: from, x1: c - 1, approx: true }));
        from = c + 1;
      }
    }
    return out.length === count ? out : runs;
  }

  /** Number of separate ink strokes crossed by the glyph's middle row(s). */
  function middleStrokes(an, run) {
    let best = 0;
    const mid = run.y0 + ((run.h - 1) >> 1);
    const rows = run.h % 2 === 0 ? [mid, mid + 1] : [mid];
    for (const y of rows) {
      let count = 0;
      let on = false;
      for (let x = run.x0; x <= run.x1; x++) {
        const ink = an.mask[y * an.w + x] !== 0;
        if (ink && !on) count++;
        on = ink;
      }
      if (count > best) best = count;
    }
    return best;
  }

  /** Enclosed counters of a glyph ("8" and "B" have two, "O" one, "S" and "5" none). */
  function countHoles(an, run) {
    const gw = run.w + 2;
    const gh = run.h + 2;
    const grid = new Uint8Array(gw * gh); // 0 background, 1 ink, 2 visited
    for (let y = 0; y < run.h; y++) {
      const row = (run.y0 + y) * an.w + run.x0;
      for (let x = 0; x < run.w; x++) if (an.mask[row + x]) grid[(y + 1) * gw + x + 1] = 1;
    }
    const stack = [];
    const flood = (start) => {
      stack.push(start);
      grid[start] = 2;
      while (stack.length) {
        const i = stack.pop();
        const x = i % gw;
        if (x > 0 && grid[i - 1] === 0) { grid[i - 1] = 2; stack.push(i - 1); }
        if (x < gw - 1 && grid[i + 1] === 0) { grid[i + 1] = 2; stack.push(i + 1); }
        if (i >= gw && grid[i - gw] === 0) { grid[i - gw] = 2; stack.push(i - gw); }
        if (i < gw * (gh - 1) && grid[i + gw] === 0) { grid[i + gw] = 2; stack.push(i + gw); }
      }
    };
    flood(0); // everything reachable from the margin is "outside"
    let holes = 0;
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === 0) {
        holes++;
        flood(i);
      }
    }
    return holes;
  }

  root.OCRPre = {
    makeCanvas, analyze, lineTensor, splitLongBand, glyphRuns, glyphRunsFor, middleStrokes, countHoles, hasChanged, otsu,
  };
})(typeof self !== 'undefined' ? self : this);

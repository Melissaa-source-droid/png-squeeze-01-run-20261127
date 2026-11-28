// png-squeeze: smallest lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (written from scratch for this contest):
//   1. Decode the stored input PNG (colour type 6, unfiltered rows).
//   2. Reduce the colour type: palette (<=256 distinct RGBA colours, entries
//      ordered by frequency), grey (R=G=B, opaque), grey+alpha, RGB (opaque),
//      else RGBA. Transparent pixels keep their exact RGB via the palette /
//      alpha channel, so decoding is bit-exact.
//   3. Pick each row's filter (0-4) by minimum signed-byte sum, the classic
//      minimum-sum heuristic, evaluated per row.
//   4. Deflate at level 9, trying the default and filtered strategies, and
//      keep the smaller stream. Everything is deterministic: no clock, no
//      environment, no randomness, so two runs write identical bytes.
//   5. Emit only IHDR, PLTE, tRNS, IDAT, IEND with correct CRCs, bit depth 8,
//      no interlace, exactly as the contest's checker reads.
//
// Runtime: Node 22 built-ins only (node:fs, node:path, node:zlib).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

// ---- CRC-32 (PNG's ISO 3309) ----------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG chunk writer ------------------------------------------------------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---- Input decoder (colour type 6 stored PNG, any filter byte) -------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 0;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (colourType !== 6) throw new Error('input is not colour type 6, got ' + colourType);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated size ' + raw.length);
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft + ' on row ' + y);
    }
  }
  return { rgba, width, height };
}

// ---- Row filters ------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
// Log-cost of a filtered row: a zero byte is nearly free, any other byte
// costs about log2 of its magnitude. This tracks the deflater's real cost
// better than the signed sum (which over-penalises a few large residuals
// and under-penalises many small ones), so per-row choices made by it
// compress a few percent smaller on gradients and photo-like patches.
function logCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    const a = v < 128 ? v : 256 - v;
    s += a === 0 ? 0.15 : Math.log2(a + 1) + 1;
  }
  return s;
}
// Filter every row: mode 'minsum' picks each row's filter by the minimum
// signed-byte sum, 'logcost' by the minimum log-cost, a number 0-4 fixes that
// filter for every row. Returns the raw filtered stream (filter byte +
// filtered row, per row).
function filterImage(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    if (mode === 'minsum' || mode === 'logcost') {
      const costFn = mode === 'minsum' ? signedSum : logCost;
      let best = Infinity;
      let type = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = costFn(trial[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
      raw[y * (stride + 1)] = type;
      raw.set(trial[type], y * (stride + 1) + 1);
    } else {
      filterRow(mode, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
      raw[y * (stride + 1)] = mode;
    }
  }
  return raw;
}

// ---- Colour-type reduction ---------------------------------------------------
// Scan once: distinct colours (counted only up to 257, enough to know whether
// a palette fits), whether every pixel is opaque, whether every pixel is grey.
function analyze(rgba, width, height) {
  const n = width * height;
  const counts = new Map();
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (counts.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return { counts, allOpaque, allGrey };
}

// One palette representation. `order` is 'freq' (most frequent colours first,
// small indices for common pixels) or 'value' (colours sorted by their RGBA
// value, so neighbouring similar colours get neighbouring indices and the
// Sub/Paeth filters see small residuals on gradients). Both are tried: on
// flat art frequency wins, on grey gradients value wins by a wide margin.
function paletteRep(rgba, width, height, counts, order) {
  const n = width * height;
  const entries = [...counts.entries()].sort(
    order === 'freq' ? (x, y) => y[1] - x[1] : (x, y) => x[0] - y[0],
  );
  const indexOf = new Map();
  const palette = new Uint8Array(entries.length * 3);
  const alphas = new Uint8Array(entries.length);
  entries.forEach(([key,], e) => {
    indexOf.set(key, e);
    palette[e * 3] = (key >>> 24) & 0xff;
    palette[e * 3 + 1] = (key >>> 16) & 0xff;
    palette[e * 3 + 2] = (key >>> 8) & 0xff;
    alphas[e] = key & 0xff;
  });
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
    samples[i] = indexOf.get(key);
  }
  let trns = null;
  let last = -1;
  for (let e = 0; e < alphas.length; e++) if (alphas[e] !== 255) last = e;
  if (last >= 0) trns = alphas.subarray(0, last + 1);
  return { colourType: 3, samples, bpp: 1, palette, trns };
}

// The non-palette representation: grey (opaque), grey+alpha, RGB (opaque),
// else RGBA. Transparent pixels keep their exact RGB, so decoding is exact.
function plainRep(rgba, width, height, allOpaque, allGrey) {
  const n = width * height;
  if (allGrey && allOpaque) {
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    return { colourType: 0, samples, bpp: 1, palette: null, trns: null };
  }
  if (allGrey) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colourType: 4, samples, bpp: 2, palette: null, trns: null };
  }
  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colourType: 2, samples, bpp: 3, palette: null, trns: null };
  }
  return { colourType: 6, samples: rgba, bpp: 4, palette: null, trns: null };
}

// ---- Encode one image ---------------------------------------------------------
// Try every representation (both palette orderings when a palette fits, plus
// the reduced plain type) under five filter strategies — per-row minimum
// sum, per-row minimum log-cost, fixed Paeth, fixed Sub, fixed None — deflate
// each at level 9 and keep the smallest stream. The strategies complement
// each other: minimum-sum wins on flat art, log-cost on gradients and
// photo-like patches, Paeth on rich screenshots, Sub on transparent
// captures,
// and None on images with long constant runs (transparent backgrounds,
// flat fills), where filtering only adds noise for the deflater to undo.
// Then try the filtered deflate strategy on the winner alone. The candidate
// list is fixed, so the choice — and the output bytes — are identical every
// run.
function encode(rgba, width, height) {
  const { counts, allOpaque, allGrey } = analyze(rgba, width, height);
  const reps = [];
  if (counts.size <= 256) {
    reps.push(paletteRep(rgba, width, height, counts, 'freq'));
    reps.push(paletteRep(rgba, width, height, counts, 'value'));
  }
  reps.push(plainRep(rgba, width, height, allOpaque, allGrey));
  let bestRep = null;
  let bestRaw = null;
  let bestComp = null;
  for (const rep of reps) {
    for (const mode of ['minsum', 'logcost', 4, 1, 0]) {
      const raw = filterImage(rep.samples, width, height, rep.bpp, mode);
      const comp = deflateSync(raw, { level: 9 });
      if (bestComp === null || comp.length < bestComp.length) {
        bestRep = rep;
        bestRaw = raw;
        bestComp = comp;
      }
    }
  }
  const alt = deflateSync(bestRaw, { level: 9, strategy: 1 });
  if (alt.length < bestComp.length) bestComp = alt;
  const chunks = [['IHDR', ihdrOf(width, height, bestRep.colourType)]];
  if (bestRep.palette !== null) chunks.push(['PLTE', bestRep.palette]);
  if (bestRep.trns !== null) chunks.push(['tRNS', bestRep.trns]);
  chunks.push(['IDAT', new Uint8Array(bestComp)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---- Main: one run over the whole set -----------------------------------------
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(image.rgba, image.width, image.height));
}

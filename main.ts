// png-squeeze-01 entry (Node 22, standard library only).
//
// Reads each 1280x720 screenshot from $MAKEFUN_INPUT_DIR/<id>/image.png
// and writes the same pixels again as the smallest lossless PNG it can
// build, to $MAKEFUN_OUTPUT_DIR/<id>/image.png. Every choice is made by
// byte size with a fixed tie-break order, and nothing reads the clock,
// so two runs write identical bytes.
//
// How it squeezes, per image:
//   - colour-type reduction: grey, grey+alpha or RGB when the pixels
//     allow it (a transparent pixel's colour is kept exact, so grey is
//     only used when every pixel really is grey);
//   - palette encoding when the image holds at most 256 colours;
//   - several filter plans (fixed Paeth / Sub / Up / None, plus a
//     per-row adaptive pick) each deflated at zlib level 9, keeping
//     whichever whole PNG comes out smallest.

import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

// ---------- CRC32 (PNG chunk checksums) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------- PNG decoding (bit depth 8, colour types 0/2/3/4/6) ----------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(raw, width, height, bytesPerPixel) {
  const stride = width * bytesPerPixel;
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[pos++];
      const left = x >= bytesPerPixel ? out[rowStart + x - bytesPerPixel] : 0;
      const up = y > 0 ? out[prevStart + x] : 0;
      const upLeft = y > 0 && x >= bytesPerPixel ? out[prevStart + x - bytesPerPixel] : 0;
      let value;
      switch (filter) {
        case 0: value = rawByte; break;
        case 1: value = rawByte + left; break;
        case 2: value = rawByte + up; break;
        case 3: value = rawByte + ((left + up) >> 1); break;
        case 4: value = rawByte + paeth(left, up, upLeft); break;
        default: throw new Error(`unknown PNG filter ${filter}`);
      }
      out[rowStart + x] = value & 0xff;
    }
  }
  return out;
}

function decodePng(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== signature[i]) throw new Error("not a PNG file");
  }
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let transparency = null;
  const idatParts = [];
  let pos = 8;
  while (pos < bytes.length) {
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString("ascii", pos + 4, pos + 8);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error(`bit depth ${data[8]} not supported`);
      colourType = data[9];
      if (data[12] !== 0) throw new Error("interlaced PNG not supported");
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + length;
  }
  const channels = CHANNELS[colourType];
  if (!channels) throw new Error(`colour type ${colourType} not supported`);
  const raw = inflateSync(Buffer.concat(idatParts));
  const pixels = unfilter(raw, width, height, channels);

  // Normalise everything to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  const count = width * height;
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (colourType === 6) {
      rgba[o] = pixels[o]; rgba[o + 1] = pixels[o + 1]; rgba[o + 2] = pixels[o + 2]; rgba[o + 3] = pixels[o + 3];
    } else if (colourType === 2) {
      const s = i * 3;
      rgba[o] = pixels[s]; rgba[o + 1] = pixels[s + 1]; rgba[o + 2] = pixels[s + 2]; rgba[o + 3] = 255;
    } else if (colourType === 0) {
      const g = pixels[i];
      rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
    } else if (colourType === 4) {
      const g = pixels[i * 2];
      rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = pixels[i * 2 + 1];
    } else if (colourType === 3) {
      const index = pixels[i];
      rgba[o] = palette[index * 3];
      rgba[o + 1] = palette[index * 3 + 1];
      rgba[o + 2] = palette[index * 3 + 2];
      rgba[o + 3] = transparency && index < transparency.length ? transparency[index] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- PNG encoding ----------

function filterRow(filter, row, prevRow, bytesPerPixel, out, outPos) {
  out[outPos] = filter;
  for (let x = 0; x < row.length; x++) {
    const left = x >= bytesPerPixel ? row[x - bytesPerPixel] : 0;
    const up = prevRow ? prevRow[x] : 0;
    const upLeft = prevRow && x >= bytesPerPixel ? prevRow[x - bytesPerPixel] : 0;
    let predictor;
    switch (filter) {
      case 0: predictor = 0; break;
      case 1: predictor = left; break;
      case 2: predictor = up; break;
      case 3: predictor = (left + up) >> 1; break;
      default: predictor = paeth(left, up, upLeft);
    }
    out[outPos + 1 + x] = (row[x] - predictor) & 0xff;
  }
}

// Sum of absolute signed filtered bytes: the classic cheap guess at
// which filter deflate will like best for a row.
function rowScore(filtered, offset, length) {
  let score = 0;
  for (let i = 0; i < length; i++) {
    const b = filtered[offset + i];
    score += b < 128 ? b : 256 - b;
  }
  return score;
}

function buildFiltered(pixels, width, height, bytesPerPixel, plan) {
  const stride = width * bytesPerPixel;
  const out = Buffer.alloc((stride + 1) * height);
  const scratch = Buffer.alloc(stride + 1);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const prevRow = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    const outPos = y * (stride + 1);
    if (plan === "adaptive") {
      let bestFilter = 0;
      let bestScore = Infinity;
      for (let f = 0; f <= 4; f++) {
        filterRow(f, row, prevRow, bytesPerPixel, scratch, 0);
        const score = rowScore(scratch, 1, stride);
        if (score < bestScore) { bestScore = score; bestFilter = f; }
      }
      filterRow(bestFilter, row, prevRow, bytesPerPixel, out, outPos);
    } else {
      filterRow(plan, row, prevRow, bytesPerPixel, out, outPos);
    }
  }
  return out;
}

function encodePng({ width, height, colourType, pixels, bytesPerPixel, palette, transparency }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;            // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0;           // compression
  ihdr[11] = 0;           // filter method
  ihdr[12] = 0;           // not interlaced

  const plans = ["adaptive", 4, 1, 2, 3, 0];
  // Two deflate settings per plan: the default strategy and the
  // filtered strategy (1), which often wins on filtered screenshot
  // rows. Fixed order, smallest wins, so output stays deterministic.
  const settings = [
    { level: 9, strategy: 0 },
    { level: 9, strategy: 1 },
  ];
  let best = null;
  for (const plan of plans) {
    const filtered = buildFiltered(pixels, width, height, bytesPerPixel, plan);
    for (const opts of settings) {
      const compressed = deflateSync(filtered, opts);
      if (!best || compressed.length < best.length) best = compressed;
    }
  }

  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (palette) parts.push(chunk("PLTE", palette));
  if (transparency) parts.push(chunk("tRNS", transparency));
  parts.push(chunk("IDAT", best));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- Colour analysis and candidate builds ----------

function analyse(rgba) {
  const colours = new Map();
  let allGrey = true;
  let allOpaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (colours.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!colours.has(key)) colours.set(key, colours.size);
    }
  }
  return { colours, allGrey, allOpaque };
}

function toGrey(rgba) {
  const out = Buffer.alloc(rgba.length / 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) out[j] = rgba[i];
  return out;
}

function toGreyAlpha(rgba) {
  const out = Buffer.alloc(rgba.length / 2);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 2) {
    out[j] = rgba[i];
    out[j + 1] = rgba[i + 3];
  }
  return out;
}

function toRgb(rgba) {
  const out = Buffer.alloc((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    out[j] = rgba[i]; out[j + 1] = rgba[i + 1]; out[j + 2] = rgba[i + 2];
  }
  return out;
}

function toPalette(rgba, colours) {
  const palette = Buffer.alloc(colours.size * 3);
  const alphas = new Array(colours.size).fill(255);
  for (const [key, index] of colours) {
    palette[index * 3] = (key >>> 24) & 0xff;
    palette[index * 3 + 1] = (key >>> 16) & 0xff;
    palette[index * 3 + 2] = (key >>> 8) & 0xff;
    alphas[index] = key & 0xff;
  }
  let lastAlpha = alphas.length - 1;
  while (lastAlpha >= 0 && alphas[lastAlpha] === 255) lastAlpha--;
  const transparency = lastAlpha >= 0 ? Buffer.from(alphas.slice(0, lastAlpha + 1)) : null;
  const pixels = Buffer.alloc(rgba.length / 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
    pixels[j] = colours.get(key);
  }
  return { pixels, palette, transparency };
}

function squeeze(image) {
  const { width, height, rgba } = image;
  const { colours, allGrey, allOpaque } = analyse(rgba);
  const candidates = [];

  const hasPalette = colours.size <= 256;
  if (hasPalette) {
    const { pixels, palette, transparency } = toPalette(rgba, colours);
    candidates.push({ colourType: 3, pixels, bytesPerPixel: 1, palette, transparency });
  }
  if (allGrey && allOpaque) {
    candidates.push({ colourType: 0, pixels: toGrey(rgba), bytesPerPixel: 1 });
  } else if (allGrey) {
    candidates.push({ colourType: 4, pixels: toGreyAlpha(rgba), bytesPerPixel: 2 });
  } else if (allOpaque) {
    candidates.push({ colourType: 2, pixels: toRgb(rgba), bytesPerPixel: 3 });
  }
  // With a palette in hand the 4-byte form essentially never wins, and
  // skipping it keeps the whole set well inside the 60-second wall.
  if (!hasPalette && !(allGrey || allOpaque)) {
    candidates.push({ colourType: 6, pixels: rgba, bytesPerPixel: 4 });
  } else if (!hasPalette && allGrey && !allOpaque) {
    candidates.push({ colourType: 6, pixels: rgba, bytesPerPixel: 4 });
  }

  let best = null;
  for (const candidate of candidates) {
    const png = encodePng({ width, height, ...candidate });
    if (!best || png.length < best.length) best = png;
  }
  return best;
}

// ---------- Main ----------

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

for (const id of readdirSync(inputDir).sort()) {
  const image = decodePng(readFileSync(join(inputDir, id, "image.png")));
  const png = squeeze(image);
  mkdirSync(join(outputDir, id), { recursive: true });
  const target = join(outputDir, id, "image.png");
  writeFileSync(target, png);
  chmodSync(target, 0o644);
  console.log(`${id}: ${image.width}x${image.height} -> ${png.length} bytes`);
}

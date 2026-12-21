'use strict';
// Deterministically draw the extension icons (original, non-ABEMA artwork).
// DESIGN picks one: 'bars' (blue tile, clear bar chart), 'mono' (black and
// white), or 'original' (the speech bubble used up to v0.13.5).
// No npm packages, remote resources or image libraries are required.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const sizes = [16, 32, 48, 128];
const DESIGN = 'mono';

function rounded(x, y, x0, y0, w, h, radius) {
  const dx = Math.max(x0 + radius - x, 0, x - (x0 + w - radius));
  const dy = Math.max(y0 + radius - y, 0, y - (y0 + h - radius));
  return x >= x0 && x <= x0 + w && y >= y0 && y <= y0 + h
    && dx * dx + dy * dy <= radius * radius;
}

function triangle(x, y, a, b, c) {
  const sign = (p, q, r) => (p[0] - r[0]) * (q[1] - r[1])
    - (q[0] - r[0]) * (p[1] - r[1]);
  const point = [x, y];
  const d1 = sign(point, a, b), d2 = sign(point, b, c), d3 = sign(point, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

function sampleOriginal(x, y) {
  const bubble = rounded(x, y, 18, 18, 92, 79, 21);
  const tail = triangle(x, y, [44, 90], [37, 109], [68, 93]);
  if (!bubble && !tail) return [0, 0, 0, 0];

  const t = Math.min(1, Math.max(0, (y - 18) / 92));
  const g = (x - 18) / 92;
  let r = 30 - 10 * t + 4 * g;
  let green = 142 - 36 * t - 4 * g;
  let blue = 180 - 24 * t;

  const bar = (left, top, width, height) =>
    rounded(x, y, left, top, width, height, 2.7);
  if (bar(41, 58, 12, 22) || bar(60, 46, 12, 34) || bar(79, 54, 12, 26)) {
    r = 244; green = 252; blue = 249;
  }
  if ((x - 95) ** 2 + (y - 43) ** 2 < 5 ** 2) {
    r = 255; green = 208; blue = 98;
  }
  return [Math.round(r), Math.round(green), Math.round(blue), 255];
}

const inRect = (x, y, [x0, y0, w, h]) => x >= x0 && x < x0 + w && y >= y0 && y < y0 + h;

// Layouts in pixels of their own grid; small sizes are drawn on the pixel grid
// so bars stay crisp at 16 and 32 px. 48 and 128 share the 128-unit layout.
function layout(design, size) {
  if (size <= 16) {
    const L = { grid: 16, tile: [1, 1, 14, 14, 3],
      bars: [[4, 8, 2, 4], [7, 5, 2, 7], [10, 7, 2, 5]], base: [3, 12, 10, 1], axis: null, accent: 1 };
    if (design === 'mono') Object.assign(L, { bars: [[5, 8, 2, 4], [8, 5, 2, 7], [11, 7, 2, 5]],
      base: [3, 12, 11, 1], axis: [3, 3, 1, 10] });
    return L;
  }
  if (size <= 32) {
    const L = { grid: 32, tile: [1, 1, 30, 30, 6],
      bars: [[7, 15, 4, 9], [14, 9, 4, 15], [21, 12, 4, 12]], base: [5, 24, 22, 2], axis: null, accent: 1 };
    if (design === 'mono') Object.assign(L, { bars: [[10, 15, 4, 9], [16, 9, 4, 15], [22, 12, 4, 12]],
      base: [6, 24, 21, 2], axis: [6, 6, 2, 20] });
    return L;
  }
  const bottom = 90, heights = [28, 46, 36, 58];
  const mk = (left, w, gap) => heights.map((h, i) => [left + i * (w + gap), bottom - h, w, h]);
  const L = { grid: 128, tile: [16, 16, 96, 96, 20], bars: mk(29, 13, 6),
    base: [25, 90, 78, 4], axis: null, accent: 3 };
  if (design === 'mono') Object.assign(L, { bars: mk(39, 12, 5), base: [27, 90, 77, 4],
    axis: [27, 28, 4, 66], outline: 2.5 });
  return L;
}

function sampler(design, size) {
  const L = layout(design, size), k = 128 / L.grid;
  const s = a => a.map(v => v * k);
  const [tx, ty, tw, th, tr] = s(L.tile);
  const bars = L.bars.map(s), base = s(L.base), axis = L.axis && s(L.axis);
  return (x, y) => {
    if (!rounded(x, y, tx, ty, tw, th, tr)) return [0, 0, 0, 0];
    if (design === 'mono') {
      if (L.outline && !rounded(x, y, tx + L.outline, ty + L.outline, tw - 2 * L.outline, th - 2 * L.outline, tr - L.outline))
        return [96, 100, 108, 255];
      if (bars.some(b => inRect(x, y, b)) || inRect(x, y, base) || (axis && inRect(x, y, axis)))
        return [245, 246, 247, 255];
      return [18, 20, 24, 255];
    }
    if (bars.some((b, i) => i === L.accent && inRect(x, y, b))) return [255, 200, 87, 255];
    if (bars.some(b => inRect(x, y, b)) || inRect(x, y, base)) return [246, 252, 250, 255];
    const t = Math.min(1, Math.max(0, (y - ty) / th)), g = (x - tx) / tw;
    return [Math.round(30 - 12 * t + 4 * g), Math.round(140 - 40 * t - 4 * g), Math.round(184 - 26 * t), 255];
  };
}

function samplerFor(design, size) {
  return design === 'original' ? sampleOriginal : sampler(design, size);
}

function raster(size, design) {
  const sample = samplerFor(design, size);
  const stride = size * 4 + 1;
  const raw = new Uint8Array(stride * size);
  const scale = 128 / size;
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // PNG filter: none
    for (let x = 0; x < size; x++) {
      let alpha = 0, r = 0, green = 0, blue = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const p = sample((x + (sx + .5) / 4) * scale,
            (y + (sy + .5) / 4) * scale);
          const a = p[3] / 255;
          alpha += a;
          r += p[0] * a;
          green += p[1] * a;
          blue += p[2] * a;
        }
      }
      const i = y * stride + 1 + x * 4;
      raw[i] = alpha ? Math.round(r / alpha) : 0;
      raw[i + 1] = alpha ? Math.round(green / alpha) : 0;
      raw[i + 2] = alpha ? Math.round(blue / alpha) : 0;
      raw[i + 3] = Math.round(alpha * 255 / 16);
    }
  }
  return raw;
}

const be32 = n => [(n >>> 24) & 255, (n >>> 16) & 255,
  (n >>> 8) & 255, n & 255];

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const header = [...type].map(c => c.charCodeAt(0));
  const bytes = [...header, ...data];
  return [...be32(data.length), ...bytes, ...be32(crc32(bytes))];
}

function png(size, design = DESIGN) {
  const raw = raster(size, design);
  const deflate = [0x78, 0x01]; // zlib + uncompressed DEFLATE blocks
  for (let pos = 0; pos < raw.length; pos += 65535) {
    const length = Math.min(65535, raw.length - pos);
    const end = pos + length === raw.length;
    deflate.push(end ? 1 : 0, length & 255, length >>> 8,
      (~length) & 255, ((~length) >>> 8) & 255);
    for (let i = pos; i < pos + length; i++) deflate.push(raw[i]);
  }
  let a = 1, b = 0;
  for (const value of raw) {
    a = (a + value) % 65521;
    b = (b + a) % 65521;
  }
  deflate.push(...be32(((b << 16) | a) >>> 0));
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  return Buffer.from([...signature,
    ...chunk('IHDR', [...be32(size), ...be32(size), 8, 6, 0, 0, 0]),
    ...chunk('IDAT', deflate), ...chunk('IEND', [])]);
}

function main() {
  const check = process.argv.includes('--check');
  if (check && process.argv.length > 3) throw new Error('Unsupported arguments');
  fs.mkdirSync(path.join(root, 'icons'), { recursive: true });
  for (const size of sizes) {
    const filename = path.join(root, 'icons', `icon-${size}.png`);
    const actual = png(size);
    if (check) {
      if (!fs.existsSync(filename) || !fs.readFileSync(filename).equals(actual)) {
        throw new Error(`Icon is missing or does not match the source: ${filename}`);
      }
    } else {
      fs.writeFileSync(filename, actual);
    }
  }
  process.stdout.write(check ? 'All four icons match the original source.\n'
    : 'Regenerated original icons in icons/.\n');
}

if (require.main === module) main();
module.exports = { png };

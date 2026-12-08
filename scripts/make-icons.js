'use strict';

/**
 * Generates the app icons without any image libraries:
 *   build/icon.png (1024, macOS/Linux packaging), build/icon.ico (Windows),
 *   src/assets/icon.png (window/tray), src/assets/trayTemplate*.png (macOS menu bar).
 * Run: npm run icons
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');

// ---- PNG / ICO encoding ---------------------------------------------------------

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const e = 6 + i * 16;
    header[e] = size >= 256 ? 0 : size;
    header[e + 1] = size >= 256 ? 0 : size;
    header[e + 2] = 0;
    header[e + 3] = 0;
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(png.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.png)]);
}

// ---- drawing ------------------------------------------------------------------------

function inRoundedRect(u, v, m, r) {
  const x = Math.max(m + r - u, 0, u - (1 - m - r));
  const y = Math.max(m + r - v, 0, v - (1 - m - r));
  if (u < m || u > 1 - m || v < m || v > 1 - m) return false;
  return x * x + y * y <= r * r;
}

/** "Broadcast" glyph: a dot with two pairs of arcs radiating left and right. */
function inGlyph(u, v, scale = 1) {
  const x = (u - 0.5) / scale;
  const y = (v - 0.5) / scale;
  const d = Math.hypot(x, y);
  if (d < 0.085) return true;
  const half = 0.03;
  const spread = Math.PI / 4.2;
  for (const R of [0.2, 0.33]) {
    if (Math.abs(d - R) <= half) {
      const a = Math.atan2(y, x);
      if (Math.abs(a) <= spread || Math.abs(a) >= Math.PI - spread) return true;
    }
    for (const a of [spread, -spread, Math.PI - spread, -(Math.PI - spread)]) {
      if (Math.hypot(x - R * Math.cos(a), y - R * Math.sin(a)) <= half) return true; // round caps
    }
  }
  return false;
}

function render(size, { template = false } = {}) {
  const ss = size >= 64 ? 3 : 4;
  const out = Buffer.alloc(size * size * 4);
  const from = [124, 58, 237];
  const to = [219, 39, 119];
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0;
      let fg = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (px + (sx + 0.5) / ss) / size;
          const v = (py + (sy + 0.5) / ss) / size;
          if (template) {
            if (inGlyph(u, v, 1.35)) fg++;
          } else {
            if (inRoundedRect(u, v, 0.06, 0.2)) {
              bg++;
              if (inGlyph(u, v)) fg++;
            }
          }
        }
      }
      const n = ss * ss;
      const i = (py * size + px) * 4;
      if (template) {
        out[i + 3] = Math.round((fg / n) * 255);
        continue;
      }
      const t = (px + py) / (2 * size);
      const g = from.map((c, k) => c + (to[k] - c) * t);
      const f = fg / Math.max(bg, 1);
      for (let k = 0; k < 3; k++) out[i + k] = Math.round(g[k] * (1 - f) + 255 * f);
      out[i + 3] = Math.round((bg / n) * 255);
    }
  }
  return out;
}

function write(rel, buf) {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  console.log(`wrote ${rel} (${buf.length} bytes)`);
}

write('build/icon.png', encodePng(1024, render(1024)));
write('src/assets/icon.png', encodePng(256, render(256)));
write('src/assets/trayTemplate.png', encodePng(18, render(18, { template: true })));
write('src/assets/trayTemplate@2x.png', encodePng(36, render(36, { template: true })));
write('build/icon.ico', encodeIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: encodePng(size, render(size)) }))));

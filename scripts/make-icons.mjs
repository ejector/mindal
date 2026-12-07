// Draws Mindal's icons into `resources/` (a prompt glyph: `>_`). The PNG files are committed; run
// `node scripts/make-icons.mjs` again only after changing the drawing.
//
// - trayTemplate.png, trayTemplate@2x.png: macOS menu bar (black + alpha; macOS tints template images)
// - tray.png, tray@2x.png: the tray on Windows and Linux (the glyph on a dark rounded square)
// - icon.png: window and dock icon (512 px)
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const outDir = join(import.meta.dirname, '..', 'resources');

// The glyph in a unit square: a chevron and an underscore.
const STROKES = [
  [0.24, 0.3, 0.47, 0.5],
  [0.47, 0.5, 0.24, 0.7],
  [0.55, 0.7, 0.78, 0.7],
];

function segmentDistance(px, py, [ax, ay, bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Is (x, y) inside the rounded square with corner radius `r` (unit coordinates)? */
function inRoundedSquare(x, y, r) {
  const cx = Math.max(r, Math.min(1 - r, x));
  const cy = Math.max(r, Math.min(1 - r, y));
  return Math.hypot(x - cx, y - cy) <= r;
}

/**
 * Renders `size`×`size` RGBA pixels: `shade(x, y)` gives [r, g, b, a] (0–255) for a point of the
 * unit square; 4×4 supersampling smooths the edges.
 */
function render(size, shade) {
  const pixels = Buffer.alloc(size * size * 4);
  const n = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const [cr, cg, cb, ca] = shade((px + (sx + 0.5) / n) / size, (py + (sy + 0.5) / n) / size);
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }
      const i = (py * size + px) * 4;
      if (a > 0) {
        pixels[i] = Math.round(r / a);
        pixels[i + 1] = Math.round(g / a);
        pixels[i + 2] = Math.round(b / a);
      }
      pixels[i + 3] = Math.round(a / (n * n));
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const onGlyph = (x, y, width) => STROKES.some((s) => segmentDistance(x, y, s) <= width / 2);

/** Black glyph on transparent, filling most of the square (menu bar icons have no background). */
const template = (x, y) => {
  // Scale the glyph up a little: no background square takes room here.
  const gx = 0.5 + (x - 0.5) * 0.85;
  const gy = 0.5 + (y - 0.5) * 0.85;
  return onGlyph(gx, gy, 0.12) ? [0, 0, 0, 255] : [0, 0, 0, 0];
};

/** Teal glyph on a dark rounded square. */
const colored = (x, y) => {
  if (!inRoundedSquare(x, y, 0.22)) return [0, 0, 0, 0];
  return onGlyph(x, y, 0.1) ? [78, 201, 176, 255] : [32, 36, 40, 255];
};

const files = [
  ['trayTemplate.png', 16, template],
  ['trayTemplate@2x.png', 32, template],
  ['tray.png', 16, colored],
  ['tray@2x.png', 32, colored],
  ['icon.png', 512, colored],
];
for (const [name, size, shade] of files) {
  writeFileSync(join(outDir, name), png(size, render(size, shade)));
  console.log(`wrote resources/${name} (${size}×${size})`);
}

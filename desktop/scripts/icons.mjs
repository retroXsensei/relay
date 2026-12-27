/** Draws the Relay icon (the same shape as client/public/icon.svg) and writes icon.png, tray.png and a multi-size icon.ico. */
import fs from 'node:fs';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const out = path.resolve(import.meta.dirname, '../src-tauri/icons');
const SAMPLES = 8;
const [PLATE, LINE, DONE, WORKING] = [[18, 22, 29], [120, 134, 150], [79, 211, 154], [63, 216, 232]];

/** Distance checks on the 32-unit grid of the SVG. Later shapes cover earlier ones. Small sizes get thicker strokes. */
function colorAt(x, y, small) {
  const stroke = small ? 1.9 : 1.25;
  const dot = small ? 4 : 3;
  const line = (x1, x2, y0) => Math.hypot(x - Math.min(Math.max(x, x1), x2), y - y0) <= stroke;
  if (Math.hypot(x - 22, y - 10) <= dot) return DONE;
  if (Math.hypot(x - 19, y - 22) <= dot) return WORKING;
  if (line(7, small ? 14 : 17, 10) || line(7, 22, 16) || line(7, small ? 11 : 14, 22)) return LINE;
  const [dx, dy] = [Math.max(7 - x, x - 25, 0), Math.max(7 - y, y - 25, 0)];
  return Math.hypot(dx, dy) <= 7 ? PLATE : null;
}

function pixels(size) {
  const data = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    const sum = [0, 0, 0];
    let hits = 0;
    for (let i = 0; i < SAMPLES * SAMPLES; i++) {
      const color = colorAt((px + ((i % SAMPLES) + 0.5) / SAMPLES) * 32 / size, (py + (Math.floor(i / SAMPLES) + 0.5) / SAMPLES) * 32 / size, size <= 32);
      if (!color) continue;
      hits++;
      color.forEach((v, c) => (sum[c] += v));
    }
    if (hits) data.set([...sum.map((v) => Math.round(v / hits)), Math.round(hits / SAMPLES ** 2 * 255)], (py * size + px) * 4);
  }
  return data;
}

function png(size) {
  const chunk = (type, body) => {
    const typed = Buffer.concat([Buffer.from(type), body]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(body.length);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8); // 8 bits, RGBA
  const data = pixels(size);
  const rows = Array.from({ length: size }, (_, y) => Buffer.concat([Buffer.alloc(1), data.subarray(y * size * 4, (y + 1) * size * 4)]));
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function ico(sizes) {
  const images = sizes.map(png);
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  images.forEach((image, i) => {
    const at = 6 + 16 * i;
    head.set([sizes[i] % 256, sizes[i] % 256], at); // 0 stands for 256
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(image.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += image.length;
  });
  return Buffer.concat([head, ...images]);
}

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), png(512));
fs.writeFileSync(path.join(out, 'tray.png'), png(32));
fs.writeFileSync(path.join(out, 'icon.ico'), ico([16, 20, 24, 32, 48, 64, 128, 256]));

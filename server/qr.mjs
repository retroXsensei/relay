/** A small QR encoder: byte mode, error correction M, versions 2 to 5 (26 to 84 bytes). Enough for a pairing link. */

const VERSIONS = { 2: { data: 28, ec: 16, blocks: 1 }, 3: { data: 44, ec: 26, blocks: 1 }, 4: { data: 64, ec: 18, blocks: 2 }, 5: { data: 86, ec: 24, blocks: 2 } };

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++, x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function errorCodes(data, count) {
  let generator = [1];
  for (let i = 0; i < count; i++) {
    const next = new Array(generator.length + 1).fill(0);
    generator.forEach((c, j) => {
      next[j] ^= c;
      next[j + 1] ^= mul(c, EXP[i]);
    });
    generator = next;
  }
  const rest = [...data, ...new Array(count).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = rest[i];
    if (factor) generator.forEach((c, j) => { rest[i + j] ^= mul(c, factor); });
  }
  return rest.slice(data.length);
}

function codewords(bytes, { data, ec, blocks }) {
  const bits = [];
  const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  put(0b0100, 4);
  put(bytes.length, 8);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, data * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(Number.parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; words.length < data; pad ^= 0xec ^ 0x11) words.push(pad);
  const size = data / blocks;
  const parts = Array.from({ length: blocks }, (_, i) => words.slice(i * size, (i + 1) * size));
  const codes = parts.map((part) => errorCodes(part, ec));
  const weave = (lists) => lists[0].flatMap((_, i) => lists.map((list) => list[i]));
  return [...weave(parts), ...weave(codes)];
}

const MASKS = [(r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2, (r, c) => ((r * c) % 2) + ((r * c) % 3), (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2];

function penalty(grid) {
  const n = grid.length;
  let score = 0;
  let dark = 0;
  for (const at of [(i, j) => grid[i][j], (i, j) => grid[j][i]]) {
    for (let i = 0; i < n; i++) {
      let line = '';
      for (let j = 0; j < n; j++) line += at(i, j);
      for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
      for (let j = 0; j + 11 <= n; j++) if (['10111010000', '00001011101'].includes(line.slice(j, j + 11))) score += 40;
    }
  }
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      dark += grid[r][c];
      if (r && c && grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] && grid[r][c] === grid[r - 1][c - 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10;
}

/** @returns {number[][]} rows of 0 and 1, without the quiet zone */
export function qrMatrix(text) {
  const bytes = [...Buffer.from(text, 'utf8')];
  const version = Object.keys(VERSIONS).map(Number).find((v) => VERSIONS[v].data - 2 >= bytes.length);
  if (!version) throw new RangeError('Too long for the QR encoder');
  const n = 17 + 4 * version;
  const grid = Array.from({ length: n }, () => new Array(n).fill(0));
  const fixed = Array.from({ length: n }, () => new Array(n).fill(false));
  const set = (r, c, value) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    grid[r][c] = value ? 1 : 0;
    fixed[r][c] = true;
  };
  for (let i = 0; i < n; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [row, col] of [[3, 3], [3, n - 4], [n - 4, 3]]) {
    for (let r = -4; r <= 4; r++) for (let c = -4; c <= 4; c++) set(row + r, col + c, ![2, 4].includes(Math.max(Math.abs(r), Math.abs(c))));
  }
  for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(n - 7 + r, n - 7 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);

  const format = (mask) => {
    let rest = mask; // level M is 00, so the five data bits are just the mask number
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const bit = (bits >> i) & 1;
      if (i < 6) set(i, 8, bit); else if (i < 8) set(i + 1, 8, bit); else set(n - 15 + i, 8, bit);
      if (i < 8) set(8, n - 1 - i, bit); else if (i < 9) set(8, 7, bit); else set(8, 14 - i, bit);
    }
    set(n - 8, 8, 1);
  };
  format(0); // reserves the cells before the data goes in

  const stream = codewords(bytes, VERSIONS[version]).flatMap((word) => Array.from({ length: 8 }, (_, i) => (word >> (7 - i)) & 1));
  let next = 0;
  for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i++) {
      const r = up ? n - 1 - i : i;
      for (const c of [right, right - 1]) if (!fixed[r][c]) grid[r][c] = stream[next++] ?? 0;
    }
  }

  const masked = MASKS.map((test, mask) => {
    format(mask);
    const out = grid.map((row, r) => row.map((cell, c) => (fixed[r][c] ? cell : cell ^ (test(r, c) === 0 ? 1 : 0))));
    return { out, score: penalty(out) };
  });
  return masked.reduce((best, m) => (m.score < best.score ? m : best)).out;
}

/** An SVG path plus its view box size, quiet zone included. The interface draws it, so no markup crosses the API. */
export function qrPath(text) {
  const matrix = qrMatrix(text);
  const path = matrix.flatMap((row, r) => [...row.join('').matchAll(/1+/g)].map((m) => `M${m.index + 4} ${r + 4}h${m[0].length}v1h-${m[0].length}z`)).join('');
  return { size: matrix.length + 8, path };
}

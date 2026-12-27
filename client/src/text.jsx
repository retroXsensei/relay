import { memo } from 'react';

/* ── ANSI ──────────────────────────────────────────────────────────── */
const BASIC = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[([\d;:]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[\d;?]*[A-Za-ln-z]|\x1b[()][A-Z0-9]|[\x00-\x08\x0b\x0c\x0e-\x1a]/g;

const cube = (n) => {
  if (n < 16) return `var(--ansi-${BASIC[n % 8]})`;
  if (n >= 232) return `rgb(${Array(3).fill(8 + (n - 232) * 10).join(' ')})`;
  const level = (v) => (v ? 55 + v * 40 : 0);
  return `rgb(${level(Math.floor((n - 16) / 36))} ${level(Math.floor((n - 16) / 6) % 6)} ${level((n - 16) % 6)})`;
};

function applySgr(style, codes) {
  const next = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c === 0) Object.keys(next).forEach((k) => delete next[k]);
    else if (c === 1) next.fontWeight = 600;
    else if (c === 2) next.opacity = 0.65;
    else if (c === 3) next.fontStyle = 'italic';
    else if (c === 4) next.textDecoration = 'underline';
    else if (c === 22) {
      delete next.fontWeight;
      delete next.opacity;
    } else if (c === 23) delete next.fontStyle;
    else if (c === 24) delete next.textDecoration;
    else if (c === 39) delete next.color;
    else if (c === 49) delete next.backgroundColor;
    else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) next.color = `var(--ansi-${BASIC[c % 10]})`;
    else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) next.backgroundColor = `color-mix(in srgb, var(--ansi-${BASIC[c % 10]}) 25%, transparent)`;
    else if (c === 38 || c === 48) {
      const key = c === 38 ? 'color' : 'backgroundColor';
      if (codes[i + 1] === 5) next[key] = cube(codes[(i += 2)] ?? 7);
      else if (codes[i + 1] === 2) next[key] = `rgb(${codes.slice(i + 2, (i += 4) + 1).join(' ')})`;
    }
  }
  return next;
}

export const stripAnsi = (text) => text.replace(ESCAPES, '');

export function ansi(text) {
  if (!/[\x00-\x08\x0b-\x1b]/.test(text)) return text;
  const out = [];
  let style = {};
  let last = 0;
  const flush = (end) => {
    if (end > last) out.push(Object.keys(style).length ? <span key={last} style={style}>{text.slice(last, end)}</span> : text.slice(last, end));
  };
  for (const match of text.matchAll(ESCAPES)) {
    flush(match.index);
    last = match.index + match[0].length;
    if (match[1] !== undefined) style = applySgr(style, match[1].split(/[;:]/).map(Number));
  }
  flush(text.length);
  return out;
}

/* ── Markdown: the subset agents actually write. Builds elements, never HTML strings. ── */
const INLINE = /(`+)(.+?)\1|\*\*(.+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(?<![\w*])\*([^\s*][^*]*)\*(?!\w)/g;

function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = m.index;
    if (m[2] !== undefined) out.push(<code key={key}>{m[2]}</code>);
    else if (m[3] !== undefined) out.push(<strong key={key}>{inline(m[3])}</strong>);
    else if (m[4] !== undefined) out.push(<a key={key} href={m[5]} target="_blank" rel="noreferrer noopener">{m[4]}</a>);
    else out.push(<em key={key}>{m[6]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

export const Markdown = memo(function Markdown({ text }) {
  const lines = text.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const key = i;
    const fence = line.match(/^\s*(```+|~~~+)/)?.[1];
    if (fence) {
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) body.push(lines[i]);
      i++;
      blocks.push(<pre key={key} tabIndex={0}>{body.join('\n')}</pre>);
    } else if (/^#{1,6}\s/.test(line)) {
      blocks.push(<p key={key} className="md-heading">{inline(line.replace(/^#+\s+/, ''))}</p>);
      i++;
    } else if (/^\s*([-*+]|\d+[.)])\s/.test(line)) {
      const items = [];
      for (; i < lines.length && /^\s*([-*+]|\d+[.)])\s|^\s{2,}\S/.test(lines[i]); i++) {
        const [, indent, marker, rest] = lines[i].match(/^(\s*)(?:([-*+]|\d+[.)])\s+)?(.*)$/);
        if (marker) items.push({ depth: Math.min(4, Math.floor(indent.length / 2)), marker: /\d/.test(marker) ? marker : '•', text: rest });
        else items.at(-1).text += ` ${rest}`;
      }
      blocks.push(<ul key={key}>{items.map((item, n) => <li key={n} data-depth={item.depth}><span className="md-marker">{item.marker}</span><span>{inline(item.text)}</span></li>)}</ul>);
    } else if (line.includes('|') && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
      const header = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      blocks.push(
        <div key={key} className="md-table" tabIndex={0}>
          <table>
            <thead><tr>{header.map((c, n) => <th key={n}>{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((r, n) => <tr key={n}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (!line.trim()) i++;
    else {
      const body = [];
      for (; i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(lines[i]); i++) body.push(lines[i]);
      if (!body.length) body.push(lines[i++]);
      blocks.push(<p key={key}>{inline(body.join('\n'))}</p>);
    }
  }
  return <div className="md">{blocks}</div>;
});

/* ── formatting ────────────────────────────────────────────────────── */
export function duration(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m` : `${pad(Math.floor(s / 60))}m ${pad(s % 60)}s`;
}
export const shortMs = (ms) => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : duration(ms));
export const compact = (n) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
export const baseName = (p) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

/** Skips the shared boilerplate at the top of phase prompts so each card shows what is different about it. */
export function preview(prompt) {
  const from = prompt.search(/^(TASK|GOAL|OBJECTIVE|STEP 1)\b/m);
  return (from > 0 ? prompt.slice(from).replace(/^(TASK|GOAL|OBJECTIVE)\s*[—:-]*\s*/, '') : prompt).slice(0, 400).replace(/\s+/g, ' ').trim();
}

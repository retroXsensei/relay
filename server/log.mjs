import fs from 'node:fs';
import { lineSplitter, parserFor } from './parsers.mjs';

const MAX_ITEMS = 2000;
const MAX_LINE = 4000;
const MAX_TEXT = 16_000;
const TAIL_BYTES = 4 * 1024 * 1024;
export const SECTION = '[relay] ';
export const TOOL_NAMES = { claude: 'Claude Code', agy: 'Antigravity', shell: 'Shell' };

/** The last `count` lines of what a run said and did, in words. The log file itself is NDJSON that no prompt has room for. */
export function tailOf(log, count) {
  const line = (e) => (e.type === 'tool' ? `[${e.name}] ${e.target} (${e.status})` : ['text', 'output', 'section', 'result', 'notice'].includes(e.type) ? e.text : '');
  return log.events.slice(-count).flatMap((e) => (line(e) ?? '').split('\n')).filter((l) => l.trim()).slice(-count).map((l) => l.slice(0, 300));
}

/** Which parser the lines after a section header need: a heal turn may use another CLI than the step. */
function sectionTool(text) {
  if (text.startsWith('Check gate')) return 'check';
  return Object.keys(TOOL_NAMES).find((tool) => new RegExp(`^(?:(?:Auto-heal \\d+ of \\d+|Failover|Resumed) · )?${TOOL_NAMES[tool]}(?: ·|$)`).test(text));
}

const trim = (list) => {
  // Trim in blocks: shifting one element per line would be O(n) for every line.
  if (list.length > MAX_ITEMS + 200) list.splice(0, list.length - MAX_ITEMS);
};

/** Tools and subagents that never reported an end, because the run is over. */
export function stopOpen(log) {
  for (const event of log.events) if ((event.type === 'tool' || event.type === 'subagent') && event.status === 'running') log.patch(event, { status: 'stopped' });
}

/** Bounded in-memory view of one step run. `epoch` identifies the run, `seq` orders batches for late joiners. */
export class StepLog {
  constructor(epoch, onDirty = () => {}) {
    Object.assign(this, { epoch, onDirty, seq: 0, events: [], raw: [], next: 0, ops: new Map(), newRaw: [] });
  }

  push(event) {
    event.i = this.next++;
    this.events.push(event);
    trim(this.events);
    this.ops.set(event.i, event);
    this.onDirty();
    return event;
  }

  patch(event, fields) {
    Object.assign(event, fields);
    this.ops.set(event.i, event);
    this.onDirty();
  }

  /** Appends to a text-like event and returns the event now receiving text (a fresh one once the old one is full). */
  append(event, chunk) {
    if (event.text.length > MAX_TEXT) return this.push({ type: event.type, text: chunk, cont: true });
    event.text += chunk;
    this.ops.set(event.i, event);
    this.onDirty();
    return event;
  }

  output(line) {
    const clean = line.slice(0, MAX_LINE);
    const last = this.events.at(-1);
    if (last?.type === 'output') this.append(last, `\n${clean}`);
    else if (clean.trim()) this.push({ type: 'output', text: clean });
  }

  rawLine(line) {
    // Partial deltas repeat what the full message says a moment later; the log file still has every one.
    if (line.startsWith('{"type":"stream_event"')) return;
    const clean = line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} … [${line.length - MAX_LINE} more characters in the log file]` : line;
    this.raw.push(clean);
    trim(this.raw);
    this.newRaw.push(clean);
    if (this.newRaw.length > MAX_ITEMS) this.newRaw.shift();
    this.onDirty();
  }

  /** Everything since the last flush. Changed events are sent whole, so applying a batch twice is harmless. */
  drain() {
    if (!this.ops.size && !this.newRaw.length) return null;
    const batch = { epoch: this.epoch, seq: ++this.seq, events: [...this.ops.values()], raw: this.newRaw };
    this.ops = new Map();
    this.newRaw = [];
    return batch;
  }

  snapshot() {
    return { epoch: this.epoch, seq: this.seq, events: this.events, raw: this.raw };
  }
}

/** One line in, fanned out to the parser and the raw view. Used live and when replaying a log file. */
export function feeder(log, parser) {
  return (line) => {
    log.rawLine(line);
    if (line.startsWith(SECTION)) log.push({ type: 'section', text: line.slice(SECTION.length) });
    else parser.line(line);
  };
}

/** Rebuilds the view of a finished run from disk after a daemon restart. */
export async function replay(file, tool, epoch) {
  const log = new StepLog(epoch);
  const { size } = await fs.promises.stat(file);
  const start = Math.max(0, size - TAIL_BYTES);
  let feed = feeder(log, parserFor(tool, log));
  const lines = lineSplitter((line) => {
    const next = line.startsWith(SECTION) && sectionTool(line.slice(SECTION.length));
    if (next) feed = feeder(log, parserFor(next, log));
    feed(line);
  });
  let first = start > 0;
  for await (const chunk of fs.createReadStream(file, { start, encoding: 'utf8' })) {
    lines.write(first ? chunk.slice(chunk.indexOf('\n') + 1) : chunk);
    first = false;
  }
  lines.end();
  stopOpen(log);
  for (const event of log.events) if (event.type === 'tool') event.ms = null;
  log.drain();
  return log;
}

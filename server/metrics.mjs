import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeJson } from './store.mjs';

const MAX_RUNS = 5000;
const RECENT = 30;
const AGENTS = ['claude', 'agy'];
const sum = (runs, key) => runs.reduce((n, r) => n + (r[key] ?? 0), 0);

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length ? (sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) : null;
}

/** Runs that ended by themselves decide the pass rate; ones you aborted or a usage limit cut short say nothing about quality. */
export function summarize(runs) {
  const passed = runs.filter((r) => r.status === 'done');
  const judged = passed.length + runs.filter((r) => r.status === 'failed').length;
  const priced = runs.filter((r) => r.costUsd != null);
  const input = sum(runs, 'inputTokens');
  const output = sum(runs, 'outputTokens');
  return {
    runs: runs.length,
    passed: passed.length,
    judged,
    passRate: judged ? passed.length / judged : null,
    limited: runs.filter((r) => r.status === 'limited').length,
    healSaves: passed.filter((r) => r.autoHealCount > 0).length,
    healAttempts: sum(runs, 'autoHealCount'),
    medianMs: median(passed.map((r) => r.durationMs)),
    turns: sum(runs, 'turns'),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: sum(runs, 'cacheReadTokens'),
    cacheRate: input ? sum(runs, 'cacheReadTokens') / input : null,
    tokensPerPass: passed.length ? Math.round((input + output) / passed.length) : null,
    costUsd: priced.length ? sum(priced, 'costUsd') : null,
  };
}

/** One line per agent run, kept apart from data.json because it only ever grows. */
export class Metrics {
  constructor(file) {
    this.file = file;
    this.runs = [];
    if (!fs.existsSync(file)) return;
    try {
      const { runs } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(runs)) throw new Error('runs missing');
      this.runs = runs;
    } catch (error) {
      const backup = `${file}.corrupt-${Date.now()}`;
      fs.renameSync(file, backup);
      console.error(`metrics.json was unreadable (${error.message}); kept as ${backup}`);
    }
  }

  /** @param {{ workspaceId, source, title, tool, startedAt, durationMs, status, stats, autoHealCount }} run */
  record({ workspaceId, source, title, tool, startedAt, durationMs, status, stats, autoHealCount = 0 }) {
    this.runs.push({
      id: randomUUID(), workspaceId, source, title: title.slice(0, 200), tool, startedAt, durationMs: Math.max(0, Math.round(durationMs)), status, autoHealCount,
      turns: stats?.turns ?? null, inputTokens: stats?.inputTokens ?? null, outputTokens: stats?.outputTokens ?? null, cacheReadTokens: stats?.cacheTokens ?? null, costUsd: stats?.costUsd ?? null,
    });
    if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS);
    try {
      writeJson(this.file, { version: 1, runs: this.runs });
    } catch (error) {
      console.error(`metrics.json could not be written: ${error.message}`); // telemetry must never fail a run
    }
  }

  /** @param {{ workspaceId?: string | null, days?: number, workspaces: { id, name }[] }} filter */
  report({ workspaceId = null, days = 0, workspaces }) {
    const since = days ? Date.now() - days * 86_400_000 : 0;
    const agentRuns = this.runs.filter((r) => AGENTS.includes(r.tool) && r.startedAt >= since);
    const runs = workspaceId ? agentRuns.filter((r) => r.workspaceId === workspaceId) : agentRuns;
    const byTool = (list) => Object.fromEntries(AGENTS.map((tool) => [tool, summarize(list.filter((r) => r.tool === tool))]));
    return {
      total: summarize(runs),
      tools: byTool(runs),
      recent: Object.fromEntries(AGENTS.map((tool) => [tool, runs.filter((r) => r.tool === tool).slice(-RECENT).map(({ id, title, status, startedAt, durationMs, inputTokens, outputTokens }) => ({ id, title, status, startedAt, durationMs, tokens: (inputTokens ?? 0) + (outputTokens ?? 0) }))])),
      spaces: workspaces.map(({ id, name }) => ({ id, name, tools: byTool(agentRuns.filter((r) => r.workspaceId === id)) })).filter((s) => AGENTS.some((tool) => s.tools[tool].runs)),
    };
  }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ABORTED, ApiError, invalid, oneOf, pick, skillNames, text } from './store.mjs';
import { splitArgs } from './cli.mjs';
import { SECTION, TOOL_NAMES, feeder, stopOpen } from './log.mjs';
import { addStats, parserFor, plainParser } from './parsers.mjs';
import { sessionPrompt } from './prompt.mjs';
import { LOST, exec, killTree, slug, stamp } from './runner.mjs';
import * as git from './git.mjs';

const MCP_BRIDGE = path.resolve(import.meta.dirname, '..', 'bin', 'relay-mcp.mjs');
const FIELDS = { title: text(200), tool: oneOf(['claude', 'agy']), role: text(40), skills: skillNames, prompt: text(500_000) };
const RESERVED = ['all', 'human', 'relay', 'you'];

/** Live Studio sessions. Each is one CLI conversation that takes a turn at a time; what wakes it is the bus's business. */
export class Sessions {
  /** @param {{ store, runner, port: number, changed: () => void }} deps */
  constructor({ store, runner, port, changed }) {
    Object.assign(this, { store, runner, port, changed, runs: new Map(), configDir: path.join(os.tmpdir(), 'relay-studio'), onTurnEnd: async () => {}, hooks: null, onToolUse: () => ({}) });
  }

  get list() {
    return this.store.data.sessions;
  }

  get(id) {
    const session = this.list.find((s) => s.id === id);
    if (!session) throw new ApiError(404, 'SESSION_NOT_FOUND', 'That session no longer exists');
    return session;
  }

  isWorking(session) {
    return this.runs.has(session.id);
  }

  update(session, patch) {
    Object.assign(session, patch);
    this.store.save();
    this.changed();
  }

  #alias({ tool, role }) {
    const base = slug(`${tool} ${role}`).slice(0, 34);
    const taken = new Set([...RESERVED, ...this.list.map((s) => s.alias)]);
    let alias = base;
    for (let n = 2; taken.has(alias); n++) alias = `${base}-${n}`;
    return alias;
  }

  create(workspaceId, input) {
    const ws = this.store.workspace(workspaceId);
    const fields = { title: '', tool: 'claude', role: '', skills: [], prompt: '', ...pick(input, FIELDS) };
    fields.role = fields.role.trim();
    const session = { id: randomUUID(), workspaceId: ws.id, alias: this.#alias(fields), ...fields, cwd: ws.launchDir, state: 'idle', error: null, turns: 0, resumeId: null, briefKey: null, baseSha: null, wokenBy: [], createdAt: Date.now(), startedAt: null, endedAt: null, logFile: null, stats: null };
    this.list.push(session);
    this.store.save();
    this.changed();
    return session;
  }

  remove(id) {
    const session = this.get(id);
    if (this.isWorking(session)) throw new ApiError(409, 'SESSION_BUSY', 'Stop this session before you remove it');
    this.list.splice(this.list.indexOf(session), 1);
    this.store.save();
    this.changed();
  }

  /** Synchronous up to the point where the session counts as working, so two wakes cannot start it twice. */
  start(session, { extra = '', text: message = '', note = '', wokenBy = ['human'] } = {}) {
    const ws = this.store.workspace(session.workspaceId);
    if (this.isWorking(session)) throw new ApiError(409, 'SESSION_BUSY', 'This session is still working');
    if (this.runner.repoBusy(ws)) throw new ApiError(409, 'REPO_BUSY', 'The queue is running in this repo. Wait for it, or pause it first.');
    if (!session.turns && !session.prompt.trim() && !message && !extra) throw invalid('text', 'This session has no prompt yet. Send it a message to start.');
    const run = { child: null, aborted: false, finished: null };
    this.runs.set(session.id, run);
    // A conversation belongs to the folder it began in, so a changed launch folder means a new one.
    const resume = session.cwd === ws.launchDir ? session.resumeId : null;
    this.update(session, { state: 'working', error: null, startedAt: Date.now(), endedAt: null, turns: session.turns + 1, cwd: ws.launchDir, wokenBy });
    run.finished = this.#turn(run, structuredClone(ws), session, { resume, prompt: sessionPrompt(ws, session, { resumed: Boolean(resume), extra, text: message }), note });
    return session;
  }

  async #turn(run, ws, session, { resume, prompt, note }) {
    let outcome = null;
    let failure = null;
    let file;
    let hook = null;
    try {
      const logFile = session.logFile ?? path.join(this.runner.logDir, `${stamp()}-studio-${session.alias}.log`);
      const log = await this.runner.sessionLog(session.id, logFile, session.tool);
      this.update(session, { logFile, baseSha: session.baseSha ?? await git.head(ws.repoDir) });
      file = fs.createWriteStream(logFile, { flags: 'a' });
      file.on('error', (error) => console.error(`log write failed: ${error.message}`));
      const parser = parserFor(session.tool, log);
      const feed = feeder(log, parser);
      const section = (line) => {
        file.write(`${SECTION}${line}\n`);
        feeder(log, plainParser(log))(`${SECTION}${line}`);
      };
      section(`${TOOL_NAMES[session.tool]} · turn ${session.turns}${note ? ` · ${note.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`);
      try {
        // Every Claude session, linked or not, so that linking works while one is mid-turn.
        if (session.tool === 'claude') hook = this.hooks?.open({ workspaceId: ws.id, targetId: session.id, kind: 'session', title: session.alias, note(line) { file.write(`${line}\n`); feed(line); }, onToolUse: (input) => this.onToolUse(session, input) });
        const exitCode = await exec(run, this.#command(ws, session, resume, prompt, hook), feed, file);
        outcome = parser.outcome();
        if (!run.aborted && (exitCode !== 0 || outcome?.error)) failure = outcome?.error || `${TOOL_NAMES[session.tool]} exited with code ${exitCode}`;
      } catch (error) {
        failure = error.message;
      }
      if (run.aborted) failure = ABORTED;
      if (failure) section(failure);
      stopOpen(log);
    } catch (error) {
      console.error('studio turn failed', error);
      failure = error.message;
    }
    hook?.close();
    if (file) await new Promise((resolve) => (file.destroyed ? resolve() : file.end(resolve)));
    for (const name of ['mcp', 'settings']) fs.rmSync(this.#config(session, name), { force: true });
    this.runs.delete(session.id);
    // Without this, a conversation the CLI has deleted would fail the same way on every later turn.
    const lost = failure && resume && LOST.test(failure);
    this.update(session, { state: failure ? 'error' : 'idle', error: failure, endedAt: Date.now(), resumeId: lost ? null : outcome?.sessionId ?? session.resumeId, stats: addStats(session.stats, outcome?.stats, Boolean(resume)), ...(lost && { briefKey: null }) });
    this.runner.onMetric({ workspaceId: session.workspaceId, source: 'session', title: session.title || session.alias, tool: session.tool, startedAt: session.startedAt, durationMs: session.endedAt - session.startedAt, status: run.aborted ? 'aborted' : failure ? 'failed' : 'done', stats: outcome?.stats, autoHealCount: 0 });
    await this.onTurnEnd(session, { ok: !failure, aborted: run.aborted, summary: outcome?.summary ?? '' }).catch((error) => console.error('studio hand-over failed', error));
  }

  #config(session, name) {
    return path.join(this.configDir, `${session.id}-${name}.json`);
  }

  #command(ws, session, resume, stdin, hook) {
    const { file, prefix } = this.runner.resolve(session.tool);
    const url = `http://127.0.0.1:${this.port}`;
    const env = { RELAY_URL: url, RELAY_SESSION: session.id, RELAY_ALIAS: session.alias, ...hook?.env };
    const args = [...prefix, ...splitArgs(session.tool === 'claude' ? ws.claudeArgs : ws.agyArgs)];
    if (session.tool === 'agy') return { file, args: [...args, ...(resume ? ['--conversation', resume] : [])], cwd: ws.launchDir, stdin, env };

    const write = (name, data) => {
      fs.mkdirSync(this.configDir, { recursive: true });
      fs.writeFileSync(this.#config(session, name), JSON.stringify(data));
      return this.#config(session, name);
    };
    args.push('--mcp-config', write('mcp', { mcpServers: { relay: { type: 'stdio', command: process.execPath, args: [MCP_BRIDGE], env } } }));
    // Your own --settings in the space's flags wins; Claude is then not told about new messages during a turn.
    if (!args.includes('--settings')) args.push('--settings', write('settings', { permissions: { allow: ['mcp__relay'] }, ...(hook && { hooks: hook.hooks }) }));
    if (resume) args.push('--resume', resume);
    return { file, args, cwd: ws.launchDir, stdin, env };
  }

  async stop(id) {
    const run = this.runs.get(this.get(id).id);
    if (!run) throw new ApiError(409, 'SESSION_IDLE', 'This session is not working');
    run.aborted = true;
    if (run.child?.pid) await killTree(run.child.pid);
    await run.finished;
    return this.get(id);
  }

  async log(id) {
    const session = this.get(id);
    if (session.logFile && fs.existsSync(session.logFile)) await this.runner.sessionLog(id, session.logFile, session.tool);
    return this.runner.snapshot(id);
  }

  async shutdown() {
    await Promise.all([...this.runs.keys()].map((id) => this.stop(id).catch(() => {})));
  }
}

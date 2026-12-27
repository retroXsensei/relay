import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApiError, oneOf, text, writeJson } from './store.mjs';
import { toolTarget } from './parsers.mjs';
import * as git from './git.mjs';

const FORWARDER = path.resolve(import.meta.dirname, '..', 'bin', 'relay-hook.mjs').replaceAll('\\', '/');
const ROUTE = '/api/hooks/claude';
const HTTP_EVENTS = ['PreToolUse', 'PostToolUse', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop', 'PermissionRequest'];
/** Longer than any approval Relay waits for, so that Relay's own timer always answers first. */
const HOLD_SECONDS = 3660;
const EXTERNAL_IDLE = 30 * 60_000;
const DETAIL = 16_000;

const digest = (token) => createHash('sha256').update(token).digest('hex');
const str = (value, max = 300) => (typeof value === 'string' ? value.slice(0, max) : '');
const own = (entry) => JSON.stringify(entry).includes(ROUTE);

/** Claude Code settings that send its events to Relay. `headers` identify the sender; `command` forwards SessionStart. */
function hookSettings(url, headers, allowedEnvVars, command) {
  const http = (timeout) => [{ matcher: '*', hooks: [{ type: 'http', url, timeout, headers, allowedEnvVars }] }];
  return {
    SessionStart: [{ hooks: [{ type: 'command', command, timeout: 5 }] }],
    ...Object.fromEntries(HTTP_EVENTS.map((event) => [event, http(event === 'PermissionRequest' ? HOLD_SECONDS : 5)])),
  };
}

/**
 * Receives Claude Code's hook events. Runs that Relay starts get a secret of their own that dies with the run; hooks
 * you install in a repo carry one derived from the space, for Claude sessions you start yourself.
 */
export class HookBridge {
  /** @param {{ store, port: number, changed: () => void, notice: (notice: object) => void }} deps */
  constructor({ store, port, changed, notice }) {
    Object.assign(this, { store, port, changed, notice, runs: new Map(), agents: new Map(), approvals: new Map() });
  }

  get url() {
    return `http://127.0.0.1:${this.port}${ROUTE}`;
  }

  /**
   * @param {{ workspaceId, targetId, kind: 'step' | 'lane' | 'session', title, note?: (line: string) => void, onToolUse?: (input: object) => object, onLimit?: () => void }} context
   * @returns {{ hooks: object, env: object, close: () => void }}
   */
  open(context) {
    const token = randomBytes(32).toString('base64url');
    const key = digest(token);
    this.runs.set(key, context);
    return {
      hooks: hookSettings(this.url, { 'X-Relay-Hook-Token': '$RELAY_HOOK_TOKEN' }, ['RELAY_HOOK_TOKEN'], `node "${FORWARDER}"`),
      env: { RELAY_HOOK_TOKEN: token, RELAY_HOOK_URL: this.url, RELAY_RUN: '1' },
      close: () => {
        this.runs.delete(key);
        this.agents.delete(context.targetId);
        for (const pending of [...this.approvals.values()]) if (pending.context === context) pending.settle(null);
        this.changed();
      },
    };
  }

  #spaceToken(ws) {
    return createHmac('sha256', this.store.data.secret).update(`hooks:${ws.id}`).digest('base64url');
  }

  #context(token) {
    if (typeof token !== 'string' || !token) return null;
    const run = this.runs.get(digest(token));
    if (run) return run;
    const given = Buffer.from(digest(token));
    const ws = this.store.data.workspaces.find((w) => timingSafeEqual(given, Buffer.from(digest(this.#spaceToken(w)))));
    return ws ? { workspaceId: ws.id, kind: 'external', external: true } : null;
  }

  /** @param {AbortSignal} signal ends when Claude hangs up, for example because you answered in its own terminal */
  async receive(token, input, { signal, insideRun = false } = {}) {
    const context = this.#context(token);
    if (!context) throw new ApiError(401, 'HOOK_UNAUTHORIZED', 'Unknown or expired hook token');
    if (context.external && insideRun) return {}; // Relay started this one, so its own hooks already report it
    const event = input.hook_event_name;
    const from = input.agent_id ? str(input.agent_type, 60) || 'subagent' : null;
    switch (event) {
      case 'SessionStart': this.#track(context, input, { state: context.external ? 'idle' : 'working' }); return {};
      case 'PreToolUse': this.#track(context, input, { state: 'working', tool: str(input.tool_name, 100) }); return {};
      case 'PostToolUse': this.#track(context, input, { state: 'working', tool: null }); return context.onToolUse?.(input) ?? {};
      case 'PermissionRequest': return this.#ask(context, input, from, signal);
      // Claude stops, and starts again by itself when a background subagent reports back.
      case 'Stop': this.#track(context, input, { state: input.background_tasks?.length ? 'working' : 'done', tool: null }); return {};
      case 'StopFailure':
        this.#track(context, input, { state: 'failed', tool: null, error: str(input.error, 60) });
        if (input.error === 'rate_limit') context.onLimit?.();
        return {};
      case 'SubagentStart':
      case 'SubagentStop': {
        const phase = event === 'SubagentStart' ? 'start' : 'stop';
        this.#track(context, input, {});
        context.note?.(JSON.stringify({ type: 'relay_subagent', phase, id: str(input.agent_id, 100), agent: str(input.agent_type, 60) || 'subagent', at: Date.now(), ...(phase === 'stop' && { text: str(input.last_assistant_message, 4000) }) }));
        return {};
      }
      default: return {};
    }
  }

  #track(context, input, patch) {
    const key = context.targetId ?? str(input.session_id, 100);
    if (!key) return;
    const known = this.agents.get(key);
    const next = { key, workspaceId: context.workspaceId, targetId: context.targetId ?? null, kind: context.kind, state: 'working', tool: null, error: null, since: Date.now(), ...known, ...patch, lastAt: Date.now() };
    if (known?.state !== next.state) next.since = Date.now();
    this.agents.set(key, next);
    // Every tool call lands here; tell the interface only about what it shows.
    if (!known || known.state !== next.state || known.tool !== next.tool) this.changed();
  }

  #ask(context, input, from, signal) {
    const tool = str(input.tool_name, 100) || 'a tool';
    if (tool === 'AskUserQuestion') return {}; // a question for the terminal, not a permission
    const ws = this.store.workspace(context.workspaceId);
    const seconds = ws.approvalTimeoutSeconds;
    const detail = JSON.stringify(input.tool_input ?? {}, null, 2);
    const entry = { id: randomUUID(), workspaceId: ws.id, targetId: context.targetId ?? null, title: context.title ?? 'Claude in your terminal', external: Boolean(context.external), from, tool, target: toolTarget(input.tool_input), detail: detail.slice(0, DETAIL), clipped: detail.length > DETAIL, requestedAt: Date.now(), expiresAt: Date.now() + seconds * 1000 };
    this.#track(context, input, { state: 'blocked', tool });
    return new Promise((resolve) => {
      const settle = (decision) => {
        if (!this.approvals.delete(entry.id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', hangUp);
        const waiting = [...this.approvals.values()].some((p) => p.context === context);
        if (!waiting) this.#track(context, input, { state: 'working' });
        this.changed();
        resolve(decision ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } } : {});
      };
      const hangUp = () => settle(null);
      // In a terminal Claude can still ask you itself. A headless run has nobody else, so it gets a clear refusal and moves on.
      const timer = setTimeout(() => settle(context.external ? null : { behavior: 'deny', message: `Nobody answered this permission request within ${seconds} seconds. Do not retry it. Continue without it if you can, and say in your summary what was left out.` }), seconds * 1000);
      this.approvals.set(entry.id, { entry, context, settle, command: toolTarget(input.tool_input, Infinity) });
      signal?.addEventListener('abort', hangUp, { once: true });
      if (signal?.aborted) return hangUp();
      this.changed();
      this.notice({ kind: 'approval', workspaceId: ws.id, stepId: entry.targetId, title: `${entry.title}: ${tool} ${entry.target}`.slice(0, 200) });
      return undefined;
    });
  }

  /** The first answer wins, from whichever window or phone it comes. */
  decide(id, { decision, message } = {}) {
    oneOf(['allow', 'deny'])(decision, 'decision');
    const note = message === undefined ? '' : text(1000)(message, 'message').trim();
    const pending = this.approvals.get(id);
    if (!pending) throw new ApiError(409, 'APPROVAL_GONE', 'This request was already answered or has expired');
    pending.settle(decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: note || 'The user denied this request. Do not retry it; find another way or ask.' });
    return { ok: true, decision };
  }

  view() {
    for (const [key, agent] of this.agents) if (agent.kind === 'external' && Date.now() - agent.lastAt > EXTERNAL_IDLE && agent.state !== 'blocked') this.agents.delete(key);
    return { agents: [...this.agents.values()], approvals: [...this.approvals.values()].map((p) => p.entry) };
  }

  /** What is waiting, with the command at full length, oldest first. */
  pending() {
    return [...this.approvals.values()].map(({ entry, command }) => ({ ...entry, command }));
  }

  /** Before a space is deleted. */
  forget(workspaceId) {
    for (const pending of [...this.approvals.values()]) if (pending.entry.workspaceId === workspaceId) pending.settle(null);
    for (const [key, agent] of this.agents) if (agent.workspaceId === workspaceId) this.agents.delete(key);
  }

  shutdown() {
    for (const pending of [...this.approvals.values()]) pending.settle(null);
  }

  /* ── hooks in a repo, for Claude sessions started outside Relay ── */

  #file(ws) {
    return path.join(ws.repoDir, '.claude', 'settings.local.json');
  }

  #wanted(ws) {
    const token = this.#spaceToken(ws);
    // RELAY_RUN is set only inside Relay's own runs, which must not be reported twice.
    return hookSettings(this.url, { 'X-Relay-Hook-Token': token, 'X-Relay-Run': '$RELAY_RUN' }, ['RELAY_RUN'], `node "${FORWARDER}" ${this.url} ${token}`);
  }

  #read(file) {
    if (!fs.existsSync(file)) return {};
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (data && typeof data === 'object' && !Array.isArray(data) && (data.hooks === undefined || (data.hooks && typeof data.hooks === 'object' && !Array.isArray(data.hooks)))) return data;
    } catch {}
    throw new ApiError(409, 'SETTINGS_UNREADABLE', `${file} is not valid Claude settings JSON. Fix it by hand first; Relay will not overwrite it.`);
  }

  /** Your own hooks stay; only entries that point at Relay go. */
  #without(settings) {
    const hooks = Object.fromEntries(Object.entries(settings.hooks ?? {}).map(([event, list]) => [event, Array.isArray(list) ? list.filter((entry) => !own(entry)) : list]).filter(([, list]) => !Array.isArray(list) || list.length));
    const { hooks: _, ...rest } = settings;
    return Object.keys(hooks).length ? { ...rest, hooks } : rest;
  }

  inspect(ws) {
    const file = this.#file(ws);
    const wanted = this.#wanted(ws);
    const base = { path: file, snippet: JSON.stringify({ hooks: wanted }, null, 2) };
    try {
      const { hooks = {} } = this.#read(file);
      const found = Object.keys(wanted).map((event) => (Array.isArray(hooks[event]) ? hooks[event].filter(own) : []));
      return { ...base, installed: found.some((list) => list.length), current: Object.values(wanted).every((list, i) => JSON.stringify(list) === JSON.stringify(found[i])), error: null };
    } catch (error) {
      return { ...base, installed: false, current: false, error: error.message };
    }
  }

  async install(ws) {
    const file = this.#file(ws);
    const settings = this.#without(this.#read(file));
    // The file holds a token, so it must stay out of commits, Relay's own checkpoints included.
    if (await git.head(ws.repoDir)) {
      const tracked = await git.git(ws.repoDir, ['ls-files', '--error-unmatch', '--', file]);
      if (tracked.code === 0) throw new ApiError(409, 'SETTINGS_TRACKED', `${file} is committed to git. Remove it from the repo first, because the hooks contain a secret.`);
      await git.excludeLocally(ws.repoDir, '**/.claude/settings.local.json');
    }
    const hooks = { ...settings.hooks };
    for (const [event, list] of Object.entries(this.#wanted(ws))) hooks[event] = [...(hooks[event] ?? []), ...list];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, { ...settings, hooks }, 2);
    return this.inspect(ws);
  }

  uninstall(ws) {
    const file = this.#file(ws);
    if (fs.existsSync(file)) {
      const settings = this.#without(this.#read(file));
      if (Object.keys(settings).length) writeJson(file, settings, 2);
      else fs.rmSync(file); // it held nothing but Relay's hooks
    }
    return this.inspect(ws);
  }
}

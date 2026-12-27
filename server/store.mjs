import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export const DEFAULT_CLAUDE_ARGS = '-p --permission-mode auto --output-format stream-json --verbose --include-partial-messages';
export const DEFAULT_AGY_ARGS = '--dangerously-skip-permissions --print-timeout 25m --output-format stream-json';
export const TOOLS = ['claude', 'agy', 'shell'];
const HEAL_TOOLS = ['same', 'claude', 'agy'];
const MAX_HEALS = 3;

export const invalid = (field, message) => new ApiError(422, 'VALIDATION_ERROR', message, { field });

export const text = (max, { required = false } = {}) => (value, field) => {
  if (typeof value !== 'string') throw invalid(field, `${field} must be text`);
  if (required && !value.trim()) throw invalid(field, `${field} is required`);
  if (value.length > max) throw invalid(field, `${field} is longer than ${max} characters`);
  return value;
};
export const bool = (value, field) => {
  if (typeof value !== 'boolean') throw invalid(field, `${field} must be true or false`);
  return value;
};
export const whole = (min, max) => (value, field) => {
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(field, `${field} must be a whole number from ${min} to ${max}`);
  return value;
};
export const oneOf = (options) => (value, field) => {
  if (!options.includes(value)) throw invalid(field, `${field} must be one of ${options.join(', ')}`);
  return value;
};
export const skillNames = (value, field) => {
  if (!Array.isArray(value) || value.length > 40 || !value.every((s) => typeof s === 'string' && /^[\w:.-]{1,100}$/.test(s))) throw invalid(field, `${field} must be a list of up to 40 skill names`);
  return [...new Set(value)];
};
const directory = (value, field) => {
  const dir = text(1000, { required: true })(value, field).trim();
  if (!path.isAbsolute(dir)) throw invalid(field, `${field} must be an absolute path`);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw invalid(field, `Folder not found: ${dir}`);
  return path.resolve(dir);
};

const WORKSPACE_FIELDS = {
  name: text(80, { required: true }),
  launchDir: directory,
  repoDir: directory,
  claudeArgs: text(2000),
  agyArgs: text(2000),
  injectPreamble: bool,
  autoHandoff: bool,
  requireCleanGit: bool,
  stopOnError: bool,
  limitPolicy: oneOf(['pause', 'failover']),
  limitCooldownMinutes: whole(1, 1440),
  approvalTimeoutSeconds: whole(10, 3600),
};
const WORKSPACE_DEFAULTS = { injectPreamble: true, autoHandoff: true, requireCleanGit: false, stopOnError: true, limitPolicy: 'pause', limitCooldownMinutes: 30, approvalTimeoutSeconds: 120 };
export const STEP_FIELDS = {
  title: text(200, { required: true }),
  tool: oneOf(TOOLS),
  prompt: text(500_000, { required: true }),
  enabled: bool,
  skills: skillNames,
  check: text(4000),
  autoHealRetries: whole(0, MAX_HEALS),
  healTool: oneOf(HEAL_TOOLS),
  autoCommit: bool,
  commitMessage: text(2000),
};

/** Allow-list: unknown keys (status, commit, logFile …) can never be set by a client. */
export function pick(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('body', 'Expected a JSON object');
  const out = {};
  for (const [key, check] of Object.entries(fields)) if (input[key] !== undefined) out[key] = check(input[key], key);
  return out;
}

export const ABORTED = 'Aborted';
export const INTERRUPTED = 'Relay stopped while this step was running';
const STEP_DEFAULTS = { title: '', tool: 'claude', prompt: '', enabled: true, skills: [], check: '', autoHealRetries: 1, healTool: 'same', autoCommit: false, commitMessage: '' };
/**
 * `preHeadSha`, `preBranch` and `preSnapshot` are the rollback anchor; `postHeadSha` is set only when HEAD moved.
 * `sessionId` is the conversation a Continue goes back to, and `sessionTool` the CLI it belongs to.
 */
export const IDLE_RESULT = { status: 'idle', startedAt: null, endedAt: null, exitCode: null, error: null, preHeadSha: null, preBranch: null, preSnapshot: null, postHeadSha: null, healAttempts: 0, takenOverBy: null, handoff: null, logFile: null, stats: null, sessionId: null, sessionTool: null };

export function newStep(input, source = null) {
  const step = { id: randomUUID(), ...STEP_DEFAULTS, source, ...pick(input, STEP_FIELDS), ...IDLE_RESULT };
  if (!step.title) throw invalid('title', 'title is required');
  if (!step.prompt) throw invalid('prompt', 'prompt is required');
  return step;
}

/** Version 1 files had no auto-heal, handoff, skills or rollback anchor, and named the commit range differently. */
function migrate(data) {
  if (data.version >= 2) return data;
  for (const ws of data.workspaces) {
    ws.autoHandoff ??= true;
    ws.steps = ws.steps.map(({ baseCommit = null, commit = null, ...step }) => ({ ...STEP_DEFAULTS, ...IDLE_RESULT, ...step, preHeadSha: baseCommit, postHeadSha: commit }));
  }
  return { ...data, version: 2 };
}

/** What a step goes back to when it was queued but never ran: the outcome of its last run, if it had one. */
export function lastOutcome(step) {
  if (!step.endedAt) return 'idle';
  if (!step.error) return 'done';
  return step.error === ABORTED || step.error === INTERRUPTED ? 'aborted' : 'failed';
}

/** Swaps the file in one move, so a crash never leaves half of it. */
export function writeJson(file, data, indent) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, indent));
  // Antivirus and search indexers briefly lock files on Windows; retry the swap instead of losing the write.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
}

export class Store {
  /** @param {string} file @param {(store: Store) => void} [seed] runs only when `file` does not exist yet */
  constructor(file, seed) {
    this.file = file;
    this.onChange = () => {};
    this.data = { version: 2, workspaces: [] };
    const exists = fs.existsSync(file);
    if (exists) this.#load();
    // Studio data, added after version 2; older files simply have none.
    this.data.sessions ??= [];
    this.data.channels ??= [];
    this.data.groups ??= []; // parallel lanes
    this.data.companion ??= { enabled: false, address: null, devices: [] };
    this.data.secret ??= randomBytes(32).toString('hex'); // signs companion sessions and hook tokens; never leaves this file
    for (const ws of this.data.workspaces) for (const [key, value] of Object.entries(WORKSPACE_DEFAULTS)) ws[key] ??= value;
    for (const lane of this.data.groups.flatMap((g) => g.lanes)) if (['running', 'queued'].includes(lane.status)) Object.assign(lane, { status: 'aborted', endedAt: Date.now(), error: INTERRUPTED });
    for (const s of this.data.sessions) if (['working', 'waiting'].includes(s.state)) Object.assign(s, { state: 'error', endedAt: Date.now(), error: INTERRUPTED });
    if (!exists) seed?.(this);
    this.save();
  }

  #load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(data.workspaces)) throw new Error('workspaces missing');
      this.data = migrate(data);
    } catch (error) {
      // Never overwrite a file we could not read: set it aside so the queue can be recovered by hand.
      const backup = `${this.file}.corrupt-${Date.now()}`;
      fs.renameSync(this.file, backup);
      console.error(`data.json was unreadable (${error.message}); kept as ${backup}`);
    }
    for (const ws of this.data.workspaces) {
      for (const step of ws.steps) {
        if (step.status === 'running') Object.assign(step, { status: 'aborted', endedAt: Date.now(), error: INTERRUPTED });
        else if (step.status === 'queued') step.status = lastOutcome(step);
      }
    }
  }

  save() {
    writeJson(this.file, this.data, 2);
  }

  #changed(ws) {
    this.save();
    this.onChange(ws.id);
    return ws;
  }

  workspace(id) {
    const ws = this.data.workspaces.find((w) => w.id === id);
    if (!ws) throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'That space no longer exists');
    return ws;
  }

  step(wsId, stepId) {
    const step = this.workspace(wsId).steps.find((s) => s.id === stepId);
    if (!step) throw new ApiError(404, 'STEP_NOT_FOUND', 'That step no longer exists');
    return step;
  }

  /** @returns {{ ws, step }} */
  findStep(stepId) {
    for (const ws of this.data.workspaces) {
      const step = ws.steps.find((s) => s.id === stepId);
      if (step) return { ws, step };
    }
    throw new ApiError(404, 'STEP_NOT_FOUND', 'That step no longer exists');
  }

  addWorkspace(input) {
    const fields = pick(input, WORKSPACE_FIELDS);
    for (const key of ['name', 'launchDir']) if (!fields[key]) throw invalid(key, `${key} is required`);
    const ws = { id: randomUUID(), repoDir: fields.launchDir, claudeArgs: DEFAULT_CLAUDE_ARGS, agyArgs: DEFAULT_AGY_ARGS, ...WORKSPACE_DEFAULTS, ...fields, steps: [] };
    this.data.workspaces.push(ws);
    return this.#changed(ws);
  }

  updateWorkspace(id, input) {
    const ws = this.workspace(id);
    return this.#changed(Object.assign(ws, pick(input, WORKSPACE_FIELDS)));
  }

  removeWorkspace(id) {
    const ws = this.workspace(id);
    this.data.workspaces.splice(this.data.workspaces.indexOf(ws), 1);
    this.#changed(ws);
  }

  addStep(wsId, input, { source, afterId } = {}) {
    const ws = this.workspace(wsId);
    const step = newStep(input, source);
    const at = afterId ? ws.steps.findIndex((s) => s.id === afterId) + 1 : ws.steps.length;
    ws.steps.splice(at, 0, step);
    this.#changed(ws);
    return step;
  }

  updateStep(wsId, stepId, input) {
    const step = this.step(wsId, stepId);
    Object.assign(step, pick(input, STEP_FIELDS));
    this.#changed(this.workspace(wsId));
    return step;
  }

  duplicateStep(wsId, stepId) {
    const step = this.step(wsId, stepId);
    return this.addStep(wsId, { ...pick(step, STEP_FIELDS), title: `${step.title.slice(0, 190)} (copy)` }, { afterId: stepId });
  }

  removeStep(wsId, stepId) {
    const ws = this.workspace(wsId);
    ws.steps.splice(ws.steps.indexOf(this.step(wsId, stepId)), 1);
    this.#changed(ws);
  }

  reorder(wsId, ids) {
    const ws = this.workspace(wsId);
    const byId = new Map(ws.steps.map((s) => [s.id, s]));
    if (!Array.isArray(ids) || ids.length !== byId.size || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) {
      throw new ApiError(409, 'ORDER_MISMATCH', 'The queue changed while you were reordering it. Try again.');
    }
    ws.steps = ids.map((id) => byId.get(id));
    return this.#changed(ws);
  }

  /** Runner-only: status fields that clients may not set. */
  setResult(wsId, stepId, patch) {
    Object.assign(this.step(wsId, stepId), patch);
    this.#changed(this.workspace(wsId));
  }

  resetResult(wsId, stepId, status) {
    this.setResult(wsId, stepId, { ...IDLE_RESULT, status });
  }
}

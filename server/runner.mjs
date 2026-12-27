import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { ABORTED, ApiError, IDLE_RESULT, lastOutcome, oneOf } from './store.mjs';
import { resolveCommand, shellInvocation, splitArgs } from './cli.mjs';
import { StepLog, SECTION, TOOL_NAMES, feeder, replay, stopOpen, tailOf } from './log.mjs';
import { addStats, lineSplitter, parserFor, plainParser, stripAnsi } from './parsers.mjs';
import { CONTINUE, continueBlock, healPrompt, stepPrompt, takeoverBlock } from './prompt.mjs';
import { detectLimit } from './limits.mjs';
import * as git from './git.mjs';

const FLUSH_MS = 50;
const LOGS_IN_MEMORY = 12;
const FAILURE_LINES = 120;
const LIMIT_LINES = 40;
const CONTINUE_LINES = 80;
/** In place of a conversation id: the newest one in the launch folder. */
const LATEST = Symbol('latest');
/** Phases in which a run has the repo folder to itself. */
const ACTIVE = ['running', 'delay', 'cooldown'];
/** A conversation the CLI has deleted. */
export const LOST = /no conversation found|conversation .*not found/i;

export function killTree(pid) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      resolve();
    }
  });
}

export const stamp = () => new Date().toLocaleString('sv').replace(/[-:]/g, '').replace(' ', '-');
export const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'step';

/** Runs one program for `run`, which holds the child while it lives so that an abort can find it. Resolves to the exit code. */
export function exec(run, { file, args, cwd, stdin, env, verbatim = false }, onLine, sink) {
  return new Promise((resolve, reject) => {
    if (run.aborted) return resolve(null);
    const child = spawn(file, args, { cwd, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(stdin === undefined && { FORCE_COLOR: '1' }), ...env } });
    run.child = child;
    let settled = false;
    const splitters = [child.stdout, child.stderr].map((stream) => {
      // The file gets whole lines: stdout and stderr chunks interleaved mid-line would corrupt the NDJSON.
      const lines = lineSplitter((line) => {
        sink.write(`${line}\n`);
        onLine(line);
      });
      stream.setEncoding('utf8').on('data', (chunk) => {
        if (!settled) lines.write(chunk);
      });
      return lines;
    });
    let grace;
    const done = (code) => {
      clearTimeout(grace);
      if (settled) return;
      splitters.forEach((s) => s.end());
      settled = true;
      run.child = null;
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(code);
    };
    child.once('error', (error) => {
      settled = true;
      run.child = null;
      reject(new Error(`Could not start ${path.basename(file)}: ${error.message}`));
    });
    child.once('close', done);
    // A background process the agent left behind can hold the pipes open for ever; do not wait on it.
    child.once('exit', (code) => (grace = setTimeout(done, 2000, code)));
    child.stdin.on('error', () => {}); // EPIPE when the program exits without reading; its exit code tells the story
    child.stdin.write(stdin ?? '', 'utf8');
    child.stdin.end();
  });
}

/** The conversation of a run from before Relay kept the id, taken from the first lines of its log. */
async function loggedSession(file) {
  let head = '';
  for await (const chunk of fs.createReadStream(file, { end: 256 * 1024, encoding: 'utf8' })) head += chunk;
  return head.match(/"(?:session_id|conversation_id)":"([\w-]+)"/)?.[1] ?? null;
}

const sameDir = (a, b) => path.relative(a, b) === '';

/**
 * One run per workspace. Run phases:
 *   delay → running → done, with stops at `paused` (asked for), `blocked` (a step failed; waits for retry/skip/abort)
 *   and `cooldown` (a CLI is out of quota; goes on by itself when the limit resets).
 */
export class Runner {
  /** @param {{ store, logDir, emit: (type: string, data: object) => void, resolve?: typeof resolveCommand }} deps */
  constructor({ store, logDir, emit, resolve = resolveCommand }) {
    Object.assign(this, { store, logDir, emit, resolve, runs: new Map(), rollingBack: new Set(), logs: new Map(), dirty: new Set(), flushTimer: null });
    /** Studio sessions at work: `{ id, repoDir }`. They edit the same folders and share the log memory. */
    this.guests = () => [];
    /** One call per agent run, for telemetry. */
    this.onMetric = () => {};
    /** Set by the daemon. Without it, runs simply carry no hooks. */
    this.hooks = null;
    fs.mkdirSync(logDir, { recursive: true });
  }

  view(wsId) {
    const run = this.runs.get(wsId);
    if (!run) return null;
    const { phase, startedAt, delayUntil, pauseAfter, stepId, stage, cooldown = null } = run;
    return { phase, startedAt, delayUntil, pauseAfter, stepId, stage: phase === 'cooldown' ? 'quota' : stage, cooldown };
  }

  /** Runs that are doing or about to do something; a paused or blocked queue holds no process. */
  get activeRuns() {
    return [...this.runs.values()].filter((r) => ACTIVE.includes(r.phase)).length;
  }

  assertIdle(wsId) {
    if (this.runs.has(wsId)) throw new ApiError(409, 'RUN_ACTIVE', 'Abort the current run first');
  }

  assertRemovable(wsId, stepId) {
    const run = this.runs.get(wsId);
    if (this.store.step(wsId, stepId).id === run?.stepId && run.phase !== 'paused') throw new ApiError(409, 'STEP_IN_USE', 'The queue is on this step. Skip or abort it first.');
  }

  #sameRepo(wsId, ws) {
    return path.relative(this.store.workspace(wsId).repoDir, ws.repoDir) === '';
  }

  #assertRepoFree(ws) {
    if ([...this.rollingBack].some((id) => this.#sameRepo(id, ws))) throw new ApiError(409, 'REPO_BUSY', 'A rollback or merge is running in this repo');
    if (this.guests().some((g) => sameDir(g.repoDir, ws.repoDir))) throw new ApiError(409, 'REPO_BUSY', 'A Studio session is working in this repo. Wait for it, or stop it first.');
  }

  /** Whether the queue, a rollback or a merge has the folder, so a Studio session must not start in it. */
  repoBusy(ws) {
    return [...this.runs].some(([id, run]) => ACTIVE.includes(run.phase) && this.#sameRepo(id, ws)) || [...this.rollingBack].some((id) => this.#sameRepo(id, ws));
  }

  #rollbackTarget(stepId) {
    const { ws, step } = this.store.findStep(stepId);
    if (!step.preHeadSha) throw new ApiError(409, 'NO_ANCHOR', 'This step has no rollback point. It has not run in a git repo with a commit.');
    this.#assertStill(ws, 'rolling back');
    return { ws, step };
  }

  #assertStill(ws, doing) {
    for (const [id, run] of this.runs) if (['running', 'cooldown'].includes(run.phase) && this.#sameRepo(id, ws)) throw new ApiError(409, 'REPO_BUSY', `Wait for the running step to finish, or abort it, before ${doing}`);
    this.#assertRepoFree(ws);
  }

  /** Runs `work` while nothing else may start in the repo folder. */
  async exclusive(ws, doing, work) {
    this.#assertStill(ws, doing);
    this.rollingBack.add(ws.id);
    try {
      return await work();
    } finally {
      this.rollingBack.delete(ws.id);
    }
  }

  async rollbackPlan(stepId) {
    const { ws, step } = this.#rollbackTarget(stepId);
    return git.rollbackPlan(ws.repoDir, step);
  }

  async rollback(stepId, { confirm, headSha } = {}) {
    const { ws, step } = this.#rollbackTarget(stepId);
    if (confirm !== true || typeof headSha !== 'string') throw new ApiError(422, 'CONFIRM_REQUIRED', 'Send { "confirm": true, "headSha": … } with the headSha from the rollback preview');
    return this.exclusive(ws, 'rolling back', async () => {
      const result = await git.rollback(ws.repoDir, step, headSha);
      const gone = new Set(result.commits.map((c) => c.sha));
      for (const other of this.store.data.workspaces.filter((w) => this.#sameRepo(w.id, ws))) {
        for (const s of other.steps) {
          if (s.id !== stepId && !gone.has(s.postHeadSha)) continue;
          const held = this.runs.get(other.id)?.stepId === s.id && s.status === 'failed'; // the queue is waiting on it for retry or skip
          this.store.resetResult(other.id, s.id, held ? 'failed' : s.status === 'queued' ? 'queued' : 'idle');
          if (held) this.store.setResult(other.id, s.id, { error: 'Rolled back. Retry it or skip it.' });
        }
      }
      return result;
    });
  }

  /**
   * Goes on where a step was cut off, in the same conversation. A queue that only waits (paused, or for quota) is let go.
   * @param {{ scope?: 'queue' | 'step' }} options `step` holds the queue again once this step is done
   */
  async continue(stepId, { scope = 'queue' } = {}) {
    oneOf(['queue', 'step'])(scope, 'scope');
    const { ws, step } = this.store.findStep(stepId);
    const run = this.runs.get(ws.id);
    const only = scope === 'step';
    const waits = run?.phase === 'cooldown' ? run.stepId === stepId : run?.phase === 'paused' && ws.steps.find((s) => s.status === 'queued' && s.enabled) === step;
    const failedHere = run?.phase === 'blocked' && run.stepId === stepId;
    if (!waits) {
      if (step.tool === 'shell') throw new ApiError(422, 'NOT_CONTINUABLE', 'A shell step has no conversation to continue. Run it again instead.');
      if (!['failed', 'aborted'].includes(step.status)) throw new ApiError(409, 'NOT_CONTINUABLE', 'Only a step that failed or was interrupted can be continued');
      if (!failedHere) return this.start(ws.id, { fromStepId: stepId, only, resume: true, skipCleanCheck: true }); // its own half-done work is what makes the tree dirty
    }
    await this.act(ws.id, waits ? 'resume' : 'continue');
    run.pauseAfter = only;
    this.#changed(ws.id);
    return this.view(ws.id);
  }

  async start(wsId, { fromStepId = null, delayMinutes = 0, skipCleanCheck = false, only = false, resume = false } = {}) {
    if (typeof delayMinutes !== 'number' || !(delayMinutes >= 0 && delayMinutes <= 7 * 24 * 60)) throw new ApiError(422, 'VALIDATION_ERROR', 'Delay must be between 0 minutes and 7 days');
    const ws = this.store.workspace(wsId);
    const from = fromStepId ? ws.steps.indexOf(this.store.step(wsId, fromStepId)) : 0;
    const steps = ws.steps.slice(from).filter((s) => s.id === fromStepId || (s.enabled && !only));
    if (!steps.length) throw new ApiError(422, 'NOTHING_TO_RUN', 'There are no enabled steps to run');

    const claim = () => {
      const current = this.runs.get(wsId);
      if (current && !['paused', 'blocked'].includes(current.phase)) throw new ApiError(409, 'RUN_ACTIVE', 'This queue is already running');
      this.#assertRepoFree(ws);
      for (const [id, run] of this.runs) {
        if (id !== wsId && ACTIVE.includes(run.phase) && this.#sameRepo(id, ws)) throw new ApiError(409, 'REPO_BUSY', `“${this.store.workspace(id).name}” is already running in the same repo folder`);
      }
      return current;
    };
    claim();
    if (ws.requireCleanGit && !skipCleanCheck) {
      const status = await git.status(ws.repoDir);
      if (status.isRepo && status.dirty) throw new ApiError(409, 'GIT_DIRTY', `${status.dirty} uncommitted ${status.dirty === 1 ? 'change' : 'changes'} in ${path.basename(ws.repoDir)}`, { files: status.files.slice(0, 20) });
    }
    // Re-checked with no await before the insert, so two quick clicks cannot start two runs.
    const waiting = claim();
    if (waiting) await this.cancel(waiting);
    if (this.runs.has(wsId)) throw new ApiError(409, 'RUN_ACTIVE', 'This queue is already running');

    const run = { wsId, phase: delayMinutes ? 'delay' : 'running', startedAt: Date.now(), delayUntil: delayMinutes ? Date.now() + delayMinutes * 60_000 : null, pauseAfter: false, stepId: null, stage: null, child: null, aborted: false, wake: null, forced: fromStepId, resume, finished: null };
    this.runs.set(wsId, run);
    for (const step of steps) this.store.setResult(wsId, step.id, { status: 'queued' });
    run.finished = this.#loop(run).catch((error) => {
      console.error('run loop failed', error);
      if (run.stepId) this.#settle(run, run.stepId, { status: 'failed', error: error.message });
      this.#finish(run);
    });
    this.#changed(wsId);
    return this.view(wsId);
  }

  async act(wsId, action) {
    const run = this.runs.get(wsId);
    if (!run) throw new ApiError(409, 'NO_RUN', 'This queue is not running');
    const need = (...phases) => {
      if (!phases.includes(run.phase)) throw new ApiError(409, 'WRONG_PHASE', `Cannot ${action} while the queue is ${run.phase}`);
    };
    if (action === 'abort') await this.cancel(run);
    else if (action === 'pause') {
      need(...ACTIVE);
      run.pauseAfter = true;
    } else if (action === 'unpause') run.pauseAfter = false;
    else {
      this.#assertRepoFree(this.store.workspace(wsId));
      need(...({ 'start-now': ['delay'], resume: ['paused', 'cooldown'], retry: ['blocked'], continue: ['blocked'], skip: ['blocked'] }[action] ?? []));
      run.wake?.(action);
    }
    this.#changed(wsId);
    return this.view(wsId);
  }

  /** Kills whatever `run` is doing and waits until it has settled. */
  async cancel(run) {
    run.aborted = true;
    run.wake?.('abort');
    if (run.child?.pid) await killTree(run.child.pid);
    await run.finished;
  }

  async shutdown() {
    await Promise.all([...this.runs.values()].map((run) => this.cancel(run)));
    this.#flush();
  }

  /** Steps added, enabled or duplicated behind the current one join the run in progress. */
  joinRun(wsId, stepId) {
    const run = this.runs.get(wsId);
    if (!run) return;
    const { steps } = this.store.workspace(wsId);
    const step = this.store.step(wsId, stepId);
    const current = steps.findIndex((s) => s.id === run.stepId);
    if (step.enabled && step.status !== 'running' && step.status !== 'queued' && !step.startedAt && steps.indexOf(step) > current) this.store.resetResult(wsId, stepId, 'queued');
    else if (!step.enabled && step.status === 'queued') this.store.setResult(wsId, stepId, { status: lastOutcome(step) });
  }

  #wait(run, ms) {
    return new Promise((resolve) => {
      const timer = ms == null ? null : setTimeout(() => run.wake('elapsed'), ms);
      run.wake = (reason) => {
        clearTimeout(timer);
        run.wake = null;
        resolve(reason);
      };
      if (run.aborted) run.wake('abort');
    });
  }

  async #hold(run, phase) {
    run.phase = phase;
    this.#changed(run.wsId);
    const decision = await this.#wait(run);
    if (!run.aborted) run.phase = 'running';
    this.#changed(run.wsId);
    return decision;
  }

  async #cooldown(run, tool, until, known) {
    Object.assign(run, { phase: 'cooldown', cooldown: { tool, until, known } });
    this.#changed(run.wsId);
    this.emit('notice', { kind: 'limited', workspaceId: run.wsId, stepId: run.stepId, title: `${TOOL_NAMES[tool]} is out of quota until ${new Date(until).toLocaleTimeString('sv').slice(0, 5)}` });
    await this.#wait(run, Math.max(0, until - Date.now()));
    if (!run.aborted) Object.assign(run, { phase: 'running', cooldown: null }); // together: the interface reads one because of the other
    this.#changed(run.wsId);
  }

  async #loop(run) {
    const { wsId } = run;
    if (run.phase === 'delay') {
      await this.#wait(run, run.delayUntil - Date.now());
      run.phase = 'running';
      run.delayUntil = null;
      this.#changed(wsId);
      if (run.pauseAfter && !run.aborted) {
        run.pauseAfter = false;
        await this.#hold(run, 'paused');
      }
    }
    let failures = 0;
    while (!run.aborted) {
      const ws = this.store.workspace(wsId);
      const step = ws.steps.find((s) => s.status === 'queued' && (s.enabled || s.id === run.forced));
      if (!step) break;
      let ok = await this.#runStep(run, step.id, run.resume && step.id === run.forced ? 'continue' : 'start');
      while (!ok && !run.aborted && this.store.workspace(wsId).stopOnError) {
        const decision = await this.#hold(run, 'blocked');
        if (!['retry', 'continue'].includes(decision)) break;
        ok = await this.#runStep(run, step.id, decision);
      }
      if (!ok) failures++;
      if (run.pauseAfter && !run.aborted) {
        run.pauseAfter = false;
        if (this.store.workspace(wsId).steps.some((s) => s.status === 'queued' && s.enabled)) await this.#hold(run, 'paused');
      }
    }
    if (!run.aborted) this.emit('notice', { kind: failures ? 'queue-failed' : 'queue-done', workspaceId: wsId, title: this.store.workspace(wsId).name });
    this.#finish(run);
  }

  #finish(run) {
    this.runs.delete(run.wsId);
    for (const step of this.store.workspace(run.wsId).steps) if (step.status === 'queued') step.status = lastOutcome(step);
    this.store.save();
    this.#changed(run.wsId);
  }

  #settle(run, stepId, result) {
    this.store.setResult(run.wsId, stepId, { endedAt: Date.now(), ...result });
  }

  /** The step whose work this one builds on: the closest finished one above it in the queue. */
  #previous(ws, step) {
    return ws.steps.slice(0, ws.steps.indexOf(step)).findLast((s) => s.status === 'done' && s.handoff);
  }

  /**
   * @param {'start' | 'retry' | 'continue'} how the last two keep the first attempt's rollback point, so rolling back
   *   removes what every attempt left behind
   */
  async #runStep(run, stepId, how) {
    const { wsId } = run;
    const ws = structuredClone(this.store.workspace(wsId)); // edits made while the step runs apply to the next one
    const step = ws.steps.find((s) => s.id === stepId);
    const anchor = how !== 'start' && step.preHeadSha ? { preHeadSha: step.preHeadSha, preBranch: step.preBranch, preSnapshot: step.preSnapshot } : null;
    const result = await this.execute(run, { ws, step, anchor, resume: how === 'continue', previous: this.#previous(ws, step), kind: 'step', save: (patch) => this.store.setResult(wsId, stepId, patch) });
    if (result.status !== 'aborted') this.emit('notice', { kind: result.status === 'done' ? 'step-done' : 'step-failed', workspaceId: wsId, stepId, title: step.title, error: result.error });
    return result.status === 'done';
  }

  /**
   * One step from its first prompt to its last commit: agent, check gate, auto-heal, usage limits. The queue and the
   * parallel lanes both come through here; `ws` says where to work and `save` stores what the interface shows.
   * @param {{ ws, step, kind: 'step' | 'lane', save: (patch: object) => void, anchor?: object | null, resume?: boolean, previous?: object, finish?: (result: object, section: (text: string) => void) => Promise<void> }} job
   *   `resume` goes on with the conversation and the log of the last run; `finish` runs before the result is stored and may change it
   */
  async execute(run, { ws, step, kind, save, anchor = null, resume: resuming = false, previous, finish }) {
    const startedAt = Date.now();
    const kept = resuming && step.logFile && fs.existsSync(step.logFile) ? step.logFile : null;
    const logFile = kept ?? path.join(this.logDir, `${stamp()}-${slug(step.title)}-${step.tool}${kind === 'lane' ? `-${step.id.slice(0, 4)}` : ''}.log`);
    const file = fs.createWriteStream(logFile, { flags: 'a' });
    file.on('error', (error) => console.error(`log write failed: ${error.message}`));
    const log = this.#openLog(step.id, startedAt, kept ? this.logs.get(step.id) ?? await replay(kept, step.tool, startedAt) : undefined);
    const section = (text) => {
      file.write(`${SECTION}${text}\n`);
      feeder(log, plainParser(log))(`${SECTION}${text}`);
    };
    const stage = (name) => {
      run.stage = name;
      this.#changed(run.wsId);
    };

    const { sessionId, sessionTool, takenOverBy } = step;
    save({ ...IDLE_RESULT, status: 'running', startedAt, logFile, ...(resuming && { sessionId, sessionTool, takenOverBy }) });
    run.stepId = step.id;

    let stats = resuming ? step.stats : null;
    let session = null; // the conversation that wrote the latest code
    let heals = 0;
    /** Saved at once and not with the result: a run that is cut off never gets to its result. */
    const keep = (tool, id) => {
      if (!id || (session?.tool === tool && session.id === id)) return;
      session = { tool, id };
      save({ sessionId: id, sessionTool: tool });
    };
    let worker = (resuming && takenOverBy) || step.tool; // the CLI doing the work now: failover changes it
    let share = null; // what the current CLI has done so far, for telemetry
    const summaries = [];
    const aborted = (exitCode) => ({ status: 'aborted', exitCode, error: ABORTED });

    const openShare = (tool) => (share = { tool, startedAt: Date.now(), waited: 0, stats: null, heals });
    const closeShare = (status) => {
      if (share) this.onMetric({ workspaceId: run.wsId, source: kind, title: step.title, tool: share.tool, startedAt: share.startedAt, durationMs: Date.now() - share.startedAt - share.waited, status, stats: share.stats, autoHealCount: heals - share.heals });
      share = null;
    };

    /** One CLI run. `failure` is the step result when it went wrong; `limit` says that quota was the reason. */
    const turn = async (tool, command, resumed = false) => {
      const parser = parserFor(tool, log);
      const feed = feeder(log, parser);
      const said = []; // stderr and other lines outside the JSON stream
      let limited = false;
      const hook = tool === 'claude' && !command.args.includes('--settings') ? this.hooks?.open({
        workspaceId: run.wsId, targetId: step.id, kind, title: step.title,
        note(line) { file.write(`${line}\n`); feed(line); },
        onLimit() { limited = true; },
      }) : null;
      let exitCode;
      try {
        exitCode = await exec(run, hook ? { ...command, args: [...command.args, '--settings', JSON.stringify({ hooks: hook.hooks })], env: hook.env } : command, (line) => {
          feed(line);
          keep(tool, parser.session());
          if (line[0] !== '{' && said.push(line.slice(0, 500)) > LIMIT_LINES) said.shift();
        }, file);
      } finally {
        hook?.close();
      }
      const outcome = parser.outcome();
      stats = addStats(stats, outcome?.stats, resumed);
      if (share) share.stats = addStats(share.stats, outcome?.stats, resumed);
      keep(tool, outcome?.sessionId);
      if (outcome?.summary) summaries.push(outcome.summary);
      if (run.aborted) return { failure: aborted(exitCode) };
      if (exitCode === 0 && !outcome?.error) return { failure: null };
      const error = outcome?.error || `${TOOL_NAMES[tool]} exited with code ${exitCode}`;
      const limit = tool === 'shell' ? null : detectLimit([outcome?.error ?? '', ...said].join('\n'), parser.limit() ?? (limited ? { resetAt: null } : null));
      return { failure: { status: 'failed', exitCode, error }, limit };
    };

    const changes = async () => git.changeSummary(ws.repoDir, anchor?.preHeadSha, await this.#moved(ws, anchor ?? {}));

    /**
     * An agent's turn, seen through usage limits: hands the work to the other CLI, or waits for the reset and carries on.
     * @param {(resumed: boolean) => string} prompt what to say to a resumed or to a fresh conversation
     * @param {() => string} [startOver] what to say to a fresh one when the conversation in `resume` turns out to be gone
     */
    const ask = async (tool, prompt, resume = null, startOver = null) => {
      const until = new Map(); // tool -> when its quota is back
      let text = prompt(Boolean(resume));
      let nudged = Boolean(resume && startOver);
      for (;;) {
        const { failure, limit } = await turn(tool, this.#agent(ws, tool, text, resume), Boolean(resume));
        if (nudged && failure && !limit && LOST.test(failure.error)) {
          [text, resume, nudged] = [startOver ? startOver() : takeoverBlock(ws, { from: tool, stat: await changes() }) + prompt(false), null, false];
          continue;
        }
        if (!limit || run.aborted) return failure;
        const fallback = Date.now() + ws.limitCooldownMinutes * 60_000;
        // A reset time that turned out to be wrong would restart the CLI over and over, so the second time wait at least the set minutes.
        until.set(tool, { at: until.has(tool) ? Math.max(limit.resetAt ?? 0, fallback) : limit.resetAt ?? fallback, known: Boolean(limit.resetAt) });
        const other = tool === 'claude' ? 'agy' : 'claude';
        if (ws.limitPolicy === 'failover' && !(until.get(other)?.at > Date.now()) && this.#installed(other)) {
          section(`Failover · ${TOOL_NAMES[other]} · ${TOOL_NAMES[tool]} is out of quota`);
          closeShare('limited');
          openShare(other);
          save({ takenOverBy: other === step.tool ? null : other });
          this.emit('notice', { kind: 'failover', workspaceId: run.wsId, stepId: step.id, title: `${TOOL_NAMES[other]} took over “${step.title}”` });
          text = takeoverBlock(ws, { from: tool, stat: await changes() }) + prompt(false);
          [worker, tool, resume, nudged] = [other, other, null, false];
          continue;
        }
        const [next, reset] = [...until].sort(([, x], [, y]) => x.at - y.at)[0];
        section(`${TOOL_NAMES[tool]} is out of quota. Waiting for ${TOOL_NAMES[next]} until ${new Date(reset.at).toLocaleString('sv')}${reset.known ? '' : ' (no reset time given)'}`);
        const waitedFrom = Date.now();
        await this.#cooldown(run, next, reset.at, reset.known);
        if (share) share.waited += Date.now() - waitedFrom;
        if (run.aborted) return aborted(null);
        if (next !== tool) {
          closeShare('limited');
          openShare(next);
          save({ takenOverBy: next === step.tool ? null : next });
        }
        resume = session?.tool === next ? session.id : null;
        section(`Resumed · ${TOOL_NAMES[next]}${resume ? ' · same session' : ''}`);
        text = resume ? CONTINUE : takeoverBlock(ws, { from: tool, stat: await changes() }) + prompt(false);
        [worker, tool, nudged] = [next, next, Boolean(resume)];
      }
    };

    const gate = async () => {
      stage('check');
      section(`Check gate · ${step.check.trim()}`);
      const tail = [];
      const show = feeder(log, plainParser(log));
      const exitCode = await exec(run, { ...shellInvocation(step.check), cwd: ws.repoDir }, (line) => {
        show(line);
        tail.push(stripAnsi(line).slice(0, 400));
        if (tail.length > FAILURE_LINES) tail.shift();
      }, file);
      return { exitCode, tail };
    };

    const checked = async () => {
      let { exitCode, tail } = await gate();
      const retries = step.healTool === 'same' && step.tool === 'shell' ? 0 : step.autoHealRetries; // a shell step cannot repair itself
      for (let attempt = 1; exitCode !== 0 && !run.aborted && attempt <= retries; attempt++) {
        const healer = step.healTool === 'same' ? worker : step.healTool;
        heals = attempt;
        save({ healAttempts: attempt });
        stage('heal');
        const resume = healer === 'claude' && session?.tool === 'claude' ? session.id : null;
        section(`Auto-heal ${attempt} of ${retries} · ${TOOL_NAMES[healer]}${resume ? ' · same session' : ''}`);
        const stat = resume ? '' : await changes();
        const failure = await ask(healer, (resumed) => healPrompt(ws, step, { exitCode, tail, stat, resumed }), resume);
        if (failure) return failure;
        ({ exitCode, tail } = await gate());
      }
      if (run.aborted) return aborted(exitCode);
      if (exitCode !== 0) return { status: 'failed', exitCode, error: `Check gate failed with code ${exitCode}: ${step.check.trim()}` };
      return null;
    };

    let result = null;
    try {
      anchor ??= await git.anchor(ws.repoDir, step.id);
      save(anchor);
      stage('agent');
      const tool = (resuming && sessionTool) || worker;
      openShare(tool);
      if (step.tool === 'shell') {
        section(`${TOOL_NAMES.shell} · ${ws.repoDir}`);
        ({ failure: result } = await turn('shell', { ...shellInvocation(step.prompt), cwd: ws.repoDir }));
      } else {
        const { text, added } = stepPrompt(ws, step, previous);
        if (resuming) {
          // `claude -c` may pick up an unrelated conversation, and when there is none it starts one without a word. So it comes
          // last, and it is told the whole task: a bare "continue" could end in a step that is "done" with nothing behind it.
          const from = sessionId ?? (kept && !takenOverBy ? await loggedSession(kept) : null) ?? (tool === 'claude' ? LATEST : null);
          const fresh = continueBlock(ws, { error: step.error, files: (await git.status(ws.repoDir)).files, tail: tailOf(log, CONTINUE_LINES) }) + text;
          section(`Resumed · ${TOOL_NAMES[tool]}${from === LATEST ? ' · latest session in the folder' : from ? ' · same session' : ' · new session'}`);
          result = await ask(tool, (resumed) => (resumed && from !== LATEST ? 'continue' : fresh), from, () => fresh);
        } else {
          section(`${TOOL_NAMES[step.tool]} · ${ws.launchDir}${added.length ? ` · added ${added.join(', ')}` : ''}`);
          result = await ask(step.tool, () => text);
        }
      }
      if (!result && step.check.trim()) result = await checked();
      if (!result && step.autoCommit) {
        stage('commit');
        const hash = await git.commitAll(ws.repoDir, step.commitMessage.trim() || step.title);
        section(hash ? `Committed ${hash.slice(0, 8)}` : 'Nothing to commit');
      }
      result ??= { status: 'done', exitCode: 0, error: null };
    } catch (error) {
      result = run.aborted ? aborted(null) : { status: 'failed', error: error.message };
    }
    await finish?.(result, section);
    if (result.error) section(result.error);
    closeShare(result.status);
    // HEAD moved: either the checkpoint above or commits the agent made itself. Both are this step's diff.
    result.postHeadSha = await this.#moved(ws, anchor ?? {});
    if (result.status === 'done') {
      const [summary = '', ...later] = summaries;
      const healed = heals && later.length ? `\nAuto-heal then fixed the check gate: ${later.at(-1).slice(0, 400)}` : '';
      const text = heals ? summary : summaries.at(-1) ?? ''; // without a heal, a later summary is the same task finished after a limit
      result.handoff = { stat: await git.changeSummary(ws.repoDir, anchor.preHeadSha, result.postHeadSha), summary: text.slice(0, 1500) + healed };
    }
    await new Promise((resolve) => (file.destroyed ? resolve() : file.end(resolve)));
    stopOpen(log);
    run.stage = null;
    save({ endedAt: Date.now(), ...result, stats });
    this.#flush();
    return result;
  }

  /** The current HEAD when it is no longer where the step started, else null. */
  async #moved(ws, { preHeadSha }) {
    const now = await git.head(ws.repoDir);
    return now && now !== preHeadSha ? now : null;
  }

  #agent(ws, tool, stdin, resume = null) {
    const { file, prefix } = this.resolve(tool);
    return { file, args: [...prefix, ...splitArgs(tool === 'claude' ? ws.claudeArgs : ws.agyArgs), ...(resume === LATEST ? ['-c'] : resume ? [tool === 'claude' ? '--resume' : '--conversation', resume] : [])], cwd: ws.launchDir, stdin };
  }

  #installed(tool) {
    try {
      return Boolean(this.resolve(tool));
    } catch {
      return false;
    }
  }

  #openLog(stepId, epoch, log = new StepLog(epoch)) {
    log.onDirty = () => {
      this.dirty.add(stepId);
      this.flushTimer ??= setTimeout(() => this.#flush(), FLUSH_MS);
    };
    this.#remember(stepId, log);
    return log;
  }

  /** A Studio session keeps one log over many turns, so continue it. A log read back from disk is a new epoch: its numbering starts over. */
  async sessionLog(id, file, tool) {
    const replayed = !this.logs.has(id) && file && fs.existsSync(file) ? await replay(file, tool, Date.now()) : undefined;
    return this.logs.get(id) ?? this.#openLog(id, Date.now(), replayed);
  }

  snapshot(id) {
    this.#flush();
    return this.logs.get(id)?.snapshot() ?? { epoch: null, seq: 0, events: [], raw: [] };
  }

  #remember(stepId, log) {
    this.logs.delete(stepId);
    this.logs.set(stepId, log);
    const running = new Set([...[...this.runs.values()].map((r) => r.stepId), ...this.guests().map((g) => g.id)]);
    for (const id of this.logs.keys()) {
      if (this.logs.size <= LOGS_IN_MEMORY) break;
      if (id !== stepId && !running.has(id)) this.logs.delete(id);
    }
  }

  #flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const stepId of this.dirty) {
      const batch = this.logs.get(stepId)?.drain();
      if (batch) this.emit('log', { stepId, ...batch });
    }
    this.dirty.clear();
  }

  log(wsId, stepId) {
    return this.logOf(this.store.step(wsId, stepId));
  }

  /** The log of a queue step or a lane, read back from disk after a restart. */
  async logOf({ id, logFile, tool, startedAt }) {
    if (!this.logs.has(id) && logFile && fs.existsSync(logFile)) {
      const log = await replay(logFile, tool, startedAt);
      if (!this.logs.has(id)) this.#remember(id, log);
    }
    return this.snapshot(id);
  }

  #changed(wsId) {
    this.emit('changed', { workspaceId: wsId });
  }
}

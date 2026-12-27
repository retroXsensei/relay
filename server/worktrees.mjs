import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ApiError, IDLE_RESULT, STEP_FIELDS, invalid, newStep, pick } from './store.mjs';
import { TOOL_NAMES } from './log.mjs';
import { git, must } from './git.mjs';
import * as repo from './git.mjs';
import { slug } from './runner.mjs';

const FOLDER = '.relay-worktrees';
const MAX_LANES = 6;
const MAX_FILES = 500;
const MAX_BYTES = 50 * 1024 * 1024;
const same = (a, b) => path.relative(a, b) === '';
const lines = (text) => text.split('\0').filter(Boolean);
const refuse = (code, message, details) => new ApiError(409, code, message, details);

/* ── git worktrees ─────────────────────────────────────────────────── */

/** @returns {Promise<{ path: string, branch: string | null }[]>} */
async function registered(dir) {
  const out = await must(dir, ['worktree', 'list', '--porcelain']);
  return out.split(/\n\n/).map((block) => ({ path: path.resolve(block.match(/^worktree (.*)$/m)?.[1] ?? '.'), branch: block.match(/^branch refs\/heads\/(.*)$/m)?.[1] ?? null }));
}

/**
 * Local files a lane needs but git does not have: what `.worktreeinclude` lists, `.env` and `server/.env`. Only files
 * that git ignores *in the new checkout* are copied, so none of them can end up in a commit.
 * @returns {{ copied: string[], notCopied: string[] }} paths relative to the top of the checkout
 */
export async function copyLocalFiles(top, repoDir, target) {
  const prefix = path.relative(top, repoDir).replaceAll('\\', '/');
  const wanted = new Set(['.env', 'server/.env'].map((name) => (prefix ? `${prefix}/${name}` : name)));
  const include = path.join(top, '.worktreeinclude');
  if (fs.existsSync(include)) {
    const { stdout } = await git(top, ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${include}`]);
    for (const file of lines(stdout)) if (!file.endsWith('/') && !file.split('/').includes(FOLDER)) wanted.add(file);
  }
  const files = [...wanted].filter((file) => fs.lstatSync(path.join(top, file), { throwIfNoEntry: false })?.isFile());
  if (!files.length) return { copied: [], notCopied: [] };
  if (files.length > MAX_FILES || files.reduce((n, file) => n + fs.statSync(path.join(top, file)).size, 0) > MAX_BYTES) throw new ApiError(422, 'INCLUDE_TOO_LARGE', `.worktreeinclude matches ${files.length} files. The limit is ${MAX_FILES} files or 50 MB; list only what a checkout needs, not node_modules.`);
  const ignored = new Set(lines((await git(target, ['check-ignore', '-z', '--stdin'], { input: `${files.join('\0')}\0` })).stdout));
  const copied = [];
  for (const file of files.filter((f) => ignored.has(f))) {
    const to = path.join(target, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const real = path.relative(target, fs.realpathSync.native(path.dirname(to)));
    if (real.startsWith('..') || path.isAbsolute(real)) continue; // a committed symlink leads out of the checkout
    fs.copyFileSync(path.join(top, file), to);
    copied.push(file);
  }
  return { copied, notCopied: files.filter((f) => !copied.includes(f)) };
}

/** `dir` has to be one of Relay's own folders and, while git knows it, still be on the branch Relay gave it. */
async function assertOurs(repoDir, { dir, branch }) {
  const root = path.join(repoDir, FOLDER);
  const inside = path.relative(root, dir);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || inside.includes(path.sep) || !branch.startsWith('relay/')) throw refuse('NOT_A_LANE', `${dir} is not a Relay worktree, so it is left alone`);
  const entry = (await registered(repoDir)).find((w) => same(w.path, dir));
  if (entry && entry.branch !== branch) throw refuse('NOT_A_LANE', `${dir} is now on ${entry.branch ?? 'no branch'} instead of ${branch}, so Relay leaves it alone`);
  const left = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name !== '.git') : [];
  if (!entry && left.length) throw refuse('NOT_A_LANE', `Git no longer knows ${dir}. Move what you need out of it and delete it by hand.`);
  return Boolean(entry);
}

/** Removes the checkout and its branch. */
async function removeWorktree(repoDir, lane) {
  const known = await assertOurs(repoDir, lane);
  const retry = { recursive: true, force: true, maxRetries: 8, retryDelay: 150 };
  // Node unlinks junctions instead of following them, so a node_modules that an agent linked in survives. Git is left with an empty folder.
  if (fs.existsSync(lane.dir)) {
    for (const name of fs.readdirSync(lane.dir)) {
      if (name === '.git') continue;
      try {
        await fs.promises.rm(path.join(lane.dir, name), retry);
      } catch (error) {
        throw refuse('WORKTREE_IN_USE', `Could not delete ${path.join(lane.dir, name)} (${error.code}). A program still has it open; close it and try again.`);
      }
    }
  }
  if (known) await git(repoDir, ['worktree', 'remove', '--force', lane.dir]);
  await fs.promises.rm(lane.dir, retry).catch(() => {}); // an empty folder that something still has as its current directory
  await git(repoDir, ['worktree', 'prune']);
  if ((await git(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${lane.branch}`])).code === 0) await must(repoDir, ['branch', '-D', lane.branch]);
}

/** Keeps a lane's work, uncommitted files included, under a ref before its branch goes. */
async function backUp(repoDir, lane, baseSha) {
  const ref = `refs/relay/lanes/${path.basename(lane.dir)}`;
  if (!(await registered(repoDir)).some((w) => same(w.path, lane.dir)) || !fs.existsSync(path.join(lane.dir, '.git'))) return null;
  if ((await repo.status(lane.dir)).dirty) await repo.snapshot(lane.dir, ref, `Relay: ${lane.title}`, lane.copied);
  else if ((await repo.head(lane.dir)) !== baseSha) await must(repoDir, ['update-ref', ref, `refs/heads/${lane.branch}`]);
  else return null;
  return ref;
}

/** Files, added and removed lines between `base` and the checkout as it is now. */
async function changeStats(dir, base) {
  const { stdout } = await git(dir, ['diff', '--numstat', '--no-renames', '-z', base]);
  const files = lines(stdout).map((line) => line.split('\t')).map(([added, removed, name]) => ({ path: name, added: Number(added) || 0, removed: Number(removed) || 0, binary: added === '-' }));
  for (const f of (await repo.status(dir)).files) if (f.state === '??') files.push({ path: f.path, added: 0, removed: 0, untracked: true });
  return files;
}

/** Paths that would conflict, found without touching the working tree. */
async function conflicts(repoDir, branch) {
  const { code, stdout } = await git(repoDir, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', branch]);
  return code === 1 ? [...new Set(lines(stdout).slice(1))] : [];
}

/* ── lanes ─────────────────────────────────────────────────────────── */

/**
 * A group is one set of lanes that started from the same commit. Each lane is a step that runs in a worktree of its
 * own, so lanes run at the same time as each other and as the queue. Only merging needs the repo folder itself.
 */
export class Lanes {
  /** @param {{ store, runner, sessions, changed: () => void }} deps */
  constructor({ store, runner, sessions, changed }) {
    Object.assign(this, { store, runner, sessions, changed, runs: new Map(), locked: new Set() });
  }

  get groups() {
    return this.store.data.groups;
  }

  find(laneId) {
    for (const group of this.groups) {
      const lane = group.lanes.find((l) => l.id === laneId);
      if (lane) return { group, lane, ws: this.store.workspace(group.workspaceId) };
    }
    throw new ApiError(404, 'LANE_NOT_FOUND', 'That lane no longer exists');
  }

  #save() {
    this.store.save();
    this.changed();
  }

  view() {
    return this.groups.map((group) => ({ ...group, lanes: group.lanes.map((lane) => ({ ...lane, run: this.runs.has(lane.id) ? this.#runView(this.runs.get(lane.id)) : null })) }));
  }

  #runView({ phase, stage, cooldown = null }) {
    return { phase, stage: phase === 'cooldown' ? 'quota' : stage, cooldown };
  }

  /** Running lanes, for the log memory. Their folders never clash with the queue's. */
  busy() {
    return [...this.runs.keys()].map((id) => ({ id, repoDir: this.find(id).lane.dir }));
  }

  assertNone(workspaceId) {
    if (this.groups.some((g) => g.workspaceId === workspaceId)) throw refuse('LANES_OPEN', 'Merge or discard the parallel lanes of this space first');
  }

  /** One lane at a time may change a repo's worktrees; git locks would fail the second caller halfway. */
  async #alone(ws, work) {
    if (this.locked.has(ws.id)) throw refuse('LANES_BUSY', 'Relay is still changing the worktrees of this space. Try again in a moment.');
    this.locked.add(ws.id);
    try {
      return await work();
    } finally {
      this.locked.delete(ws.id);
    }
  }

  /**
   * @param {{ stepIds?: string[], sessionIds?: string[], race?: { stepId?: string } & object, check?: string, skipCleanCheck?: boolean }} input
   *   exactly one of `stepIds`, `sessionIds` and `race`. `check` is the gate for lanes that have none of their own.
   */
  #specs(ws, { stepIds, sessionIds, race, check = '' }) {
    if ([stepIds, sessionIds, race].filter((v) => v !== undefined).length !== 1) throw invalid('lanes', 'Send exactly one of stepIds, sessionIds and race');
    const gate = pick({ check }, { check: STEP_FIELDS.check });
    if (race !== undefined) {
      if (!race || typeof race !== 'object' || Array.isArray(race)) throw invalid('race', 'race must be an object');
      const source = race.stepId ? this.#stepSource(ws, race.stepId) : null;
      const base = source ? pick(source, STEP_FIELDS) : { title: '', ...pick(race, STEP_FIELDS) };
      if (base.prompt && !base.title) base.title = base.prompt.trim().split('\n')[0].slice(0, 80);
      return { title: base.title, sources: source ? [source] : [], specs: ['claude', 'agy'].map((tool) => ({ ...base, ...(!base.check && gate), tool, healTool: 'same' })) };
    }
    const ids = stepIds ?? sessionIds;
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > MAX_LANES || new Set(ids).size !== ids.length) throw invalid(stepIds ? 'stepIds' : 'sessionIds', `Choose 2 to ${MAX_LANES} different ${stepIds ? 'steps' : 'sessions'}`);
    if (stepIds) {
      const sources = ids.map((id) => this.#stepSource(ws, id));
      return { title: `${ids.length} steps in parallel`, sources, specs: sources.map((s) => ({ ...pick(s, STEP_FIELDS), ...(!s.check && gate) })) };
    }
    const specs = ids.map((id) => {
      const s = this.sessions.get(id);
      if (s.workspaceId !== ws.id) throw invalid('sessionIds', 'Only sessions of this space can run in its worktrees');
      if (this.sessions.isWorking(s)) throw refuse('SESSION_BUSY', `Stop ${s.alias} first`);
      if (!s.prompt.trim()) throw invalid('sessionIds', `${s.alias} has no prompt to run`);
      return { title: s.title || s.alias, tool: s.tool, prompt: s.prompt, skills: s.skills, ...gate };
    });
    return { title: `${ids.length} sessions in parallel`, sources: [], specs };
  }

  #stepSource(ws, id) {
    const step = this.store.step(ws.id, id);
    if (step.tool === 'shell') throw invalid('stepId', 'Shell steps cannot run in parallel lanes');
    this.runner.assertRemovable(ws.id, id);
    return step;
  }

  async create(workspaceId, input) {
    const ws = this.store.workspace(workspaceId);
    const { title, sources, specs } = this.#specs(ws, input);
    const steps = specs.map((spec) => newStep({ ...spec, enabled: true, autoCommit: false })); // validates before anything is created
    const baseSha = await repo.head(ws.repoDir);
    if (!baseSha) throw new ApiError(422, 'NO_COMMIT', 'Parallel lanes need a git repo with at least one commit');
    const status = await repo.status(ws.repoDir);
    if (status.branch === 'detached') throw refuse('DETACHED_HEAD', 'Check out a branch first, so there is something to merge into');
    if (status.dirty && input.skipCleanCheck !== true) throw refuse('GIT_DIRTY', `${status.dirty} uncommitted ${status.dirty === 1 ? 'change' : 'changes'} in ${path.basename(ws.repoDir)} would not be in the lanes`, { files: status.files.slice(0, 20) });

    const group = await this.#alone(ws, async () => {
      const top = path.resolve(await must(ws.repoDir, ['rev-parse', '--show-toplevel']));
      const prefix = await must(ws.repoDir, ['rev-parse', '--show-prefix']);
      await repo.excludeLocally(ws.repoDir, `${FOLDER}/`);
      const lanes = [];
      try {
        for (const step of steps) {
          const name = `${slug(step.title).slice(0, 28).replace(/-$/, '')}-${step.tool}-${step.id.slice(0, 4)}`;
          const lane = { ...step, branch: `relay/${name}`, dir: path.join(ws.repoDir, FOLDER, name), prefix, copied: [], notCopied: [], changes: null };
          await must(ws.repoDir, ['worktree', 'add', '-q', '-b', lane.branch, lane.dir, baseSha]);
          lanes.push(lane);
          Object.assign(lane, await copyLocalFiles(top, ws.repoDir, lane.dir));
        }
      } catch (error) {
        for (const lane of lanes) await removeWorktree(ws.repoDir, lane).catch((e) => console.error(`worktree clean-up failed: ${e.message}`));
        throw error;
      }
      return { id: randomUUID(), workspaceId, title: title.slice(0, 200), baseSha, baseBranch: status.branch, createdAt: Date.now(), lanes };
    });
    this.groups.push(group);
    for (const step of sources) { // kept in the queue, but it must not run twice
      this.store.updateStep(ws.id, step.id, { enabled: false });
      this.runner.joinRun(ws.id, step.id);
    }
    for (const lane of group.lanes) this.#start(group, lane, ws);
    this.#save();
    return this.view().find((g) => g.id === group.id);
  }

  /** The space as the lane sees it. Launched from the repo folder itself, the agent starts in the checkout instead. */
  #space(ws, lane) {
    const repoDir = path.join(lane.dir, lane.prefix);
    return { ...structuredClone(ws), repoDir, launchDir: same(ws.launchDir, ws.repoDir) ? repoDir : ws.launchDir, injectPreamble: true, worktreeOf: ws.repoDir };
  }

  /** Commits everything the agent left, on the lane's own branch. The copied local files stay out whatever `.gitignore` says now. */
  #commit(lane) {
    return repo.commitAll(lane.dir, lane.commitMessage.trim() || `${lane.title} (${TOOL_NAMES[lane.takenOverBy ?? lane.tool]})`, lane.copied);
  }

  #start(group, lane, ws) {
    const run = { wsId: ws.id, phase: 'running', stage: null, stepId: lane.id, child: null, aborted: false, wake: null, finished: null };
    this.runs.set(lane.id, run);
    const save = (patch) => {
      Object.assign(lane, patch);
      this.#save();
    };
    const finish = async (result, section) => {
      try {
        if (result.status !== 'aborted') {
          const hash = await this.#commit(lane);
          if (hash) section(`Committed ${hash.slice(0, 8)} on ${lane.branch}`);
        }
      } catch (error) {
        if (result.status === 'done') Object.assign(result, { status: 'failed', error: `The work could not be committed: ${error.message}` });
      }
      const files = await changeStats(lane.dir, group.baseSha);
      lane.changes = { files: files.length, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
    };
    const anchor = { preHeadSha: group.baseSha, preBranch: lane.branch, preSnapshot: null };
    run.finished = this.runner.execute(run, { ws: this.#space(ws, lane), step: structuredClone(lane), kind: 'lane', anchor, save, finish })
      .catch((error) => {
        console.error('lane failed', error);
        save({ status: 'failed', endedAt: Date.now(), error: error.message });
      })
      .then(() => {
        this.runs.delete(lane.id);
        this.changed();
        if (lane.status === 'aborted' || group.lanes.some((l) => this.runs.has(l.id))) return;
        const failed = group.lanes.some((l) => l.status !== 'done');
        this.runner.emit('notice', { kind: failed ? 'lanes-failed' : 'lanes-done', workspaceId: ws.id, title: group.title });
      });
  }

  #assertStopped(lane) {
    if (this.runs.has(lane.id)) throw refuse('LANE_RUNNING', 'This lane is still running. Stop it first.');
  }

  /** Runs the prompt again on top of what the lane already has. */
  retry(laneId) {
    const { group, lane, ws } = this.find(laneId);
    this.#assertStopped(lane);
    if (this.locked.has(ws.id)) throw refuse('LANES_BUSY', 'Relay is still changing the worktrees of this space. Try again in a moment.');
    Object.assign(lane, IDLE_RESULT);
    this.#start(group, lane, ws);
    this.#save();
    return lane;
  }

  /** `resume` ends a wait for quota early. */
  resume(laneId) {
    const run = this.runs.get(this.find(laneId).lane.id);
    if (run?.phase !== 'cooldown') throw refuse('WRONG_PHASE', 'This lane is not waiting for quota');
    run.wake?.('resume');
    return { ok: true };
  }

  async abort(laneId) {
    const { lane } = this.find(laneId);
    const run = this.runs.get(lane.id);
    if (!run) throw refuse('NO_RUN', 'This lane is not running');
    await this.runner.cancel(run);
    return lane;
  }

  async #drop(group, lane, ws, merged = false) {
    const kept = merged ? null : await backUp(ws.repoDir, lane, group.baseSha);
    await removeWorktree(ws.repoDir, lane);
    group.lanes.splice(group.lanes.indexOf(lane), 1);
    if (!group.lanes.length) this.groups.splice(this.groups.indexOf(group), 1);
    this.#save();
    return kept;
  }

  async discard(laneId) {
    const { group, lane, ws } = this.find(laneId);
    this.#assertStopped(lane);
    return this.#alone(ws, async () => ({ ok: true, backupRef: await this.#drop(group, lane, ws) }));
  }

  /** What you need to pick a winner. Read from git each time, because you may have edited a worktree yourself. */
  async compare(groupId) {
    const group = this.groups.find((g) => g.id === groupId);
    if (!group) throw new ApiError(404, 'GROUP_NOT_FOUND', 'These lanes no longer exist');
    const ws = this.store.workspace(group.workspaceId);
    const status = await repo.status(ws.repoDir);
    const lanes = await Promise.all(group.lanes.map(async (lane) => {
      if (!fs.existsSync(path.join(lane.dir, '.git'))) return { id: lane.id, missing: true, files: [], added: 0, removed: 0, commits: 0, conflicts: [] };
      const files = await changeStats(lane.dir, group.baseSha);
      return {
        id: lane.id, missing: false, files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0),
        commits: Number(await must(lane.dir, ['rev-list', '--count', `${group.baseSha}..HEAD`])), conflicts: await conflicts(ws.repoDir, lane.branch),
      };
    }));
    return { id: group.id, branch: status.branch, dirty: status.files.filter((f) => f.state !== '??').length, moved: Number(await must(ws.repoDir, ['rev-list', '--count', `${group.baseSha}..HEAD`]).catch(() => 0)), lanes };
  }

  async diff(laneId) {
    const { group, lane } = this.find(laneId);
    return repo.diff(lane.dir, { base: group.baseSha });
  }

  async log(laneId) {
    return this.runner.logOf(this.find(laneId).lane);
  }

  /** Merges one lane into the branch that is checked out now, then removes every worktree of the group. */
  async merge(laneId, { force = false } = {}) {
    const { group, lane, ws } = this.find(laneId);
    this.#assertStopped(lane);
    if (lane.status !== 'done' && force !== true) throw refuse('LANE_NOT_PASSED', 'This lane did not finish cleanly. Send force to merge it anyway.');
    return this.#alone(ws, () => this.runner.exclusive(ws, 'merging', async () => {
      await assertOurs(ws.repoDir, lane);
      const status = await repo.status(ws.repoDir);
      if (status.branch === 'detached') throw refuse('DETACHED_HEAD', 'Check out the branch to merge into first');
      const top = await must(ws.repoDir, ['rev-parse', '--show-toplevel']);
      const changed = (await repo.status(top)).files.filter((f) => f.state !== '??');
      if (changed.length) throw refuse('GIT_DIRTY', `Commit or stash ${changed.length === 1 ? 'the uncommitted change' : `the ${changed.length} uncommitted changes`} on ${status.branch} before merging`, { files: changed.slice(0, 20) });
      await this.#commit(lane);
      // Every commit counts, not only the end result: a secret that was added and removed again would stay in the history.
      const touched = new Set(lines(await must(ws.repoDir, ['log', '-m', '--name-only', '--format=', '-z', `${group.baseSha}..${lane.branch}`])).map((f) => f.trim().toLowerCase()));
      const secret = lane.copied.find((file) => touched.has(file.toLowerCase()));
      if (secret) throw refuse('SECRET_COMMITTED', `The agent committed ${secret}, which holds local settings. Relay will not merge this branch.`);
      if (!touched.size) throw refuse('NOTHING_TO_MERGE', 'This lane did not change anything');
      const clash = await conflicts(ws.repoDir, lane.branch);
      if (clash.length) throw refuse('MERGE_CONFLICT', `Merging would conflict in ${clash.slice(0, 5).join(', ')}${clash.length > 5 ? ` and ${clash.length - 5} more` : ''}. Merge ${lane.branch} by hand, or let an agent do it.`, { files: clash });
      const merged = await git(ws.repoDir, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${lane.branch}: ${lane.title}`, lane.branch]);
      if (merged.code !== 0) {
        await git(ws.repoDir, ['merge', '--abort']);
        throw new ApiError(422, 'MERGE_FAILED', `git merge: ${(merged.stderr.trim() || merged.stdout.trim()).slice(0, 800)}`);
      }
      const mergeSha = await repo.head(ws.repoDir);
      const warnings = [];
      const backups = [];
      for (const other of [...group.lanes]) {
        try {
          const run = this.runs.get(other.id);
          if (run) await this.runner.cancel(run);
          const ref = await this.#drop(group, other, ws, other === lane);
          if (ref) backups.push(ref);
        } catch (error) {
          warnings.push(error.message); // the merge stands; the lane stays listed so that you can discard it again
        }
      }
      return { ok: true, mergeSha, branch: status.branch, backups, warnings };
    }));
  }

  async shutdown() {
    await Promise.all([...this.runs.values()].map((run) => this.runner.cancel(run)));
  }
}

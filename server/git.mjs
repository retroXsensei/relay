import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { ApiError } from './store.mjs';

const MAX_DIFF = 2 * 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const DIFF = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M'];

/** `--no-optional-locks` keeps read-only polling from fighting an agent for index.lock. */
export function git(cwd, args, { maxBuffer = 16 * 1024 * 1024, env, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile('git', ['--no-optional-locks', '-c', 'core.quotepath=off', ...args], { cwd, windowsHide: true, maxBuffer, timeout: 120_000, env: env ? { ...process.env, ...env } : process.env }, (error, stdout, stderr) => {
      const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      resolve({ code: error && !truncated ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr: stderr || error?.message || '', truncated });
    });
    child.stdin?.on('error', () => {}).end(input ?? '');
  });
}

export async function head(dir) {
  const { code, stdout } = await git(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
  return code === 0 ? stdout.trim() : null;
}

export async function must(dir, args, options) {
  const result = await git(dir, args, options);
  if (result.code !== 0) throw new ApiError(422, 'GIT_FAILED', `git ${args[0]}: ${(result.stderr.trim() || result.stdout.trim()).slice(0, 800)}`);
  return result.stdout.trim();
}

export async function status(dir) {
  const { code, stdout } = await git(dir, ['status', '--porcelain=v1', '--branch', '-z', '--', '.']);
  if (code !== 0) return { isRepo: false, branch: null, dirty: 0, files: [] };
  const [header, ...entries] = stdout.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const state = entries[i].slice(0, 2);
    files.push({ state: state.trim(), path: entries[i].slice(3) });
    if (/[RC]/.test(state)) i++; // the next entry is the old name
  }
  const branch = header.slice(3).replace(/^No commits yet on /, '').replace(/\.\.\..*$/, '').replace(/^HEAD \(no branch\)$/, 'detached');
  const ahead = Number(header.match(/ahead (\d+)/)?.[1] ?? 0);
  return { isRepo: true, branch, ahead, dirty: files.length, files: files.slice(0, 500) };
}

async function untracked(dir) {
  const { stdout } = await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
  let out = '';
  for (const name of stdout.split('\0').filter(Boolean).slice(0, 100)) {
    const file = path.join(dir, name);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) continue;
    out += `diff --git a/${name} b/${name}\nnew file mode 100644\n`;
    const body = info.size <= 256 * 1024 ? fs.readFileSync(file) : null;
    if (!body || body.includes(0)) out += `Binary files /dev/null and b/${name} differ\n`;
    else if (body.length) {
      const lines = body.toString('utf8').replace(/\n$/, '').split('\n');
      out += `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    }
    if (out.length > MAX_DIFF) break;
  }
  return out;
}

/** Working tree against `base`, or HEAD without one (untracked files included), or `base..commit` when a step recorded one. */
export async function diff(dir, { base, commit } = {}) {
  const current = await head(dir);
  const range = commit ? [base ?? EMPTY_TREE, commit] : [base ?? current ?? EMPTY_TREE];
  const tracked = await git(dir, [...DIFF, ...range, '--', '.'], { maxBuffer: MAX_DIFF });
  if (tracked.code !== 0) throw new ApiError(422, 'GIT_DIFF_FAILED', tracked.stderr.trim().slice(0, 500) || 'git diff failed');
  const text = tracked.stdout + (commit ? '' : await untracked(dir));
  return { base: range[0], commit: commit ?? null, diff: text.slice(0, MAX_DIFF), truncated: tracked.truncated || text.length > MAX_DIFF };
}

/** Takes `files` back out of the index. An exclude pathspec would not do: `git add` fails when one names an ignored file. */
const unstage = (files) => ['rm', '--cached', '-q', '-f', '--ignore-unmatch', '--', ...files.map((file) => `:(top,literal)${file}`)];

/** Stages and commits everything under `dir` but `exclude`. Returns the new hash, or null when there was nothing to commit. */
export async function commitAll(dir, message, exclude = []) {
  const run = async (...args) => {
    const result = await git(dir, args);
    if (result.code !== 0) throw new ApiError(422, 'GIT_COMMIT_FAILED', (result.stderr.trim() || result.stdout.trim()).slice(0, 1000));
    return result;
  };
  await run('add', '-A', '--', '.');
  if (exclude.length) await run(...unstage(exclude));
  const staged = await git(dir, ['diff', '--cached', '--quiet', '--', '.']);
  if (staged.code === 0) return null;
  // With a path, commit would read the files again; with exclusions it has to take the index as it is.
  await run('commit', '-m', message, ...(exclude.length ? [] : ['--', '.']));
  return head(dir);
}

/** What changed since `base`, short enough to hand to the next agent. Uncommitted work counts when HEAD did not move. */
export async function changeSummary(dir, base, commit) {
  if (!base) return '';
  const { stdout } = await git(dir, ['diff', '--stat=100', '--no-color', '--no-ext-diff', '-M', base, ...(commit ? [commit] : []), '--', '.']);
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!commit) for (const f of (await status(dir)).files) if (f.state === '??') lines.push(`${f.path} (new, not committed)`);
  const shown = lines.length > 30 ? [...lines.slice(0, 28), `… ${lines.length - 29} more`, lines.at(-1)] : lines;
  return shown.join('\n');
}

/**
 * Saves HEAD plus every uncommitted, non-ignored file as a commit under `ref`, using a temporary index so that the
 * working tree, the real index and the branch are not touched.
 */
export async function snapshot(dir, ref, message, exclude = []) {
  const index = path.join(os.tmpdir(), `relay-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    const real = path.resolve(dir, await must(dir, ['rev-parse', '--git-path', 'index']));
    if (fs.existsSync(real)) fs.copyFileSync(real, index);
    await must(dir, ['add', '-A', '--', '.'], { env });
    if (exclude.length) await must(dir, unstage(exclude), { env });
    const tree = await must(dir, ['write-tree'], { env });
    const commit = await must(dir, ['-c', 'user.name=Relay', '-c', 'user.email=relay@localhost', 'commit-tree', tree, '-p', 'HEAD', '-m', message]);
    await must(dir, ['update-ref', ref, commit]);
    return commit;
  } finally {
    fs.rmSync(index, { force: true });
  }
}

const branchOf = (dir) => must(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);

/** Where a step starts from. Uncommitted work is saved too, so rolling the step back does not lose it. */
export async function anchor(dir, stepId) {
  const preHeadSha = await head(dir);
  if (!preHeadSha) return { preHeadSha: null, preBranch: null, preSnapshot: null };
  const { dirty } = await status(dir);
  return { preHeadSha, preBranch: await branchOf(dir), preSnapshot: dirty ? await snapshot(dir, `refs/relay/pre/${stepId}`, 'Relay: uncommitted work before a step') : null };
}

/** What a rollback to `anchor` would throw away. Refuses when resetting could hit work that has nothing to do with the step. */
export async function rollbackPlan(dir, { preHeadSha, preBranch, preSnapshot }) {
  const refuse = (code, message) => new ApiError(409, code, message);
  const top = await must(dir, ['rev-parse', '--show-toplevel']);
  const real = (p) => fs.realpathSync.native(path.resolve(p)).toLowerCase();
  if (real(top) !== real(dir)) throw refuse('ROLLBACK_NOT_REPO_ROOT', `Rollback resets a whole repository, and this space's repo folder is only part of ${top}`);
  const branch = await branchOf(dir);
  if (preBranch && branch !== preBranch) throw refuse('ROLLBACK_BRANCH', `This step ran on ${preBranch}, but ${branch} is checked out now`);
  const ancestor = await git(dir, ['merge-base', '--is-ancestor', preHeadSha, 'HEAD']);
  if (ancestor.code !== 0) throw refuse('ROLLBACK_DIVERGED', 'The branch no longer contains the commit this step started from');
  const log = await must(dir, ['log', '--format=%H%x1f%s', `${preHeadSha}..HEAD`]);
  const commits = log ? log.split('\n').map((l) => l.split('\x1f')).map(([sha, subject]) => ({ sha, subject })) : [];
  const { dirty } = await status(dir);
  return { preHeadSha, headSha: await head(dir), branch, commits, dirty, restoresUncommitted: Boolean(preSnapshot) };
}

/** Puts branch, index and files back to the anchor. Everything it removes is saved first under the returned ref. */
export async function rollback(dir, anchored, expectedHead) {
  const plan = await rollbackPlan(dir, anchored);
  if (plan.headSha !== expectedHead) throw new ApiError(409, 'ROLLBACK_STALE', 'The repo has new commits since you opened this. Check the list again.');
  const backupRef = `refs/relay/backup/${Date.now()}`;
  await snapshot(dir, backupRef, 'Relay: state before a rollback');
  try {
    await must(dir, ['reset', '--hard', '-q', anchored.preHeadSha]);
    await must(dir, ['clean', '-fdq']);
    if (anchored.preSnapshot) {
      await must(dir, ['read-tree', '--reset', '-u', anchored.preSnapshot]);
      await must(dir, ['reset', '-q', anchored.preHeadSha]);
    }
  } catch (error) {
    throw new ApiError(422, 'ROLLBACK_FAILED', `${error.message} — everything is saved in ${backupRef}`);
  }
  return { ...plan, backupRef };
}

/** Ignores `pattern` in this clone only. Nothing in the repo itself changes. */
export async function excludeLocally(dir, pattern) {
  const file = path.resolve(dir, await must(dir, ['rev-parse', '--git-path', 'info/exclude']));
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current.split(/\r?\n/).includes(pattern)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

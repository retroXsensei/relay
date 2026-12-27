import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { daemon, until } from './helpers.mjs';

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');

async function lanes(t, options) {
  const h = await daemon(t, options);
  h.create = (input) => h.call('POST', `/workspaces/${h.ws.id}/lanes`, input);
  h.group = () => h.app.lanes.groups[0];
  h.settled = () => until(() => !h.app.lanes.runs.size, 'the lanes to finish');
  h.worktrees = () => h.git('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length - 1;
  h.branches = () => h.git('branch', '--list', 'relay/*', '--format=%(refname:short)').split('\n').filter(Boolean);
  h.refs = () => h.git('for-each-ref', 'refs/relay/lanes', '--format=%(refname)').split('\n').filter(Boolean);
  return h;
}

test('a race runs both CLIs at once in their own worktrees, and merging the winner cleans everything up', async (t) => {
  const h = await lanes(t);
  h.write('.env', 'SECRET=1\n');
  const step = await h.step('@edit out.txt\n@sleep 400', { title: 'Build the thing', check: 'if exist out.txt (exit 0) else (exit 1)' });
  const made = await h.create({ race: { stepId: step.id } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(h.app.lanes.runs.size, 2, 'both lanes run at the same time');
  assert.equal(h.saved(step.id).enabled, false, 'the queue must not run it a second time');
  assert.equal(h.git('status', '--porcelain'), '', 'the worktree folder does not show up as a change');
  await h.settled();

  const [claude, agy] = h.group().lanes;
  assert.deepEqual([claude.tool, agy.tool, claude.status, agy.status], ['claude', 'agy', 'done', 'done'], `${claude.error} ${agy.error}`);
  assert.ok(claude.startedAt < agy.endedAt && agy.startedAt < claude.endedAt, 'the runs overlapped');
  assert.equal(path.dirname(claude.dir), path.join(h.repo, '.relay-worktrees'));
  assert.match(claude.branch, /^relay\/build-the-thing-claude-/);
  for (const lane of [claude, agy]) {
    assert.equal(read(lane.dir, '.env'), 'SECRET=1\n');
    assert.deepEqual(lane.changes, { files: 1, added: 1, removed: 0 });
    assert.equal(h.git('ls-tree', '-r', '--name-only', lane.branch).includes('.env\n'), false);
    assert.equal((await h.call('GET', `/lanes/${lane.id}/log`)).body.events.some((e) => e.type === 'section' && e.text.startsWith('Check gate')), true);
  }
  assert.ok(!fs.existsSync(path.join(h.repo, 'out.txt')), 'the repo folder itself is untouched');

  const seen = (await h.call('GET', `/groups/${h.group().id}/compare`)).body;
  assert.deepEqual(seen.lanes.map((l) => [l.files.map((f) => f.path), l.added, l.commits, l.conflicts]), [[['out.txt'], 1, 1, []], [['out.txt'], 1, 1, []]]);
  assert.match((await h.call('GET', `/lanes/${agy.id}/diff`)).body.diff, /\+build-the-thing-agy/);

  const loser = claude.branch;
  const merged = await h.call('POST', `/lanes/${agy.id}/merge`);
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.deepEqual([merged.body.branch, merged.body.warnings], ['main', []]);
  assert.match(read(h.repo, 'out.txt'), /^build-the-thing-agy/);
  assert.equal(h.git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a real merge commit');
  assert.deepEqual([h.worktrees(), h.branches(), h.app.lanes.groups.length], [0, [], 0]);
  assert.deepEqual(fs.readdirSync(path.join(h.repo, '.relay-worktrees')), []);
  assert.deepEqual(h.refs(), [`refs/relay/lanes/${loser.slice(6)}`], 'the losing work can still be recovered');
  assert.equal(h.git('log', '--all', '--format=', '--name-only').split('\n').includes('.env'), false, 'no commit anywhere has the .env file');
});

test('steps and sessions become lanes; a failed gate needs force, and discarding keeps a copy', async (t) => {
  const h = await lanes(t);
  const good = await h.step('@edit good.txt', { title: 'Good' });
  const bad = await h.step('@edit bad.txt', { title: 'Bad', check: 'exit 4', autoHealRetries: 0 });
  assert.equal((await h.create({ stepIds: [good.id] })).status, 422);
  assert.equal((await h.create({ stepIds: [good.id, bad.id], race: {} })).status, 422);
  assert.equal((await h.create({ stepIds: [good.id, bad.id] })).status, 200);
  await h.settled();
  const [first, second] = h.group().lanes;
  assert.deepEqual([first.status, second.status], ['done', 'failed']);
  assert.equal((await h.call('POST', `/lanes/${second.id}/merge`)).body.error.code, 'LANE_NOT_PASSED');
  const { backupRef } = (await h.call('DELETE', `/lanes/${second.id}`)).body;
  assert.match(h.git('show', '--stat', backupRef), /bad\.txt/);
  assert.equal(h.worktrees(), 1);
  assert.equal((await h.call('DELETE', `/workspaces/${h.ws.id}`)).body.error.code, 'LANES_OPEN');
  assert.equal((await h.call('POST', `/lanes/${first.id}/merge`)).status, 200);

  const ids = [];
  for (const tool of ['claude', 'agy']) ids.push((await h.call('POST', '/sessions', { workspaceId: h.ws.id, tool, prompt: '@edit s.txt' })).body.id);
  assert.equal((await h.create({ sessionIds: ids, check: 'exit 0' })).status, 200);
  await h.settled();
  assert.deepEqual(h.group().lanes.map((l) => [l.title, l.status, l.check]), [['claude', 'done', 'exit 0'], ['agy', 'done', 'exit 0']]);
});

test('uncommitted work, conflicts and secrets each stop a merge before it touches the branch', async (t) => {
  const h = await lanes(t);
  h.write('.env', 'SECRET=1\n');
  h.write('a.txt', 'dirty\n');
  const race = { race: { title: 'Clash', prompt: '@edit a.txt' } };
  const refused = await h.create(race);
  assert.deepEqual([refused.body.error.code, refused.body.error.details.files[0].path], ['GIT_DIRTY', 'a.txt']);
  assert.equal(h.worktrees(), 0);
  assert.equal((await h.create({ ...race, skipCleanCheck: true })).status, 200);
  await h.settled();
  const [lane, other] = h.group().lanes;
  const merge = async () => (await h.call('POST', `/lanes/${lane.id}/merge`)).body.error.code;
  assert.equal(await merge(), 'GIT_DIRTY');
  h.git('commit', '-qam', 'mine');
  const before = h.git('rev-parse', 'HEAD');
  const seen = (await h.call('GET', `/groups/${h.group().id}/compare`)).body;
  assert.deepEqual([seen.moved, seen.lanes[0].conflicts], [1, ['a.txt']]);
  assert.equal(await merge(), 'MERGE_CONFLICT');
  assert.deepEqual([h.git('rev-parse', 'HEAD'), h.git('status', '--porcelain'), read(h.repo, 'a.txt')], [before, '', 'dirty\n']);

  // An agent that forces the .env file into a commit, even one it reverts later, must not get it merged.
  const inLane = (...args) => execFileSync('git', args, { cwd: other.dir, windowsHide: true, stdio: 'ignore' });
  inLane('add', '-f', '.env');
  inLane('commit', '-qm', 'oops');
  inLane('rm', '-q', '--cached', '.env');
  inLane('commit', '-qm', 'removed again');
  assert.equal((await h.call('POST', `/lanes/${other.id}/merge`)).body.error.code, 'SECRET_COMMITTED');
  assert.equal(h.git('rev-parse', 'HEAD'), before);
});

test('.worktreeinclude picks more local files, and one that git does not ignore is reported instead of copied', async (t) => {
  const h = await lanes(t);
  h.write('.worktreeinclude', 'config/*.local\nnotes.txt\n');
  h.git('add', '-A');
  h.git('commit', '-qm', 'include');
  h.write('config/dev.local', 'x\n');
  h.write('server/.env', 'S=1\n');
  h.write('notes.txt', 'private\n');
  await h.create({ race: { title: 'Env', prompt: '@edit .gitignore nothing' }, skipCleanCheck: true });
  await h.settled();
  const [lane] = h.group().lanes;
  assert.deepEqual([lane.copied.toSorted(), lane.notCopied], [['config/dev.local', 'server/.env'], ['notes.txt']]);
  assert.equal(lane.status, 'done', lane.error);
  assert.deepEqual(h.git('ls-tree', '-r', '--name-only', lane.branch).split('\n').filter((f) => /local|env/.test(f)), [], 'the agent rewrote .gitignore, and the copies still stay out of its commit');
});

test('removing a worktree does not follow a linked node_modules, and a foreign folder is refused', async (t) => {
  const h = await lanes(t);
  h.write('node_modules/dep/index.js', 'precious\n');
  await h.create({ race: { title: 'Link', prompt: '@edit x.txt' } });
  await h.settled();
  const [lane, other] = h.group().lanes;
  fs.symlinkSync(path.join(h.repo, 'node_modules'), path.join(lane.dir, 'node_modules'), 'junction');
  assert.equal((await h.call('DELETE', `/lanes/${lane.id}`)).status, 200);
  assert.ok(!fs.existsSync(lane.dir));
  assert.equal(read(h.repo, 'node_modules', 'dep', 'index.js'), 'precious\n');
  const { dir } = other;
  other.dir = h.repo;
  assert.equal((await h.call('DELETE', `/lanes/${other.id}`)).body.error.code, 'NOT_A_LANE');
  assert.equal(read(h.repo, 'a.txt'), 'one\n');
  other.dir = dir;
});

test('a lane can be stopped and run again, and survives a restart as aborted', async (t) => {
  const h = await lanes(t);
  await h.create({ race: { title: 'Slow', prompt: '@sleep 60000' } });
  const [a, b] = h.group().lanes;
  assert.equal((await h.call('DELETE', `/lanes/${a.id}`)).body.error.code, 'LANE_RUNNING');
  await until(() => a.stage === undefined && h.app.lanes.runs.get(a.id)?.child, 'the agent to start');
  assert.equal((await h.call('POST', `/lanes/${a.id}/abort`)).body.status, 'aborted');
  assert.equal(b.status, 'running', 'the other lane goes on');
  await h.restart();
  const after = h.group().lanes;
  assert.deepEqual(after.map((l) => l.status), ['aborted', 'aborted']);
  after[0].prompt = '@edit again.txt';
  assert.equal((await h.call('POST', `/lanes/${after[0].id}/retry`)).status, 200);
  await h.settled();
  assert.deepEqual([h.group().lanes[0].status, h.group().lanes[0].changes.files], ['done', 1]);
});

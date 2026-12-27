import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { preamble } from '../server/prompt.mjs';
import * as git from '../server/git.mjs';
import { harness, until } from './helpers.mjs';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const code = (expected) => (error) => error.code === expected;
const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n');

test('prompts reach the CLI over stdin byte for byte, with flags as separate arguments', async (t) => {
  const h = harness(t, { claudeArgs: '-p --note "two words"' });
  const out = path.join(h.dir, 'seen.json');
  const prompt = `@save ${out}\n"double" 'single' \`ticks\` $HOME %PATH% !x! ^ & | < > \\\\ é ✓ 日本語 🚀\r\n\n\ttabbed\n${'long line '.repeat(20_000)}`;
  h.add(prompt);
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.deepEqual(h.statuses(), ['done']);
  const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(seen.prompt, `${preamble(h.ws)}${prompt}\n`);
  assert.deepEqual(seen.argv, ['-p', '--note', 'two words']);
  assert.equal(seen.cwd, h.dir);
});

test('no preamble when it is off or both folders are the same', async (t) => {
  const h = harness(t, { injectPreamble: false });
  const out = path.join(h.dir, 'seen.json');
  h.add(`@save ${out}`);
  for (const patch of [{}, { injectPreamble: true, launchDir: h.repo }]) {
    h.store.updateWorkspace(h.ws.id, patch);
    await h.runner.start(h.ws.id);
    await h.phase(null);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).prompt, `@save ${out}\n`);
  }
});

test('steps run one at a time in visual order, honouring disabled steps and mid-run edits', async (t) => {
  const h = harness(t);
  const trace = path.join(h.dir, 'trace');
  const add = (name, extra) => h.add(`@name ${name}\n@trace ${trace}\n@sleep 60`, { title: name, ...extra });
  const [a, b, , d] = [add('A'), add('B'), add('off', { enabled: false }), add('D')];
  h.store.reorder(h.ws.id, [b.id, a.id, h.ws.steps[2].id, d.id]);
  await h.runner.start(h.ws.id);
  await assert.rejects(h.runner.start(h.ws.id), code('RUN_ACTIVE'));
  const late = add('late');
  h.runner.joinRun(h.ws.id, late.id);
  await h.phase(null);
  assert.deepEqual(lines(trace), ['B', 'A', 'D', 'late']);
  const ran = h.ws.steps.filter((s) => s.startedAt);
  for (let i = 1; i < ran.length; i++) assert.ok(ran[i].startedAt >= ran[i - 1].endedAt, 'steps overlapped');
  assert.equal(h.events.at(-1).kind, 'queue-done');
});

test('run from here starts at the chosen step', async (t) => {
  const h = harness(t);
  const trace = path.join(h.dir, 'trace');
  const steps = ['A', 'B', 'C'].map((n) => h.add(`@name ${n}\n@trace ${trace}`));
  await h.runner.start(h.ws.id, { fromStepId: steps[1].id });
  await h.phase(null);
  assert.deepEqual(lines(trace), ['B', 'C']);
  assert.deepEqual(h.statuses(), ['idle', 'done', 'done']);
});

test('two rapid starts produce one run', async (t) => {
  const h = harness(t);
  h.add('@sleep 50');
  const results = await Promise.allSettled([h.runner.start(h.ws.id), h.runner.start(h.ws.id)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  await h.phase(null);
});

test('a failure stops the queue; retry and skip move it on', async (t) => {
  const h = harness(t);
  h.add(`@fail-once ${path.join(h.dir, 'flag')}`);
  h.add('@exit 7');
  h.add('ok');
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.deepEqual(h.statuses(), ['failed', 'queued', 'queued']);
  assert.equal(h.ws.steps[0].exitCode, 3);
  assert.equal(h.runner.activeRuns, 0);
  await h.runner.act(h.ws.id, 'retry');
  await until(() => h.ws.steps[1].status === 'failed' && h.runner.view(h.ws.id).phase === 'blocked', 'second failure');
  assert.equal(h.ws.steps[0].status, 'done');
  assert.throws(() => h.runner.assertRemovable(h.ws.id, h.ws.steps[1].id), code('STEP_IN_USE'));
  await h.runner.act(h.ws.id, 'skip');
  await h.phase(null);
  assert.deepEqual(h.statuses(), ['done', 'failed', 'done']);
});

test('with stop-on-error off the queue carries on', async (t) => {
  const h = harness(t, { stopOnError: false });
  h.add('@exit 1');
  h.add('ok');
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.deepEqual(h.statuses(), ['failed', 'done']);
  assert.equal(h.events.at(-1).kind, 'queue-failed');
});

test('pause after current holds the queue until resume', async (t) => {
  const h = harness(t);
  h.add('@sleep 100');
  h.add('ok');
  await h.runner.start(h.ws.id);
  await h.runner.act(h.ws.id, 'pause');
  await h.phase('paused');
  assert.deepEqual(h.statuses(), ['done', 'queued']);
  await h.runner.act(h.ws.id, 'resume');
  await h.phase(null);
  assert.deepEqual(h.statuses(), ['done', 'done']);
});

test('the delay waits, and start now skips it', async (t) => {
  const h = harness(t);
  h.add('ok');
  await h.runner.start(h.ws.id, { delayMinutes: 60 });
  assert.equal(h.runner.view(h.ws.id).phase, 'delay');
  assert.deepEqual(h.statuses(), ['queued']);
  await h.runner.act(h.ws.id, 'start-now');
  await h.phase(null);
  assert.deepEqual(h.statuses(), ['done']);
  await h.runner.start(h.ws.id, { delayMinutes: 60 });
  assert.deepEqual(h.statuses(), ['queued']);
  await h.runner.act(h.ws.id, 'abort');
  assert.deepEqual(h.statuses(), ['done'], 'an aborted wait leaves the earlier result alone');
});

test('a failing check gate fails the step and prevents the commit', async (t) => {
  const h = harness(t);
  h.initGit();
  const touch = `@touch ${path.join(h.repo, 'b.txt')}`;
  h.add(touch, { check: 'cd && exit 5', autoCommit: true, autoHealRetries: 0 });
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.equal(h.ws.steps[0].exitCode, 5);
  assert.match(h.ws.steps[0].error, /Check gate failed/);
  assert.equal(h.git('rev-list', '--count', 'HEAD'), '1');
  const { events } = await h.runner.log(h.ws.id, h.ws.steps[0].id);
  assert.ok(events.some((e) => e.type === 'output' && e.text.includes(h.repo)), 'the gate runs in repoDir');

  h.store.updateStep(h.ws.id, h.ws.steps[0].id, { check: 'exit 0', commitMessage: 'Quote "this" & that' });
  await h.runner.act(h.ws.id, 'retry');
  await h.phase(null);
  assert.equal(h.git('log', '-1', '--format=%s'), 'Quote "this" & that');
  assert.equal(h.ws.steps[0].postHeadSha, h.git('rev-parse', 'HEAD'));
  const { diff } = await git.diff(h.repo, { base: h.ws.steps[0].preHeadSha, commit: h.ws.steps[0].postHeadSha });
  assert.match(diff, /\+changed by the agent/);
});

test('git status, working-tree diff with untracked files, and the clean-tree preflight', async (t) => {
  const h = harness(t, { requireCleanGit: true });
  h.initGit();
  h.add('ok');
  fs.writeFileSync(path.join(h.repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(h.repo, 'new file é.txt'), 'fresh\n');
  const status = await git.status(h.repo);
  assert.deepEqual([status.branch, status.dirty, status.files.map((f) => f.path)], ['main', 2, ['a.txt', 'new file é.txt']]);
  const { diff } = await git.diff(h.repo);
  assert.match(diff, /-one\n\+two/);
  assert.match(diff, /\+\+\+ b\/new file é\.txt\n@@ -0,0 \+1,1 @@\n\+fresh/);
  await assert.rejects(h.runner.start(h.ws.id), code('GIT_DIRTY'));
  assert.ok(await git.commitAll(h.repo, 'checkpoint'));
  assert.equal(await git.commitAll(h.repo, 'again'), null);
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.equal((await git.status(h.dir)).isRepo, false);
});

test('abort kills the whole process tree', async (t) => {
  const h = harness(t);
  const pids = path.join(h.dir, 'pids');
  h.add(`@tree ${pids}`);
  h.add('never');
  await h.runner.start(h.ws.id);
  const tree = JSON.parse(await until(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8'), 'the process tree'));
  assert.ok(tree.every(alive));
  await h.runner.act(h.ws.id, 'abort');
  await until(() => !tree.some(alive), 'the tree to die', 3000);
  assert.deepEqual(h.statuses(), ['aborted', 'idle']);
  assert.equal(h.runner.view(h.ws.id), null);
});

test('two spaces cannot run in the same repo at once', async (t) => {
  const h = harness(t);
  h.add('@sleep 200');
  const other = h.store.addWorkspace({ name: 'Other', launchDir: h.dir, repoDir: h.repo });
  h.store.addStep(other.id, { title: 'x', prompt: 'x' });
  await h.runner.start(h.ws.id);
  await assert.rejects(h.runner.start(other.id), code('REPO_BUSY'));
  await h.phase(null);
});

test('shell steps run in repoDir, stop at the first failing line, and logs replay from disk', async (t) => {
  const h = harness(t);
  const step = h.add(`cd\nnode -p "'caf\u00e9'"\necho "a b"\nexit 4\necho unreachable`, { tool: 'shell' });
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.equal(step.exitCode, 4, step.error);
  const live = await h.runner.log(h.ws.id, step.id);
  const output = live.events.find((e) => e.type === 'output').text;
  assert.ok(output.includes(h.repo) && output.includes('café') && output.includes('"a b"') && !output.includes('unreachable'), output);
  h.runner.logs.clear();
  const replayed = await h.runner.log(h.ws.id, step.id);
  assert.deepEqual(replayed.raw, live.raw);
  assert.deepEqual(replayed.events, live.events);
});

test('steps that were queued but never ran keep their last result', async (t) => {
  const h = harness(t);
  const [first, second] = [h.add('@sleep 30'), h.add('ok')];
  await h.runner.start(h.ws.id);
  await h.phase(null);
  const { logFile } = second;
  h.store.updateStep(h.ws.id, first.id, { prompt: '@exit 2' });
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.deepEqual(h.statuses(), ['failed', 'queued']);
  await h.runner.act(h.ws.id, 'abort');
  assert.deepEqual(h.statuses(), ['failed', 'done']);
  assert.equal(second.logFile, logFile);
});

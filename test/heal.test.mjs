import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handoffBlock, skillBlock, skillsInPrompt } from '../server/prompt.mjs';
import { harness, until } from './helpers.mjs';

const code = (expected) => (error) => error.code === expected;

/** The gate fails until `fixed.txt` exists. Its output holds a mock directive, so an agent that is sent that output "fixes" it. */
function healing(t, step = {}, workspace = {}) {
  const calls = {};
  const h = harness(t, workspace);
  for (const tool of ['claude', 'agy']) calls[tool] = path.join(h.dir, `${tool}.calls`);
  h.store.updateWorkspace(h.ws.id, { claudeArgs: `-p --mock-session sess-1 --mock-log "${calls.claude}"`, agyArgs: `--mock-log "${calls.agy}"` });
  h.initGit();
  const fixed = path.join(h.repo, 'fixed.txt');
  h.check = `if exist fixed.txt (echo pass) else (echo @touch ${fixed}& exit 1)`;
  h.calls = (tool) => (fs.existsSync(calls[tool]) ? fs.readFileSync(calls[tool], 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  h.step = h.add('@name build', { title: 'Build it', check: h.check, ...step });
  return h;
}

test('auto-heal resumes the claude session with the failing output, re-runs the gate, then commits', async (t) => {
  const h = healing(t, { autoCommit: true });
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.equal(h.step.status, 'done', h.step.error);
  assert.equal(h.step.healAttempts, 1);
  const [first, heal, ...rest] = h.calls('claude');
  assert.equal(rest.length, 0);
  assert.ok(!first.argv.includes('--resume'));
  assert.deepEqual(heal.argv.slice(-2), ['--resume', 'sess-1']);
  assert.match(heal.prompt, /Exit code: 1/);
  assert.match(heal.prompt, /^@touch .*fixed\.txt/m);
  assert.ok(!heal.prompt.includes('@name build'), 'a resumed session already has the task');
  assert.deepEqual([h.step.stats.turns, h.step.stats.inputTokens, h.step.stats.costUsd], [2, 20, 0.015], 'a resumed run reports the cost of the whole session');
  assert.match(h.git('show', '--stat', 'HEAD'), /fixed\.txt/);
  const live = await h.runner.log(h.ws.id, h.step.id);
  assert.ok(live.events.some((e) => e.type === 'section' && e.text === 'Auto-heal 1 of 1 · Claude Code · same session'));
  h.runner.logs.clear();
  assert.deepEqual((await h.runner.log(h.ws.id, h.step.id)).events, live.events, 'the saved log rebuilds the same view');
});

test('auto-heal stops after its retries and fails the step without a commit', async (t) => {
  const h = healing(t, { check: 'echo broken& exit 9', autoHealRetries: 2, autoCommit: true });
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.deepEqual([h.step.status, h.step.exitCode, h.step.healAttempts], ['failed', 9, 2]);
  assert.equal(h.calls('claude').length, 3);
  assert.equal(h.step.postHeadSha, null);
});

test('retries 0 turns auto-heal off, and a shell step does not try to heal itself', async (t) => {
  const h = healing(t, { autoHealRetries: 0 });
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.equal(h.calls('claude').length, 1);
  await h.runner.act(h.ws.id, 'abort');
  h.store.updateStep(h.ws.id, h.step.id, { tool: 'shell', prompt: 'echo hi', autoHealRetries: 3 });
  await h.runner.start(h.ws.id);
  await h.phase('blocked');
  assert.deepEqual([h.step.healAttempts, h.calls('claude').length, h.calls('agy').length], [0, 1, 0]);
});

test('a different heal tool starts fresh with the task, the folder and what changed', async (t) => {
  const h = healing(t, { healTool: 'agy' });
  h.store.updateStep(h.ws.id, h.step.id, { prompt: `@name build\n@touch ${path.join(h.repo, 'feature.txt')}` });
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.equal(h.step.status, 'done', h.step.error);
  const [heal] = h.calls('agy');
  assert.ok(!heal.argv.includes('--resume'));
  assert.ok(heal.prompt.startsWith('WORKSPACE CONTEXT:') && heal.prompt.includes('Build it') && heal.prompt.includes('feature.txt (new, not committed)'), heal.prompt);
});

test('abort during a heal turn stops it and leaves nothing running', async (t) => {
  const h = healing(t, { check: 'echo @sleep 30000& exit 1' });
  await h.runner.start(h.ws.id);
  await until(() => h.runner.view(h.ws.id)?.stage === 'heal' && h.calls('claude').length === 2, 'the heal turn');
  const before = Date.now();
  await h.runner.act(h.ws.id, 'abort');
  assert.ok(Date.now() - before < 10_000);
  assert.equal(h.step.status, 'aborted');
});

test('the next step gets a handoff with the diff stat and summary, unless the space turns it off', async (t) => {
  const h = healing(t, { check: '', autoCommit: true });
  h.store.updateStep(h.ws.id, h.step.id, { prompt: `@name build\n@touch ${path.join(h.repo, 'feature.txt')}` });
  const second = h.add('do the next thing', { title: 'Next', tool: 'agy', skills: ['ponytail', 'tokenleak'] });
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.ok(!h.calls('claude')[0].prompt.includes('[PREVIOUS STEP HANDOFF]'), 'the first step has nothing before it');
  const { prompt } = h.calls('agy')[0];
  assert.match(prompt, /\[PREVIOUS STEP HANDOFF\]\nStep: Build it \(claude\)\nFiles changed:\nfeature\.txt \| 1 \+\n1 file changed.*\nSummary:\nsummary of build\n/);
  const order = ['WORKSPACE CONTEXT:', 'MANDATORY SKILL ACTIVATION:', '- ponytail\n- tokenleak', '[PREVIOUS STEP HANDOFF]', '[END HANDOFF]', 'do the next thing'].map((s) => prompt.indexOf(s));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  assert.ok(order.every((i) => i >= 0));
  assert.equal(second.prompt, 'do the next thing', 'the saved prompt is untouched');

  h.store.updateWorkspace(h.ws.id, { autoHandoff: false });
  await h.runner.start(h.ws.id, { fromStepId: second.id });
  await h.phase(null);
  assert.ok(!h.calls('agy')[1].prompt.includes('HANDOFF'));
});

test('skills a prompt already activates are not asked for twice', () => {
  const prompt = 'MANDATORY SKILL ACTIVATION:\nLoad these:\n- tokenleak\n- `ponytail`\n\nHARD CONSTRAINTS:\n- Read CLAUDE.md';
  assert.deepEqual(skillsInPrompt(prompt), ['tokenleak', 'ponytail']);
  assert.equal(skillBlock({ prompt, skills: ['ponytail'] }), '');
  const block = skillBlock({ prompt, skills: ['ponytail', 'cro'] });
  assert.ok(block.includes('- cro\n') && !block.includes('- ponytail'));
  assert.equal(handoffBlock(undefined), '');
});

test('rollback restores branch and uncommitted work, resets dropped steps, and keeps a backup', async (t) => {
  const h = healing(t, { check: '', autoCommit: true });
  const at = (name) => path.join(h.repo, name);
  h.store.updateStep(h.ws.id, h.step.id, { prompt: `@touch ${at('a.txt')}` });
  const second = h.add(`@touch ${at('second.txt')}`, { autoCommit: true });
  // Uncommitted work from before the run: an edit and a new file. The step then overwrites the edit.
  fs.writeFileSync(at('a.txt'), 'my unsaved edit\n');
  fs.writeFileSync(at('draft.txt'), 'draft\n');
  const start = h.git('rev-parse', 'HEAD');
  await h.runner.start(h.ws.id);
  await h.phase(null);
  fs.writeFileSync(at('later.txt'), 'made after the run\n');
  assert.equal(h.step.preHeadSha, start);

  const plan = await h.runner.rollbackPlan(h.step.id);
  assert.deepEqual([plan.commits.length, plan.dirty, plan.restoresUncommitted], [2, 1, true]);
  await assert.rejects(h.runner.rollback(h.step.id, {}), code('CONFIRM_REQUIRED'));
  await assert.rejects(h.runner.rollback(h.step.id, { confirm: true, headSha: start }), code('ROLLBACK_STALE'));
  const { backupRef } = await h.runner.rollback(h.step.id, { confirm: true, headSha: plan.headSha });

  assert.equal(h.git('rev-parse', 'HEAD'), start);
  assert.equal(fs.readFileSync(at('a.txt'), 'utf8'), 'my unsaved edit\n');
  assert.equal(fs.readFileSync(at('draft.txt'), 'utf8'), 'draft\n');
  assert.ok(!fs.existsSync(at('second.txt')) && !fs.existsSync(at('later.txt')));
  assert.equal(h.git('status', '--porcelain'), 'M a.txt\n?? draft.txt');
  assert.equal(h.git('show', `${backupRef}:later.txt`), 'made after the run');
  assert.deepEqual([h.statuses(), second.postHeadSha], [['idle', 'idle'], null]);
  await assert.rejects(h.runner.rollbackPlan(h.step.id), code('NO_ANCHOR'));
});

test('rollback is refused on another branch and while a step runs, and works on a blocked step', async (t) => {
  const h = healing(t, { check: 'exit 1', autoHealRetries: 0 });
  h.store.updateStep(h.ws.id, h.step.id, { prompt: `@sleep 300\n@touch ${path.join(h.repo, 'junk.txt')}` });
  await h.runner.start(h.ws.id);
  await until(() => h.step.preHeadSha, 'the anchor');
  await assert.rejects(h.runner.rollbackPlan(h.step.id), code('REPO_BUSY'));
  await h.phase('blocked');
  // A retry keeps the first anchor, so what the first attempt left behind is removed too.
  await h.runner.act(h.ws.id, 'retry');
  await until(() => h.runner.view(h.ws.id)?.phase === 'blocked' && h.step.endedAt, 'the second failure');
  assert.equal(h.step.preSnapshot, null);
  h.git('checkout', '-q', '-b', 'other');
  await assert.rejects(h.runner.rollbackPlan(h.step.id), code('ROLLBACK_BRANCH'));
  h.git('checkout', '-q', 'main');
  const { headSha } = await h.runner.rollbackPlan(h.step.id);
  await h.runner.rollback(h.step.id, { confirm: true, headSha });
  assert.ok(!fs.existsSync(path.join(h.repo, 'junk.txt')));
  assert.deepEqual([h.step.status, h.runner.view(h.ws.id).phase], ['failed', 'blocked']);
  h.store.updateStep(h.ws.id, h.step.id, { check: '' });
  await h.runner.act(h.ws.id, 'retry');
  await h.phase(null);
  assert.equal(h.step.status, 'done');
});

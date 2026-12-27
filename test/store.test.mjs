import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/store.mjs';
import { importPhases } from '../server/canon.mjs';
import { tempDir } from './helpers.mjs';

const code = (expected) => (error) => error.code === expected;

test('workspace and step CRUD survives a reload', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'data.json');
  const store = new Store(file);
  const ws = store.addWorkspace({ name: 'One', launchDir: dir });
  const prompt = 'line 1\n"quoted" `ticks` é ✓ 日本';
  const [a, b, c] = ['A', 'B', 'C'].map((title) => store.addStep(ws.id, { title, prompt }));
  store.updateStep(ws.id, b.id, { tool: 'shell', check: 'npm run check' });
  const copy = store.duplicateStep(ws.id, a.id);
  store.removeStep(ws.id, c.id);
  store.reorder(ws.id, [b.id, copy.id, a.id]);
  store.updateWorkspace(ws.id, { name: 'Renamed' });

  const [again] = new Store(file).data.workspaces;
  assert.equal(again.name, 'Renamed');
  assert.deepEqual(again.steps.map((s) => s.title), ['B', 'A (copy)', 'A']);
  assert.equal(again.steps[0].tool, 'shell');
  assert.equal(again.steps[2].prompt, prompt);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('a failed write leaves the previous file intact', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'data.json');
  const store = new Store(file);
  store.addWorkspace({ name: 'Safe', launchDir: dir });
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('disk'), { code: 'EIO' });
  });
  assert.throws(() => store.addWorkspace({ name: 'Lost', launchDir: dir }));
  t.mock.restoreAll();
  assert.deepEqual(new Store(file).data.workspaces.map((w) => w.name), ['Safe']);
});

test('restart turns interrupted steps into aborted and queued ones into idle', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'data.json');
  const store = new Store(file);
  const ws = store.addWorkspace({ name: 'One', launchDir: dir });
  const steps = ['running', 'queued', 'done'].map((status) => {
    const step = store.addStep(ws.id, { title: status, prompt: 'x' });
    store.setResult(ws.id, step.id, { status });
    return step;
  });
  assert.equal(steps.length, 3);
  assert.deepEqual(new Store(file).data.workspaces[0].steps.map((s) => s.status), ['aborted', 'idle', 'done']);
});

test('an unreadable data file is kept, never overwritten', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'data.json');
  fs.writeFileSync(file, '{"workspaces": [tru');
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(new Store(file).data.workspaces, []);
  const backup = fs.readdirSync(dir).find((f) => f.includes('.corrupt-'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), '{"workspaces": [tru');
});

test('bad input is rejected and server-owned fields are ignored', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'data.json'));
  assert.throws(() => store.addWorkspace({ name: 'X', launchDir: path.join(dir, 'missing') }), code('VALIDATION_ERROR'));
  assert.throws(() => store.addWorkspace({ name: 'X', launchDir: 'relative' }), code('VALIDATION_ERROR'));
  const ws = store.addWorkspace({ name: 'X', launchDir: dir });
  assert.throws(() => store.addStep(ws.id, { title: 'T', prompt: 'x', tool: 'rm' }), code('VALIDATION_ERROR'));
  const step = store.addStep(ws.id, { title: 'T', prompt: 'x', status: 'done', logFile: 'C:\\Windows\\win.ini', id: 'mine' });
  assert.equal(step.status, 'idle');
  assert.equal(step.logFile, null);
  assert.notEqual(step.id, 'mine');
  assert.throws(() => store.reorder(ws.id, []), code('ORDER_MISMATCH'));
  assert.throws(() => store.reorder(ws.id, [step.id, step.id]), code('ORDER_MISMATCH'));
});

test('canon-queue import sorts phases, picks tools and skips repeats', (t) => {
  const dir = tempDir(t);
  const queue = path.join(dir, 'canon-queue');
  fs.mkdirSync(queue);
  for (const n of [10, 9, 7, 8]) fs.writeFileSync(path.join(queue, `phase${n}-some-thing.txt`), `prompt ${n}`);
  fs.writeFileSync(path.join(queue, 'notes.txt'), 'ignored');
  const store = new Store(path.join(dir, 'data.json'));
  const ws = store.addWorkspace({ name: 'X', launchDir: dir });
  assert.deepEqual(importPhases(store, ws.id, queue), { imported: 4, skipped: 0 });
  assert.deepEqual(ws.steps.map((s) => [s.prompt, s.tool]), [['prompt 7', 'agy'], ['prompt 8', 'claude'], ['prompt 9', 'claude'], ['prompt 10', 'claude']]);
  assert.deepEqual(importPhases(store, ws.id, queue), { imported: 0, skipped: 4 });
});

test('version 1 files gain the new settings and keep their results', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'data.json');
  const step = { id: 's1', title: 'Old', tool: 'agy', prompt: 'x', enabled: true, check: 'npm run check', autoCommit: true, commitMessage: 'm', source: 'phase7.txt', status: 'done', startedAt: 1, endedAt: 2, exitCode: 0, error: null, baseCommit: 'aaa', commit: 'bbb', logFile: null, stats: null };
  fs.writeFileSync(file, JSON.stringify({ version: 1, workspaces: [{ id: 'w1', name: 'Old', launchDir: dir, repoDir: dir, claudeArgs: '-p', agyArgs: '', injectPreamble: false, requireCleanGit: true, stopOnError: true, steps: [step] }] }));
  const { data } = new Store(file);
  assert.equal(data.version, 2);
  const [ws] = data.workspaces;
  assert.deepEqual([ws.autoHandoff, ws.injectPreamble, ws.claudeArgs], [true, false, '-p']);
  const [now] = ws.steps;
  assert.deepEqual([now.status, now.preHeadSha, now.postHeadSha, now.autoHealRetries, now.healTool, now.skills], ['done', 'aaa', 'bbb', 1, 'same', []]);
  assert.ok(!('commit' in now) && !('baseCommit' in now));
});

test('auto-heal, heal tool and skills are validated', (t) => {
  const store = new Store(path.join(tempDir(t), 'data.json'));
  const ws = store.addWorkspace({ name: 'W', launchDir: os.tmpdir() });
  for (const bad of [{ autoHealRetries: 4 }, { autoHealRetries: 1.5 }, { healTool: 'shell' }, { skills: 'ponytail' }, { skills: ['a\n- b'] }]) {
    assert.throws(() => store.addStep(ws.id, { title: 't', prompt: 'p', ...bad }), (e) => e.status === 422, JSON.stringify(bad));
  }
  assert.deepEqual(store.addStep(ws.id, { title: 't', prompt: 'p', skills: ['a', 'a', 'b:c'] }).skills, ['a', 'b:c']);
});

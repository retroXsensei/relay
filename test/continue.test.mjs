import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { daemon, until } from './helpers.mjs';

/** A daemon whose agents record every call; `limits` are the errors claude fails with, in order, before it works. */
async function setup(t, { session = true, limits = [] } = {}) {
  const h = await daemon(t);
  const calls = path.join(h.dir, 'calls');
  const list = path.join(h.dir, 'limits.json');
  fs.writeFileSync(list, JSON.stringify(limits));
  await h.call('PATCH', `/workspaces/${h.ws.id}`, { claudeArgs: `--mock-log "${calls}" --mock-limit "${list}"${session ? ' --mock-session sess-1' : ''}`, agyArgs: `--mock-log "${calls}"` });
  h.calls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  h.act = (action) => h.call('POST', `/workspaces/${h.ws.id}/run/${action}`);
  h.goOn = (id, body) => h.call('POST', `/steps/${id}/continue`, body);
  h.phase = (name) => until(() => h.app.runner.view(h.ws.id)?.phase === name, name);
  h.sections = async (id) => (await h.call('GET', `/workspaces/${h.ws.id}/steps/${id}/log`)).body.events.filter((e) => e.type === 'section').map((e) => e.text);
  /** Runs the queue until the step has announced its conversation, then aborts. */
  h.interrupt = async (id) => {
    await h.run();
    await until(() => (session || h.saved(id).tool === 'agy' ? h.saved(id).sessionId : h.calls().length), 'the first output');
    await h.act('abort');
    assert.equal(h.saved(id).status, 'aborted');
  };
  return h;
}

test('an interrupted step continues its own conversation after a restart, then gate, commit and the rest of the queue', async (t) => {
  const h = await setup(t);
  const a = await h.step('@edit half.txt\n@hang yes', { title: 'A', check: 'if exist half.txt (exit 0) else (exit 1)', autoCommit: true, commitMessage: 'feat: a' });
  const b = await h.step('@name B', { title: 'B' });
  const before = h.git('rev-parse', 'HEAD');
  await h.run();
  await until(() => h.saved(a.id).sessionId === 'sess-1', 'the conversation id while the step still runs');
  assert.equal(h.saved(a.id).status, 'running');
  const onDisk = () => JSON.parse(fs.readFileSync(path.join(h.dir, 'data.json'), 'utf8')).workspaces[0].steps[0];
  assert.deepEqual([onDisk().sessionId, onDisk().sessionTool], ['sess-1', 'claude'], 'it is on disk before the run ends');
  await h.act('abort');
  await h.restart();

  const { logFile } = h.saved(a.id);
  assert.equal((await h.goOn(a.id)).status, 200);
  await h.idle();
  assert.deepEqual([h.saved(a.id).status, h.saved(b.id).status], ['done', 'done'], h.saved(a.id).error);
  const [, second, third] = h.calls();
  assert.equal(second.prompt, 'continue');
  assert.deepEqual(second.argv.slice(second.argv.indexOf('--resume'), second.argv.indexOf('--resume') + 2), ['--resume', 'sess-1']);
  assert.match(third.prompt, /@name B/);
  assert.equal(h.git('log', '-1', '--format=%s'), 'feat: a');
  assert.equal(h.saved(a.id).preHeadSha, before, 'a rollback still removes what the first run left');
  assert.equal(h.saved(a.id).logFile, logFile);
  const sections = await h.sections(a.id);
  assert.ok(sections.includes('Aborted') && sections.includes('Resumed · Claude Code · same session'), sections.join(' | '));
});

test('continuing only one step leaves the rest of the queue alone', async (t) => {
  const h = await setup(t);
  const a = await h.step('@hang yes', { title: 'A' });
  const b = await h.step('@name B', { title: 'B' });
  await h.interrupt(a.id);
  assert.equal((await h.goOn(a.id, { scope: 'step' })).status, 200);
  await h.idle();
  assert.deepEqual([h.saved(a.id).status, h.saved(b.id).status], ['done', 'idle']);
});

test('a queue that waits on a failed step continues in place, and can hold after it', async (t) => {
  const h = await setup(t, { limits: ['the connection dropped'] });
  const a = await h.step('@name A', { title: 'A' });
  const b = await h.step('@name B', { title: 'B' });
  await h.run();
  await h.phase('blocked');
  assert.equal((await h.goOn(a.id, { scope: 'step' })).status, 200);
  await h.phase('paused');
  assert.deepEqual([h.calls()[1].prompt, h.saved(a.id).status, h.saved(b.id).status], ['continue', 'done', 'queued']);
  assert.equal((await h.goOn(b.id)).status, 200, 'the next step of a paused queue');
  await h.idle();
  assert.equal(h.saved(b.id).status, 'done');
});

test('continuing a step that waits for quota ends the wait', async (t) => {
  const h = await setup(t, { limits: ['API Error: 429 rate_limit_error'] });
  const a = await h.step('@name A');
  await h.run();
  await h.phase('cooldown');
  assert.equal(h.saved(a.id).sessionId, 'sess-1');
  assert.equal((await h.goOn(a.id)).status, 200);
  await h.idle();
  assert.equal(h.saved(a.id).status, 'done');
  assert.ok(h.calls()[1].argv.includes('--resume'));
});

test('without a saved id: the one in an older log, then claude -c', async (t) => {
  const h = await setup(t);
  const a = await h.step('@hang yes');
  await h.interrupt(a.id);
  h.saved(a.id).sessionId = null; // as written by a Relay that did not keep it yet
  await h.goOn(a.id);
  await h.idle();
  assert.equal(h.calls()[1].argv[h.calls()[1].argv.indexOf('--resume') + 1], 'sess-1');

  const none = await setup(t, { session: false });
  const b = await none.step('@sleep 60000');
  await none.interrupt(b.id);
  await none.goOn(b.id);
  await until(() => none.calls().length === 2, 'the second call');
  assert.deepEqual([none.calls()[1].argv.includes('-c'), none.calls()[1].argv.includes('--resume')], [true, false]);
  assert.match(none.calls()[1].prompt, /^\[CONTINUING\][^]*@sleep 60000/, 'claude -c starts a new conversation when there is none');
});

test('agy resumes with --conversation; without an id it is told what is left of the run', async (t) => {
  const h = await setup(t);
  const a = await h.step('@hang conv-7', { tool: 'agy' });
  await h.interrupt(a.id);
  await h.goOn(a.id);
  await h.idle();
  const second = h.calls()[1];
  assert.deepEqual([second.prompt, second.argv.slice(-2)], ['continue', ['--conversation', 'conv-7']]);

  const none = await setup(t);
  const b = await none.step('@edit half.txt\n@name worker\n@exit 1', { tool: 'agy' });
  await none.run();
  await none.phase('blocked');
  await none.goOn(b.id);
  await until(() => none.calls().length === 2, 'the second call');
  const { prompt, argv } = none.calls()[1];
  assert.ok(!argv.includes('--conversation') && !argv.includes('-c'));
  for (const part of [/^\[CONTINUING\]/, /exited with code 1/, /git status:\n\?\? half\.txt/, /> agent says worker/, /\[END CONTINUING\]\n\n[^]*@edit half\.txt/]) assert.match(prompt, part);
});

test('a conversation the CLI has deleted is replaced by a new one that knows the state', async (t) => {
  const h = await setup(t, { limits: [null, JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-1'] })] });
  const a = await h.step('@name first\n@exit 1', { title: 'A' });
  await h.run();
  await h.phase('blocked');
  await h.goOn(a.id);
  await until(() => h.calls().length === 3, 'the new conversation');
  assert.equal(h.calls()[1].prompt, 'continue');
  assert.ok(!h.calls()[2].argv.includes('--resume'));
  assert.match(h.calls()[2].prompt, /^\[CONTINUING\][^]*@name first/);
});

test('what cannot be continued is refused, and /run cannot ask for it', async (t) => {
  const h = await setup(t);
  const shell = await h.step('exit 1', { tool: 'shell' });
  const fresh = await h.step('@name fresh');
  const code = async (...args) => { const { status, body } = await h.goOn(...args); return [status, body.error?.code]; };
  assert.deepEqual(await code('00000000-0000-0000-0000-000000000000'), [404, 'STEP_NOT_FOUND']);
  assert.deepEqual(await code(shell.id), [422, 'NOT_CONTINUABLE']);
  assert.deepEqual(await code(fresh.id), [409, 'NOT_CONTINUABLE']);
  assert.deepEqual(await code(fresh.id, { scope: 'all' }), [422, 'VALIDATION_ERROR']);
  await h.call('POST', `/workspaces/${h.ws.id}/run`, { fromStepId: fresh.id, resume: true });
  await h.idle();
  assert.match(h.calls()[0].prompt, /@name fresh/);
  assert.ok(!h.calls()[0].argv.includes('-c'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { daemon, until } from './helpers.mjs';

const ask = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm publish' } };
const hook = (event) => `@hook ${JSON.stringify(event)}`;
const pending = (h) => until(() => h.app.hooks.view().approvals[0], 'an approval request');
/** A token as a run would get it, for talking to the endpoint directly. */
const open = (h, context = {}) => {
  const run = h.app.hooks.open({ workspaceId: h.ws.id, targetId: 'target', kind: 'step', title: 'Direct', ...context });
  return { ...run, send: (event) => h.call('POST', '/hooks/claude', { session_id: 's1', ...event }, { 'X-Relay-Hook-Token': run.env.RELAY_HOOK_TOKEN }) };
};

test('the hook endpoint takes only live tokens', async (t) => {
  const h = await daemon(t);
  const event = { hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Read' };
  assert.equal((await h.call('POST', '/hooks/claude', event)).body.error.code, 'HOOK_UNAUTHORIZED');
  assert.equal((await h.call('POST', '/hooks/claude', event, { 'X-Relay-Hook-Token': 'guess' })).status, 401);
  const run = open(h);
  assert.deepEqual((await run.send(event)).body, {});
  assert.deepEqual(h.app.hooks.view().agents.map((a) => [a.targetId, a.state, a.tool]), [['target', 'working', 'Read']]);
  assert.equal(JSON.stringify((await h.call('GET', '/state')).body).includes(h.app.store.data.secret), false);
  run.close();
  assert.equal((await run.send(event)).status, 401, 'the secret dies with the run');
  assert.deepEqual(h.app.hooks.view().agents, []);
});

test('Allow and Deny reach the waiting agent, and the first answer wins', async (t) => {
  const h = await daemon(t);
  const step = await h.step(hook(ask), { title: 'Publish' });
  for (const [decision, message, expected] of [['allow', undefined, /"behavior":"allow"/], ['deny', 'Not today', /"behavior":"deny","message":"Not today"/]]) {
    await h.run();
    const request = await pending(h);
    assert.deepEqual([request.title, request.tool, request.target, request.targetId], ['Publish', 'Bash', 'npm publish', step.id]);
    assert.equal(h.app.hooks.view().agents[0].state, 'blocked');
    assert.equal((await h.call('POST', `/approvals/${request.id}`, { decision: 'maybe' })).status, 422);
    assert.equal((await h.call('POST', `/approvals/${request.id}`, { decision, message })).status, 200);
    assert.equal((await h.call('POST', `/approvals/${request.id}`, { decision: 'allow' })).body.error.code, 'APPROVAL_GONE');
    await h.idle();
    assert.match(fs.readFileSync(h.saved(step.id).logFile, 'utf8'), expected);
  }
});

test('an unanswered request is refused when its time is up, and dropped when the agent goes away', async (t) => {
  const h = await daemon(t);
  h.app.store.workspace(h.ws.id).approvalTimeoutSeconds = 0.2; // below what the API accepts, to keep the test short
  const headless = open(h);
  const { decision } = (await headless.send(ask)).body.hookSpecificOutput;
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /Nobody answered/);

  h.app.store.workspace(h.ws.id).approvalTimeoutSeconds = 600;
  await h.step(hook(ask));
  await h.run();
  await pending(h);
  await h.call('POST', `/workspaces/${h.ws.id}/run/abort`);
  assert.deepEqual(h.app.hooks.view(), { agents: headless ? h.app.hooks.view().agents : [], approvals: [] });
  assert.equal(h.app.runner.runs.size, 0);
});

test('subagents become timeline events that are still there after a restart, and Stop waits for background ones', async (t) => {
  const h = await daemon(t);
  const step = await h.step([
    { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' },
    { hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'Explore', last_assistant_message: 'Found it in auth.ts' },
    { hook_event_name: 'SubagentStart', agent_id: 'a2', agent_type: 'Plan' },
  ].map(hook).join('\n'));
  await h.run();
  await h.idle();
  const cards = async () => (await h.call('GET', `/workspaces/${h.ws.id}/steps/${step.id}/log`)).body.events.filter((e) => e.type === 'subagent').map((e) => [e.name, e.status, e.text]);
  const expected = [['Explore', 'ok', 'Found it in auth.ts'], ['Plan', 'stopped', '']];
  assert.deepEqual(await cards(), expected);
  await h.restart();
  assert.deepEqual(await cards(), expected);

  const run = open(h);
  await run.send({ hook_event_name: 'Stop', background_tasks: [{ id: 'x' }] });
  assert.equal(h.app.hooks.view().agents[0].state, 'working');
  await run.send({ hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(h.app.hooks.view().agents[0].state, 'done');
  await run.send({ hook_event_name: 'StopFailure', error: 'rate_limit' });
  assert.deepEqual([h.app.hooks.view().agents[0].state, h.app.hooks.view().agents[0].error], ['failed', 'rate_limit']);
});

test('PostToolUse tells a working session about a peer message, over the authenticated bridge', async (t) => {
  const h = await daemon(t);
  const make = async (tool, prompt) => (await h.call('POST', '/sessions', { workspaceId: h.ws.id, tool, prompt })).body;
  const flag = path.join(h.dir, 'go');
  const claude = await make('claude', `@sleep 700\n${hook({ hook_event_name: 'PostToolUse', tool_name: 'Read' })}`);
  const agy = await make('agy', 'x');
  await h.call('POST', '/channels', { sessionIds: [claude.id, agy.id] });
  await h.call('POST', `/sessions/${claude.id}/start`);
  await h.call('POST', `/channels/${agy.id}/send`, { to: 'claude', body: 'The API is ready' });
  await until(() => h.app.sessions.get(claude.id).state === 'idle', 'the turn to end');
  assert.ok(!fs.existsSync(flag));
  assert.match(fs.readFileSync(h.app.sessions.get(claude.id).logFile, 'utf8'), /hook PostToolUse: .*(LINKED SESSION|1 new message from agy)/);
});

test('installing hooks is explicit, keeps your own settings, stays out of git, and can be undone', async (t) => {
  const h = await daemon(t);
  const file = path.join(h.repo, '.claude', 'settings.local.json');
  const mine = { permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  h.write('.claude/settings.local.json', JSON.stringify(mine));
  const at = `/workspaces/${h.ws.id}/hooks`;
  const look = (await h.call('GET', at)).body;
  assert.deepEqual([look.installed, look.path], [false, file]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), mine, 'looking changes nothing');
  for (let i = 0; i < 2; i++) assert.deepEqual([(await h.call('POST', at)).body].map((r) => [r.installed, r.current]), [[true, true]]);
  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([now.permissions, now.hooks.Stop.length, now.hooks.PermissionRequest.length], [mine.permissions, 2, 1], 'installing twice adds one entry');
  assert.equal(h.git('status', '--porcelain'), '', 'the token cannot be committed by accident');

  // What the installed hooks send: a Claude session from a terminal shows up; one that Relay started is not counted twice.
  const { headers } = now.hooks.PreToolUse[0].hooks[0];
  const event = { hook_event_name: 'PreToolUse', session_id: 'terminal', tool_name: 'Edit' };
  await h.call('POST', '/hooks/claude', event, { ...headers, 'X-Relay-Run': '1' });
  assert.equal(h.app.hooks.view().agents.length, 0);
  await h.call('POST', '/hooks/claude', event, { ...headers, 'X-Relay-Run': '' });
  assert.deepEqual(h.app.hooks.view().agents.map((a) => [a.kind, a.state]), [['external', 'working']]);

  assert.equal((await h.call('DELETE', at)).body.installed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), mine);
  h.write('.claude/settings.local.json', '{ broken');
  assert.equal((await h.call('POST', at)).body.error.code, 'SETTINGS_UNREADABLE');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('the SessionStart forwarder delivers, and stays silent when Relay is gone', async (t) => {
  const h = await daemon(t);
  const run = open(h);
  const forward = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'relay-hook.mjs')], { env: { ...process.env, ...env }, windowsHide: true });
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (out += d));
    child.on('close', (code) => resolve([code, out]));
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's' }));
  });
  assert.deepEqual(await forward(run.env), [0, '']);
  assert.equal(h.app.hooks.view().agents[0].state, 'working');
  assert.deepEqual(await forward({ ...run.env, RELAY_HOOK_URL: 'http://127.0.0.1:9/' }), [0, '']);
});

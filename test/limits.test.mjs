import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectLimit } from '../server/limits.mjs';
import { Metrics, summarize } from '../server/metrics.mjs';
import { harness, tempDir, until } from './helpers.mjs';

test('quota messages are told apart from other failures, and their reset times are understood', () => {
  const now = Date.UTC(2026, 11, 27, 10, 0);
  const at = (text) => {
    const limit = detectLimit(text, null, now);
    return limit && (limit.resetAt ? new Date(limit.resetAt).toISOString().slice(0, 19) : 'unknown');
  };
  for (const [text, expected] of [
    ["You've hit your session limit · resets 3:45pm (Asia/Karachi)", '2026-12-27T10:45:00'],
    ["You've hit your limit · resets Dec 28 at 3pm (UTC)", '2026-12-28T15:00:00'],
    ["You've reached your weekly limit · resets Jan 2, 5am (UTC)", '2027-01-02T05:00:00'],
    ['5-hour limit reached ∙ resets 3pm (America/New_York)', '2026-12-27T20:00:00'],
    ['Claude AI usage limit reached|1798372800', '2026-12-27T12:00:00'],
    ['RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h15m3s', '2026-12-27T12:15:03'],
    ['{"code":429,"status":"RESOURCE_EXHAUSTED","retryDelay":"34s"}', '2026-12-27T10:00:34'],
    ['API Error: 429 {"type":"rate_limit_error"}', 'unknown'],
    ['Usage limit reached, resets in 400 days', 'unknown'],
    ['Tests failed: expected 429 got 200', null],
    ['exceeded the time limit', null],
    ['Implement rate limiting on the login route', null],
    ['Check gate failed with code 1', null],
  ]) assert.equal(at(text), expected, text);
  assert.deepEqual(detectLimit('anything', { resetAt: now + 5000 }, now), { resetAt: now + 5000 }, 'what the CLI reports in its own format comes first');
});

/** One step on claude; `limits` are the errors each CLI gives, in order, before it works. */
function limited(t, { claude = [], agy = [], step = {}, session = false, ...workspace }) {
  const h = harness(t);
  h.initGit();
  const file = (name, data) => {
    const target = path.join(h.dir, name);
    if (data) fs.writeFileSync(target, data);
    return target;
  };
  const args = (tool, list) => `--mock-log "${file(`${tool}.calls`)}" --mock-limit "${file(`${tool}.json`, JSON.stringify(list))}"${session ? ' --mock-session sess-1' : ''}`;
  h.store.updateWorkspace(h.ws.id, { claudeArgs: args('claude', claude), agyArgs: args('agy', agy).replace(' --mock-session sess-1', ''), ...workspace });
  h.metrics = [];
  h.runner.onMetric = (m) => h.metrics.push(m);
  h.calls = (tool) => (fs.existsSync(file(`${tool}.calls`)) ? fs.readFileSync(file(`${tool}.calls`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  h.step = h.add('@name job', { title: 'Job', ...step });
  h.sections = async () => (await h.runner.log(h.ws.id, h.step.id)).events.filter((e) => e.type === 'section').map((e) => e.text);
  return h;
}

test('pause and resume: waits for the reset time, then continues the same conversation', async (t) => {
  const h = limited(t, { claude: ['Claude usage limit reached, resets in 1s'], session: true });
  await h.runner.start(h.ws.id);
  await h.phase('cooldown');
  const { cooldown } = h.runner.view(h.ws.id);
  assert.deepEqual([cooldown.tool, cooldown.known], ['claude', true]);
  assert.ok(cooldown.until > Date.now() - 100 && cooldown.until < Date.now() + 1100);
  assert.equal(h.runner.repoBusy(h.ws), true, 'the half-done step still owns the folder');
  await h.phase(null);
  assert.equal(h.step.status, 'done', h.step.error);
  const [first, second] = h.calls('claude');
  assert.ok(!first.argv.includes('--resume'));
  assert.deepEqual(second.argv.slice(-2), ['--resume', 'sess-1']);
  assert.match(second.prompt, /^You were cut off by a usage limit/);
  assert.deepEqual(h.metrics.map((m) => [m.tool, m.status]), [['claude', 'done']]);
  assert.ok(h.metrics[0].durationMs < 900, `waiting is not work: ${h.metrics[0].durationMs}`);
});

test('without a reset time it waits the set minutes; Resume now and Abort both end that', async (t) => {
  const h = limited(t, { claude: ['API Error: 429 rate_limit_error', 'API Error: 429 rate_limit_error'], limitCooldownMinutes: 7 });
  await h.runner.start(h.ws.id);
  await h.phase('cooldown');
  const { cooldown } = h.runner.view(h.ws.id);
  assert.equal(cooldown.known, false);
  assert.ok(Math.abs(cooldown.until - Date.now() - 7 * 60_000) < 5000);
  await h.runner.act(h.ws.id, 'resume');
  await until(() => h.calls('claude').length === 2 && h.runner.view(h.ws.id)?.phase === 'cooldown', 'the second wait');
  const seen = [];
  const { emit } = h.runner;
  h.runner.emit = (...args) => {
    seen.push(h.runner.view(h.ws.id));
    emit(...args);
  };
  await h.runner.act(h.ws.id, 'abort');
  assert.equal(h.step.status, 'aborted');
  assert.ok(seen.length && seen.every((run) => run?.phase !== 'cooldown' || run.cooldown), 'a run that is waiting always says for what');
  assert.equal(h.runner.view(h.ws.id), null);
});

test('failover hands the step to the other CLI with a banner, and heals with the CLI that took over', async (t) => {
  const h = limited(t, { claude: ["You've hit your session limit"], limitPolicy: 'failover', step: { check: 'if exist healed (exit 0) else (echo x> healed& exit 1)' } });
  await h.runner.start(h.ws.id);
  await h.phase(null);
  assert.deepEqual([h.step.status, h.step.tool, h.step.takenOverBy, h.step.healAttempts], ['done', 'claude', 'agy', 1], h.step.error);
  assert.deepEqual([h.calls('claude').length, h.calls('agy').length], [1, 2]);
  const [takeover, heal] = h.calls('agy').map((c) => c.prompt);
  assert.match(takeover, /^\[TAKING OVER\]\nClaude Code was working[\s\S]*@name job/);
  assert.match(heal, /check gate failed/);
  const sections = await h.sections();
  assert.ok(sections.includes('Failover · Antigravity · Claude Code is out of quota'), sections.join('\n'));
  assert.ok(sections.includes('Auto-heal 1 of 1 · Antigravity'));
  assert.deepEqual(h.metrics.map((m) => [m.tool, m.status, m.autoHealCount]), [['claude', 'limited', 0], ['agy', 'done', 1]]);
});

test('with both CLIs out of quota it waits for whichever comes back first; an ordinary failure is not retried', async (t) => {
  const h = limited(t, { claude: ['usage limit reached, resets in 1 hour'], agy: ['RESOURCE_EXHAUSTED, resets in 1s'], limitPolicy: 'failover' });
  await h.runner.start(h.ws.id);
  await h.phase('cooldown');
  assert.equal(h.runner.view(h.ws.id).cooldown.tool, 'agy');
  await h.phase(null);
  assert.deepEqual([h.step.status, h.calls('claude').length, h.calls('agy').length], ['done', 1, 2]);

  const plain = limited(t, { claude: ['TypeError: x is not a function'], limitPolicy: 'failover' });
  await plain.runner.start(plain.ws.id);
  await plain.phase('blocked');
  assert.deepEqual([plain.step.status, plain.calls('agy').length], ['failed', 0]);
});

test('telemetry adds up per CLI and per space, and survives a restart and a broken file', (t) => {
  const file = path.join(tempDir(t), 'metrics.json');
  const metrics = new Metrics(file);
  const run = (tool, status, durationMs, extra = {}) => metrics.record({ workspaceId: 'w1', source: 'step', title: 'x', tool, startedAt: Date.now(), durationMs, status, stats: { turns: 2, inputTokens: 1000, cacheTokens: 750, outputTokens: 100, costUsd: tool === 'claude' ? 0.5 : null }, ...extra });
  run('claude', 'done', 1000);
  run('claude', 'done', 3000, { autoHealCount: 2 });
  run('claude', 'failed', 9000);
  run('claude', 'aborted', 5);
  run('agy', 'done', 2000, { workspaceId: 'w2' });
  run('agy', 'limited', 100, { stats: null });
  run('shell', 'done', 1, { stats: null });
  run('agy', 'done', 1, { startedAt: Date.now() - 40 * 86_400_000 });
  const workspaces = [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }, { id: 'w3', name: 'Unused' }];
  const { total, tools, spaces, recent } = new Metrics(file).report({ days: 30, workspaces });
  const { claude, agy } = tools;
  assert.deepEqual([total.runs, claude.runs, agy.runs], [6, 4, 2], 'shell and older runs are left out');
  assert.deepEqual([claude.passRate, agy.passRate, claude.healSaves, claude.healAttempts, claude.medianMs], [2 / 3, 1, 1, 2, 2000]);
  assert.deepEqual([claude.inputTokens, claude.outputTokens, claude.cacheRate, claude.tokensPerPass, claude.costUsd, agy.costUsd, agy.limited], [4000, 400, 0.75, 2200, 2, null, 1]);
  assert.deepEqual(spaces.map((s) => [s.name, s.tools.claude.runs, s.tools.agy.runs]), [['One', 4, 1], ['Two', 0, 1]]);
  assert.deepEqual(recent.claude.map((r) => r.durationMs), [1000, 3000, 9000, 5]);
  assert.equal(new Metrics(file).report({ workspaceId: 'w2', workspaces }).total.runs, 1);
  assert.deepEqual([summarize([]).passRate, summarize([]).medianMs], [null, null]);
  fs.writeFileSync(file, '{ nope');
  assert.equal(new Metrics(file).runs.length, 0);
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.startsWith('metrics.json.corrupt-')), 'an unreadable file is kept');
});

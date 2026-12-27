import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { preview, summary } from '../server/mobile.mjs';
import { daemon, until } from './helpers.mjs';

const PHONE = '127.0.0.2';
const TAILNET = 'laptop.tail1234.ts.net';

async function pocket(t) {
  const h = await daemon(t, { interfaces: () => ({ Tailscale: [{ family: 'IPv4', internal: false, address: '100.64.0.7' }] }), remoteBind: () => PHONE });
  const send = (host, extra) => (method, route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(`http://${host}:${h.port}${route}`, { method, headers: { ...extra(), ...(method !== 'GET' && { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: /json/.test(res.headers['content-type']) ? JSON.parse(text) : null }));
    }).on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(body ?? {}));
  });
  h.phone = send(PHONE, () => ({ Host: `100.64.0.7:${h.port}` }));
  /** What `tailscale serve --bg 4321` does: it connects to 127.0.0.1 and passes the caller's own Host on. */
  h.served = send('127.0.0.1', () => ({ Host: TAILNET, 'X-Forwarded-Host': TAILNET, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '100.90.1.2' }));
  h.enable = async () => (await h.call('PATCH', '/companion', { enabled: true })).body;
  h.pairApp = async (via = h.phone) => {
    const { pin } = (await h.call('GET', '/companion')).body.enabled ? (await h.call('POST', '/companion/pin')).body : await h.enable();
    const res = await via('POST', '/api/mobile/pair', { pin: pin.code, deviceName: 'Pixel 9' });
    assert.equal(res.status, 200, res.text);
    return { ...res, auth: { Authorization: `Bearer ${res.body.token}` } };
  };
  return h;
}

test('the app pairs with a PIN and gets a token, which is stored only as a hash', async (t) => {
  const h = await pocket(t);
  const { pin } = await h.enable();
  assert.equal(pin.appLink, `relay://pair?url=${encodeURIComponent(`http://100.64.0.7:${h.port}`)}&pin=${pin.code}`);
  assert.equal((await h.phone('POST', '/api/mobile/pair', { pin: pin.code, deviceName: 'x'.repeat(61) })).status, 422);
  const paired = await h.phone('POST', '/api/mobile/pair', { pin: pin.code, deviceName: 'Pixel 9' });
  assert.deepEqual(Object.keys(paired.body), ['ok', 'token', 'deviceId', 'hostName']);
  assert.match(paired.body.token, /^relay_mob_[0-9a-f]{64}$/);
  assert.equal(paired.body.hostName, os.hostname());
  assert.match(paired.headers['set-cookie'][0], /^relay_companion=/);
  assert.equal((await h.phone('POST', '/api/mobile/pair', { pin: pin.code })).body.error.code, 'PIN_EXPIRED', 'a PIN opens one session');

  const file = fs.readFileSync(path.join(h.dir, 'data.json'), 'utf8');
  assert.ok(!file.includes(paired.body.token) && file.includes('tokenHash'));
  const view = await h.call('GET', '/companion');
  assert.deepEqual(view.body.devices.map((d) => [d.id, d.name]), [[paired.body.deviceId, 'Pixel 9']]);
  assert.ok(!JSON.stringify(view.body).includes('tokenHash'));
});

test('app pairing shares the lockout of the browser PIN', async (t) => {
  const h = await pocket(t);
  const { pin } = await h.enable();
  const wrong = pin.code === '000000' ? '000001' : '000000';
  const guess = async (route, value) => (await h.phone('POST', route, { pin: value })).body.error?.code;
  for (const route of ['/api/mobile/pair', '/api/companion/pair', '/api/mobile/pair', '/api/companion/pair', '/api/mobile/pair']) assert.equal(await guess(route, wrong), 'PIN_WRONG');
  assert.equal(await guess('/api/mobile/pair', pin.code), 'PIN_LOCKED');
  assert.equal(await guess('/api/companion/pair', pin.code), 'PIN_LOCKED');
});

test('a bearer token opens what the cookie opens, no more, until it is revoked', async (t) => {
  const h = await pocket(t);
  const { auth, body } = await h.pairApp();
  assert.equal((await h.phone('GET', '/api/mobile/summary')).status, 401);
  for (const bad of ['Bearer', 'Bearer relay_mob_', `Bearer relay_mob_${'0'.repeat(64)}`, `Basic ${body.token}`, `Bearer ${body.token}0`]) assert.equal((await h.phone('GET', '/api/state', null, { Authorization: bad })).status, 401, bad);
  assert.equal((await h.phone('GET', '/api/state', null, auth)).status, 200);
  assert.equal((await h.phone('GET', '/api/companion', null, auth)).body.error.code, 'COMPUTER_ONLY');

  // Opening the page with the token hands a WebView the cookie that its own requests need.
  const page = await h.phone('GET', '/', null, auth);
  assert.match(page.text, /name="relay-mode" content="companion"/);
  const cookie = page.headers['set-cookie'][0].split(';')[0];
  assert.equal((await h.phone('GET', '/api/state', null, { Cookie: cookie })).status, 200);
  assert.equal((await h.phone('GET', '/', null, { Cookie: cookie })).headers['set-cookie'], undefined);

  const device = h.app.store.data.companion.devices[0];
  device.expiresAt = Date.now() + 3600_000;
  await h.phone('GET', '/api/mobile/summary', null, auth);
  assert.ok(device.expiresAt > Date.now() + 29 * 24 * 3600_000, 'use keeps the app signed in');

  await h.restart();
  assert.equal((await h.phone('GET', '/api/mobile/summary', null, auth)).status, 200, 'the token survives a restart');
  assert.equal((await h.call('DELETE', '/companion/devices')).body.devices.length, 0);
  for (const headers of [auth, { Cookie: cookie }]) assert.equal((await h.phone('GET', '/api/mobile/summary', null, headers)).status, 401);
  assert.match((await h.phone('GET', '/', null, auth)).text, /content="pair"/);
});

test('an expired token is refused', async (t) => {
  const h = await pocket(t);
  const { auth } = await h.pairApp();
  h.app.store.data.companion.devices[0].expiresAt = Date.now() - 1;
  assert.equal((await h.phone('GET', '/api/mobile/summary', null, auth)).status, 401);
});

test('the summary follows a run, and its approval is answered with the token', async (t) => {
  const h = await pocket(t);
  const { auth } = await h.pairApp();
  const get = async () => (await h.phone('GET', '/api/mobile/summary', null, auth)).body;
  const idle = await get();
  assert.deepEqual([idle.hostName, idle.activeWorkspace, idle.runner, idle.pendingApprovals, idle.recentEvents], [os.hostname(), { id: h.ws.id, name: 'Space', branch: 'main' }, { active: false, activeStepName: null, status: 'idle', elapsedMs: 0, progress: { done: 0, total: 0 } }, [], []]);
  assert.equal(typeof idle.uptimeSeconds, 'number');

  let rings = 0;
  const bell = http.get(`http://${PHONE}:${h.port}/api/events?topics=notice`, { headers: { Host: `100.64.0.7:${h.port}`, ...auth } }, (res) => res.setEncoding('utf8').on('data', (d) => {
    assert.ok(!/event: (?!notice)/.test(d), d);
    if (d.includes('event: notice')) rings++;
  }).on('error', () => {}));
  bell.on('error', () => {});
  t.after(() => bell.destroy());
  await until(() => bell.res, 'the stream');

  const ask = (command) => h.step(`@hook ${JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command } })}`, { title: 'Clean up' });
  await ask('rm x');
  await h.step('second', { title: 'Next' });
  await h.run();
  const busy = await until(async () => { const s = await get(); return s.pendingApprovals.length && s; }, 'an approval');
  assert.deepEqual([busy.runner.active, busy.runner.activeStepName, busy.runner.status, busy.runner.progress], [true, 'Clean up', 'running', { done: 0, total: 2 }]);
  const [approval] = busy.pendingApprovals;
  assert.deepEqual([approval.toolName, approval.commandPreview, approval.stepName, typeof approval.createdAt], ['Bash', 'rm x', 'Clean up', 'number']);
  assert.ok(rings > 0, 'the bell rang');

  const resolve = (decision, headers = auth) => h.phone('POST', `/api/mobile/hooks/${approval.id}/resolve`, { decision }, headers);
  assert.equal((await resolve('allow', {})).status, 401);
  assert.equal((await resolve('maybe')).status, 422);
  assert.deepEqual((await resolve('allow')).body, { ok: true, decision: 'allow' });
  assert.equal((await resolve('deny')).body.error.code, 'APPROVAL_GONE');
  await h.idle();
  const after = await get();
  assert.deepEqual(after.recentEvents.map((e) => [e.type, e.title, e.body]), [['queue-done', 'Space', ''], ['step-done', 'Next', 'Space'], ['step-done', 'Clean up', 'Space']]);
  assert.equal(new Set(after.recentEvents.map((e) => e.id)).size, 3);
  assert.ok(after.recentEvents.every((e, i, all) => !i || e.ts < all[i - 1].ts), 'newest first, and no two at the same time');
});

test('the queue can be paused, continued and aborted with the token', async (t) => {
  const h = await pocket(t);
  const { auth } = await h.pairApp();
  const act = (action, workspaceId = h.ws.id, headers = auth) => h.phone('POST', '/api/mobile/queue/action', { action, workspaceId }, headers);
  const status = async () => (await h.phone('GET', '/api/mobile/summary', null, auth)).body.runner.status;
  await h.step('@sleep 400', { title: 'One' });
  const two = await h.step('@sleep 60000', { title: 'Two' });
  assert.equal((await act('start', h.ws.id, {})).status, 401);
  assert.deepEqual([(await act('explode')).status, (await act('start', 'nope')).status, (await act('pause')).body.error.code], [422, 404, 'NO_RUN']);
  assert.deepEqual((await act('start')).body, { ok: true, status: 'running' });
  assert.equal((await act('start')).body.error.code, 'RUN_ACTIVE');
  assert.deepEqual((await act('pause')).body, { ok: true, status: 'pausing' });
  await until(async () => (await status()) === 'paused', 'the pause');
  assert.equal((await act('start')).status, 200, 'start continues a paused queue');
  await until(() => h.saved(two.id).status === 'running', 'step two');
  assert.deepEqual((await act('abort')).body, { ok: true, status: 'idle' });
  assert.equal(h.saved(two.id).status, 'aborted');
  await act('start');
  await until(() => h.saved(two.id).status === 'running', 'step two again');
  assert.equal(h.app.runner.view(h.ws.id).stepId, two.id, 'a finished step does not run again');
  await act('abort');
});

test('whatever comes through tailscale serve is a phone, even when it claims to be this computer', async (t) => {
  const h = await pocket(t);
  assert.equal((await h.served('GET', '/api/state')).body.error.code, 'COMPANION_OFF');
  const { auth, headers } = await h.pairApp(h.served);
  assert.match(headers['set-cookie'][0], /; Secure$/);
  assert.equal((await h.served('GET', '/api/mobile/summary', null, auth)).status, 200);
  assert.equal((await h.served('GET', '/api/mobile/summary')).status, 401);
  assert.equal((await h.served('POST', '/api/system/shutdown', {}, auth)).body.error.code, 'COMPUTER_ONLY');
  assert.equal((await h.served('POST', '/api/mobile/queue/action', {}, { ...auth, Origin: `https://${TAILNET}` })).status, 422);
  assert.equal((await h.served('POST', '/api/mobile/queue/action', {}, { ...auth, Origin: 'https://evil.ts.net' })).status, 403);
  // serve routes by TLS name and passes Host on as sent, so a tailnet peer can write anything into it.
  for (const host of [`127.0.0.1:${h.port}`, `localhost:${h.port}`, 'evil.example']) assert.equal((await h.served('GET', '/api/state', null, { ...auth, Host: host })).body.error.code, 'FORBIDDEN_HOST', host);
  assert.equal((await h.served('GET', '/', null, { Host: `127.0.0.1:${h.port}` })).status, 403);

  const { pin } = (await h.call('POST', '/companion/pin')).body;
  const wrong = pin.code === '000000' ? '000001' : '000000';
  const from = (ip, value) => h.served('POST', '/api/mobile/pair', { pin: value }, { 'X-Forwarded-For': ip });
  for (let i = 0; i < 5; i++) await from('100.90.6.6', wrong);
  assert.equal((await from('100.90.6.6', wrong)).body.error.code, 'PIN_LOCKED');
  assert.equal((await from('100.90.7.7', pin.code)).status, 200, 'one peer cannot lock out another');
});

test('a summary stays under 2 KB, and a shortened command says so', () => {
  assert.equal(preview('a\n b\u202e\u0000c'), 'a b\ufffd\ufffdc');
  assert.match(preview('x'.repeat(1000)), /^x{240} … \+760 more characters$/);
  const wide = '界'.repeat(300);
  const full = summary({
    hostName: wide, uptimeSeconds: 1e6, branch: wide,
    workspace: { id: 'w'.repeat(36), name: wide, steps: [{ id: 's', title: wide, enabled: true, status: 'running', startedAt: 1 }] },
    run: { phase: 'running', stepId: 's', startedAt: 1 },
    approvals: Array.from({ length: 30 }, (_, i) => ({ id: String(i).padStart(36, '0'), tool: 'Bash', command: wide, title: wide, requestedAt: i })),
    events: Array.from({ length: 30 }, (_, i) => ({ id: String(i), type: 'step-failed', title: wide, body: wide, ts: i })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(full)) < 2048);
  assert.equal(full.pendingApprovals[0].id, '0'.repeat(36), 'the oldest request is the last to be left out');
});

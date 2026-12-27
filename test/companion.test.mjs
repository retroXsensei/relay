import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { addresses } from '../server/companion.mjs';
import { qrMatrix } from '../server/qr.mjs';
import { daemon, until } from './helpers.mjs';

const PHONE = '127.0.0.2'; // a second loopback address stands in for the Tailscale one, so nothing leaves this computer
const cgnat = (address) => [{ family: 'IPv4', internal: false, address }];

/** The daemon believes it has a private address. Only the listener is redirected, to loopback. */
async function pocket(t) {
  const h = await daemon(t, { interfaces: () => ({ Tailscale: cgnat('100.64.0.7') }), remoteBind: () => PHONE });
  const base = `http://${PHONE}:${h.port}`;
  /** fetch() cannot set Host, and the daemon must see the address the phone typed. */
  h.phone = (method, route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(base + route, { method, headers: { Host: `100.64.0.7:${h.port}`, ...(method !== 'GET' && { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: /json/.test(res.headers['content-type']) ? JSON.parse(text) : null }));
    }).on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(body ?? {}));
  });
  h.enable = async () => (await h.call('PATCH', '/companion', { enabled: true })).body;
  h.pair = async (pin) => (await h.phone('POST', '/api/companion/pair', { pin })).headers['set-cookie']?.[0];
  return h;
}

test('it is off by default, and turning it on picks Tailscale first', async (t) => {
  const h = await pocket(t);
  const refused = () => new Promise((resolve) => net.connect(h.port, PHONE).on('connect', function () { this.destroy(); resolve(false); }).on('error', () => resolve(true)));
  assert.ok(await refused(), 'nothing listens beyond 127.0.0.1');
  assert.equal((await h.call('GET', '/companion')).body.enabled, false);
  const on = await h.enable();
  assert.deepEqual([on.listening, on.address, on.tailscale, on.url, /^\d{6}$/.test(on.pin.code), on.pin.qr.size], [true, '100.64.0.7', true, `http://100.64.0.7:${h.port}/`, true, 37]);
  assert.equal((await h.call('PATCH', '/companion', { enabled: true, address: '8.8.8.8' })).status, 422);
  await h.call('PATCH', '/companion', { enabled: false });
  assert.ok(await refused());
  assert.deepEqual(addresses({ lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }], wifi: cgnat('192.168.0.5'), wan: cgnat('100.200.0.1'), ts: cgnat('100.101.2.3') }).map((a) => a.address), ['100.101.2.3', '192.168.0.5'], 'public addresses are never offered');
});

test('nothing under /api answers a phone before the PIN, and only phone routes after it', async (t) => {
  const h = await pocket(t);
  const { pin } = await h.enable();
  for (const [method, route] of [['GET', '/api/state'], ['GET', '/api/events'], ['GET', '/api/health'], ['GET', '/api/companion'], ['POST', '/api/system/shutdown'], ['POST', '/api/hooks/claude'], ['POST', `/api/workspaces/${h.ws.id}/run`], ['GET', '/api/nope']]) {
    const res = await h.phone(method, route);
    assert.deepEqual([res.status, res.body.error.code], [401, 'NOT_PAIRED'], route);
  }
  assert.equal((await h.phone('GET', '/api/state', null, { Host: `127.0.0.1:${h.port}` })).status, 403, 'a phone cannot pose as this computer');

  const cookie = await h.pair(pin.code);
  assert.match(cookie, /^relay_companion=[^;]+; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
  const as = (value) => ({ Cookie: value.split(';')[0] });
  const step = await h.step('secret prompt', { title: 'Visible title' });
  const state = await h.phone('GET', '/api/state', null, as(cookie));
  assert.equal(state.status, 200);
  assert.ok(state.text.includes('Visible title'));
  for (const hidden of ['secret prompt', 'claudeArgs', 'repoDir', pin.code]) assert.ok(!state.text.includes(hidden), hidden);
  for (const [method, route] of [['POST', `/api/workspaces/${h.ws.id}/steps`], ['PATCH', `/api/workspaces/${h.ws.id}`], ['GET', '/api/companion'], ['POST', '/api/companion/pin'], ['POST', '/api/system/shutdown'], ['POST', `/api/steps/${step.id}/rollback`]]) {
    assert.equal((await h.phone(method, route, {}, as(cookie))).body.error.code, 'COMPUTER_ONLY', route);
  }
  assert.equal((await h.phone('POST', `/api/workspaces/${h.ws.id}/run`, {}, as(cookie))).status, 200);
  await h.idle();
  assert.equal(h.saved(step.id).status, 'done');

  const [id, expires, signature] = as(cookie).Cookie.split('=')[1].split('.');
  for (const forged of [`${id}.${Number(expires) + 1}.${signature}`, `${id}.${expires}.${'A'.repeat(signature.length)}`, `${id}.${expires}`, 'x']) {
    assert.equal((await h.phone('GET', '/api/state', null, { Cookie: `relay_companion=${forged}` })).status, 401);
  }
  assert.equal(await h.pair(pin.code), undefined, 'a PIN opens one session');
});

test('wrong PINs are limited per address, and too many of them kill the PIN', async (t) => {
  const h = await pocket(t);
  const { pin } = await h.enable();
  const wrong = pin.code === '000000' ? '000001' : '000000';
  const guess = async (value) => (await h.phone('POST', '/api/companion/pair', { pin: value })).body.error?.code;
  assert.deepEqual([await guess(undefined), await guess(['0']), await guess(wrong), await guess(wrong), await guess(wrong)], Array(5).fill('PIN_WRONG'));
  assert.equal(await guess(wrong), 'PIN_LOCKED');
  assert.equal(await guess(pin.code), 'PIN_LOCKED', 'the right PIN does not get through a lockout either');
  const next = (await h.call('POST', '/companion/pin')).body.pin;
  assert.ok(await h.pair(next.code), 'a new PIN from the computer ends the lockout');

  await h.call('POST', '/companion/pin');
  const { companion } = h.app;
  for (let i = 0; i < 10; i++) assert.throws(() => companion.pair({ pin: 'x' }, { address: `10.0.0.${i}` }), { code: 'PIN_WRONG' });
  assert.throws(() => companion.pair({ pin: 'x' }, { address: '10.0.0.99' }), { code: 'PIN_EXPIRED' });
  companion.newPin();
  companion.pin.expiresAt = Date.now() - 1;
  assert.throws(() => companion.pair({ pin: 'x' }, { address: '10.0.0.1' }), { code: 'PIN_EXPIRED' });
});

test('a phone can approve, steer and is signed out at once, live stream included', async (t) => {
  const h = await pocket(t);
  const { pin } = await h.enable();
  const auth = { Cookie: (await h.pair(pin.code)).split(';')[0] };
  let closed = false;
  const stream = http.get(`http://${PHONE}:${h.port}/api/events`, { headers: { Host: `100.64.0.7:${h.port}`, ...auth } }, (res) => res.on('data', () => {}).on('error', () => {}).on('close', () => (closed = true)));
  stream.on('error', () => (closed = true));
  await h.step(`@hook ${JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm x' } })}`);
  await h.run();
  const request = await until(() => h.app.hooks.view().approvals[0], 'an approval');
  assert.equal((await h.phone('POST', `/api/approvals/${request.id}`, { decision: 'deny' }, auth)).status, 200);
  await h.idle();
  const sessions = [];
  for (const tool of ['claude', 'agy']) sessions.push((await h.call('POST', '/sessions', { workspaceId: h.ws.id, tool, prompt: 'x' })).body.id);
  const channel = (await h.call('POST', '/channels', { sessionIds: sessions })).body;
  assert.deepEqual((await h.phone('POST', `/api/channels/${channel.id}/human`, { body: '@all stop refactoring' }, auth)).body, { ok: true });
  await until(() => sessions.every((id) => h.app.sessions.get(id).turns === 1 && h.app.sessions.get(id).state === 'idle'), 'both agents to be told');

  const [device] = (await h.call('GET', '/companion')).body.devices;
  assert.equal((await h.call('DELETE', `/companion/devices/${device.id}`)).body.devices.length, 0);
  await until(() => closed, 'the stream to be cut');
  assert.equal((await h.phone('GET', '/api/state', null, auth)).status, 401);
});

test('the QR code stays the one that was checked with a scanner', () => {
  const code = qrMatrix('http://100.101.102.103:4321/#pair=123456');
  assert.equal(code.length, 29);
  assert.equal(createHash('sha256').update(code.map((r) => r.join('')).join()).digest('hex').slice(0, 16), 'c808d3016968f24e');
  assert.throws(() => qrMatrix('x'.repeat(85)), RangeError);
});

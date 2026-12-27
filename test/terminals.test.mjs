import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { daemon, until } from './helpers.mjs';

const PHONE = '127.0.0.2';
const TAILNET = 'laptop.tail1234.ts.net';
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Answers the console's opening question the way xterm.js does; without that it holds back its output for a while. */
async function attach(h, id, headers = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${h.port}/api/terminals/${id}/socket`, { headers });
  const view = { socket, text: '', types: [], closed: false, send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)), type: (data) => view.send({ type: 'input', data }) };
  socket.on('message', (raw) => {
    const { type, data } = JSON.parse(raw);
    view.types.push(type);
    view.text += data;
    if (type === 'output' && data.includes('\x1b[c')) view.type('\x1b[?1;2c');
  });
  socket.on('close', (code) => (view.closed = code));
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  return view;
}

const open = async (h, body) => {
  const res = await h.call('POST', '/terminals', { workspaceId: h.ws.id, ...body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

test('a terminal is a live PowerShell in the repo that survives its window', async (t) => {
  const h = await daemon(t);
  const { id, cwd } = await open(h);
  assert.equal(cwd, h.repo);
  const first = await attach(h, id);
  await until(() => first.text.includes(`PS ${h.repo}>`), 'the prompt');
  first.type('Write-Output "sum $(40+2)"\r');
  await until(() => first.text.includes('sum 42'), 'the output');
  first.send({ type: 'resize', cols: 91, rows: 33 });
  first.type('Write-Output "w$($Host.UI.RawUI.WindowSize.Width)"\r');
  await until(() => first.text.includes('w91'), 'the new size');
  first.type('ping -t 127.0.0.1\r');
  await until(() => /127\.0\.0\.1.*bytes=32/.test(first.text), 'a running program');
  first.type('\x03');
  await until(() => /Control-C[^]*PS /.test(first.text), 'Ctrl+C to stop it');
  first.type('Write-Output "after $(1+1)"\r');
  await until(() => first.text.includes('after 2'), 'the prompt after Ctrl+C');
  first.socket.terminate();

  const second = await attach(h, id);
  await until(() => second.text.includes('sum 42') && second.text.includes('after 2'), 'the replay');
  assert.equal(second.types[0], 'replay', 'a replay is marked, so that its questions are not answered twice');

  const state = (await h.call('GET', '/state')).body.terminals;
  assert.deepEqual(state.map((x) => [x.id, x.folder, x.cwd]), [[id, 'repo', h.repo]]);
});

test('closing a terminal, its space or the daemon ends the shell and what runs in it', async (t) => {
  const h = await daemon(t);
  const launch = await open(h, { folder: 'launch' });
  assert.equal(launch.cwd, h.dir);
  const pid = (id) => h.app.terminals.all.get(id).pty.pid;
  const view = await attach(h, launch.id);
  const file = path.join(h.dir, 'child');
  await until(() => view.text.includes('PS '), 'the prompt');
  view.type(`node -e "require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)" "${file}"\r`);
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8'), 'the program in the shell');
  const child = Number(fs.readFileSync(file, 'utf8'));
  const shell = pid(launch.id);
  assert.equal((await h.call('DELETE', `/terminals/${launch.id}`)).status, 200);
  await until(() => view.closed && !alive(shell) && !alive(child), 'both to end');
  assert.equal((await h.call('DELETE', `/terminals/${launch.id}`)).body.error.code, 'TERMINAL_NOT_FOUND');

  const own = await open(h);
  const typed = await attach(h, own.id);
  await until(() => typed.text.includes('PS '), 'the prompt');
  typed.type('exit\r');
  await until(() => typed.closed === 1000 && !h.app.terminals.all.size, 'exit to close it');

  const other = (await h.call('POST', '/workspaces', { name: 'Other', launchDir: h.dir })).body;
  const theirs = pid((await open(h, { workspaceId: other.id })).id);
  await h.call('DELETE', `/workspaces/${other.id}`);
  await until(() => !alive(theirs), 'the shell of a removed space to end');

  const last = pid((await open(h)).id);
  await h.app.close();
  assert.ok(!alive(last), 'shutdown waits for the shells');
});

test('bad input is refused', async (t) => {
  const h = await daemon(t);
  for (const body of [{ folder: 'C:\\' }, { cols: 0 }, { cols: '80' }, { rows: 1e6 }]) assert.equal((await h.call('POST', '/terminals', { workspaceId: h.ws.id, ...body })).status, 422, JSON.stringify(body));
  assert.equal((await h.call('POST', '/terminals', { workspaceId: 'nope' })).status, 404);
  const { id } = await open(h);
  for (const message of ['nonsense', '{}', '{"type":"input","data":5}', '{"type":"resize","cols":-1,"rows":5}']) {
    const view = await attach(h, id);
    view.send(message);
    await until(() => view.closed, `${message} to close the socket`);
    assert.equal(view.closed, 1008);
  }
  assert.ok(h.app.terminals.all.has(id), 'the shell itself is not affected');
});

test('the socket has the same guard as the API: this computer only, never another origin, never a phone', async (t) => {
  const h = await daemon(t, { interfaces: () => ({ Tailscale: [{ family: 'IPv4', internal: false, address: '100.64.0.7' }] }), remoteBind: () => PHONE });
  const { id } = await open(h);
  /** @returns {Promise<[number, string]>} the status and error code of an upgrade; 101 means it got a shell */
  const upgrade = (headers = {}, { host = '127.0.0.1', target = id } = {}) => new Promise((resolve, reject) => {
    const req = http.get(`http://${host}:${h.port}/api/terminals/${target}/socket`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('error', reject).on('upgrade', (res, socket) => { socket.destroy(); resolve([101, 'OPEN']); }).on('response', (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve([res.statusCode, JSON.parse(text).error.code]));
    });
  });
  const here = `127.0.0.1:${h.port}`;
  assert.deepEqual(await upgrade({ Origin: `http://${here}`, 'Sec-Fetch-Site': 'same-origin' }), [101, 'OPEN']);
  assert.deepEqual(await upgrade({}, { target: 'nope' }), [404, 'TERMINAL_NOT_FOUND']);
  assert.deepEqual(await upgrade({ Origin: 'https://evil.example' }), [403, 'FORBIDDEN_ORIGIN']);
  assert.deepEqual(await upgrade({ Origin: 'null' }), [403, 'FORBIDDEN_ORIGIN']);
  assert.deepEqual(await upgrade({ Origin: `http://localhost:${h.port + 1}` }), [403, 'FORBIDDEN_ORIGIN'], 'another program on this computer');
  assert.deepEqual(await upgrade({ 'Sec-Fetch-Site': 'cross-site' }), [403, 'FORBIDDEN_ORIGIN']);
  assert.deepEqual(await upgrade({ Host: `evil.example:${h.port}` }), [403, 'FORBIDDEN_HOST'], 'DNS rebinding');

  const served = { Host: TAILNET, 'X-Forwarded-Host': TAILNET, 'X-Forwarded-For': '100.90.1.2' };
  const phone = { Host: `100.64.0.7:${h.port}` };
  assert.deepEqual(await upgrade(served), [403, 'COMPANION_OFF']);
  const { pin } = (await h.call('PATCH', '/companion', { enabled: true })).body;
  assert.deepEqual(await upgrade(served), [401, 'NOT_PAIRED']);
  assert.deepEqual(await upgrade(phone, { host: PHONE }), [401, 'NOT_PAIRED']);
  assert.deepEqual(await upgrade({ ...phone, Cookie: 'relay_companion=a.9999999999999.b' }, { host: PHONE }), [401, 'NOT_PAIRED']);

  const { token } = await new Promise((resolve, reject) => {
    const req = http.request(`http://${PHONE}:${h.port}/api/mobile/pair`, { method: 'POST', headers: { ...phone, 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve(JSON.parse(text)));
    }).on('error', reject);
    req.end(JSON.stringify({ pin: pin.code, deviceName: 'Pixel' }));
  });
  assert.ok(token);
  const paired = { Authorization: `Bearer ${token}` };
  assert.deepEqual(await upgrade({ ...phone, ...paired }, { host: PHONE }), [403, 'COMPUTER_ONLY']);
  assert.deepEqual(await upgrade({ ...served, ...paired }), [403, 'COMPUTER_ONLY']);
  const asPhone = (method, route, body) => new Promise((resolve, reject) => {
    const req = http.request(`http://${PHONE}:${h.port}/api${route}`, { method, headers: { ...phone, ...paired, ...(body && { 'Content-Type': 'application/json' }) } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  assert.equal((await asPhone('POST', '/terminals', { workspaceId: h.ws.id })).body.error.code, 'COMPUTER_ONLY');
  assert.equal((await asPhone('GET', '/state')).body.terminals, undefined, 'a phone is not told about them either');
  const step = await h.step('@exit 1');
  assert.equal((await asPhone('POST', `/steps/${step.id}/continue`, {})).body.error.code, 'NOT_CONTINUABLE', 'Continue runs only what is already there, so a phone may use it');
});

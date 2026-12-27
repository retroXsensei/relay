import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRelay } from '../server/index.mjs';
import { mockResolve, tempDir, until } from './helpers.mjs';

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

async function relay(t) {
  let app;
  t.after(() => app?.close());
  const dir = tempDir(t);
  const port = await freePort();
  app = await createRelay({ port, dataFile: path.join(dir, 'data.json'), logDir: path.join(dir, 'logs'), workspaceRoot: dir, resolve: mockResolve });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  return { dir, port, base, call, app };
}

// fetch() will not send a forged Host header, so this uses the raw client.
const rawGet = (port, url, headers) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: url, headers }, (res) => resolve(res.resume().statusCode)).on('error', reject));

test('health, CRUD, a run over SSE, and shutdown that frees the port', async (t) => {
  const { dir, port, base, call } = await relay(t);
  const health = await call('GET', '/api/health');
  assert.deepEqual([health.body.ok, health.body.pid, health.body.activeRuns], [true, process.pid, 0]);

  const ws = (await call('POST', '/api/workspaces', { name: 'Live', launchDir: dir })).body;
  const step = (await call('POST', `/api/workspaces/${ws.id}/steps`, { title: 'Hi', prompt: '@name sse' })).body;

  const stream = await fetch(`${base}/api/events`);
  let received = '';
  const reading = (async () => {
    for await (const chunk of stream.body) received += Buffer.from(chunk).toString('utf8');
  })().catch(() => {});
  assert.equal((await call('POST', `/api/workspaces/${ws.id}/run`)).status, 200);
  await until(() => received.includes('"queue-done"'), 'queue-done over SSE');
  assert.match(received, /event: state\n/);
  assert.match(received, /event: log\ndata: .*agent says sse/);
  const log = await call('GET', `/api/workspaces/${ws.id}/steps/${step.id}/log`);
  assert.ok(log.body.raw.includes('agent says sse'));

  assert.equal((await call('POST', '/api/system/shutdown')).body.ok, true);
  await reading;
  await until(() => fetch(`${base}/api/health`).then(() => false, () => true), 'the port to close');
  const again = net.createServer().listen(port, '127.0.0.1');
  await new Promise((resolve, reject) => again.once('listening', resolve).once('error', reject));
  again.close();
});

test('errors share one shape', async (t) => {
  const { call } = await relay(t);
  for (const [method, url, body, status, code] of [
    ['GET', '/api/nope', null, 404, 'NOT_FOUND'],
    ['POST', '/api/workspaces', { name: '' }, 422, 'VALIDATION_ERROR'],
    ['PATCH', '/api/workspaces/missing', {}, 404, 'WORKSPACE_NOT_FOUND'],
    ['POST', '/api/workspaces', [], 400, 'BAD_JSON'],
  ]) {
    const res = await call(method, url, body);
    assert.deepEqual([res.status, res.body.error.code], [status, code], url);
  }
});

test('other websites, forged hosts and path traversal are refused', async (t) => {
  const { port, call } = await relay(t);
  assert.equal((await call('POST', '/api/system/shutdown', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/system/shutdown', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(await rawGet(port, '/api/state', { Host: `evil.example:${port}` }), 403);
  assert.equal(await rawGet(port, '/..%2f..%2fdata.json', {}), 404);
  assert.equal(await rawGet(port, '/..%5c..%5cpackage.json', {}), 404);
  assert.equal((await call('GET', '/api/health')).status, 200);
});

test('skills and rollback endpoints answer, and health reports the CLIs', async (t) => {
  const { dir, call } = await relay(t);
  const folder = path.join(dir, '.claude', 'skills', 'local-one');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'SKILL.md'), '---\nname: local-one\ndescription: Here\n---\n');
  const found = await call('GET', `/api/skills?dir=${encodeURIComponent(dir)}`);
  assert.deepEqual(found.body.skills.filter((s) => s.scope === 'workspace').map((s) => [s.name, s.description]), [['local-one', 'Here']]);
  assert.equal((await call('GET', '/api/skills?dir=relative')).status, 422);
  assert.equal((await call('POST', '/api/steps/missing/rollback', { confirm: true })).body.error.code, 'STEP_NOT_FOUND');
  const ws = (await call('POST', '/api/workspaces', { name: 'W', launchDir: dir })).body;
  const step = (await call('POST', `/api/workspaces/${ws.id}/steps`, { title: 'Never ran', prompt: 'x' })).body;
  assert.equal((await call('GET', `/api/steps/${step.id}/rollback`)).body.error.code, 'NO_ANCHOR');
  const health = await until(async () => {
    const { body } = await call('GET', '/api/health');
    return body.clis.claude && body.clis.agy && body;
  }, 'CLI versions');
  assert.equal(health.clis.claude.version, '9.9.9');
});

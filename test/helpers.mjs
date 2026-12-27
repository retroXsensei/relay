import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRelay } from '../server/index.mjs';
import { Store } from '../server/store.mjs';
import { Runner } from '../server/runner.mjs';

export const mockResolve = () => ({ file: process.execPath, prefix: [path.join(import.meta.dirname, 'mock-agent.mjs')] });

export function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

export async function until(check, what = 'condition', ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export function harness(t, workspace = {}) {
  let runner;
  t.after(() => runner?.shutdown()); // hooks run in order: stop the runner before its folder is removed
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const store = new Store(path.join(dir, 'data.json'));
  const events = [];
  runner = new Runner({ store, logDir: path.join(dir, 'logs'), resolve: mockResolve, emit: (type, data) => type !== 'changed' && events.push({ type, ...data }) });
  const ws = store.addWorkspace({ name: 'Test', launchDir: dir, repoDir: repo, ...workspace });
  const add = (prompt, extra = {}) => store.addStep(ws.id, { title: 'Step', tool: 'claude', prompt, ...extra });
  const statuses = () => ws.steps.map((s) => s.status);
  const phase = (name) => until(() => (name ? runner.view(ws.id)?.phase === name : !runner.view(ws.id)), `phase ${name ?? 'finished'}, statuses ${statuses()}`);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const initGit = () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Relay Test');
    git('config', 'user.email', 'relay@test.invalid');
    git('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-qm', 'first');
  };
  return { dir, repo, store, runner, events, ws, add, statuses, phase, git, initGit };
}

export async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

/** A whole daemon with one space, whose repo folder is a git repo with one commit. */
export async function daemon(t, { workspace = {}, ...options } = {}) {
  let app;
  t.after(() => app?.close());
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  };
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Relay Test'], ['config', 'user.email', 'relay@test.invalid'], ['config', 'core.autocrlf', 'false']]) git(...args);
  write('a.txt', 'one\n');
  write('.gitignore', '.env\nnode_modules/\n*.local\n');
  git('add', '-A');
  git('commit', '-qm', 'first');
  const port = await freePort();
  const all = { port, dataFile: path.join(dir, 'data.json'), logDir: path.join(dir, 'logs'), workspaceRoot: dir, resolve: mockResolve, ...options };
  app = await createRelay(all);
  const url = `http://127.0.0.1:${port}`;
  const call = async (method, route, body, headers = {}, base = url) => {
    const res = await fetch(`${base}/api${route}`, { method, headers: { ...(method !== 'GET' && { 'Content-Type': 'application/json' }), ...headers }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const ws = (await call('POST', '/workspaces', { name: 'Space', launchDir: dir, repoDir: repo, claudeArgs: '-p', agyArgs: '', ...workspace })).body;
  const step = async (prompt, extra = {}) => (await call('POST', `/workspaces/${ws.id}/steps`, { title: 'Step', tool: 'claude', prompt, ...extra })).body;
  const saved = (id) => app.store.findStep(id).step;
  const run = () => call('POST', `/workspaces/${ws.id}/run`);
  const idle = () => until(() => !app.runner.runs.size, 'the queue to finish');
  const restart = async () => {
    await app.close();
    app = await createRelay(all);
    await until(() => fetch(`${url}/api/health`).then((r) => r.ok, () => false), 'the new daemon'); // fetch may first try a socket of the old one
  };
  return { get app() { return app; }, dir, repo, port, url, git, write, call, ws, step, saved, run, idle, restart };
}

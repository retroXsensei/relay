import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ApiError, Store, oneOf } from './store.mjs';
import { Runner } from './runner.mjs';
import { Sessions } from './sessions.mjs';
import { CollabBus } from './collabBus.mjs';
import { Lanes } from './worktrees.mjs';
import { HookBridge } from './hooks.mjs';
import { Metrics } from './metrics.mjs';
import { Companion } from './companion.mjs';
import { Events, summary } from './mobile.mjs';
import { Terminals } from './terminals.mjs';
import { rpc } from './mcp.mjs';
import { cliVersions } from './cli.mjs';
import { importPhases, listPhases, seedCanon } from './canon.mjs';
import { cachedSkills } from './skills.mjs';
import * as git from './git.mjs';

const HOST = '127.0.0.1';
const ROOT = path.resolve(import.meta.dirname, '..');
const MAX_BODY = 4 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const CSP = "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export function readPort(value = process.env.RELAY_PORT) {
  const port = Number(value || 4321);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`RELAY_PORT is not a valid port: ${value}`);
  return port;
}

export async function createRelay({ port = readPort(), dataFile = path.join(ROOT, 'data.json'), logDir = path.join(ROOT, 'logs'), workspaceRoot = path.dirname(ROOT), seed = seedCanon(workspaceRoot), resolve, interfaces, remoteBind = (address) => address, onShutdown = () => {} } = {}) {
  const store = new Store(dataFile, seed);
  const metrics = new Metrics(path.join(path.dirname(dataFile), 'metrics.json'));
  const clients = new Set();
  const canonDir = path.join(workspaceRoot, 'canon-queue');
  const dist = path.join(ROOT, 'client', 'dist');
  let cli = { claude: null, agy: null, checkedAt: 0 };
  let stateTimer = null;
  let dockTimer = null;
  let hooksTimer = null;

  const send = (client, type, data) => {
    // A stalled tab must not make the daemon buffer without limit; EventSource reconnects and gets fresh state.
    if (client.writableLength > 8 * 1024 * 1024) return client.destroy();
    client.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  /** A phone shows titles and progress. It has no use for prompts, folders or flags, so it does not get them. */
  const slim = {
    state: ({ workspaces, groups, daemon }) => ({
      workspaces: workspaces.map(({ id, name, run, steps }) => ({ id, name, run, steps: steps.map(slimStep) })),
      groups: groups.map(({ id, workspaceId, title, lanes }) => ({ id, workspaceId, title, lanes: lanes.map((lane) => ({ ...slimStep(lane), run: lane.run, changes: lane.changes })) })),
      daemon: { startedAt: daemon.startedAt },
    }),
    dock: ({ sessions: all, channels }) => ({ sessions: all.map(({ id, workspaceId, alias, tool, state: now, error, startedAt, endedAt, turns }) => ({ id, workspaceId, alias, tool, state: now, error, startedAt, endedAt, turns })), channels: channels.map(({ id, workspaceId, status, held, sessionIds, exchangeCount, maxExchanges }) => ({ id, workspaceId, status, held, sessionIds, exchangeCount, maxExchanges })) }),
    log: (batch) => ({ ...batch, raw: [] }), // the Raw terminal is a desktop view
  };
  const slimStep = ({ id, title, tool, enabled, status, startedAt, endedAt, error, healAttempts, takenOverBy }) => ({ id, title, tool, enabled, status, startedAt, endedAt, error, healAttempts, takenOverBy });
  const events = new Events();
  const wants = (client, type) => !client.topics || client.topics.includes(type);
  const broadcast = (type, data) => {
    if (type === 'notice' && data.kind !== 'approval') events.add(data, store.data.workspaces.find((w) => w.id === data.workspaceId)?.name);
    clients.forEach((client) => wants(client, type) && send(client, type, client.device && slim[type] ? slim[type](data) : data));
  };
  const state = () => ({
    workspaces: store.data.workspaces.map((ws) => ({ ...ws, run: runner.view(ws.id) })),
    groups: lanes.view(),
    cli,
    daemon: { pid: process.pid, port, node: process.version, startedAt: Math.round(Date.now() - process.uptime() * 1000) },
    canonQueue: listPhases(canonDir),
    terminals: terminals.view(),
  });
  const changed = () => {
    stateTimer ??= setTimeout(() => {
      stateTimer = null;
      broadcast('state', state());
    }, 30);
  };
  const terminals = new Terminals({ store, changed });
  const runner = new Runner({ store, logDir, resolve, emit: (type, data) => {
    if (type !== 'changed') return broadcast(type, data);
    changed();
    return bus.pumpAll();
  } });
  store.onChange = changed;

  /** Studio state is sent on its own: message feeds would otherwise ride along with every queue update. */
  const dock = () => ({ sessions: sessions.list, channels: bus.view() });
  const dockChanged = () => {
    dockTimer ??= setTimeout(() => {
      dockTimer = null;
      broadcast('dock', dock());
    }, 30);
  };
  const sessions = new Sessions({ store, runner, port, changed: dockChanged });
  const bus = new CollabBus({ store, sessions, runner, port, changed: dockChanged });
  const hooks = new HookBridge({ store, port, notice: (notice) => broadcast('notice', notice), changed: () => {
    hooksTimer ??= setTimeout(() => {
      hooksTimer = null;
      broadcast('hooks', hooks.view());
    }, 30);
  } });
  const lanes = new Lanes({ store, runner, sessions, changed });
  runner.guests = () => [...bus.busy(), ...lanes.busy()];
  runner.hooks = hooks;
  runner.onMetric = (run) => metrics.record(run);
  Object.assign(sessions, { hooks, onToolUse: (session, input) => bus.hook(session, input) });
  const companion = new Companion({ store, port, interfaces, listen: (address) => listen(address, true), onRevoke: (deviceId) => clients.forEach((client) => client.device === deviceId && client.destroy()) });
  const assertDockIdle = (ws) => {
    if (sessions.list.some((s) => s.workspaceId === ws && sessions.isWorking(s))) throw new ApiError(409, 'SESSION_BUSY', 'Stop the Studio sessions of this space first');
  };

  const refreshCli = async () => {
    cli = { ...cli, checkedAt: Date.now() };
    cli = await cliVersions(resolve);
    changed();
  };

  /** The space a phone should hear about first: one that waits for you, then one at work, then the last one that ran. */
  const mobileSummary = async () => {
    const approvals = hooks.pending();
    const spaces = store.data.workspaces;
    const ran = (ws) => Math.max(0, ...ws.steps.map((s) => s.startedAt ?? 0));
    const phase = (...phases) => spaces.find((ws) => phases.includes(runner.view(ws.id)?.phase));
    const workspace = spaces.find((ws) => runner.view(ws.id) && approvals.some((a) => a.workspaceId === ws.id)) ?? phase('running') ?? phase('blocked') ?? phase('paused', 'cooldown', 'delay') ?? [...spaces].sort((a, b) => ran(b) - ran(a))[0] ?? null;
    const branch = workspace && await git.git(workspace.repoDir, ['symbolic-ref', '--short', '-q', 'HEAD']);
    return summary({ hostName: os.hostname(), uptimeSeconds: Math.round(process.uptime()), workspace, branch: branch?.code === 0 ? branch.stdout.trim() : null, run: workspace && runner.view(workspace.id), approvals, events: events.list });
  };
  /** `start` goes on where the queue stands: it resumes a paused run, and otherwise begins at the first step that is not done. */
  const mobileAction = async ({ action, workspaceId }) => {
    oneOf(['pause', 'abort', 'start'])(action, 'action');
    const ws = store.workspace(workspaceId);
    const resume = { paused: 'resume', cooldown: 'resume', delay: 'start-now' }[runner.view(ws.id)?.phase];
    if (action !== 'start') await runner.act(ws.id, action);
    else if (resume) await runner.act(ws.id, resume);
    else if (runner.view(ws.id)?.phase === 'blocked') throw new ApiError(409, 'WRONG_PHASE', 'A step failed. Choose Retry or Skip in Relay.');
    else {
      const enabled = ws.steps.filter((s) => s.enabled);
      const next = enabled.findIndex((s) => s.status !== 'done');
      await runner.start(ws.id, next > 0 ? { fromStepId: enabled[next].id } : {});
    }
    const run = runner.view(ws.id);
    return { ok: true, status: !run ? 'idle' : run.pauseAfter ? 'pausing' : run.phase };
  };

  const repo = (query) => store.workspace(query.get('workspaceId')).repoDir;

  const openLog = ({ logFile }) => {
    if (!logFile || !fs.existsSync(logFile)) throw new ApiError(404, 'LOG_NOT_FOUND', 'There is no log file yet');
    spawn('explorer.exe', [logFile], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return { path: logFile };
  };
  const gone = (res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    return controller.signal;
  };

  /**
   * [method, pattern, handler, options]. Handlers return the JSON body; `undefined` means the handler answered by itself.
   * `phone` routes also answer a paired phone. That list is what a stolen phone could do, so it holds nothing that
   * writes a prompt, a command, a setting or a file.
   */
  const phone = { phone: true };
  const routes = [
    ['GET', '/api/health', () => ({ ok: true, app: 'relay', pid: process.pid, uptimeSeconds: Math.round(process.uptime()), activeRuns: runner.activeRuns, activeSessions: sessions.runs.size, activeLanes: lanes.runs.size, clis: { claude: cli.claude, agy: cli.agy } })],
    ['GET', '/api/state', ({ device }) => (device ? slim.state(state()) : state()), phone],
    ['GET', '/api/events', ({ req, res, device, query }) => {
      res.device = device?.id;
      res.topics = query.get('topics')?.split(','); // `?topics=notice` is a doorbell for the Android app: silent until something happens
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      clients.add(res);
      req.on('close', () => clients.delete(res));
      if (wants(res, 'state')) send(res, 'state', device ? slim.state(state()) : state());
      if (wants(res, 'dock')) send(res, 'dock', device ? slim.dock(dock()) : dock());
      if (wants(res, 'hooks')) send(res, 'hooks', hooks.view());
      res.flushHeaders();
      if (Date.now() - cli.checkedAt > 10 * 60_000) refreshCli();
    }, phone],
    ['POST', '/api/workspaces', ({ body }) => store.addWorkspace(body)],
    ['PATCH', '/api/workspaces/:ws', ({ ws, body }) => {
      if (body.repoDir !== undefined || body.launchDir !== undefined) {
        runner.assertIdle(ws);
        assertDockIdle(ws);
        lanes.assertNone(ws);
      }
      return store.updateWorkspace(ws, body);
    }],
    ['DELETE', '/api/workspaces/:ws', ({ ws }) => {
      runner.assertIdle(ws);
      assertDockIdle(ws);
      lanes.assertNone(ws);
      hooks.forget(ws);
      for (const channel of bus.list.filter((c) => c.workspaceId === ws)) bus.unlink(channel.id);
      for (const session of sessions.list.filter((s) => s.workspaceId === ws)) sessions.remove(session.id);
      terminals.closeAll(ws);
      store.removeWorkspace(ws);
      return { ok: true };
    }],
    ['PUT', '/api/workspaces/:ws/order', ({ ws, body }) => store.reorder(ws, body.stepIds)],
    ['POST', '/api/workspaces/:ws/steps', ({ ws, body }) => {
      const step = store.addStep(ws, body);
      runner.joinRun(ws, step.id);
      return step;
    }],
    ['PATCH', '/api/workspaces/:ws/steps/:step', ({ ws, step, body }) => {
      const updated = store.updateStep(ws, step, body);
      if (body.enabled !== undefined) runner.joinRun(ws, step);
      return updated;
    }],
    ['DELETE', '/api/workspaces/:ws/steps/:step', ({ ws, step }) => {
      runner.assertRemovable(ws, step);
      store.removeStep(ws, step);
      return { ok: true };
    }],
    ['POST', '/api/workspaces/:ws/steps/:step/duplicate', ({ ws, step }) => {
      const copy = store.duplicateStep(ws, step);
      runner.joinRun(ws, copy.id);
      return copy;
    }],
    ['GET', '/api/workspaces/:ws/steps/:step/log', ({ ws, step }) => runner.log(ws, step), phone],
    ['POST', '/api/workspaces/:ws/steps/:step/open-log', ({ ws, step }) => openLog(store.step(ws, step))],
    ['POST', '/api/workspaces/:ws/steps/:step/dock', ({ ws, step: id }) => {
      const step = store.step(ws, id);
      if (step.tool === 'shell') throw new ApiError(422, 'VALIDATION_ERROR', 'Shell steps cannot become Studio sessions');
      runner.assertRemovable(ws, id);
      const session = sessions.create(ws, { title: step.title, tool: step.tool, skills: step.skills, prompt: step.prompt });
      store.updateStep(ws, id, { enabled: false }); // kept in the queue, but it must not run twice
      runner.joinRun(ws, id);
      return session;
    }],
    ['POST', '/api/workspaces/:ws/run', ({ ws, body: { fromStepId, delayMinutes, skipCleanCheck } }) => runner.start(ws, { fromStepId, delayMinutes, skipCleanCheck }), phone],
    ['POST', '/api/workspaces/:ws/run/:action', ({ ws, action }) => {
      if (!['start-now', 'pause', 'unpause', 'resume', 'retry', 'skip', 'abort'].includes(action)) throw new ApiError(404, 'NOT_FOUND', 'Unknown run action');
      return runner.act(ws, action);
    }, phone],
    ['POST', '/api/workspaces/:ws/lanes', ({ ws, body }) => lanes.create(ws, body)],
    ['GET', '/api/groups/:group/compare', ({ group }) => lanes.compare(group)],
    ['GET', '/api/lanes/:lane/log', ({ lane }) => lanes.log(lane), phone],
    ['GET', '/api/lanes/:lane/diff', ({ lane }) => lanes.diff(lane)],
    ['POST', '/api/lanes/:lane/open-log', ({ lane }) => openLog(lanes.find(lane).lane)],
    ['POST', '/api/lanes/:lane/retry', ({ lane }) => lanes.retry(lane)],
    ['POST', '/api/lanes/:lane/resume', ({ lane }) => lanes.resume(lane), phone],
    ['POST', '/api/lanes/:lane/abort', async ({ lane, device }) => {
      const stopped = await lanes.abort(lane);
      return device ? { ok: true } : stopped;
    }, phone],
    ['POST', '/api/lanes/:lane/merge', ({ lane, body }) => lanes.merge(lane, body)],
    ['DELETE', '/api/lanes/:lane', ({ lane }) => lanes.discard(lane)],
    ['GET', '/api/workspaces/:ws/hooks', ({ ws }) => hooks.inspect(store.workspace(ws))],
    ['POST', '/api/workspaces/:ws/hooks', ({ ws }) => hooks.install(store.workspace(ws))],
    ['DELETE', '/api/workspaces/:ws/hooks', ({ ws }) => hooks.uninstall(store.workspace(ws))],
    ['POST', '/api/hooks/claude', ({ req, res, body }) => hooks.receive(req.headers['x-relay-hook-token'], body, { signal: gone(res), insideRun: Boolean(req.headers['x-relay-run']) })],
    ['POST', '/api/approvals/:approval', ({ approval, body }) => hooks.decide(approval, body), phone],
    ['GET', '/api/mobile/summary', mobileSummary, phone],
    ['POST', '/api/mobile/hooks/:approval/resolve', ({ approval, body }) => hooks.decide(approval, { decision: body.decision }), phone],
    ['POST', '/api/mobile/queue/action', ({ body }) => mobileAction(body), phone],
    ['GET', '/api/metrics', ({ query }) => {
      const days = Number(query.get('days') ?? 0);
      if (!Number.isInteger(days) || days < 0 || days > 3650) throw new ApiError(422, 'VALIDATION_ERROR', 'days must be a whole number', { field: 'days' });
      const workspaceId = query.get('workspaceId') || null;
      if (workspaceId) store.workspace(workspaceId);
      return metrics.report({ workspaceId, days, workspaces: store.data.workspaces });
    }],
    ['GET', '/api/companion', () => companion.view()],
    ['PATCH', '/api/companion', ({ body }) => companion.configure(body)],
    ['POST', '/api/companion/pin', () => companion.newPin()],
    ['DELETE', '/api/companion/devices', () => companion.revoke()],
    ['DELETE', '/api/companion/devices/:device', ({ device: id }) => companion.revoke(id)],
    ['GET', '/api/sessions', () => ({ sessions: sessions.list })],
    ['POST', '/api/sessions', ({ body: { workspaceId, start = false, ...input } }) => {
      const session = sessions.create(workspaceId, input);
      if (start !== true) return session;
      try {
        return bus.wake(session, { note: 'started' });
      } catch (error) {
        sessions.remove(session.id); // the caller sees a refusal, so do not leave half of the request behind
        throw error;
      }
    }],
    ['DELETE', '/api/sessions/:session', ({ session: id }) => {
      const session = sessions.get(id);
      if (sessions.isWorking(session)) throw new ApiError(409, 'SESSION_BUSY', 'Stop this session before you remove it');
      bus.detach(session);
      sessions.remove(id);
      return { ok: true };
    }],
    ['GET', '/api/sessions/:session/log', ({ session }) => sessions.log(session), phone],
    ['POST', '/api/sessions/:session/open-log', ({ session }) => openLog(sessions.get(session))],
    ['POST', '/api/sessions/:session/start', ({ session }) => bus.wake(sessions.get(session), { note: 'started' })],
    ['POST', '/api/sessions/:session/send', ({ session, body }) => bus.send(sessions.get(session), body.text)],
    ['POST', '/api/sessions/:session/stop', async ({ session, device }) => {
      const stopped = await sessions.stop(session);
      return device ? { ok: true } : stopped;
    }, phone],
    ['POST', '/api/sessions/:session/hook', ({ session, body }) => bus.hook(sessions.get(session), body)],
    ['GET', '/api/channels', () => ({ channels: bus.view() })],
    ['POST', '/api/channels', ({ body }) => bus.link(body)],
    ['PATCH', '/api/channels/:channel', ({ channel, body }) => bus.configure(channel, body)],
    ['DELETE', '/api/channels/:channel', ({ channel }) => bus.unlink(channel)],
    ['POST', '/api/channels/:channel/members', ({ channel, body }) => bus.join(channel, body)],
    ['DELETE', '/api/channels/:channel/members/:session', ({ channel, session }) => bus.leave(channel, session)],
    ['POST', '/api/channels/:channel/human', ({ channel, body, device }) => {
      const result = bus.human(channel, body);
      return device ? { ok: true } : result;
    }, phone],
    ['PUT', '/api/channels/:channel/board', ({ channel, body }) => bus.writeBoard(channel, body)],
    ['DELETE', '/api/channels/:channel/locks', ({ channel, body }) => bus.forceRelease(channel, body)],
    // What agents call. `:channel` is a channel id with `as` in the body, or a session id by itself.
    ['POST', '/api/channels/:channel/:op', ({ channel, op, body, res }) => bus.op(channel, op, body, gone(res))],
    ['GET', '/api/mcp', () => { throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'This MCP endpoint has no event stream. Use POST.'); }],
    ['POST', '/api/mcp', async ({ body, query, res }) => {
      const session = query.get('session') ?? '';
      const reply = await rpc(body, (op, args) => bus.op(session, op, args, gone(res)));
      if (reply) return reply;
      res.writeHead(202, SECURITY_HEADERS).end();
      return undefined;
    }],
    ['POST', '/api/steps/:step/continue', ({ step, body }) => runner.continue(step, body), phone],
    // A terminal is a shell on this computer, so like every route that takes a command it is not for phones.
    ['POST', '/api/terminals', ({ body }) => terminals.open(body)],
    ['DELETE', '/api/terminals/:terminal', ({ terminal }) => terminals.close(terminal)],
    ['GET', '/api/steps/:step/rollback', ({ step }) => runner.rollbackPlan(step)],
    ['POST', '/api/steps/:step/rollback', ({ step, body }) => runner.rollback(step, body)],
    ['GET', '/api/skills', async ({ query }) => {
      const dir = query.get('dir') ?? '';
      if (!path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new ApiError(422, 'VALIDATION_ERROR', 'dir must be the absolute path of an existing folder', { field: 'dir' });
      return { dir: path.resolve(dir), skills: await cachedSkills(path.resolve(dir)) };
    }],
    ['GET', '/api/git/status', ({ query }) => git.status(repo(query))],
    ['GET', '/api/git/diff', ({ query }) => {
      const dir = repo(query);
      const step = query.get('stepId') ? store.step(query.get('workspaceId'), query.get('stepId')) : null;
      return git.diff(dir, step?.postHeadSha ? { base: step.preHeadSha, commit: step.postHeadSha } : {});
    }],
    ['POST', '/api/git/commit', async ({ body }) => {
      const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim().slice(0, 2000) : 'Checkpoint from Relay';
      return { commit: await git.commitAll(store.workspace(body.workspaceId).repoDir, message) };
    }],
    ['POST', '/api/import/canon-queue', ({ body }) => {
      const before = new Set(store.workspace(body.workspaceId).steps.map((s) => s.id));
      const result = importPhases(store, body.workspaceId, canonDir);
      for (const step of [...store.workspace(body.workspaceId).steps]) if (!before.has(step.id)) runner.joinRun(body.workspaceId, step.id);
      return result;
    }],
    ['POST', '/api/system/shutdown', ({ res }) => {
      res.once('finish', close);
      return { ok: true };
    }],
  ].map(([method, pattern, handler, options]) => ({ method, handler, phone: Boolean(options?.phone), regex: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[\\w-]{1,64})')}$`) }));

  const localHosts = new Set([`${HOST}:${port}`, `localhost:${port}`]);

  /**
   * Relay runs shell commands, so any web page that could reach it would own the machine. The Host check stops DNS
   * rebinding; the Origin and JSON checks stop cross-site requests from pages open in the same browser.
   */
  function guard(req, allowedHosts) {
    if (!allowedHosts.has(req.headers.host)) throw new ApiError(403, 'FORBIDDEN_HOST', 'Relay does not answer to that address');
    const { origin } = req.headers;
    if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) throw new ApiError(403, 'FORBIDDEN_ORIGIN', 'Cross-origin requests are not allowed');
    if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']) && req.url.startsWith('/api/')) throw new ApiError(403, 'FORBIDDEN_ORIGIN', 'Cross-origin requests are not allowed');
    if (req.method !== 'GET' && !/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'JSON_REQUIRED', 'Send requests as application/json');
  }

  async function readBody(req, max = MAX_BODY) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) throw new ApiError(413, 'TOO_LARGE', 'That request is too large');
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch {}
    throw new ApiError(400, 'BAD_JSON', 'The request body must be a JSON object');
  }

  const json = (res, status, body) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  /** `mode` tells the interface that it runs on a phone (`companion`), and whether it has to ask for the PIN first (`pair`). */
  function serveStatic(res, pathname, mode) {
    const file = path.join(dist, pathname === '/' ? 'index.html' : path.normalize(pathname));
    const inside = file.startsWith(dist + path.sep);
    if (!inside || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      if (pathname === '/') throw new ApiError(503, 'NOT_BUILT', 'The interface is not built yet. Run: npm run setup && npm run build');
      throw new ApiError(404, 'NOT_FOUND', 'Not found');
    }
    if (!mode && pathname === '/') {
      // xterm.js writes its cell sizes and colours into <style> elements. Scripts stay limited to files, and phones get no terminal.
      res.setHeader('Content-Security-Policy', `${CSP}; style-src 'self' 'unsafe-inline'`);
      const { 'Content-Security-Policy': _, ...headers } = SECURITY_HEADERS;
      res.writeHead(200, { ...headers, 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(file));
    }
    if (mode && pathname === '/') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(file, 'utf8').replace('</head>', `<meta name="relay-mode" content="${mode}" /></head>`));
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
    return fs.createReadStream(file).pipe(res);
  }

  /**
   * `tailscale serve` connects to the local listener, for someone who is not on this computer. It passes on whatever Host
   * they sent, so Host proves nothing, but it always sets X-Forwarded-Host, and nobody behind it can take that away.
   */
  const isProxied = (req) => Object.keys(req.headers).some((name) => /^(?:x-forwarded-|forwarded$|tailscale-)/.test(name));
  function proxiedHosts({ headers: { host = '' } }) {
    if (!companion.settings.enabled) throw new ApiError(403, 'COMPANION_OFF', 'Turn on Pocket Companion in Relay on your computer first');
    return new Set(/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(?::\d{1,5})?$/i.test(host) ? [host] : []);
  }

  /** Where a request comes from, or a refusal. `remoteListener` is a property of the listener, so no header can talk its way out of it. */
  function admit(req, remoteListener, hosts) {
    const proxied = !remoteListener && isProxied(req);
    guard(req, proxied ? proxiedHosts(req) : hosts);
    return { proxied, remote: remoteListener || proxied };
  }
  function pairedDevice(req) {
    const device = companion.session(req.headers);
    if (!device) throw new ApiError(401, 'NOT_PAIRED', 'Pair this device with the PIN from your computer first');
    return device;
  }
  const computerOnly = () => new ApiError(403, 'COMPUTER_ONLY', 'This can only be done on the computer that runs Relay');

  /** The same handler for both listeners. */
  const handle = (remoteListener, hosts) => async (req, res) => {
    try {
      const { proxied, remote } = admit(req, remoteListener, hosts);
      const url = new URL(req.url, `http://${HOST}`);
      const pathname = decodeURIComponent(url.pathname);
      if (!pathname.startsWith('/api/')) {
        if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        if (!remote) return serveStatic(res, pathname, null);
        const paired = companion.session(req.headers);
        // The app opens the page with its token. The page's own requests cannot carry one, so it gets the cookie.
        if (paired && req.headers.authorization && pathname === '/') res.setHeader('Set-Cookie', companion.cookie(paired, proxied));
        return serveStatic(res, pathname, paired ? 'companion' : 'pair');
      }
      let device = null;
      if (remote) {
        const from = { address: (proxied && req.headers['x-forwarded-for']) || req.socket.remoteAddress, userAgent: req.headers['user-agent'] };
        if (req.method === 'POST' && pathname === '/api/companion/pair') {
          res.setHeader('Set-Cookie', companion.cookie(companion.pair(await readBody(req, 1024), from), proxied));
          return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && pathname === '/api/mobile/pair') {
          const { device: added, token } = companion.pairApp(await readBody(req, 1024), from);
          res.setHeader('Set-Cookie', companion.cookie(added, proxied));
          return json(res, 200, { ok: true, token, deviceId: added.id, hostName: os.hostname() });
        }
        device = pairedDevice(req);
      }
      for (const route of routes) {
        const match = route.method === req.method && pathname.match(route.regex);
        if (!match) continue;
        if (device && !route.phone) throw computerOnly();
        const body = req.method === 'GET' ? null : await readBody(req);
        const result = await route.handler({ req, res, body, device, query: url.searchParams, ...match.groups });
        if (result !== undefined && !res.destroyed) json(res, 200, result);
        return undefined;
      }
      throw new ApiError(404, 'NOT_FOUND', 'Not found');
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error instanceof ApiError) return json(res, error.status, { error: { code: error.code, message: error.message, details: error.details } });
      if (error instanceof URIError) return json(res, 400, { error: { code: 'BAD_URL', message: 'Malformed URL' } });
      console.error(error);
      json(res, 500, { error: { code: 'INTERNAL', message: 'Something went wrong in the Relay daemon. See logs/daemon.log.' } });
    }
    return undefined;
  };

  /** The only WebSocket is a terminal's. It passes the same checks as the routes that open and close one. */
  const upgrade = (remoteListener, hosts) => async (req, socket, head) => {
    socket.on('error', () => {});
    try {
      if (admit(req, remoteListener, hosts).remote && pairedDevice(req)) throw computerOnly();
      const id = req.url.match(/^\/api\/terminals\/([\w-]{1,64})\/socket$/)?.[1];
      if (!id) throw new ApiError(404, 'NOT_FOUND', 'Not found');
      await terminals.attach(id, req, socket, head);
    } catch (error) {
      if (!(error instanceof ApiError)) console.error(error);
      const { status = 500, code = 'INTERNAL', message } = error instanceof ApiError ? error : { message: 'Something went wrong in the Relay daemon. See logs/daemon.log.' };
      const body = JSON.stringify({ error: { code, message } });
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }
  };

  async function listen(address, remote) {
    const hosts = remote ? new Set([`${address}:${port}`]) : localHosts;
    const server = http.createServer(handle(remote, hosts)).on('upgrade', upgrade(remote, hosts));
    await new Promise((done, fail) => server.once('error', fail).listen(port, remote ? remoteBind(address) : address, done));
    return { close: () => new Promise((done) => {
      server.close(done);
      server.closeAllConnections();
    }) };
  }

  const heartbeat = setInterval(() => clients.forEach((c) => c.write(': ping\n\n')), 25_000);
  let closing = null;
  function close() {
    closing ??= (async () => {
      hooks.shutdown();
      await bus.shutdown();
      await lanes.shutdown();
      await runner.shutdown();
      await terminals.shutdown();
      clearInterval(heartbeat);
      clearTimeout(stateTimer);
      clearTimeout(dockTimer);
      clearTimeout(hooksTimer);
      clients.forEach((c) => c.end());
      await companion.stop();
      await local.close();
      onShutdown();
    })();
    return closing;
  }

  const local = await listen(HOST, false);
  await companion.start();
  refreshCli();
  return { store, runner, sessions, bus, lanes, terminals, hooks, metrics, companion, close, port };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = readPort();
  try {
    const relay = await createRelay({ port, onShutdown: () => process.exit(0) });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, relay.close);
    console.log(`${new Date().toISOString()} Relay is running at http://${HOST}:${port} (pid ${process.pid})`);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const other = await fetch(`http://${HOST}:${port}/api/health`).then((r) => r.json()).catch(() => null);
    if (other?.app === 'relay') console.log(`Relay is already running (pid ${other.pid})`);
    else {
      console.error(`Port ${port} is used by another program. Set RELAY_PORT to use a different one.`);
      process.exitCode = 1;
    }
  }
}

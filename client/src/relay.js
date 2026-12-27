import { useEffect, useReducer, useState, useSyncExternalStore } from 'react';

const MAX_ITEMS = 2000;
/** Set by the daemon in the page it serves to a phone: `companion` once paired, `pair` before that. Undefined on this computer. */
export const MODE = document.querySelector('meta[name="relay-mode"]')?.content;

/* ── state ─────────────────────────────────────────────────────────── */
let state = { ready: false, connected: false, workspaces: [], cli: {}, daemon: null, canonQueue: [], git: {}, dock: null, groups: null, terminals: null, hooks: { agents: [], approvals: [] } };
const listeners = new Set();
const noticeListeners = new Set();
const setState = (patch) => {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
};
const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useRelay = () => useSyncExternalStore(subscribe, () => state);
export const onNotice = (fn) => {
  noticeListeners.add(fn);
  return () => noticeListeners.delete(fn);
};

/* ── requests ──────────────────────────────────────────────────────── */
export async function api(method, url, body) {
  let response;
  try {
    response = await fetch(`/api${url}`, method === 'GET' ? undefined : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  } catch {
    throw Object.assign(new Error('Relay is not responding. Start it again with launch.bat.'), { code: 'OFFLINE' });
  }
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error.message), data.error);
  return data;
}

const wsUrl = (ws) => `/workspaces/${ws}`;
/** `useLog(LANE, id)`: parallel lanes have logs like steps do, at an address of their own. */
export const LANE = 'lane';
/** Studio sessions are not part of a space's queue, so they come without one. */
const stepUrl = (ws, step) => (ws === LANE ? `/lanes/${step}` : ws ? `${wsUrl(ws)}/steps/${step}` : `/sessions/${step}`);

export const actions = {
  addWorkspace: (input) => api('POST', '/workspaces', input),
  updateWorkspace: (ws, input) => api('PATCH', wsUrl(ws), input),
  removeWorkspace: (ws) => api('DELETE', wsUrl(ws)),
  addStep: (ws, input) => api('POST', `${wsUrl(ws)}/steps`, input),
  updateStep: (ws, step, input) => api('PATCH', stepUrl(ws, step), input),
  removeStep: (ws, step) => api('DELETE', stepUrl(ws, step)),
  duplicateStep: (ws, step) => api('POST', `${stepUrl(ws, step)}/duplicate`),
  skills: (dir) => api('GET', `/skills?dir=${encodeURIComponent(dir)}`),
  rollbackPlan: (step) => api('GET', `/steps/${step}/rollback`),
  async rollback(ws, step, headSha) {
    const result = await api('POST', `/steps/${step}/rollback`, { confirm: true, headSha });
    await refreshGit(ws);
    return result;
  },
  openLog: (ws, step) => api('POST', `${stepUrl(ws, step)}/open-log`),
  start: (ws, options) => api('POST', `${wsUrl(ws)}/run`, options),
  run: (ws, action) => api('POST', `${wsUrl(ws)}/run/${action}`),
  continueStep: (step, scope) => api('POST', `/steps/${step}/continue`, { scope }),
  openTerminal: (ws, folder) => api('POST', '/terminals', { workspaceId: ws, folder }),
  closeTerminal: (id) => api('DELETE', `/terminals/${id}`),
  dockStep: (ws, step) => api('POST', `${stepUrl(ws, step)}/dock`),
  addSession: (input) => api('POST', '/sessions', input),
  removeSession: (id) => api('DELETE', `/sessions/${id}`),
  startSession: (id) => api('POST', `/sessions/${id}/start`),
  stopSession: (id) => api('POST', `/sessions/${id}/stop`),
  sendSession: (id, text) => api('POST', `/sessions/${id}/send`, { text }),
  link: (sessionIds) => api('POST', '/channels', { sessionIds }),
  joinPod: (channel, sessionId, beforeId) => api('POST', `/channels/${channel}/members`, { sessionId, beforeId }),
  leavePod: (channel, sessionId) => api('DELETE', `/channels/${channel}/members/${sessionId}`),
  unlink: (channel) => api('DELETE', `/channels/${channel}`),
  updatePod: (channel, input) => api('PATCH', `/channels/${channel}`, input),
  podAction: (channel, action) => api('POST', `/channels/${channel}/human`, { action }),
  podMessage: (channel, body) => api('POST', `/channels/${channel}/human`, { body }),
  writeBoard: (channel, section, text, rev) => api('PUT', `/channels/${channel}/board`, { section, text, rev }),
  unlockFile: (channel, filePath) => api('DELETE', `/channels/${channel}/locks`, { filePath }),
  addLanes: (ws, input) => api('POST', `${wsUrl(ws)}/lanes`, input),
  compareLanes: (group) => api('GET', `/groups/${group}/compare`),
  laneDiff: (lane) => api('GET', `/lanes/${lane}/diff`),
  runLane: (lane, action) => api('POST', `/lanes/${lane}/${action}`),
  async mergeLane(ws, lane, force) {
    const result = await api('POST', `/lanes/${lane}/merge`, { force });
    await refreshGit(ws);
    return result;
  },
  discardLane: (lane) => api('DELETE', `/lanes/${lane}`),
  decide: (approval, decision) => api('POST', `/approvals/${approval}`, { decision }),
  hooks: (ws) => api('GET', `${wsUrl(ws)}/hooks`),
  installHooks: (ws) => api('POST', `${wsUrl(ws)}/hooks`),
  removeHooks: (ws) => api('DELETE', `${wsUrl(ws)}/hooks`),
  metrics: (ws, days) => api('GET', `/metrics?days=${days}${ws ? `&workspaceId=${ws}` : ''}`),
  companion: () => api('GET', '/companion'),
  setCompanion: (input) => api('PATCH', '/companion', input),
  newPin: () => api('POST', '/companion/pin'),
  signOut: (device) => api('DELETE', `/companion/devices${device ? `/${device}` : ''}`),
  pair: (pin) => api('POST', '/companion/pair', { pin }),
  importCanon: (ws) => api('POST', '/import/canon-queue', { workspaceId: ws }),
  diff: (ws, step) => api('GET', `/git/diff?workspaceId=${ws}${step ? `&stepId=${step}` : ''}`),
  async commit(ws, message) {
    const result = await api('POST', '/git/commit', { workspaceId: ws, message });
    await refreshGit(ws);
    return result;
  },
  /** Shows the new order at once; the next state event confirms it, or restores the old one on failure. */
  async reorder(ws, stepIds) {
    const before = state.workspaces;
    setState({ workspaces: before.map((w) => (w.id === ws ? { ...w, steps: stepIds.map((id) => w.steps.find((s) => s.id === id)) } : w)) });
    try {
      await api('PUT', `${wsUrl(ws)}/order`, { stepIds });
    } catch (error) {
      setState({ workspaces: before });
      throw error;
    }
  },
};

export async function refreshGit(ws) {
  if (MODE) return null; // a phone may not read the repo
  try {
    const status = await api('GET', `/git/status?workspaceId=${ws}`);
    setState({ git: { ...state.git, [ws]: status } });
    return status;
  } catch {
    // The space was removed or the daemon is restarting; the connection indicator covers the second case.
    return null;
  }
}

/* ── logs ──────────────────────────────────────────────────────────── */
const logs = new Map(); // stepId -> { ws, epoch, seq, events, raw, dropped, loading, pending, listeners }

const mergeEvents = (events, incoming) => {
  const next = events.slice();
  for (const event of incoming) {
    let at = next.length;
    while (at > 0 && next[at - 1].i > event.i) at--;
    if (at > 0 && next[at - 1].i === event.i) next[at - 1] = event;
    else next.splice(at, 0, event);
  }
  return next.length > MAX_ITEMS ? next.slice(-MAX_ITEMS) : next;
};

function applyBatch(log, batch) {
  if (batch.epoch !== log.epoch) {
    if (batch.seq !== 1) return loadLog(batch.stepId);
    Object.assign(log, { epoch: batch.epoch, seq: 0, events: [], raw: [], dropped: 0 });
  }
  if (batch.seq <= log.seq) return;
  if (batch.seq > log.seq + 1) return loadLog(batch.stepId);
  log.seq = batch.seq;
  log.events = mergeEvents(log.events, batch.events);
  if (batch.raw.length) {
    const raw = log.raw.concat(batch.raw);
    const over = Math.max(0, raw.length - MAX_ITEMS);
    log.dropped += over;
    log.raw = over ? raw.slice(over) : raw;
  }
}

async function loadLog(stepId) {
  const log = logs.get(stepId);
  if (!log || log.loading) return;
  log.loading = true;
  log.pending = [];
  try {
    Object.assign(log, await api('GET', `${stepUrl(log.ws, stepId)}/log`), { dropped: 0, error: null });
  } catch (error) {
    log.error = error.message;
  }
  log.loading = false;
  log.pending.forEach((batch) => applyBatch(log, batch));
  log.listeners.forEach((fn) => fn());
}

const EMPTY_LOG = { epoch: null, seq: 0, events: [], raw: [], dropped: 0, loading: true };

export function useLog(ws, stepId) {
  const [, bump] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    if (!stepId) return undefined;
    let log = logs.get(stepId);
    if (!log) {
      log = { ...EMPTY_LOG, ws, loading: false, listeners: new Set() };
      logs.set(stepId, log);
      loadLog(stepId);
    }
    log.listeners.add(bump);
    bump();
    return () => {
      log.listeners.delete(bump);
      if (!log.listeners.size) logs.delete(stepId); // unviewed logs stay on the server only
    };
  }, [ws, stepId]);
  return logs.get(stepId) ?? EMPTY_LOG;
}

/* ── connection ────────────────────────────────────────────────────── */
let lastRuns = '';
export function connect() {
  const source = new EventSource('/api/events');
  source.addEventListener('open', () => {
    setState({ connected: true });
    logs.forEach((_, stepId) => loadLog(stepId));
  });
  source.addEventListener('error', () => setState({ connected: false }));
  source.addEventListener('state', (e) => {
    const next = JSON.parse(e.data);
    setState({ ...next, ready: true });
    // Git state changes when a run moves on, so refresh then rather than on every state event.
    const runs = JSON.stringify(next.workspaces.map((w) => [w.id, w.repoDir, w.run?.stepId, w.run?.stage, w.run?.phase]));
    if (runs !== lastRuns) next.workspaces.forEach((w) => refreshGit(w.id));
    lastRuns = runs;
  });
  source.addEventListener('hooks', (e) => setState({ hooks: JSON.parse(e.data) }));
  source.addEventListener('dock', (e) => setState({ dock: JSON.parse(e.data) }));
  source.addEventListener('log', (e) => {
    const batch = JSON.parse(e.data);
    const log = logs.get(batch.stepId);
    if (!log) return;
    if (log.loading) log.pending.push(batch);
    else {
      applyBatch(log, batch);
      log.listeners.forEach((fn) => fn());
    }
  });
  source.addEventListener('notice', (e) => {
    const notice = JSON.parse(e.data);
    noticeListeners.forEach((fn) => fn(notice));
  });
}

/* ── small hooks ───────────────────────────────────────────────────── */
export function useNow(active) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function useStored(key, initial) {
  const [value, setValue] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(`relay.${key}`)) ?? initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    localStorage.setItem(`relay.${key}`, JSON.stringify(value));
  }, [key, value]);
  return [value, setValue];
}

/** Permission requests of one space, oldest first. */
export const approvalsOf = (relay, ws) => relay.hooks.approvals.filter((a) => a.workspaceId === ws);
export const TOOLS = { claude: 'Claude Code', agy: 'Antigravity', shell: 'Shell' };
/** Mirrors skillsInPrompt on the server: skills named in the prompt's own activation block. */
export function promptSkills(prompt) {
  const at = prompt.indexOf('MANDATORY SKILL ACTIVATION:');
  if (at < 0) return [];
  const list = prompt.slice(at).match(/(?:^[ \t]*-[ \t]+\S.*\r?\n?)+/m)?.[0] ?? '';
  return [...list.matchAll(/^[ \t]*-[ \t]+`?([\w:.-]+)`?[ \t]*\r?$/gm)].map((m) => m[1]);
}
export const healerOf = (step) => {
  const tool = step.healTool === 'same' ? step.tool : step.healTool;
  return step.check.trim() && step.autoHealRetries && tool !== 'shell' ? tool : null;
};
/** Mirrors Runner.continue on the server: a step with a cut-off conversation, or the one a waiting queue is held up by. */
export const canContinue = (ws, step) => {
  const { phase, stepId } = ws.run ?? {};
  if (phase === 'cooldown') return stepId === step.id;
  if (phase === 'paused' && ws.steps.find((s) => s.status === 'queued' && s.enabled) === step) return true;
  return step.tool !== 'shell' && ['failed', 'aborted'].includes(step.status) && (!phase || phase === 'paused' || phase === 'blocked');
};
export const firstPending = (ws) => {
  const enabled = ws.steps.filter((s) => s.enabled);
  const next = enabled.findIndex((s) => s.status !== 'done');
  return next > 0 ? enabled[next] : null;
};

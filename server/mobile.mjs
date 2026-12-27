const PREVIEW = 240;
const TINY_PREVIEW = 60;
const MAX_EVENTS = 5;
/** Background checks run on mobile data, all day. */
const MAX_BYTES = 2047;

const clip = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * What a lock screen shows of a command. It says when it is not the whole command, and characters that could hide or
 * reorder part of it are made visible, because someone approves on the strength of this line.
 */
export function preview(command, max = PREVIEW) {
  const line = command.replace(/\s+/g, ' ').trim().replace(/[\p{Cc}\p{Cf}]/gu, '\ufffd');
  return line.length > max ? `${line.slice(0, max)} … +${line.length - max} more characters` : line;
}

/** Notices as the phone sees them, newest first. In memory only: a restart is not news. */
export class Events {
  list = [];

  add({ kind, title, error }, space) {
    const ts = Math.max(Date.now(), (this.list[0]?.ts ?? 0) + 1); // the phone remembers the last `ts` it has shown
    this.list = [{ id: `${ts}`, type: kind, title, body: error || (space === title ? '' : space ?? ''), ts }, ...this.list].slice(0, MAX_EVENTS);
  }
}

/**
 * GET /api/mobile/summary: everything the Android watchdog needs in one small answer.
 * `runner.status` is `idle`, `pausing`, or the phase of the run. Times are epoch milliseconds.
 */
export function summary({ hostName, uptimeSeconds, workspace, branch, run, approvals, events }) {
  const step = workspace?.steps.find((s) => s.id === run?.stepId);
  const enabled = run ? workspace.steps.filter((s) => s.enabled) : [];
  const out = {
    hostName: clip(hostName, 64),
    uptimeSeconds,
    activeWorkspace: workspace && { id: workspace.id, name: clip(workspace.name, 40), branch: branch && clip(branch, 40) },
    runner: {
      active: Boolean(run),
      activeStepName: step ? clip(step.title, 60) : null,
      status: !run ? 'idle' : run.pauseAfter && run.phase === 'running' ? 'pausing' : run.phase,
      elapsedMs: run ? Date.now() - (step?.startedAt ?? run.startedAt) : 0,
      progress: { done: enabled.filter((s) => s.status === 'done').length, total: enabled.length },
    },
    pendingApprovals: approvals.map((a) => ({ id: a.id, toolName: clip(a.tool, 40), commandPreview: preview(a.command), stepName: clip(a.title, 40), createdAt: a.requestedAt })),
    recentEvents: events.slice(0, MAX_EVENTS).map((e) => ({ ...e, title: clip(e.title, 60), body: clip(e.body, 80) })),
  };
  const tooBig = () => Buffer.byteLength(JSON.stringify(out)) > MAX_BYTES;
  while (tooBig() && out.recentEvents.length) out.recentEvents.pop();
  if (tooBig()) out.pendingApprovals.forEach((a, i) => (a.commandPreview = preview(approvals[i].command, TINY_PREVIEW)));
  // shortcut: past about five requests at once the newest wait until an older one is answered; add paging if that ever happens
  while (tooBig()) out.pendingApprovals.pop();
  return out;
}

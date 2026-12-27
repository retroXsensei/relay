import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Sidebar } from './Sidebar.jsx';
import { RunBanner, TopBar, VIEWS, nextView } from './TopBar.jsx';
import { Center } from './Queue.jsx';
import { Inspector } from './Inspector.jsx';
import { DockStudio } from './views/DockStudio.jsx';
import { DockStepDialog, NewSessionDialog } from './views/StudioDialogs.jsx';
import { CompareDialog, LanesView, NewLanesDialog } from './views/Lanes.jsx';
import { ApprovalBanner } from './views/Approvals.jsx';
import { TelemetryDrawer } from './views/Telemetry.jsx';
import { CompanionDialog } from './views/CompanionDialog.jsx';
import { Pocket } from './views/Pocket.jsx';
import { Palette, RollbackDialog, SpaceSettings, StepEditor } from './Dialogs.jsx';
import { MODE, actions, approvalsOf, canContinue, firstPending, onNotice, refreshGit, useRelay, useStored } from './relay.js';
import { chime } from './sound.js';

const TerminalView = lazy(() => import('./views/Terminal.jsx')); // xterm.js is larger than the rest of Relay together

const NOTICE = { 'step-done': 'Step finished', 'step-failed': 'Step needs attention', 'queue-done': 'Queue finished', 'queue-failed': 'Queue finished with failures', 'lanes-done': 'Lanes ready to compare', 'lanes-failed': 'Lanes finished, not all passed', limited: 'Out of quota', failover: 'Switched CLI', approval: 'Approval needed' };

const narrow = matchMedia('(max-width: 640px)');
const onNarrow = (fn) => {
  narrow.addEventListener('change', fn);
  return () => narrow.removeEventListener('change', fn);
};

function useToasts() {
  const [toasts, setToasts] = useState([]);
  const toast = useCallback((text, kind = 'info') => {
    const id = Math.random();
    setToasts((list) => [...list.slice(-2), { id, text, kind }]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), kind === 'failed' ? 8000 : 3500);
  }, []);
  return [toasts, toast];
}

/** Drag or arrow keys; the value is the right pane's share of the space beside the sidebar. */
function Splitter({ value, onChange }) {
  const set = (v) => onChange(Math.min(0.7, Math.max(0.28, v)));
  const move = (e) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const box = e.currentTarget.parentElement.getBoundingClientRect();
    set((box.right - e.clientX) / box.width);
  };
  return (
    <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize the output panel" aria-valuemin={28} aria-valuemax={70} aria-valuenow={Math.round(value * 100)} tabIndex={0}
      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }} onPointerMove={move} onDoubleClick={() => set(0.44)}
      onKeyDown={(e) => { const by = { ArrowLeft: 0.02, ArrowRight: -0.02 }[e.key]; if (by) { e.preventDefault(); set(value + by); } }} />
  );
}

export function App() {
  const relay = useRelay();
  const isNarrow = useSyncExternalStore(onNarrow, () => narrow.matches);
  const [wsId, setWsId] = useStored('space', null);
  const [view, setView] = useStored('view', 'queue');
  const [split, setSplit] = useStored('split', 0.44);
  const [muted, setMuted] = useStored('muted', false);
  const [notify, setNotify] = useStored('notify', false);
  const [tab, setTab] = useStored('tab', 'activity');
  const [follow, setFollow] = useState(true);
  const [selected, setSelected] = useState({}); // space id -> step id
  const [delay, setDelay] = useState('0');
  const [dialog, setDialog] = useState(null); // { type: 'step' | 'space' | 'palette', ... }
  const closeDialog = useCallback(() => setDialog(null), []);
  const [dirty, setDirty] = useState(null);
  const [toasts, toast] = useToasts();

  const ws = relay.workspaces.find((w) => w.id === wsId) ?? relay.workspaces[0];
  const groups = (relay.groups ?? []).filter((g) => g.workspaceId === ws?.id);
  const canImportCanon = Boolean(ws) && relay.canonQueue.some((file) => !ws.steps.some((s) => s.source === file));
  const activeStepId = ws?.run?.stepId;
  const step = ws && (ws.steps.find((s) => s.id === ((follow && activeStepId) || selected[ws.id])) ?? ws.steps.find((s) => s.id === activeStepId) ?? ws.steps[0]);

  // Stay on the last followed step once the run is over.
  const shown = ws?.id;
  useEffect(() => {
    if (follow && activeStepId) setSelected((s) => ({ ...s, [shown]: activeStepId }));
  }, [follow, activeStepId, shown]);

  const attempt = async (work, done) => {
    try {
      const result = await work();
      if (done) window.RelayAndroid?.haptic('success');
      if (done) toast(typeof done === 'function' ? done(result) : done);
      return result;
    } catch (error) {
      window.RelayAndroid?.haptic('error'); // set by the Android app
      toast(error.message, 'failed');
      return null;
    }
  };

  const start = async (options = {}) => {
    setDirty(null);
    setFollow(true);
    const askFirst = (message) => setDirty({
      wsId: ws.id,
      message,
      commitAndRun: async () => (await attempt(() => actions.commit(ws.id), 'Checkpoint committed')) && start(options),
      runAnyway: () => start({ ...options, skipCleanCheck: true }),
    });
    if (ws.requireCleanGit && !options.skipCleanCheck) {
      const git = await refreshGit(ws.id);
      if (git?.dirty) return askFirst(`${git.dirty} uncommitted ${git.dirty === 1 ? 'change' : 'changes'}`);
    }
    try {
      await actions.start(ws.id, { delayMinutes: Number(delay) || 0, ...options });
      setDelay('0');
    } catch (error) {
      if (error.code === 'GIT_DIRTY') askFirst(error.message);
      else toast(error.message, 'failed');
    }
    return undefined;
  };

  const goOn = (target, scope = 'queue') => {
    setDirty(null);
    setFollow(true);
    return attempt(() => actions.continueStep(target.id, scope));
  };
  /** The first step that is not done: in its own conversation when it has one, else from its start. */
  const startAt = (target) => (canContinue(ws, target) ? goOn(target) : start({ fromStepId: target.id }));

  const openLanes = () => setView('lanes');
  const act = ws && {
    start,
    startAt,
    continue: goOn,
    canLanes: Boolean(relay.groups),
    addLanes: (stepId, dirtyNow) => setDialog({ type: 'lanes', stepId, dirty: dirtyNow }),
    compareLanes: (group) => setDialog({ type: 'compare', groupId: group.id }),
    race: async (target) => {
      try {
        await actions.addLanes(ws.id, { race: { stepId: target.id } });
        openLanes();
      } catch (error) {
        if (error.code === 'GIT_DIRTY') act.addLanes(target.id, error.message);
        else toast(error.message, 'failed');
      }
    },
    run: (action) => attempt(() => actions.run(ws.id, action)),
    commit: () => attempt(() => actions.commit(ws.id), ({ commit }) => (commit ? `Committed ${commit.slice(0, 7)}` : 'Nothing to commit')),
    importCanon: () => attempt(() => actions.importCanon(ws.id), ({ imported, skipped }) => (imported ? `Imported ${imported} ${imported === 1 ? 'phase' : 'phases'}` : `All ${skipped} phases are already in this space`)),
    addStep: () => setDialog({ type: 'step' }),
    addSession: () => setDialog({ type: 'session' }),
    dockStep: () => setDialog({ type: 'dock-step' }),
    edit: (target) => setDialog({ type: 'step', step: target }),
    select: (id) => {
      setFollow(id === activeStepId);
      setSelected((s) => ({ ...s, [ws.id]: id }));
    },
    updateStep: (target, patch) => attempt(() => actions.updateStep(ws.id, target.id, patch)),
    duplicate: (target) => attempt(() => actions.duplicateStep(ws.id, target.id), 'Step duplicated'),
    rollback: (target) => setDialog({ type: 'rollback', stepId: target.id }),
    remove: (target) => attempt(() => actions.removeStep(ws.id, target.id), 'Step deleted'),
    reorder: (ids) => attempt(() => actions.reorder(ws.id, ids)),
    importFiles: (files) => attempt(async () => {
      const usable = files.filter((f) => /\.(txt|md)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
      if (!usable.length) throw new Error('Only .txt and .md files can be imported');
      for (const file of usable) await actions.addStep(ws.id, { title: file.name.replace(/\.(txt|md)$/i, '').replace(/[-_]+/g, ' ').slice(0, 200), prompt: await file.text() });
      return usable.length;
    }, (n) => `Added ${n} ${n === 1 ? 'step' : 'steps'}`),
  };

  const toggleNotify = async () => {
    if (notify) return setNotify(false);
    if ((await Notification.requestPermission()) === 'granted') setNotify(true);
    else toast('Notifications are blocked for this window in the browser settings', 'failed');
    return undefined;
  };

  const commands = [];
  if (ws) {
    const add = (group, label, run, keys) => commands.push({ id: `${group}:${label}:${commands.length}`, group, label, run, keys });
    const phase = ws.run?.phase;
    const pending = firstPending(ws);
    if (!phase && pending) add('Queue', `Continue from #${ws.steps.indexOf(pending) + 1}: ${pending.title}`, () => startAt(pending));
    if (!phase) add('Queue', pending ? 'Run all steps from the top' : 'Run queue', () => start());
    if (phase === 'delay') add('Queue', 'Start now', () => act.run('start-now'));
    if (phase === 'running') add('Queue', ws.run.pauseAfter ? 'Cancel pause' : 'Pause after current step', () => act.run(ws.run.pauseAfter ? 'unpause' : 'pause'));
    if (phase === 'paused' || phase === 'cooldown') add('Queue', phase === 'paused' ? 'Resume' : 'Resume now', () => act.run('resume'));
    if (phase === 'blocked') {
      add('Queue', 'Retry failed step', () => act.run('retry'));
      add('Queue', 'Skip failed step', () => act.run('skip'));
    }
    if (phase) add('Queue', 'Abort run', () => act.run('abort'));
    add('Step', 'Add prompt', act.addStep);
    if (step && canContinue(ws, step)) {
      add('Step', `Continue “${step.title}”`, () => goOn(step));
      add('Step', `Continue only “${step.title}”`, () => goOn(step, 'step'));
    }
    if (step) add('Step', `Edit “${step.title}”`, () => act.edit(step));
    if (step?.preHeadSha && step.status !== 'running') add('Step', `Roll back “${step.title}”`, () => act.rollback(step));
    if (relay.git[ws.id]?.dirty) add('Git', 'Commit checkpoint', act.commit);
    for (const [id, name] of Object.entries(VIEWS)) if (id !== view) add('View', `Switch to ${name}`, () => setView(id), id === nextView(view) ? 'Ctrl Shift L' : undefined);
    if (relay.dock) {
      add('Studio', 'New session', () => { setView('studio'); act.addSession(); });
      add('Studio', 'Turn a queued step into a session', () => { setView('studio'); act.dockStep(); });
    }
    if (relay.groups) {
      if (step && step.tool !== 'shell' && step.status !== 'running') add('Lanes', `Race “${step.title}”: Claude vs. agy`, () => act.race(step));
      add('Lanes', 'New parallel lanes', () => act.addLanes());
      groups.forEach((g) => add('Lanes', `Compare & merge “${g.title}”`, () => act.compareLanes(g)));
      add('View', 'Telemetry', () => setDialog({ type: 'telemetry' }));
      add('View', 'Pocket Companion', () => setDialog({ type: 'companion' }));
    }
    if (view === 'queue' || view === 'board') {
      add('View', 'Show Activity', () => setTab('activity'));
      add('View', 'Show Raw terminal', () => setTab('raw'));
      add('View', 'Show Git diff', () => setTab('diff'));
    }
    add('View', muted ? 'Unmute chimes' : 'Mute chimes', () => setMuted(!muted));
    if (canImportCanon) add('Import', 'Import canon-queue phases', act.importCanon);
    relay.workspaces.filter((w) => w.id !== ws.id).forEach((w) => add('Space', w.name, () => setWsId(w.id)));
    add('Space', `Settings for ${ws.name}`, () => setDialog({ type: 'space', wsId: ws.id }));
    ws.steps.forEach((s, i) => add('Go to', `#${i + 1} ${s.title}`, () => act.select(s.id)));
  }
  commands.push({ id: 'new-space', group: 'Space', label: 'New space', run: () => setDialog({ type: 'space' }) });

  // Listeners are attached once and read the latest values through this ref.
  const latest = useRef({});
  latest.current = { muted, notify, toast, relay, view, wsId: ws?.id };
  useEffect(() => {
    const onKey = (e) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === 'k' && !e.shiftKey && !e.target.closest?.('.xterm')) { // shells and agents have a Ctrl+K of their own
        e.preventDefault();
        // Leave an open editor alone: replacing it would throw away what was typed.
        setDialog((d) => (!d ? { type: 'palette' } : d.type === 'palette' ? null : d));
      } else if (key === 'l' && e.shiftKey) {
        e.preventDefault();
        setView(nextView(latest.current.view));
      }
    };
    const gitNow = () => !document.hidden && latest.current.wsId && refreshGit(latest.current.wsId);
    const poll = setInterval(gitNow, 10_000);
    window.addEventListener('keydown', onKey);
    window.addEventListener('focus', gitNow);
    const off = onNotice((notice) => {
      const now = latest.current;
      if (!now.muted) chime(notice.kind);
      if (now.notify && !document.hasFocus() && Notification.permission === 'granted') {
        // An approval stays on screen until you deal with it: the agent is waiting.
        const note = new Notification(NOTICE[notice.kind], { body: notice.title, icon: '/icon.svg', silent: true, requireInteraction: notice.kind === 'approval', tag: notice.kind === 'approval' ? 'approval' : undefined, renotify: notice.kind === 'approval' });
        note.onclick = () => window.focus();
      }
    });
    return () => {
      clearInterval(poll);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('focus', gitNow);
      off();
    };
  }, [setView]);
  const waiting = relay.hooks.approvals.length;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) Approval needed · Relay` : ws?.run?.phase === 'running' ? `● ${ws.name}` : ws?.run?.phase === 'blocked' ? `! ${ws.name}` : 'Relay';
  }, [ws?.name, ws?.run?.phase, waiting]);

  if (!relay.ready) return <div className="boot" role="status">{relay.connected ? 'Loading…' : 'Connecting to the Relay daemon…'}</div>;

  const messages = (
    <div className="toasts" role="status" aria-live="polite">
      {!relay.connected && <p className="toast" data-kind="failed">Lost the Relay daemon. Reconnecting…</p>}
      {toasts.map((t) => <p key={t.id} className="toast" data-kind={t.kind}>{t.text}</p>)}
    </div>
  );
  if (MODE || isNarrow) return <><Pocket relay={relay} attempt={attempt} />{messages}</>;

  const wide = ['studio', 'lanes', 'terminal'].includes(view);
  const settingsWs = relay.workspaces.find((w) => w.id === dialog?.wsId);
  return (
    <div className="app">
      <Sidebar relay={relay} activeId={ws?.id} onSelect={setWsId} onSettings={(id) => setDialog({ type: 'space', wsId: id })} onAdd={() => setDialog({ type: 'space' })} onTelemetry={() => setDialog({ type: 'telemetry' })} onGlobalSettings={() => setDialog({ type: 'companion' })} ui={{ muted, setMuted, notify, toggleNotify }} />
      {ws ? (
        <div className="workspace" data-view={view} style={{ '--split': `${split * 100}%` }}>
          <main className="center">
            <TopBar ws={ws} git={relay.git[ws.id]} act={act} ui={{ view, setView, delay, setDelay, canImportCanon, canDock: Boolean(relay.dock), canLanes: Boolean(relay.groups), openPalette: () => setDialog({ type: 'palette' }) }} />
            <ApprovalBanner relay={relay} attempt={attempt} />
            <RunBanner ws={ws} act={act} dirty={dirty?.wsId === ws.id && !ws.run ? dirty : null} onDismissDirty={() => setDirty(null)} />
            {view === 'studio' ? <DockStudio key={ws.id} ws={ws} dock={relay.dock} act={act} attempt={attempt} toast={toast} />
              : view === 'terminal' ? <Suspense fallback={<p className="nothing" role="status">Loading…</p>}><TerminalView key={ws.id} ws={ws} terminals={relay.terminals} attempt={attempt} /></Suspense>
              : view === 'lanes' ? <LanesView key={ws.id} ws={ws} groups={relay.groups && groups} approvals={approvalsOf(relay, ws.id)} act={act} attempt={attempt} />
                : <Center ws={ws} view={view} selectedId={step?.id} act={act} canImportCanon={canImportCanon} approvals={approvalsOf(relay, ws.id)} />}
          </main>
          {!wide && <Splitter value={split} onChange={setSplit} />}
          {!wide && <Inspector ws={ws} step={step} blocked={approvalsOf(relay, ws.id).some((a) => a.targetId === step?.id)} git={relay.git[ws.id]} follow={follow} onFollow={setFollow} tab={tab} setTab={setTab} toast={toast} act={act} />}
        </div>
      ) : (
        <main className="empty">
          <h1>No spaces yet</h1>
          <p>A space pairs the folder your skills load from with the repo your steps work on.</p>
          <button type="button" className="button primary" onClick={() => setDialog({ type: 'space' })}>New space</button>
        </main>
      )}
      {dialog?.type === 'step' && ws && <StepEditor ws={ws} step={dialog.step} onClose={() => setDialog(null)} />}
      {dialog?.type === 'session' && ws && <NewSessionDialog ws={ws} onClose={() => setDialog(null)} />}
      {dialog?.type === 'dock-step' && ws && <DockStepDialog ws={ws} attempt={attempt} onClose={() => setDialog(null)} />}
      {dialog?.type === 'lanes' && ws && <NewLanesDialog ws={ws} sessions={relay.dock?.sessions} stepId={dialog.stepId} dirty={dialog.dirty} onCreated={openLanes} onClose={closeDialog} />}
      {dialog?.type === 'compare' && ws && <CompareDialog ws={ws} group={groups.find((g) => g.id === dialog.groupId)} attempt={attempt} toast={toast} onClose={closeDialog} />}
      {dialog?.type === 'telemetry' && <TelemetryDrawer workspaces={relay.workspaces} onClose={closeDialog} />}
      {dialog?.type === 'companion' && <CompanionDialog onClose={closeDialog} />}
      {dialog?.type === 'rollback' && ws && <RollbackDialog ws={ws} step={ws.steps.find((s) => s.id === dialog.stepId)} toast={toast} onClose={() => setDialog(null)} />}
      {dialog?.type === 'space' && <SpaceSettings key={dialog.wsId ?? 'new'} ws={settingsWs} onCreated={setWsId} onClose={() => setDialog(null)} />}
      {dialog?.type === 'palette' && <Palette commands={commands} onClose={() => setDialog(null)} />}
      {messages}
    </div>
  );
}

import { useRef } from 'react';
import { Icon, IconButton } from './ui.jsx';
import { TOOLS, canContinue, firstPending, useNow } from './relay.js';
import { duration } from './text.jsx';

export const VIEWS = { queue: 'Queue', board: 'Board', studio: 'Studio', lanes: 'Lanes', terminal: 'Terminal' };
export const nextView = (view) => {
  const ids = Object.keys(VIEWS);
  return ids[(ids.indexOf(view) + 1) % ids.length];
};

export function TopBar({ ws, git, act, ui }) {
  const files = useRef(null);
  const { run } = ws;
  const live = run?.phase === 'running';
  const pending = run ? null : firstPending(ws);
  const studio = ui.view === 'studio';
  const lanes = ui.view === 'lanes';
  const queue = ui.view === 'queue' || ui.view === 'board';
  const canRun = ws.steps.some((s) => s.enabled);

  return (
    <header className="topbar">
      <div className="topbar-row">
        <h1 title={ws.repoDir}>{ws.name}</h1>
        {git?.isRepo && (
          <span className="git-pill" data-dirty={git.dirty > 0 || undefined} title={git.files.map((f) => `${f.state} ${f.path}`).slice(0, 25).join('\n') || 'Nothing to commit'}>
            <Icon name="branch" />
            <span className="git-branch">{git.branch}</span>
            <span className="git-state">{git.dirty ? `${git.dirty} changed` : 'Clean'}</span>
            {git.dirty > 0 && !live && <button type="button" onClick={act.commit}>Commit</button>}
          </span>
        )}
        <div className="run-controls">
          {live && (
            <button type="button" className="button" aria-pressed={run.pauseAfter} onClick={() => act.run(run.pauseAfter ? 'unpause' : 'pause')} title="Finish this step, then hold the queue">
              <Icon name="pause" />{run.pauseAfter ? 'Pausing after step' : 'Pause after current'}
            </button>
          )}
          {run && <button type="button" className="button danger" onClick={() => act.run('abort')}><Icon name="stop" />Abort</button>}
          {pending && <button type="button" className="button" onClick={() => act.start()} title="Run every enabled step from the top">Run all</button>}
          {!run && (
            <button type="button" className="button primary" disabled={!canRun} onClick={() => (pending ? act.startAt(pending) : act.start())}>
              <Icon name="play" />{pending ? `Continue from #${ws.steps.indexOf(pending) + 1}` : 'Run queue'}
            </button>
          )}
        </div>
      </div>
      <div className="topbar-row tools">
        <div className="segmented" role="group" aria-label="Layout" title="Ctrl+Shift+L">
          {Object.entries(VIEWS).map(([view, name]) => <button key={view} type="button" aria-pressed={ui.view === view} onClick={() => ui.setView(view)}>{name}</button>)}
        </div>
        {queue && <label className="delay" title="Minutes to wait before the first step starts">
          <Icon name="clock" /><span>Delay</span>
          <input type="number" name="delay" min="0" max="10080" inputMode="numeric" value={ui.delay} disabled={Boolean(run)} onChange={(e) => ui.setDelay(e.target.value)} />
          <span className="unit">min</span>
        </label>}
        <span className="spacer" />
        {queue && ui.canImportCanon && <button type="button" className="button quiet import-canon" title="Import the phase files in canon-queue" onClick={act.importCanon}><Icon name="down" /><span>Import canon-queue</span></button>}
        {queue && <button type="button" className="button quiet import-files" title="Import .txt or .md files" onClick={() => files.current.click()}><Icon name="file" /><span>Import .txt</span></button>}
        <input ref={files} type="file" name="files" accept=".txt,.md,text/plain,text/markdown" multiple hidden onChange={(e) => { act.importFiles([...e.target.files]); e.target.value = ''; }} />
        <button type="button" className="button quiet palette-open" aria-label="Command palette" title="Command palette" onClick={ui.openPalette}><Icon name="search" /><kbd>Ctrl K</kbd></button>
        {studio ? (
          <>
            <button type="button" className="button" disabled={!ui.canDock} title="Turn a queued step into a live session" onClick={act.dockStep}>From queue</button>
            <button type="button" className="button" disabled={!ui.canDock} onClick={act.addSession}><Icon name="plus" />New session</button>
          </>
        ) : lanes ? <button type="button" className="button" disabled={!ui.canLanes} onClick={() => act.addLanes()}><Icon name="plus" />New lanes</button> : queue && <button type="button" className="button" onClick={act.addStep}><Icon name="plus" />Add prompt</button>}
      </div>
    </header>
  );
}

/** What the queue needs from you, or what it is waiting for. */
export function RunBanner({ ws, act, dirty, onDismissDirty }) {
  const { run } = ws;
  const now = useNow(run?.phase === 'delay' || run?.phase === 'cooldown');
  const step = ws.steps.find((s) => s.id === run?.stepId);
  if (dirty) {
    return (
      <div className="banner" data-kind="wait" role="alert">
        <p><strong>{dirty.message}.</strong> This space asks for a clean tree before a run.</p>
        <button type="button" className="button primary" onClick={dirty.commitAndRun}>Commit checkpoint and run</button>
        <button type="button" className="button" onClick={dirty.runAnyway}>Run anyway</button>
        <IconButton icon="x" label="Dismiss" onClick={onDismissDirty} />
      </div>
    );
  }
  if (run?.phase === 'delay') {
    return (
      <div className="banner" data-kind="wait">
        <p>Starts in <strong className="mono" role="timer">{duration(Math.max(0, run.delayUntil - now + 999))}</strong></p>
        <button type="button" className="button primary" onClick={() => act.run('start-now')}><Icon name="play" />Start now</button>
      </div>
    );
  }
  if (run?.phase === 'cooldown') {
    const { tool, until, known } = run.cooldown;
    return (
      <div className="banner" data-kind="wait" role="status">
        <p><strong>{TOOLS[tool]} is out of quota.</strong> {step ? `“${step.title}”` : 'The queue'} goes on in <strong className="mono" role="timer">{duration(Math.max(0, until - now + 999))}</strong>{known ? '' : ' (no reset time was given)'}</p>
        <button type="button" className="button primary" onClick={() => act.run('resume')}><Icon name="play" />Resume now</button>
      </div>
    );
  }
  if (run?.phase === 'paused') {
    return (
      <div className="banner" data-kind="wait" role="status">
        <p><strong>Paused{step ? ` after “${step.title}”` : ''}.</strong></p>
        <button type="button" className="button primary" onClick={() => act.run('resume')}><Icon name="play" />Resume</button>
      </div>
    );
  }
  if (run?.phase === 'blocked') {
    return (
      <div className="banner" data-kind="failed" role="alert">
        <p><strong>“{step?.title}” needs attention.</strong> {step?.error}</p>
        {step && canContinue(ws, step) && <button type="button" className="button primary" title="Go on in the same conversation" onClick={() => act.continue(step)}><Icon name="play" />Continue</button>}
        <button type="button" className="button" title="Run the step again from its start" onClick={() => act.run('retry')}><Icon name="refresh" />Retry</button>
        <button type="button" className="button" onClick={() => act.run('skip')}>Skip</button>
      </div>
    );
  }
  return null;
}

import { useEffect, useState } from 'react';
import { spaceStatus } from '../Sidebar.jsx';
import { ConfirmButton, Elapsed, Icon, StatusPill, ToolBadge } from '../ui.jsx';
import { LANE, TOOLS, actions, approvalsOf, canContinue, firstPending, useLog, useNow } from '../relay.js';
import { duration } from '../text.jsx';
import { Approval } from './Approvals.jsx';

/** A phone has no room for a whole path; the last folder and the file name say enough. */
const shortPath = (target) => target.replace(/^[a-z]:[\\/].*[\\/](?=[^\\/]+[\\/][^\\/]+$)/i, '…/');

/** What an agent is saying and doing right now, in a few lines. */
function Tail({ source, id }) {
  const log = useLog(source, id);
  const lines = log.events.filter((e) => ['text', 'tool', 'subagent', 'section', 'notice', 'output'].includes(e.type)).slice(-5);
  if (!lines.length) return <p className="hint">{log.loading ? 'Loading…' : 'No output yet'}</p>;
  return (
    <ul className="tail">
      {lines.map((e) => <li key={e.i} data-type={e.type}>{e.type === 'tool' ? <><b>{e.name}</b> {shortPath(e.target)}</> : e.type === 'subagent' ? <><b>{e.name}</b> {e.status === 'running' ? 'started' : 'finished'}</> : e.text.replace(/\*\*|`/g, '').trim().slice(-400)}</li>)}
    </ul>
  );
}

function Work({ source, item, blocked, children }) {
  return (
    <div className="pocket-work">
      <div className="pocket-work-head"><ToolBadge tool={item.takenOverBy ?? item.tool} /><StatusPill status={blocked ? 'blocked' : item.status} stage={item.stage} /><Elapsed step={item} /></div>
      <h3>{item.title}</h3>
      {item.error && <p className="notice" data-error>{item.error}</p>}
      {source !== undefined && <Tail source={source} id={item.id} />}
      {children}
    </div>
  );
}

/** One message to every session of a pod. It reaches working Claude sessions after their next tool call. */
function Steer({ channel, sessions, attempt }) {
  const [text, setText] = useState('');
  const names = channel.sessionIds.map((id) => sessions.find((s) => s.id === id)).filter(Boolean);
  const send = async (e) => {
    e.preventDefault();
    if (text.trim() && await attempt(() => actions.podMessage(channel.id, `@all ${text.trim()}`), `Sent to ${names.map((s) => s.alias).join(' and ')}`)) setText('');
  };
  return (
    <form className="steer" onSubmit={send}>
      <label htmlFor={`steer-${channel.id}`}>{names.map((s) => s.alias).join(' + ')}</label>
      <div>
        <input id={`steer-${channel.id}`} type="text" placeholder="Tell all of them…" autoComplete="off" enterKeyHint="send" value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="button primary" disabled={!text.trim()}>Send @all</button>
      </div>
    </form>
  );
}

function Controls({ ws, attempt }) {
  const { run } = ws;
  const act = (action) => () => attempt(() => actions.run(ws.id, action));
  const pending = firstPending(ws);
  const held = ws.steps.find((s) => s.id === run?.stepId);
  if (!run) {
    return (
      <div className="pocket-controls">
        <ConfirmButton className="button primary" confirm="Start now?" disabled={!ws.steps.some((s) => s.enabled)} onConfirm={() => attempt(() => (pending && canContinue(ws, pending) ? actions.continueStep(pending.id) : actions.start(ws.id, pending ? { fromStepId: pending.id } : {})), 'Queue started')}><Icon name="play" />{pending ? `Continue from #${ws.steps.indexOf(pending) + 1}` : 'Run queue'}</ConfirmButton>
      </div>
    );
  }
  return (
    <div className="pocket-controls">
      {['running', 'cooldown', 'delay'].includes(run.phase) && <button type="button" className="button" aria-pressed={run.pauseAfter} onClick={act(run.pauseAfter ? 'unpause' : 'pause')}><Icon name="pause" />{run.pauseAfter ? 'Will pause' : 'Pause after step'}</button>}
      {run.phase === 'delay' && <button type="button" className="button primary" onClick={act('start-now')}><Icon name="play" />Start now</button>}
      {['paused', 'cooldown'].includes(run.phase) && <button type="button" className="button primary" onClick={act('resume')}><Icon name="play" />Resume{run.phase === 'cooldown' && ' now'}</button>}
      {run.phase === 'blocked' && <>{held && canContinue(ws, held) && <button type="button" className="button primary" onClick={() => attempt(() => actions.continueStep(held.id))}><Icon name="play" />Continue</button>}<button type="button" className="button" onClick={act('retry')}><Icon name="refresh" />Retry</button><button type="button" className="button" onClick={act('skip')}>Skip</button></>}
      <ConfirmButton className="button danger" confirm="Abort the run?" onConfirm={act('abort')}><Icon name="stop" />Abort</ConfirmButton>
    </div>
  );
}

const WORD = { blocked: 'Needs approval', running: 'Working', failed: 'Needs attention', queued: 'Waiting', done: 'Done', idle: 'Idle' };

function SpaceCard({ relay, ws, attempt }) {
  const status = spaceStatus(ws, relay);
  const now = useNow(['cooldown', 'delay'].includes(ws.run?.phase));
  const approvals = approvalsOf(relay, ws.id);
  const isBlocked = (id) => approvals.some((a) => a.targetId === id);
  const lanes = (relay.groups ?? []).filter((g) => g.workspaceId === ws.id).flatMap((g) => g.lanes);
  const channels = (relay.dock?.channels ?? []).filter((c) => c.workspaceId === ws.id);
  const sessions = (relay.dock?.sessions ?? []).filter((s) => s.workspaceId === ws.id && ['working', 'waiting'].includes(s.state));
  const step = ws.steps.find((s) => s.id === ws.run?.stepId);
  const enabled = ws.steps.filter((s) => s.enabled);
  const busy = Boolean(ws.run || approvals.length || lanes.some((l) => l.run) || sessions.length);
  const [open, setOpen] = useState(busy);
  useEffect(() => { if (busy) setOpen(true); }, [busy]);
  const wait = ws.run?.phase === 'cooldown' ? [`${TOOLS[ws.run.cooldown.tool]} is out of quota. Goes on in`, ws.run.cooldown.until] : ws.run?.phase === 'delay' ? ['Starts in', ws.run.delayUntil] : null;
  return (
    <section className="pocket-space" data-status={status} aria-label={ws.name}>
      <button type="button" className="pocket-space-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <h2>{ws.name}</h2>
        <span className="status" data-status={status}><span className="dot" />{WORD[status]}</span>
        <span className="progress">{enabled.filter((s) => s.status === 'done').length}/{enabled.length}</span>
        <Icon name="chevron" />
      </button>
      {open && (
        <div className="pocket-body">
          {wait && <p className="notice">{wait[0]} <span className="mono">{duration(Math.max(0, wait[1] - now + 999))}</span></p>}
          {step && <Work source={ws.id} item={{ ...step, stage: ws.run.stage }} blocked={isBlocked(step.id)} />}
          {(ws.run || enabled.length > 0) && <Controls ws={ws} attempt={attempt} />}
          {sessions.map((s) => <Work key={s.id} source={null} item={{ ...s, title: s.alias, status: s.state === 'waiting' ? 'waiting' : 'running' }} blocked={isBlocked(s.id)}><button type="button" className="button danger" onClick={() => attempt(() => actions.stopSession(s.id))}><Icon name="stop" />Stop</button></Work>)}
          {lanes.map((l) => <Work key={l.id} source={l.run ? LANE : undefined} item={{ ...l, stage: l.run?.stage }} blocked={isBlocked(l.id)}>{l.run && <button type="button" className="button danger" onClick={() => attempt(() => actions.runLane(l.id, 'abort'))}><Icon name="stop" />Stop</button>}</Work>)}
          {channels.map((c) => <Steer key={c.id} channel={c} sessions={relay.dock.sessions} attempt={attempt} />)}
          {!busy && !enabled.length && !lanes.length && !channels.length && <p className="hint">This space has no steps.</p>}
        </div>
      )}
    </section>
  );
}

/** The phone layout: what needs you first, then every space. Editing stays on the computer. */
export function Pocket({ relay, attempt }) {
  const { approvals } = relay.hooks;
  const order = { blocked: 0, failed: 1, running: 2, queued: 3 };
  const spaces = relay.workspaces.map((ws) => ({ ws, rank: order[spaceStatus(ws, relay)] ?? 4 })).sort((a, b) => a.rank - b.rank);
  const working = spaces.filter((s) => s.rank === 2).length;
  return (
    <main className="pocket">
      <header><h1>Relay</h1><p role="status">{!relay.connected ? 'Reconnecting…' : approvals.length ? `${approvals.length} waiting for you` : working ? `${working} working` : 'All quiet'}</p></header>
      {approvals.length > 0 && <section className="pocket-approvals" role="alert" aria-label="Permission requests">{approvals.map((a) => <Approval key={a.id} request={a} space={relay.workspaces.find((w) => w.id === a.workspaceId)?.name} attempt={attempt} />)}</section>}
      {spaces.map(({ ws }) => <SpaceCard key={ws.id} relay={relay} ws={ws} attempt={attempt} />)}
      {!spaces.length && <p className="hint">No spaces yet. Add one on your computer.</p>}
    </main>
  );
}

/** Shown to a phone that has not been paired. A scanned code brings the PIN along after the #. */
export function PairPage() {
  const [pin, setPin] = useState(() => location.hash.match(/^#pair=(\d{6})$/)?.[1] ?? '');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const pair = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await actions.pair(pin);
      location.replace('/'); // without the PIN, and now with a session
    } catch (failure) {
      setError(failure.message);
      setPin('');
      setBusy(false);
    }
  };
  return (
    <main className="pair-page">
      <form onSubmit={pair}>
        <h1>Pair with Relay</h1>
        <label htmlFor="pin">Enter the 6-digit PIN from Relay on your computer</label>
        <input id="pin" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} autoFocus value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="submit" className="button primary" disabled={busy || pin.length !== 6}>Pair this phone</button>
      </form>
    </main>
  );
}

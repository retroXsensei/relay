import { useState } from 'react';
import { Activity, Raw } from '../Inspector.jsx';
import { ConfirmButton, Elapsed, Icon, IconButton, StatusPill, ToolBadge } from '../ui.jsx';
import { actions, useLog } from '../relay.js';
import { preview } from '../text.jsx';

const STATUS = { idle: 'idle', working: 'running', waiting: 'waiting', done: 'done' };
export const statusOf = (session) => STATUS[session.state] ?? (session.error === 'Aborted' ? 'aborted' : 'failed');
export const isLive = (session) => session.state === 'working' || session.state === 'waiting';

/** One agent: its live output, its state, and a line to talk to it. The same pane is used alone and inside a pod. */
export function SessionPane({ ws, session, linked = false, attempt, toast, gripProps, onLink, onSplit }) {
  const log = useLog(null, session.id);
  const [raw, setRaw] = useState(false);
  const [text, setText] = useState('');
  const live = isLive(session);
  const waitingToStart = !session.turns && session.prompt.trim();
  const status = statusOf(session);
  const step = { id: session.id, status: live ? 'running' : status, startedAt: session.startedAt, endedAt: session.endedAt, logFile: session.logFile, hint: session.turns ? undefined : waitingToStart ? `Not started. ${preview(session.prompt)}` : 'Not started. Send it a message to begin.' };
  const space = { repoDir: ws.repoDir };

  const send = async (e) => {
    e.preventDefault();
    if (text.trim() && await attempt(() => actions.sendSession(session.id, text))) setText('');
  };
  return (
    <section className="session" data-session={session.id} data-tool={session.tool} data-status={status} aria-label={session.alias}>
      <header className="session-head" {...gripProps}>
        {gripProps && <span className="grip" aria-hidden="true" title="Drag next to another session to link them">⠿</span>}
        <ToolBadge tool={session.tool} />
        <h2 title={session.title || session.alias}>{session.alias}</h2>
        <StatusPill status={status} />
        <Elapsed step={step} />
        <span className="session-actions">
          <IconButton icon="terminal" label="Raw terminal" aria-pressed={raw} onClick={() => setRaw(!raw)} />
          {onLink && <IconButton icon="link" label={`Link ${session.alias} with…`} onClick={onLink} />}
          {onSplit && <IconButton icon="unlink" label={`Split ${session.alias} off`} onClick={onSplit} />}
          {!linked && !live && <ConfirmButton className="icon-button" confirm="Remove?" aria-label={`Remove ${session.alias}`} title="Remove" onConfirm={() => attempt(() => actions.removeSession(session.id))}><Icon name="trash" /></ConfirmButton>}
        </span>
      </header>
      {session.error && !live && status === 'failed' && <p className="notice" data-error role="alert">{session.error}</p>}
      {raw ? <Raw ws={space} step={step} log={log} toast={toast} /> : <Activity ws={space} step={step} log={log} />}
      <form className="session-send" onSubmit={send}>
        <input type="text" aria-label={`Message ${session.alias}`} placeholder={live && !linked ? 'Working…' : live ? 'Delivered while it works, or on its next turn' : `Message ${session.alias}`} disabled={live && !linked} value={text} onChange={(e) => setText(e.target.value)} />
        {waitingToStart && !text ? (
          <button type="button" className="button" onClick={() => attempt(() => actions.startSession(session.id))}><Icon name="play" />Start</button>
        ) : <button type="submit" className="button" disabled={!text.trim() || (live && !linked)}>Send</button>}
        {live && <button type="button" className="button danger" onClick={() => attempt(() => actions.stopSession(session.id))}><Icon name="stop" />Stop</button>}
      </form>
    </section>
  );
}

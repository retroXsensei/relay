import { useRef, useState } from 'react';
import { useStick } from '../Inspector.jsx';
import { Chip, ConfirmButton, Icon, IconButton } from '../ui.jsx';
import { actions } from '../relay.js';
import { Markdown } from '../text.jsx';
import { ApprovalDialog } from './StudioDialogs.jsx';
import { SessionPane } from './SessionPane.jsx';

const MODES = { pair: ['Peer pair', 'Both work and message each other when needed'], 'review-loop': ['Builder ↔ Reviewer', 'Each finished build goes to the reviewer until it is approved'], broadcast: ['Broadcast', 'Every message and finished turn goes to all'] };
const KINDS = { handoff: 'hand-off', approval: 'approved' };
const time = (ts) => new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const RIPPLE_MS = 1600;

/** Middle of a member's pane, as a share of the bridge. You speak from the middle. */
const spot = (channel, alias) => {
  const at = channel.members.findIndex((m) => m.alias === alias);
  return at < 0 ? 50 : ((at + 0.5) / channel.members.length) * 100;
};

/** The luminous line under the panes. A message runs along it from its sender to each receiver. */
function Tether({ channel }) {
  const recent = channel.messages.filter((m) => Date.now() - m.ts < RIPPLE_MS * 2).slice(-4);
  return (
    <div className="tether" data-status={channel.held ?? channel.status} aria-hidden="true">
      {channel.members.map((m) => <span key={m.alias} className="tether-node" data-tool={m.tool} data-live={['working', 'waiting'].includes(m.state) || undefined} style={{ left: `${spot(channel, m.alias)}%` }} />)}
      {recent.flatMap((m) => channel.members.filter((to) => to.alias !== m.from && (m.to === 'all' || m.to === to.alias)).map((to) => (
        <span key={`${m.id}:${to.alias}`} className="tether-pulse" data-tool={channel.members.find((s) => s.alias === m.from)?.tool} style={{ '--from': `${spot(channel, m.from)}%`, '--to': `${spot(channel, to.alias)}%` }} />
      )))}
    </div>
  );
}

function notice(channel) {
  const queued = channel.messages.filter((m) => !m.quiet && channel.members.some((to) => to.alias !== m.from && (m.to === 'all' || m.to === to.alias) && !m.readBy.includes(to.alias))).length;
  const waiting = `${queued} ${queued === 1 ? 'message is' : 'messages are'} waiting`;
  if (channel.status === 'checking') return ['wait', 'Approved. Running the check gate…'];
  if (channel.status === 'done') return ['done', `Approved by ${channel.reviewer}. Send a message to start the next task.`];
  if (channel.status === 'paused') return ['wait', `Tether paused.${queued ? ` ${waiting}.` : ''}`];
  if (channel.held === 'fuse') return ['wait', `Exchange limit reached, ${waiting}. Extend or reset it.`];
  if (channel.held === 'repo') return ['wait', `The queue is using this repo. ${waiting} until it is free.`];
  return null;
}

function Bridge({ channel, sessions, attempt, onUnlink }) {
  const [approval, setApproval] = useState(false);
  const { mode, exchangeCount: used, maxExchanges: max, status } = channel;
  const update = (patch) => attempt(() => actions.updatePod(channel.id, patch));
  const act = (action) => attempt(() => actions.podAction(channel.id, action));
  const ready = sessions.filter((s) => !s.turns && s.prompt.trim() && !(mode === 'review-loop' && s.alias === channel.reviewer));
  return (
    <div className="bridge">
      <Tether channel={channel} />
      <div className="bridge-bar">
        <div className="segmented" role="group" aria-label="Link mode">
          {Object.entries(MODES).map(([id, [name, title]]) => <button key={id} type="button" aria-pressed={mode === id} title={title} onClick={() => mode !== id && update({ mode: id })}>{name}</button>)}
        </div>
        {mode === 'review-loop' && <button type="button" className="button quiet" onClick={() => setApproval(true)}><Icon name="gate" />{channel.check && channel.autoCommit ? 'Check + commit' : channel.check ? 'Check' : channel.autoCommit ? 'Commit' : 'After approval'}</button>}
        <span className="fuse" data-blown={used >= max || undefined} title="Each delivery between agents uses one. At the limit, messages wait for you.">
          <span className="fuse-pips" aria-hidden="true">{Array.from({ length: max }, (_, i) => <i key={i} data-used={i < used || undefined} />)}</span>
          <span className="fuse-count">{used} / {max} turns</span>
          <button type="button" className="fuse-add" disabled={max >= 20} aria-label="Allow 2 more exchanges" title="Allow 2 more" onClick={() => update({ maxExchanges: Math.min(20, max + 2) })}>+2</button>
          <IconButton icon="refresh" label="Reset the exchange count" disabled={!used} onClick={() => act('reset')} />
        </span>
        <span className="spacer" />
        {ready.length > 0 && status !== 'paused' && <button type="button" className="button primary" onClick={() => act('start')}><Icon name="play" />{ready.length > 1 ? `Start ${ready.length === 2 ? 'both' : 'all'}` : `Start ${ready[0].alias}`}</button>}
        {(status === 'active' || status === 'paused') && <button type="button" className="button" aria-pressed={status === 'paused'} onClick={() => act(status === 'paused' ? 'resume' : 'pause')}><Icon name={status === 'paused' ? 'play' : 'pause'} />{status === 'paused' ? 'Resume tether' : 'Pause tether'}</button>}
        <button type="button" className="button" onClick={onUnlink}><Icon name="unlink" />Unlink</button>
      </div>
      {approval && <ApprovalDialog channel={channel} onClose={() => setApproval(false)} />}
    </div>
  );
}

const Sender = ({ channel, alias }) => {
  const member = channel.members.find((m) => m.alias === alias);
  const name = { human: 'You', relay: 'Relay', all: 'everyone' }[alias] ?? alias;
  return <span className="sender" data-tool={member?.tool} data-from={member ? undefined : alias}>{name}</span>;
};

function Messages({ channel, attempt }) {
  const [text, setText] = useState('');
  const input = useRef(null);
  const { ref, stuck, setStuck, onScroll } = useStick(channel.messages);
  const send = async (e) => {
    e?.preventDefault();
    if (text.trim() && await attempt(() => actions.podMessage(channel.id, text))) {
      setText(text.match(/^@[\w-]+\s/)?.[0] ?? ''); // keep talking to the same one
      setStuck(true);
    }
  };
  const mention = (alias) => {
    setText((t) => `@${alias} ${t.replace(/^@[\w-]*\s*/, '')}`);
    input.current.focus();
  };
  const current = text.match(/^@([\w-]+)/)?.[1] ?? 'all';
  return (
    <>
      <ol className="messages" ref={ref} onScroll={onScroll} tabIndex={0} role="log" aria-label="Messages">
        {channel.messages.map((m) => (
          <li key={m.id} className="message" data-from={m.from} data-kind={m.kind}>
            <p className="message-head">
              <Sender channel={channel} alias={m.from} /><span aria-hidden="true">→</span><span className="sr-only">to</span><Sender channel={channel} alias={m.to} />
              {KINDS[m.kind] && <Chip kind={m.kind}>{KINDS[m.kind]}</Chip>}
              <time dateTime={new Date(m.ts).toISOString()}>{time(m.ts)}</time>
              {!m.quiet && channel.members.some((to) => to.alias !== m.from && (m.to === 'all' || m.to === to.alias) && !m.readBy.includes(to.alias)) && <span className="unread">not read yet</span>}
            </p>
            <Markdown text={m.body} />
          </li>
        ))}
        {!channel.messages.length && <li className="nothing">Nothing said yet. Messages between the agents appear here, and you can join in at any time.</li>}
      </ol>
      {!stuck && <button type="button" className="button to-end" onClick={() => setStuck(true)}><Icon name="down" />Latest</button>}
      <form className="composer" onSubmit={send}>
        <div className="mentions" role="group" aria-label="Send to">
          {['all', ...channel.members.map((m) => m.alias)].map((alias) => <button key={alias} type="button" className="pill" aria-pressed={current === alias} onClick={() => mention(alias)}>@{alias}</button>)}
        </div>
        <textarea ref={input} rows={1} aria-label="Message to the pod" placeholder="Write to everyone, or start with @ and a name" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) send(e); }} />
        <button type="submit" className="button primary" disabled={!text.trim()}>Send</button>
      </form>
    </>
  );
}

const SECTIONS = { plan: 'Plan', contracts: 'Contracts', decisions: 'Decisions', todo: 'To do' };

function BoardSection({ channel, id, attempt }) {
  const entry = channel.board[id];
  const [draft, setDraft] = useState(null); // { text, rev }: rev is what the edit started from, so an agent's newer text is not lost
  const save = async () => {
    if (await attempt(() => actions.writeBoard(channel.id, id, draft.text, draft.rev))) setDraft(null);
  };
  return (
    <section className="note" aria-label={SECTIONS[id]}>
      <header>
        <h3>{SECTIONS[id]}</h3>
        {entry.updatedBy && <span className="hint">{entry.updatedBy === 'human' ? 'You' : entry.updatedBy}, {time(entry.updatedAt)}</span>}
        {draft ? (
          <>
            <button type="button" className="button quiet" onClick={() => setDraft(null)}>Cancel</button>
            <button type="button" className="button" onClick={save}>Save</button>
          </>
        ) : <IconButton icon="edit" label={`Edit ${SECTIONS[id]}`} onClick={() => setDraft({ text: entry.text, rev: entry.rev })} />}
      </header>
      {draft && draft.rev !== entry.rev && <p className="notice">{entry.updatedBy} changed this while you were editing. Copy your text, cancel, and edit the new version.</p>}
      {draft ? <textarea autoFocus aria-label={SECTIONS[id]} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && e.ctrlKey) save(); }} />
        : entry.text.trim() ? <div className="note-text" tabIndex={0} role="region" aria-label={`${SECTIONS[id]} text`}><Markdown text={entry.text} /></div> : <p className="hint">Empty</p>}
    </section>
  );
}

function Locks({ channel, attempt }) {
  if (!channel.locks.length) return <p className="nothing">No file is claimed. An agent claims a file before it edits it, and the claim ends with its turn.</p>;
  return (
    <ul className="locks">
      {channel.locks.map((lock) => (
        <li key={lock.filePath}>
          <Icon name="lock" /><code>{lock.filePath}</code><Sender channel={channel} alias={lock.ownerAlias} /><time dateTime={new Date(lock.claimedAt).toISOString()}>since {time(lock.claimedAt)}</time>
          <ConfirmButton confirm="Unlock anyway?" aria-label={`Force unlock ${lock.filePath}`} onConfirm={() => attempt(() => actions.unlockFile(channel.id, lock.filePath), `Unlocked ${lock.filePath}`)}>Force unlock</ConfirmButton>
        </li>
      ))}
    </ul>
  );
}

function Comms({ channel, attempt }) {
  const [tab, setTab] = useState('messages');
  const tabs = [['messages', 'Messages', channel.messages.length], ['board', 'Blackboard', Object.values(channel.board).filter((s) => s.text.trim()).length], ['locks', 'File locks', channel.locks.length]];
  const id = (name) => `${channel.id}-${name}`;
  const said = notice(channel);
  const onKeyDown = (e) => {
    const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!move) return;
    const next = tabs[(tabs.findIndex(([name]) => name === tab) + move + tabs.length) % tabs.length][0];
    setTab(next);
    document.getElementById(id(next)).focus();
  };
  return (
    <div className="comms">
      <div className="comms-head">
        <div role="tablist" aria-label="Shared by the pod" onKeyDown={onKeyDown}>
          {tabs.map(([name, label, count]) => <button key={name} id={id(name)} type="button" role="tab" aria-selected={tab === name} aria-controls={id('panel')} tabIndex={tab === name ? 0 : -1} onClick={() => setTab(name)}>{label}{count > 0 && <span className="tab-count">{count}</span>}</button>)}
        </div>
        <p className="pod-notice" role="status" data-kind={said?.[0]}>{said?.[1]}</p>
      </div>
      <div id={id('panel')} role="tabpanel" aria-labelledby={id(tab)} className="comms-panel" data-tab={tab}>
        {tab === 'messages' ? <Messages channel={channel} attempt={attempt} /> : tab === 'board' ? Object.keys(SECTIONS).map((name) => <BoardSection key={name} channel={channel} id={name} attempt={attempt} />) : <Locks channel={channel} attempt={attempt} />}
      </div>
    </div>
  );
}

export function Pod({ ws, channel, sessions, attempt, toast }) {
  const names = sessions.map((s) => s.alias);
  const saved = ({ transcript }) => (transcript ? `Unlinked. Messages and notes are in ${transcript.split(/[\\/]/).slice(-2).join('/')}` : 'Unlinked');
  return (
    <article className="pod" data-pod={channel.id} aria-label={`Linked: ${names.join(' and ')}`}>
      <div className="pod-panes">
        {sessions.map((session) => (
          <SessionPane key={session.id} ws={ws} session={session} linked attempt={attempt} toast={toast} onSplit={sessions.length > 2 ? () => attempt(() => actions.leavePod(channel.id, session.id)) : undefined} />
        ))}
      </div>
      <Bridge channel={channel} sessions={sessions} attempt={attempt} onUnlink={() => attempt(() => actions.unlink(channel.id), saved)} />
      <Comms channel={channel} attempt={attempt} />
    </article>
  );
}

import { useLayoutEffect, useRef, useState } from 'react';
import { Chip, ConfirmButton, Elapsed, Icon, IconButton, StatusPill, Switch, ToolBadge } from './ui.jsx';
import { TOOLS, canContinue, healerOf, promptSkills } from './relay.js';
import { preview } from './text.jsx';

/** Slides cards from their old position to the new one whenever the order changes. */
function useFlip(order) {
  const ref = useRef(null);
  const tops = useRef(new Map());
  useLayoutEffect(() => {
    const next = new Map();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const el of ref.current?.children ?? []) {
      const { id } = el.dataset;
      if (!id) continue;
      next.set(id, el.offsetTop);
      const moved = (tops.current.get(id) ?? el.offsetTop) - el.offsetTop;
      if (moved && !still) el.animate([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
    tops.current = next;
  }, [order]);
  return ref;
}

const swap = (ids, from, to) => {
  const next = ids.slice();
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
};

function Badges({ step }) {
  const skills = [...new Set([...step.skills, ...promptSkills(step.prompt)])];
  const healer = healerOf(step);
  return (
    <>
      {skills.length > 0 && <Chip icon="skill" title={`Skills: ${skills.join(', ')}`}>{skills.length} {skills.length === 1 ? 'skill' : 'skills'}</Chip>}
      {step.takenOverBy && <Chip icon="refresh" kind="used" title={`${TOOLS[step.tool]} ran out of quota, so ${TOOLS[step.takenOverBy]} finished this step`}>{TOOLS[step.takenOverBy]} took over</Chip>}
      {step.check && <Chip icon="gate" title={`Check gate: ${step.check}`}>{step.check.split('\n')[0]}</Chip>}
      {healer && <Chip icon="heal" kind={step.healAttempts ? 'used' : undefined} title={`If the check gate fails, ${TOOLS[healer]} gets the output and tries to fix it, up to ${step.autoHealRetries}×${step.healAttempts ? `. Used ${step.healAttempts} in the last run` : ''}`}>{step.healAttempts ? `Healed ${step.healAttempts}/${step.autoHealRetries}` : `Heal ×${step.autoHealRetries}`}</Chip>}
      {step.postHeadSha ? <Chip icon="branch" title={step.autoCommit ? `Commit: ${step.commitMessage || step.title}` : 'Committed by the agent'}>{step.postHeadSha.slice(0, 7)}</Chip> : step.autoCommit && <Chip icon="branch" title={`Commit: ${step.commitMessage || step.title}`}>Commit</Chip>}
    </>
  );
}

function Card({ ws, step, index, count, blocked, selected, dragging, act, dragProps, onMove }) {
  const { run } = ws;
  const busy = run?.stepId === step.id && run.phase !== 'paused';
  const canStart = !run || run.phase === 'paused' || run.phase === 'blocked';
  return (
    <li className="card" data-id={step.id} data-status={step.status} data-selected={selected || undefined} data-off={!step.enabled || undefined} data-dragging={dragging || undefined} {...dragProps.card}>
      <span className="grip" aria-hidden="true" title="Drag to reorder" {...dragProps.grip}>⠿</span>
      <div className="card-order">
        <span className="order">#{index + 1}</span>
        <Switch checked={step.enabled} label={step.enabled ? 'Enabled: click to skip this step' : 'Disabled: click to include this step'} onChange={(enabled) => act.updateStep(step, { enabled })} />
      </div>
      <div className="card-main">
        <div className="card-head">
          <ToolBadge tool={step.tool} />
          <button type="button" className="card-title" onClick={() => act.select(step.id)} onDoubleClick={() => act.edit(step)}>{step.title}</button>
          <StatusPill status={blocked ? 'blocked' : step.status} stage={busy ? run.stage : null} />
          <Elapsed step={step} />
          {canContinue(ws, step) && <button type="button" className="button continue" title="Go on where this step stopped, then with the rest of the queue" onClick={() => act.continue(step)}><Icon name="play" />Continue</button>}
        </div>
        <p className="card-preview" data-code={step.tool === 'shell' || undefined}>{preview(step.prompt)}</p>
        <div className="card-foot">
          <Badges step={step} />
          <span className="card-actions">
            {canStart && <button type="button" className="run-here" onClick={() => act.start({ fromStepId: step.id })}>Run from here<Icon name="play" /></button>}
            {act.canLanes && step.tool !== 'shell' && !busy && <IconButton icon="race" label="Race: Claude vs. agy" onClick={() => act.race(step)} />}
            <IconButton icon="edit" label="Edit" onClick={() => act.edit(step)} />
            {step.preHeadSha && !busy && <IconButton icon="undo" label="Rollback" onClick={() => act.rollback(step)} />}
            <IconButton icon="copy" label="Duplicate" onClick={() => act.duplicate(step)} />
            <IconButton icon="up" label="Move up" disabled={index === 0} onClick={() => onMove(index, index - 1)} />
            <IconButton icon="down" label="Move down" disabled={index === count - 1} onClick={() => onMove(index, index + 1)} />
            {!busy && <ConfirmButton className="icon-button" confirm="Delete?" aria-label="Delete" title="Delete" onConfirm={() => act.remove(step)}><Icon name="trash" /></ConfirmButton>}
          </span>
        </div>
      </div>
    </li>
  );
}

function Empty({ act, canImportCanon }) {
  return (
    <div className="empty">
      <h2>No steps in this space yet</h2>
      <p>Add a prompt, or drop .txt and .md files here from Explorer.</p>
      <div className="empty-actions">
        <button type="button" className="button primary" onClick={act.addStep}><Icon name="plus" />Add prompt</button>
        {canImportCanon && <button type="button" className="button" onClick={act.importCanon}>Import canon-queue</button>}
      </div>
    </div>
  );
}

export function QueueView({ ws, selectedId, act, approvals }) {
  const [drag, setDrag] = useState(null); // { id, order }: the order shown while a card is in the air
  const byId = new Map(ws.steps.map((s) => [s.id, s]));
  const ids = ws.steps.map((s) => s.id);
  const order = drag && drag.order.length === ids.length && drag.order.every((id) => byId.has(id)) ? drag.order : ids;
  const list = useFlip(order.join());

  const dragProps = (id) => ({
    grip: {
      draggable: true,
      onDragStart(e) {
        const card = e.currentTarget.closest('.card');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('application/x-relay-step', id);
        e.dataTransfer.setDragImage(card, 16, 24);
        setDrag({ id, order: ids });
      },
      onDragEnd: () => setDrag(null),
    },
    card: {
      onDragOver(e) {
        if (!drag) return;
        e.preventDefault();
        const from = order.indexOf(drag.id);
        const to = order.indexOf(id);
        if (from === to) return;
        // Swap only past the midpoint, otherwise cards of different heights flicker back and forth.
        const box = e.currentTarget.getBoundingClientRect();
        const past = e.clientY > box.top + box.height / 2;
        if (from < to ? past : !past) setDrag({ ...drag, order: swap(order, from, to) });
      },
    },
  });
  // dragenter needs accepting as well as dragover: it fires alone whenever a card slides under the pointer,
  // and letting go at that moment would otherwise be refused.
  const accept = (e) => drag && e.preventDefault();
  const drop = (e) => {
    if (!drag) return;
    e.preventDefault();
    if (order.join() !== ids.join()) act.reorder(order);
    setDrag(null);
  };

  return (
    <ol className="queue" ref={list} onDragEnter={accept} onDragOver={accept} onDrop={drop}>
      {order.map((id, index) => (
        <Card key={id} ws={ws} step={byId.get(id)} index={index} count={order.length} blocked={approvals.some((a) => a.targetId === id)} selected={id === selectedId} dragging={drag?.id === id} act={act} dragProps={dragProps(id)} onMove={(from, to) => act.reorder(swap(ids, from, to))} />
      ))}
    </ol>
  );
}

const COLUMNS = [
  ['Queued / Idle', 'idle', ['idle', 'queued']],
  ['Working', 'running', ['running']],
  ['Done', 'done', ['done']],
  ['Failed', 'failed', ['failed', 'aborted']],
];

export function BoardView({ ws, selectedId, act }) {
  return (
    <div className="board">
      {COLUMNS.map(([title, key, statuses]) => {
        const steps = ws.steps.filter((s) => statuses.includes(s.status));
        return (
          <section key={key} className="column" data-status={key} aria-label={title}>
            <h2><span className="status" data-status={key}><span className="dot" /></span>{title}<span className="count">{steps.length}</span></h2>
            <ul>
              {steps.map((step) => (
                <li key={step.id}>
                  <button type="button" className="tile" data-selected={step.id === selectedId || undefined} data-off={!step.enabled || undefined} aria-pressed={step.id === selectedId} onClick={() => act.select(step.id)}>
                    <span className="tile-head"><span className="order">#{ws.steps.indexOf(step) + 1}</span><ToolBadge tool={step.tool} /></span>
                    <span className="tile-title">{step.title}</span>
                    <span className="tile-foot">
                      {['queued', 'aborted', 'running'].includes(step.status) && <StatusPill status={step.status} stage={ws.run?.stepId === step.id ? ws.run.stage : null} />}
                      {!step.enabled && <Chip>off</Chip>}
                      <Elapsed step={step} />
                      {step.postHeadSha && <Chip icon="branch">{step.postHeadSha.slice(0, 7)}</Chip>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function Center({ ws, view, selectedId, act, canImportCanon, approvals }) {
  const [over, setOver] = useState(false);
  const hasFiles = (e) => e.dataTransfer.types.includes('Files');
  const acceptFiles = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setOver(true);
  };
  return (
    <div
      className="center-body"
      data-over={over || undefined}
      onDragEnter={acceptFiles}
      onDragOver={acceptFiles}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
      onDrop={(e) => { if (hasFiles(e)) { e.preventDefault(); setOver(false); act.importFiles([...e.dataTransfer.files]); } }}
    >
      {!ws.steps.length ? <Empty act={act} canImportCanon={canImportCanon} /> : view === 'board' ? <BoardView ws={ws} selectedId={selectedId} act={act} /> : <QueueView ws={ws} selectedId={selectedId} act={act} approvals={approvals} />}
      {over && <div className="drop-hint">Drop .txt or .md files to add them as steps</div>}
    </div>
  );
}

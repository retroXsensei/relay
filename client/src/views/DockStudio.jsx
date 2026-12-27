import { useEffect, useRef, useState } from 'react';
import { Icon } from '../ui.jsx';
import { actions } from '../relay.js';
import { LinkDialog } from './StudioDialogs.jsx';
import { Pod } from './Pod.jsx';
import { SessionPane } from './SessionPane.jsx';

const MAGNET = 110; // px between two edges at which they start to pull
const APPROACH = 28; // px a card must first move towards its neighbour: cards already sit close together
const IN_VIEW = 260; // px of a snapped card that stay on screen when the edge it joins is at the side of the window
const GAP = 36; // px left open between snapped cards while you hold them, for the tether to show

/**
 * The dock edge the dragged card would snap to. `card` is where the pointer has taken it, `home` where it started.
 * @returns {{ el: Element, side: 'left' | 'right' } | null}
 */
export function findSnap(card, home, pointer, targets) {
  let best = null;
  for (const { el, box } of targets) {
    const over = pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom;
    const level = Math.min(card.bottom, box.bottom) - Math.max(card.top, box.top) > 60;
    if (!over && !level) continue;
    const edges = [['right', card.left - box.right, home.left - box.right], ['left', box.left - card.right, box.left - home.right]];
    for (const [side, gap, before] of edges) {
      const near = Math.abs(gap) <= MAGNET && before - gap >= APPROACH;
      const onHalf = over && (pointer.x > (box.left + box.right) / 2) === (side === 'right');
      if (!near && !onHalf) continue;
      const distance = near ? Math.abs(gap) : MAGNET;
      if (!best || distance < best.distance) best = { el, box, side, distance };
    }
  }
  return best;
}

/** Pointer-driven drag. Positions are written straight to the DOM, so moving a card does not re-render its log. */
function useDockDrag(canvas, onDock) {
  const tether = useRef(null);
  const drag = useRef(null);
  const dock = useRef(onDock);
  dock.current = onDock;

  const clear = () => {
    canvas.current?.querySelectorAll('[data-snap]').forEach((el) => delete el.dataset.snap);
    tether.current?.setAttribute('hidden', '');
  };

  const place = (d, x, y, snap) => {
    const scrolled = canvas.current.scrollTop - d.scrollTop;
    let dx = x - d.x;
    let dy = y - d.y;
    if (snap) {
      dx = snap.side === 'right' ? snap.box.right + GAP - d.home.left : snap.box.left - GAP - d.home.right;
      dy = Math.max(snap.box.top, Math.min(d.home.top + dy, snap.box.bottom - 60)) - d.home.top;
      const view = canvas.current.getBoundingClientRect();
      const free = dx;
      dx = Math.min(view.right - IN_VIEW - d.home.left, Math.max(view.left + IN_VIEW - d.home.right, dx));
      // Kept in view, the card covers the edge, so the tether runs above it instead of between the two.
      const mid = dx === free ? (Math.max(d.home.top + dy, snap.box.top) + Math.min(d.home.bottom + dy, snap.box.bottom)) / 2 : d.home.top + dy - 14;
      const [from, to] = snap.side === 'right' ? [snap.box.right, d.home.left + dx] : [d.home.right + dx, snap.box.left];
      tether.current.removeAttribute('hidden');
      for (const line of tether.current.querySelectorAll('line')) Object.entries({ x1: from, x2: to, y1: mid, y2: mid + 0.01 }).forEach(([k, v]) => line.setAttribute(k, v));
      tether.current.querySelectorAll('circle').forEach((c, i) => { c.setAttribute('cx', i ? to : from); c.setAttribute('cy', mid); });
    }
    d.card.style.transform = `translate(${dx}px, ${dy + scrolled}px)`;
  };

  const settle = (card) => {
    card.style.transform = '';
    delete card.dataset.dragging;
    delete card.dataset.held;
  };

  const move = (e) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    if (!d.moving && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
    if (!d.moving) {
      d.moving = true;
      d.card.dataset.dragging = '';
    }
    const [dx, dy] = [e.clientX - d.x, e.clientY - d.y];
    const { left, right, top, bottom } = d.home;
    const targets = [...canvas.current.querySelectorAll('[data-dock]')].filter((el) => el !== d.card).map((el) => ({ el, box: el.getBoundingClientRect() }));
    const snap = findSnap({ left: left + dx, right: right + dx, top: top + dy, bottom: bottom + dy }, d.home, { x: e.clientX, y: e.clientY }, targets);
    if (snap?.el !== d.snap?.el || snap?.side !== d.snap?.side) clear();
    d.snap = snap;
    if (snap) snap.el.dataset.snap = snap.side;
    if (snap) d.card.dataset.held = snap.side;
    else delete d.card.dataset.held;
    place(d, e.clientX, e.clientY, snap);
  };

  const finish = async (commit) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    clear();
    if (!commit || !d.snap) return settle(d.card);
    // Stay where it snapped until the pod replaces the card; go home if the link was refused.
    await dock.current(d.card.dataset.dock, d.snap.el.dataset.dock, d.snap.side);
    setTimeout(settle, 250, d.card);
    return undefined;
  };

  useEffect(() => {
    const cancel = (e) => e.key === 'Escape' && drag.current && finish(false);
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  });

  const gripProps = {
    onPointerDown(e) {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      const card = e.currentTarget.closest('[data-dock]');
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { card, pointerId: e.pointerId, x: e.clientX, y: e.clientY, home: card.getBoundingClientRect(), scrollTop: canvas.current.scrollTop, moving: false, snap: null };
    },
    onPointerMove: move,
    onPointerUp: () => finish(true),
    onPointerCancel: () => finish(false),
  };
  return { gripProps, tether };
}

export function DockStudio({ ws, dock, act, attempt, toast }) {
  const canvas = useRef(null);
  const [linking, setLinking] = useState(null); // session id whose “Link with…” dialog is open
  const sessions = dock?.sessions.filter((s) => s.workspaceId === ws.id) ?? [];
  const pods = dock?.channels.filter((c) => c.workspaceId === ws.id) ?? [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const alone = sessions.filter((s) => !pods.some((p) => p.sessionIds.includes(s.id)));

  const link = (id, target, side) => attempt(() => {
    const pod = pods.find((p) => p.id === target);
    if (pod) return actions.joinPod(pod.id, id, side === 'left' ? pod.sessionIds[0] : undefined);
    return actions.link(side === 'left' ? [id, target] : [target, id]);
  }, `Linked ${byId.get(id)?.alias}`);
  const { gripProps, tether } = useDockDrag(canvas, link);

  if (!dock) {
    return (
      <div className="empty">
        <h2>Studio needs a restart of Relay</h2>
        <p>The running daemon is from before Studio was added. When your queue is finished, run stop.bat and start Relay again.</p>
      </div>
    );
  }
  if (!sessions.length) {
    return (
      <div className="empty">
        <h2>No live sessions yet</h2>
        <p>Create two, then drag one next to the other. They link up and can message each other while they work.</p>
        <div className="empty-actions">
          <button type="button" className="button primary" onClick={act.addSession}><Icon name="plus" />New session</button>
          {ws.steps.some((s) => s.tool !== 'shell') && <button type="button" className="button" onClick={act.dockStep}>From queue</button>}
        </div>
      </div>
    );
  }
  const open = byId.get(linking);
  const targets = open ? [...pods.filter((p) => p.members.length < 3).map((p) => ({ id: p.id, members: p.members })), ...alone.filter((s) => s !== open).map((s) => ({ id: s.id, members: [s] }))] : [];
  return (
    <div className="studio" ref={canvas}>
      {pods.map((pod) => {
        const members = pod.sessionIds.map((id) => byId.get(id)).filter(Boolean);
        return <div key={pod.id} className="pod-slot" data-dock={members.length < 3 ? pod.id : undefined}><Pod ws={ws} channel={pod} sessions={members} attempt={attempt} toast={toast} /></div>;
      })}
      {alone.length > 0 && (
        <ul className="dock-cards" data-only={!pods.length || undefined}>
          {alone.map((session) => (
            <li key={session.id} data-dock={session.id}>
              <SessionPane ws={ws} session={session} attempt={attempt} toast={toast} gripProps={gripProps} onLink={() => setLinking(session.id)} />
            </li>
          ))}
        </ul>
      )}
      <svg className="tether-preview" ref={tether} hidden aria-hidden="true"><line className="glow" /><line className="core" /><circle r="4" /><circle r="4" /></svg>
      {open && <LinkDialog session={open} targets={targets} onPick={(target) => link(open.id, target.id, 'right')} onClose={() => setLinking(null)} />}
    </div>
  );
}

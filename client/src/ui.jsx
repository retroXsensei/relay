import { useEffect, useRef, useState } from 'react';
import { duration } from './text.jsx';
import { TOOLS, useNow } from './relay.js';

const PATHS = {
  play: 'M5 3.5v9l7.5-4.5z',
  pause: 'M5.5 3.5v9M10.5 3.5v9',
  stop: 'M4.5 4.5h7v7h-7z',
  plus: 'M8 3v10M3 8h10',
  edit: 'M10.5 3l2.5 2.5L6 12.5H3.5V10zM9 4.5L11.5 7',
  copy: 'M6 6h7v7H6zM3 10V3h7',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5',
  gear: 'M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6M10.5 3v3M5.5 10v3',
  search: 'M7 12A5 5 0 107 2a5 5 0 000 10zM10.7 10.7L14 14',
  check: 'M3.5 8.5l3 3 6-7',
  x: 'M4 4l8 8M12 4l-8 8',
  chevron: 'M6 4l4 4-4 4',
  branch: 'M5 5.5v5M5 5.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM5 13.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM11 6.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM11 6.5C11 9 5 8 5 10.5',
  file: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3',
  sound: 'M3 6.5v3h2.5L9 12.5v-9L5.5 6.5zM11.5 6a3 3 0 010 4',
  mute: 'M3 6.5v3h2.5L9 12.5v-9L5.5 6.5zM11.5 6.5l3 3M14.5 6.5l-3 3',
  bell: 'M4 11V7.5a4 4 0 018 0V11l1 1H3zM7 14h2',
  refresh: 'M13 8a5 5 0 11-1.5-3.5M13 2.5v3h-3',
  follow: 'M8 12a4 4 0 100-8 4 4 0 000 8zM8 1.5V4M8 12v2.5M1.5 8H4M12 8h2.5',
  clock: 'M8 14A6 6 0 108 2a6 6 0 000 12zM8 4.5V8l2.5 1.5',
  gate: 'M8 2l5 2v4c0 3-2 5-5 6-3-1-5-3-5-6V4z',
  heal: 'M3 8a5 5 0 018.5-3.5L13 6M13 3v3h-3M13 8a5 5 0 01-8.5 3.5L3 10M3 13v-3h3',
  skill: 'M8 2.5l1.6 3.9L13.5 8l-3.9 1.6L8 13.5 6.4 9.6 2.5 8l3.9-1.6z',
  link: 'M6.5 9.5l3-3M7 5l1.5-1.5a2.5 2.5 0 013.5 3.5L10.5 8.5M9 11l-1.5 1.5A2.5 2.5 0 014 9l1.5-1.5',
  unlink: 'M7 5l1.5-1.5a2.5 2.5 0 013.5 3.5L10.5 8.5M9 11l-1.5 1.5A2.5 2.5 0 014 9l1.5-1.5M3 3l10 10',
  lock: 'M4 7.5h8v6H4zM5.5 7.5V5.5a2.5 2.5 0 015 0v2',
  terminal: 'M2.5 3.5h11v9h-11zM5 6.5L7 8 5 9.5M8.5 10h2.5',
  race: 'M3 3v10M3 3.5h4.5v4H3M7.5 5H13L11 7.5 13 10H7.5V7.5',
  lanes: 'M3 3v10M8 3v10M13 3v10M3 8h0',
  merge: 'M4.5 5.5v5M4.5 5.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM4.5 13.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM11.5 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM4.5 5.5c0 2 2 2.5 5.5 2.5',
  chart: 'M3 13V8M6.5 13V3M10 13V6M13.5 13v-3',
  phone: 'M5 1.5h6a1 1 0 011 1v11a1 1 0 01-1 1H5a1 1 0 01-1-1v-11a1 1 0 011-1zM7.5 12.5h1',
  shield: 'M8 2l5 2v4c0 3-2 5-5 6-3-1-5-3-5-6V4zM8 5.5v3M8 10.5v.2',
  undo: 'M6 3.5L3 6.5l3 3M3 6.5h6a3.5 3.5 0 010 7H6',
};
export const Icon = ({ name }) => (
  <svg className="icon" viewBox="0 0 16 16" aria-hidden="true" data-fill={name === 'play' || name === 'stop' || undefined}>
    <path d={PATHS[name]} />
  </svg>
);

export const IconButton = ({ icon, label, ...rest }) => (
  <button type="button" className="icon-button" aria-label={label} title={label} {...rest}>
    <Icon name={icon} />
  </button>
);

export const Chip = ({ icon, children, title, kind }) => <span className="chip" title={title} data-kind={kind}>{icon && <Icon name={icon} />}<span>{children}</span></span>;

export const ToolBadge = ({ tool }) => <span className="tool-badge" data-tool={tool}>{TOOLS[tool]}</span>;

const STATUS_LABEL = { idle: 'Idle', queued: 'Queued', running: 'Working', done: 'Done', failed: 'Failed', aborted: 'Aborted', waiting: 'Waiting', blocked: 'Needs approval' };
const STAGE_LABEL = { heal: 'Healing', check: 'Checking', commit: 'Committing', quota: 'Waiting for quota' };
export const StatusPill = ({ status, stage }) => (
  <span className="status" data-status={status === 'running' && stage === 'quota' ? 'waiting' : status}>
    <span className="dot" />
    {(status === 'running' && STAGE_LABEL[stage]) || STATUS_LABEL[status]}
  </span>
);

export function Elapsed({ step }) {
  const live = step.status === 'running';
  const now = useNow(live);
  if (!step.startedAt || step.status === 'queued') return null;
  return <span className="elapsed" data-live={live || undefined}>{duration((live ? Math.max(now, step.startedAt) : step.endedAt) - step.startedAt)}</span>;
}

export const Switch = ({ checked, onChange, label }) => (
  <button type="button" role="switch" aria-checked={checked} aria-label={label} title={label} className="switch" onClick={() => onChange(!checked)}>
    <span />
  </button>
);

/** Destructive actions take a second click; the prompt resets if you move on. */
export function ConfirmButton({ children, confirm, onConfirm, className = 'button', ...rest }) {
  const [armed, setArmed] = useState(false);
  return (
    <button type="button" className={className} data-armed={armed || undefined} onBlur={() => setArmed(false)} onMouseLeave={() => setArmed(false)} onClick={() => (armed ? onConfirm() : setArmed(true))} {...rest} {...(armed ? { 'aria-label': confirm, title: confirm } : {})}>
      {armed ? confirm : children}
    </button>
  );
}

/** Native modal dialog: the browser supplies the focus trap, Escape handling and inert background. */
export function Dialog({ label, className = '', onClose, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    dialog.querySelector('[data-autofocus]')?.focus();
    return () => dialog.close();
  }, []);
  // Close only when the press starts on the backdrop, so dragging a text selection out of the dialog keeps it open.
  return (
    <dialog ref={ref} className={`dialog ${className}`} aria-label={label} onCancel={(e) => { e.preventDefault(); onClose(); }} onMouseDown={(e) => e.target === ref.current && onClose()}>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}

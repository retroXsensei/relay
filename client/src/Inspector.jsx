import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Elapsed, Icon, IconButton, StatusPill, ToolBadge } from './ui.jsx';
import { TOOLS, actions, canContinue, useLog, useNow } from './relay.js';
import { Markdown, ansi, compact, duration, shortMs, stripAnsi } from './text.jsx';

/** Keeps a scroller pinned to the bottom until the user scrolls up; scrolling back down pins it again. */
export function useStick(content) {
  const ref = useRef(null);
  const [stuck, setStuck] = useState(true);
  useLayoutEffect(() => {
    if (stuck && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [content, stuck]);
  // A pane that gets narrower rewraps its lines, which would otherwise look like the user scrolling up.
  useEffect(() => {
    if (!stuck) return undefined;
    const el = ref.current;
    const observer = new ResizeObserver(() => { el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, [stuck]);
  const onScroll = useCallback(() => {
    const el = ref.current;
    setStuck(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  }, []);
  return { ref, stuck, setStuck, onScroll };
}

/* ── Activity ──────────────────────────────────────────────────────── */
const TOOL_STATE = { running: 'running', ok: 'done', error: 'failed', stopped: 'aborted' };
const TOOL_WORD = { running: 'running', ok: 'succeeded', error: 'failed', stopped: 'stopped' };

const ToolCall = memo(function ToolCall({ event, root }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="tool-call" data-status={TOOL_STATE[event.status]} data-sub={event.sub || undefined}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="tool-state">{event.status === 'ok' ? <Icon name="check" /> : event.status === 'error' ? <Icon name="x" /> : <span className="dot" />}<span className="sr-only">{TOOL_WORD[event.status]}</span></span>
        <span className="tool-name">{event.name}</span>
        <span className="tool-target" title={event.target}>{event.target.replaceAll(`${root}\\`, '')}</span>
        {event.ms != null && <span className="tool-ms">{shortMs(event.ms)}</span>}
        <Icon name="chevron" />
      </button>
      {open && (
        <div className="tool-detail">
          {event.detail && <pre tabIndex={0}>{event.detail}</pre>}
          {event.result ? <pre tabIndex={0} data-result>{ansi(event.result)}</pre> : event.status !== 'running' && <p className="hint">No output</p>}
        </div>
      )}
    </div>
  );
});

const Thinking = memo(function Thinking({ text }) {
  return <details className="thinking"><summary>Thinking<span>{text.replace(/\s+/g, ' ').slice(0, 120)}</span></summary><p>{text}</p></details>;
});

const Output = memo(function Output({ text }) {
  return <pre className="output" tabIndex={0}>{ansi(text)}</pre>;
});

/** One helper agent, from SubagentStart to SubagentStop. The rail on the left joins cards that ran one after another. */
const Subagent = memo(function Subagent({ event }) {
  const [open, setOpen] = useState(false);
  const live = event.status === 'running';
  const now = useNow(live);
  const time = live ? duration(Math.max(0, now - event.at)) : event.ms != null ? shortMs(event.ms) : 'no end reported';
  return (
    <div className="subagent" data-status={TOOL_STATE[event.status]}>
      <button type="button" aria-expanded={open} disabled={!event.text} onClick={() => setOpen(!open)}>
        <span className="subagent-node" aria-hidden="true" />
        <span className="subagent-name">{event.name}</span>
        <span className="subagent-state">{live ? 'Subagent working' : event.status === 'ok' ? 'Subagent finished' : 'Subagent stopped'}</span>
        <span className="tool-ms">{time}</span>
        {event.text && <Icon name="chevron" />}
      </button>
      {event.text && (open ? <Markdown text={event.text} /> : <p>{event.text.replace(/[*`]+/g, '').replace(/\s+/g, ' ').slice(0, 200)}</p>)}
    </div>
  );
});

function Event({ event, root }) {
  switch (event.type) {
    case 'text': return <Markdown text={event.text} />;
    case 'tool': return <ToolCall event={event} root={root} />;
    case 'subagent': return <Subagent event={event} />;
    case 'thinking': return <Thinking text={event.text} />;
    case 'output': return <Output text={event.text} />;
    case 'section': return <p className="section" data-heal={/^(?:Auto-heal|Failover|Resumed)/.test(event.text) || undefined}>{event.text}</p>;
    case 'notice': return <p className="notice">{event.text}</p>;
    case 'init': return <p className="init">{event.model}<span>{event.session?.slice(0, 8)}</span></p>;
    case 'result': return event.ok ? null : <p className="notice" data-error>{event.text}</p>;
    default: return null;
  }
}

export function Activity({ ws, step, log }) {
  const { ref, stuck, setStuck, onScroll } = useStick(log.events);
  return (
    <div className="pane-body">
      <div className="activity" ref={ref} onScroll={onScroll} tabIndex={0} role="log" aria-live="off" aria-label="Activity">
        {log.events.map((event) => <Event key={event.i} event={event} root={ws.repoDir} />)}
        {!log.events.length && <NoOutput step={step} log={log} />}
      </div>
      {!stuck && <button type="button" className="button to-end" onClick={() => setStuck(true)}><Icon name="down" />Latest</button>}
    </div>
  );
}

function NoOutput({ step, log }) {
  const message = log.error ?? step.hint ?? (log.loading ? 'Loading…' : step.status === 'running' ? 'Waiting for the first output…' : step.status === 'queued' ? 'Queued. Output appears here when it starts.' : 'This step has not run yet.');
  return <p className="nothing" role="status">{message}</p>;
}

/* ── Raw terminal ──────────────────────────────────────────────────── */
const LINE = 18;

export function Raw({ ws, step, log, toast }) {
  const [filter, setFilter] = useState('');
  const [view, setView] = useState({ top: 0, height: 800 });
  const lines = useMemo(() => {
    const numbered = log.raw.map((text, i) => ({ text, n: log.dropped + i + 1 }));
    const needle = filter.toLowerCase();
    return needle ? numbered.filter((l) => stripAnsi(l.text).toLowerCase().includes(needle)) : numbered;
  }, [log.raw, log.dropped, filter]);
  const { ref, stuck, setStuck, onScroll } = useStick(lines);
  const measure = useCallback(() => {
    const el = ref.current;
    if (el) setView({ top: el.scrollTop, height: el.clientHeight });
  }, [ref]);
  useEffect(() => {
    const observer = new ResizeObserver(measure);
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [measure, ref]);
  const first = Math.max(0, Math.floor(view.top / LINE) - 20);
  const visible = lines.slice(first, first + Math.ceil(view.height / LINE) + 40);

  const copy = async () => {
    await navigator.clipboard.writeText(lines.map((l) => stripAnsi(l.text)).join('\n'));
    toast(`Copied ${lines.length} lines`);
  };
  return (
    <div className="pane-body">
      <div className="raw-bar">
        <label className="filter"><Icon name="search" /><input type="search" name="filter" aria-label="Filter lines" placeholder="Filter lines" value={filter} onChange={(e) => setFilter(e.target.value)} /></label>
        <span className="count">{filter ? `${lines.length} of ${log.raw.length}` : `${log.raw.length} lines`}</span>
        <button type="button" className="button quiet" aria-pressed={stuck} title="Keep the newest line in view" onClick={() => setStuck(!stuck)}>Auto-scroll</button>
        <button type="button" className="button quiet" disabled={!lines.length} onClick={() => copy().catch((e) => toast(e.message, 'failed'))}>Copy log</button>
        <button type="button" className="button quiet" disabled={!step.logFile} title={step.logFile ?? undefined} onClick={() => actions.openLog(ws.id, step.id).catch((e) => toast(e.message, 'failed'))}>Open log file</button>
      </div>
      <div className="raw" ref={ref} tabIndex={0} aria-label="Raw output" role="region" onScroll={() => { onScroll(); measure(); }}>
        {lines.length ? (
          <div className="raw-space" style={{ height: lines.length * LINE }}>
            <div className="raw-lines" style={{ transform: `translateY(${first * LINE}px)` }}>
              {visible.map((l) => <div key={l.n} className="raw-line" data-relay={l.text.startsWith('[relay] ') || undefined}><span className="raw-n">{l.n}</span>{ansi(l.text)}</div>)}
            </div>
          </div>
        ) : filter ? <p className="nothing">No line contains “{filter}”.</p> : <NoOutput step={step} log={log} />}
      </div>
    </div>
  );
}

/* ── Git diff ──────────────────────────────────────────────────────── */
export function parseDiff(text) {
  const files = [];
  let file = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { path: line.match(/ b\/(.*)$/)?.[1] ?? line.slice(11), kind: 'modified', added: 0, removed: 0, lines: [] };
      files.push(file);
      inHunk = false;
    } else if (!file) continue;
    else if (line.startsWith('@@')) {
      const [, from, to] = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/) ?? [];
      oldLine = Number(from);
      newLine = Number(to);
      inHunk = true;
      file.lines.push({ type: 'hunk', text: line });
    } else if (!inHunk) {
      if (line.startsWith('new file')) file.kind = 'added';
      else if (line.startsWith('deleted file')) file.kind = 'deleted';
      else if (line.startsWith('rename from ')) Object.assign(file, { kind: 'renamed', from: line.slice(12) });
      else if (line.startsWith('Binary files')) file.binary = true;
    } else if (line[0] === '+') {
      file.added++;
      file.lines.push({ type: 'add', n: newLine++, text: line.slice(1) });
    } else if (line[0] === '-') {
      file.removed++;
      file.lines.push({ type: 'del', n: oldLine++, text: line.slice(1) });
    } else if (line[0] === ' ') {
      oldLine++;
      file.lines.push({ type: 'ctx', n: newLine++, text: line.slice(1) });
    }
  }
  return files;
}

const SHOWN = 1500;
export function DiffFile({ file, initiallyOpen }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [all, setAll] = useState(false);
  const lines = all ? file.lines : file.lines.slice(0, SHOWN);
  return (
    <section className="diff-file">
      <h3>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" />
          <span className="diff-path" title={file.from ? `${file.from} → ${file.path}` : file.path}><bdi>{file.path}</bdi></span>
          {file.kind !== 'modified' && <span className="chip">{file.kind}</span>}
          <span className="diff-add">+{file.added}</span><span className="diff-del">−{file.removed}</span>
        </button>
      </h3>
      {open && (
        <div className="diff-lines" tabIndex={0} role="region" aria-label={`Changes in ${file.path}`}>
          <div>
            {file.binary && <p className="nothing">Binary file</p>}
            {lines.map((l, i) => <div key={i} className="diff-line" data-type={l.type}><span className="diff-n">{l.n}</span><span className="diff-sign">{{ add: '+', del: '−' }[l.type]}</span>{l.text}</div>)}
            {lines.length < file.lines.length && <button type="button" className="button quiet" onClick={() => setAll(true)}>Show {file.lines.length - lines.length} more lines</button>}
          </div>
        </div>
      )}
    </section>
  );
}

function Diff({ ws, step, git, onRollback }) {
  const [state, setState] = useState({ loading: true });
  const [reload, setReload] = useState(0);
  // The working tree changes under us, so its summary is part of the key.
  const key = step.postHeadSha ?? JSON.stringify([git?.dirty, git?.files, step.status]);
  useEffect(() => {
    let live = true;
    actions.diff(ws.id, step.id).then(
      (result) => live && setState({ ...result, files: parseDiff(result.diff) }),
      (error) => live && setState({ error: error.message }),
    );
    return () => { live = false; };
  }, [ws.id, step.id, key, reload]);

  const { files = [], error, loading, truncated } = state;
  const sum = (field) => files.reduce((n, f) => n + f[field], 0);
  return (
    <div className="pane-body">
      <div className="raw-bar">
        <span className="diff-scope">{state.commit ? <>Changes from this step <code>{state.commit.slice(0, 7)}</code></> : 'Uncommitted changes in the repo'}</span>
        {files.length > 0 && <span className="count">{files.length} {files.length === 1 ? 'file' : 'files'} <span className="diff-add">+{sum('added')}</span> <span className="diff-del">−{sum('removed')}</span></span>}
        {step.preHeadSha && step.status !== 'running' && <button type="button" className="button danger" title={`Reset the repo to ${step.preHeadSha.slice(0, 7)}, where this step started`} onClick={() => onRollback(step)}><Icon name="undo" />Revert step</button>}
        <IconButton icon="refresh" label="Refresh diff" onClick={() => setReload((n) => n + 1)} />
      </div>
      <div className="diff">
        {truncated && <p className="notice">This diff is larger than 2 MB. Only the first part is shown.</p>}
        {error ? <p className="notice" data-error role="alert">{error}</p> : loading ? <p className="nothing">Loading…</p> : !files.length ? <p className="nothing">No changes. The working tree matches the last commit.</p> : files.map((f, i) => <DiffFile key={`${state.commit}:${f.path}`} file={f} initiallyOpen={i < 8 && f.lines.length < 600} />)}
      </div>
    </div>
  );
}

/* ── Panel ─────────────────────────────────────────────────────────── */
const TABS = [['activity', 'Activity'], ['raw', 'Raw terminal'], ['diff', 'Git diff']];

export function RunStats({ step }) {
  const { stats } = step;
  return (
    <footer className="telemetry">
      <span><Elapsed step={step} /></span>
      {stats?.turns != null && <span>{stats.turns} {stats.turns === 1 ? 'turn' : 'turns'}</span>}
      {stats && <span title={`${stats.inputTokens.toLocaleString('en')} tokens in, ${(stats.cacheTokens ?? 0).toLocaleString('en')} of them from cache, ${stats.outputTokens.toLocaleString('en')} out`}>{compact(stats.inputTokens)} in{stats.cacheTokens > 0 && ` (${compact(stats.cacheTokens)} cached)`} · {compact(stats.outputTokens)} out</span>}
      {stats?.costUsd != null && <span title="Cost reported by the CLI at list price">${stats.costUsd.toFixed(stats.costUsd < 1 ? 3 : 2)}</span>}
      {stats?.denials > 0 && <span className="warn">{stats.denials} denied {stats.denials === 1 ? 'action' : 'actions'}</span>}
      {step.healAttempts > 0 && <span>{step.healAttempts} auto-heal</span>}
      {step.exitCode > 0 && <span>exit {step.exitCode}</span>}
    </footer>
  );
}

export function Inspector({ ws, step, blocked, git, follow, onFollow, tab, setTab, toast, act }) {
  const log = useLog(ws.id, step?.id);
  if (!step) return <aside className="inspector" aria-label="Step output"><p className="nothing">Select a step to see its output and changes.</p></aside>;
  const onKeyDown = (e) => {
    const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!move) return;
    const next = TABS[(TABS.findIndex(([id]) => id === tab) + move + TABS.length) % TABS.length][0];
    setTab(next);
    document.getElementById(`tab-${next}`).focus();
  };
  return (
    <aside className="inspector" aria-label="Step output">
      <header className="inspector-head">
        <div className="inspector-title">
          <ToolBadge tool={step.tool} />
          <h2 title={step.title}>{step.title}</h2>
          <StatusPill status={blocked ? 'blocked' : step.status} stage={ws.run?.stepId === step.id ? ws.run.stage : null} />
          {canContinue(ws, step) && (
            <span className="continue-pair">
              <button type="button" className="button primary continue" title="Go on where this step stopped, then with the rest of the queue" onClick={() => act.continue(step)}><Icon name="play" />Continue</button>
              <button type="button" className="button continue" title="Continue this step, then hold the queue" onClick={() => act.continue(step, 'step')}>Only this step</button>
            </span>
          )}
          <IconButton icon="follow" label={follow ? 'Following the active step' : 'Follow the active step'} aria-pressed={follow} onClick={() => onFollow(!follow)} />
        </div>
        <div role="tablist" aria-label={`${TOOLS[step.tool]} output`} onKeyDown={onKeyDown}>
          {TABS.map(([id, name]) => <button key={id} id={`tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls="inspector-panel" tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}>{name}</button>)}
        </div>
      </header>
      <div id="inspector-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="panel" key={`${step.id}:${tab}`}>
        {tab === 'activity' ? <Activity ws={ws} step={step} log={log} /> : tab === 'raw' ? <Raw ws={ws} step={step} log={log} toast={toast} /> : <Diff ws={ws} step={step} git={git} onRollback={act.rollback} />}
      </div>
      {step.startedAt && <RunStats step={step} />}
    </aside>
  );
}

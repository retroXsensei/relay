import { useEffect, useState } from 'react';
import { Choice } from '../Dialogs.jsx';
import { Dialog, Icon, IconButton } from '../ui.jsx';
import { TOOLS, actions } from '../relay.js';
import { compact, shortMs } from '../text.jsx';

const AGENTS = ['claude', 'agy'];
const percent = (n) => (n == null ? '–' : `${Math.round(n * 100)}%`);
const time = (ms) => (ms == null ? '–' : shortMs(ms));
const count = (n) => (n == null ? '–' : n < 10_000 ? n.toLocaleString('en') : compact(n));
const money = (n) => (n == null ? '–' : `$${n.toFixed(2)}`);
const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [0, 'All']];
const OUTCOME = { done: 'passed', failed: 'failed', aborted: 'aborted', limited: 'out of quota' };

/** `better` says which way is good; the reader should not have to work that out per row. */
const COMPARE = [
  { label: 'Pass rate', better: 'higher is better', value: (t) => t.passRate, format: percent, max: 1, note: (t) => `${t.passed} of ${t.judged} finished runs` },
  { label: 'Median time to pass', better: 'lower is better', value: (t) => t.medianMs, format: time, note: (t) => `over ${t.passed} passed runs` },
  { label: 'Tokens per passed run', better: 'lower is better', value: (t) => t.tokensPerPass, format: count, note: (t) => `${count(t.inputTokens)} in and ${count(t.outputTokens)} out in total` },
  { label: 'Input read from cache', better: 'higher is better', value: (t) => t.cacheRate, format: percent, max: 1, note: (t) => `${count(t.cacheReadTokens)} of ${count(t.inputTokens)} tokens` },
  { label: 'Saved by auto-heal', better: 'runs that passed after a repair', value: (t) => t.healSaves, format: count, note: (t) => `${t.healAttempts} repair ${t.healAttempts === 1 ? 'attempt' : 'attempts'}` },
];

function useTip() {
  const [tip, setTip] = useState(null);
  const show = (value, label) => (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const frame = e.currentTarget.closest('.dialog').getBoundingClientRect();
    setTip({ value, label, x: Math.min(Math.max(box.left + box.width / 2 - frame.left, 90), frame.width - 90), y: box.top - frame.top });
  };
  const on = (value, label) => ({ tabIndex: 0, role: 'img', 'aria-label': `${label}: ${value}`, onPointerEnter: show(value, label), onFocus: show(value, label), onPointerLeave: () => setTip(null), onBlur: () => setTip(null) });
  return [tip && <div className="chart-tip" style={{ left: tip.x, top: tip.y }}><strong>{tip.value}</strong><span>{tip.label}</span></div>, on, () => setTip(null)];
}

/** A bar with a square foot on the baseline and a rounded end where the value is. */
const barPath = (w, h, r = Math.min(4, w)) => `M0 0h${w - r}a${r} ${Math.min(r, h / 2)} 0 0 1 ${r} ${Math.min(r, h / 2)}v${h - 2 * Math.min(r, h / 2)}a${r} ${Math.min(r, h / 2)} 0 0 1 ${-r} ${Math.min(r, h / 2)}h${r - w}z`;

function CompareBars({ row, tools, on }) {
  const values = AGENTS.map((tool) => row.value(tools[tool]));
  const max = row.max ?? Math.max(...values.map((v) => v ?? 0), 0);
  return (
    <figure className="bars">
      <figcaption><span>{row.label}</span><span className="hint">{row.better}</span></figcaption>
      <svg viewBox="0 0 300 44" role="group" aria-label={row.label}>
        <line x1="0.5" x2="0.5" y1="0" y2="44" className="axis" />
        {AGENTS.map((tool, i) => {
          const value = values[i];
          const width = value && max ? Math.max(3, (value / max) * 236) : 0;
          return (
            <g key={tool} transform={`translate(1 ${i * 22 + 3})`} className="bar" data-tool={tool} {...on(row.format(value), `${TOOLS[tool]}, ${row.note(tools[tool])}`)}>
              <rect x="-1" y="-3" width="300" height="22" fill="transparent" />
              {width > 0 && <path d={barPath(width, 14)} />}
              <text x={width + 7} y="11">{row.format(value)}</text>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

/** Time of each recent run, oldest first. Runs that did not pass are drawn hollow, so colour stays the CLI's. */
function Sparkline({ tool, runs, max, on }) {
  const W = 300;
  const H = 56;
  const slot = Math.min(16, W / Math.max(runs.length, 1));
  return (
    <figure className="spark">
      <figcaption><span className="key" data-tool={tool} />{TOOLS[tool]}<span className="hint">{runs.length ? `last ${runs.length}, longest ${time(Math.max(...runs.map((r) => r.durationMs)))}` : 'no runs yet'}</span></figcaption>
      <svg viewBox={`0 0 ${W} ${H + 1}`} role="group" aria-label={`Time of the last ${runs.length} ${TOOLS[tool]} runs`}>
        <line x1="0" x2={W} y1={H + 0.5} y2={H + 0.5} className="axis" />
        {runs.map((run, i) => {
          const height = Math.max(3, (run.durationMs / max) * (H - 4));
          const width = Math.min(slot - 2, 12);
          return (
            <g key={run.id} className="bar" data-tool={tool} data-hollow={run.status !== 'done' || undefined} transform={`translate(${i * slot} 0)`} {...on(time(run.durationMs), `${run.title}, ${OUTCOME[run.status] ?? run.status}, ${count(run.tokens)} tokens`)}>
              <rect width={slot} height={H} fill="transparent" />
              <path d={barPath(height, width)} transform={`translate(1 ${H}) rotate(-90)`} />
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

const Tile = ({ label, value, note }) => <div className="stat"><span>{label}</span><strong>{value}</strong>{note && <span className="hint">{note}</span>}</div>;

function SpaceTable({ spaces }) {
  return (
    <div className="table-scroll" tabIndex={0} role="region" aria-label="Runs per space">
      <table>
        <thead><tr><th scope="col">Space</th><th scope="col">CLI</th><th scope="col">Runs</th><th scope="col">Passed</th><th scope="col">Median</th><th scope="col">Heal saves</th><th scope="col">Tokens in</th><th scope="col">Tokens out</th><th scope="col">Cost</th></tr></thead>
        <tbody>
          {spaces.flatMap((space) => AGENTS.filter((tool) => space.tools[tool].runs).map((tool, i) => {
            const t = space.tools[tool];
            return <tr key={space.id + tool}><th scope="row">{i === 0 ? space.name : <span className="sr-only">{space.name}</span>}</th><td><span className="key" data-tool={tool} />{TOOLS[tool]}</td><td>{t.runs}</td><td>{percent(t.passRate)}</td><td>{time(t.medianMs)}</td><td>{t.healSaves}</td><td>{count(t.inputTokens)}</td><td>{count(t.outputTokens)}</td><td>{money(t.costUsd)}</td></tr>;
          }))}
        </tbody>
      </table>
    </div>
  );
}

export function TelemetryDrawer({ workspaces, onClose }) {
  const [days, setDays] = useState(30);
  const [space, setSpace] = useState('');
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [tip, on, hideTip] = useTip();
  useEffect(() => {
    let live = true;
    setLoading(true);
    actions.metrics(space, days).then((r) => { if (live) { setReport(r); setError(null); setLoading(false); } }, (e) => { if (live) { setError(e.message); setLoading(false); } });
    return () => { live = false; };
  }, [space, days]);
  const longest = report ? Math.max(1, ...AGENTS.flatMap((tool) => report.recent[tool].map((r) => r.durationMs))) : 1;
  const { total } = report ?? {};
  return (
    <Dialog label="Telemetry" className="drawer telemetry-drawer" onClose={onClose}>
      <header className="dialog-head"><h2>Telemetry</h2><IconButton icon="x" label="Close" onClick={onClose} /></header>
      <div className="dialog-scroll" aria-busy={loading} onScroll={hideTip}>
        <div className="chart-filters">
          <Choice label="Time range" options={RANGES} value={days} onChange={setDays} />
          <select aria-label="Space" value={space} onChange={(e) => setSpace(e.target.value)}>
            <option value="">All spaces</option>
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {total?.runs === 0 && <div className="empty"><Icon name="chart" /><h3>No agent runs in this range</h3><p>Every Claude Code and Antigravity run is counted from now on.</p></div>}
        {total?.runs > 0 && (
          <div className="charts" data-stale={loading || undefined}>
            <div className="stats">
              <Tile label="Agent runs" value={count(total.runs)} note={total.limited ? `${total.limited} hit a quota` : null} />
              <Tile label="Pass rate" value={percent(total.passRate)} note={`${total.passed} of ${total.judged}`} />
              <Tile label="Tokens" value={compact(total.inputTokens + total.outputTokens)} note={`${percent(total.cacheRate)} of input cached`} />
              <Tile label="Cost" value={money(total.costUsd)} note="Claude, list price" />
            </div>
            <section>
              <h3>Claude Code vs. Antigravity</h3>
              <p className="legend">{AGENTS.map((tool) => <span key={tool}><span className="key" data-tool={tool} />{TOOLS[tool]}</span>)}</p>
              <div className="bar-grid">{COMPARE.map((row) => <CompareBars key={row.label} row={row} tools={report.tools} on={on} />)}</div>
            </section>
            <section>
              <h3>Time per run</h3>
              <p className="legend"><span><span className="key" data-solid />Passed</span><span><span className="key" data-hollow />Did not pass</span></p>
              <div className="bar-grid">{AGENTS.map((tool) => <Sparkline key={tool} tool={tool} runs={report.recent[tool]} max={longest} on={on} />)}</div>
            </section>
            <section>
              <h3>By space</h3>
              <SpaceTable spaces={space ? report.spaces.filter((s) => s.id === space) : report.spaces} />
            </section>
          </div>
        )}
      </div>
      {tip}
    </Dialog>
  );
}

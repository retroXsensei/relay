import { Icon, IconButton } from './ui.jsx';
import { approvalsOf } from './relay.js';

/** One status per space: what its agents are doing now, or how its queue ended. A waiting approval comes before everything. */
export function spaceStatus(ws, relay) {
  if (approvalsOf(relay, ws.id).length) return 'blocked';
  const agents = relay.hooks.agents.filter((a) => a.workspaceId === ws.id);
  const lanes = (relay.groups ?? []).filter((g) => g.workspaceId === ws.id).flatMap((g) => g.lanes);
  if (ws.run?.phase === 'running' || agents.some((a) => a.state === 'working') || lanes.some((l) => l.run?.phase === 'running')) return 'running';
  if (ws.run?.phase === 'blocked') return 'failed';
  if (ws.run) return 'queued';
  const enabled = ws.steps.filter((s) => s.enabled);
  if (enabled.some((s) => s.status === 'failed')) return 'failed';
  if (enabled.length && enabled.every((s) => s.status === 'done')) return 'done';
  return 'idle';
}
const LABEL = { blocked: 'needs approval', running: 'working', failed: 'needs attention', queued: 'waiting', done: 'done', idle: 'idle' };
const HUES = [28, 200, 85, 165, 350, 255, 50];

function Space({ ws, relay, index, git, active, onSelect, onSettings }) {
  const status = spaceStatus(ws, relay);
  const external = relay.hooks.agents.filter((a) => a.workspaceId === ws.id && a.kind === 'external');
  const enabled = ws.steps.filter((s) => s.enabled);
  const done = enabled.filter((s) => s.status === 'done').length;
  return (
    <li className="space" data-active={active || undefined}>
      <button type="button" className="space-main" aria-current={active || undefined} onClick={onSelect}>
        <span className="monogram" style={{ '--hue': HUES[index % HUES.length] }}>{[...ws.name][0].toUpperCase()}</span>
        <span className="space-text">
          <span className="space-name">{ws.name}</span>
          <span className="space-meta">
            {git?.isRepo ? <span className="branch"><Icon name="branch" /><span>{git.branch}</span></span> : <span className="branch">no git</span>}
            {external.length > 0 && <span className="outside" title="Claude sessions outside Relay, reported by the hooks in this repo">{external.length} in terminal: {external.map((a) => ({ idle: 'ready', working: a.tool ?? 'working', blocked: 'needs approval', done: 'done', failed: a.error || 'failed' })[a.state]).join(', ')}</span>}
          </span>
        </span>
        <span className="space-side">
          <span className="status" data-status={status} title={LABEL[status]}><span className="dot" /><span className="sr-only">{LABEL[status]}</span></span>
          <span className="progress" aria-label={`${done} of ${enabled.length} steps done`}>{done}/{enabled.length}</span>
        </span>
      </button>
      <IconButton icon="gear" label={`Settings for ${ws.name}`} onClick={onSettings} />
    </li>
  );
}

function Health({ cli, daemon, connected }) {
  const row = (name, info) => {
    const state = !info ? 'idle' : info.ok ? 'done' : 'failed';
    return (
      <div className="health-row" title={info?.error ?? info?.path ?? 'Checking…'}>
        <span className="status" data-status={state}><span className="dot" /></span>
        <span>{name}</span>
        <span className="health-value">{info ? (info.version ?? 'not found') : 'checking'}</span>
      </div>
    );
  };
  return (
    <section className="health" aria-label="CLI health">
      {row('claude', cli.claude)}
      {row('agy', cli.agy)}
      {row('daemon', { ok: connected, version: connected ? `pid ${daemon?.pid}` : 'offline', error: connected ? `127.0.0.1:${daemon?.port} · Node ${daemon?.node}` : 'Start Relay again with launch.bat' })}
    </section>
  );
}

export function Sidebar({ relay, activeId, onSelect, onSettings, onAdd, onTelemetry, onGlobalSettings, ui }) {
  return (
    <nav className="sidebar" aria-label="Spaces">
      <div className="sidebar-head">
        <h2>Spaces</h2>
        <IconButton icon={ui.muted ? 'mute' : 'sound'} label={ui.muted ? 'Unmute chimes' : 'Mute chimes'} aria-pressed={!ui.muted} onClick={() => ui.setMuted(!ui.muted)} />
        {/* Relay.exe shows its own notifications, also while this window is closed */}
        {!('__TAURI_INTERNALS__' in window) && <IconButton icon="bell" label={ui.notify ? 'Turn off desktop notifications' : 'Notify me when a step ends while Relay is in the background'} aria-pressed={ui.notify} onClick={ui.toggleNotify} />}
        <IconButton icon="plus" label="New space" onClick={onAdd} />
      </div>
      <ul className="spaces">
        {relay.workspaces.map((ws, index) => (
          <Space key={ws.id} ws={ws} relay={relay} index={index} git={relay.git[ws.id]} active={ws.id === activeId} onSelect={() => onSelect(ws.id)} onSettings={() => onSettings(ws.id)} />
        ))}
      </ul>
      {relay.groups && (
        <div className="sidebar-links">
          <button type="button" onClick={onTelemetry}><Icon name="chart" /><span>Telemetry</span></button>
          <button type="button" onClick={onGlobalSettings}><Icon name="phone" /><span>Pocket Companion</span></button>
        </div>
      )}
      <Health {...relay} />
    </nav>
  );
}

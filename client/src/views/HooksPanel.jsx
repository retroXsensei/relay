import { useEffect, useState } from 'react';
import { ConfirmButton } from '../ui.jsx';
import { actions } from '../relay.js';

/** Nothing is written to the repo until you press Install. */
export function HooksPanel({ ws }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const ask = async (work) => {
    setBusy(true);
    try {
      setState(await work(ws.id));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
    setBusy(false);
  };
  useEffect(() => {
    let live = true;
    actions.hooks(ws.id).then((s) => live && setState(s), (e) => live && setError(e.message));
    return () => { live = false; };
  }, [ws.id]);
  const problem = error ?? state?.error;
  return (
    <div className="field hooks">
      <p className="hint">Runs that Relay starts already report approvals and subagents. Install these hooks only if you also want to see Claude sessions that you start yourself in this repo.</p>
      {state && (
        <>
          <p className="hook-state"><span className="status" data-status={state.installed ? (state.current ? 'done' : 'queued') : 'idle'}><span className="dot" />{state.installed ? (state.current ? 'Installed' : 'Installed, but out of date') : 'Not installed'}</span></p>
          <details>
            <summary>Show what is written</summary>
            <p className="hint">Added to <code>{state.path}</code>. Your other settings stay. The file is kept out of git, because it holds a token for this space.</p>
            <pre tabIndex={0}>{state.snippet}</pre>
          </details>
          <div className="hook-actions">
            {!(state.installed && state.current) && <button type="button" className="button" disabled={busy} onClick={() => ask(actions.installHooks)}>{state.installed ? 'Update hooks' : 'Install hooks'}</button>}
            {state.installed && <ConfirmButton className="button danger" confirm="Remove from this repo?" disabled={busy} onConfirm={() => ask(actions.removeHooks)}>Remove hooks</ConfirmButton>}
          </div>
        </>
      )}
      {problem && <p className="form-error" role="alert">{problem}</p>}
    </div>
  );
}

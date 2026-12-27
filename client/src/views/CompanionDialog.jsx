import { useEffect, useState } from 'react';
import { Toggle } from '../Dialogs.jsx';
import { ConfirmButton, Dialog, IconButton } from '../ui.jsx';
import { actions, useNow } from '../relay.js';
import { duration } from '../text.jsx';

const day = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function Pairing({ state, onNewPin, busy }) {
  const now = useNow(Boolean(state.pin));
  const [copied, setCopied] = useState(false);
  const left = state.pin ? state.pin.expiresAt - now : 0;
  if (left <= 0) return <button type="button" className="button primary pin-new" disabled={busy} onClick={onNewPin}>Pair a phone</button>;
  const { code, qr, appLink } = state.pin;
  return (
    <div className="pairing">
      <svg className="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="QR code that opens Relay on your phone"><rect width={qr.size} height={qr.size} fill="#fff" /><path d={qr.path} fill="#000" /></svg>
      <div>
        <p>Scan this with your phone, or open <code>{state.url}</code> and enter</p>
        <p className="pin" aria-label={`PIN ${[...code].join(' ')}`}>{code.slice(0, 3)} {code.slice(3)}</p>
        <button type="button" className="button" onClick={() => navigator.clipboard.writeText(appLink).then(() => setCopied(true), () => {})}>{copied ? 'Copied' : 'Copy link for the Android app'}</button>
        <p className="hint">Works once. Expires in <span className="mono">{duration(left)}</span>.</p>
      </div>
    </div>
  );
}

export function CompanionDialog({ onClose }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async (work) => {
    setBusy(true);
    try {
      setState(await work());
      setError(null);
    } catch (e) {
      setError(e.message);
    }
    setBusy(false);
  };
  // Polled while open: the phone pairs somewhere else, and this window should notice.
  useEffect(() => {
    let live = true;
    const load = () => actions.companion().then((s) => live && setState(s), (e) => live && setError(e.message));
    load();
    const timer = setInterval(load, 2000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  const chosen = state?.addresses.find((a) => a.address === state.address) ?? state?.addresses[0];
  return (
    <Dialog label="Pocket Companion" className="drawer" onClose={onClose}>
      <header className="dialog-head"><h2>Pocket Companion</h2><IconButton icon="x" label="Close" onClick={onClose} /></header>
      <div className="dialog-scroll">
        <p>Watch your agents from your phone, answer permission requests, steer linked sessions, and run, pause or abort a queue.</p>
        {!state && !error && <p className="hint" role="status">Loading…</p>}
        {state && (
          <>
            <Toggle label="Enable Pocket Companion" hint={state.enabled ? `Relay also answers at ${state.address}.` : 'Off: Relay answers only on this computer.'} checked={state.enabled} onChange={(enabled) => !busy && run(() => actions.setCompanion({ enabled, address: chosen?.address }))} />
            {state.addresses.length > 1 && (
              <div className="field">
                <label htmlFor="companion-address">Address</label>
                <select id="companion-address" value={chosen?.address} disabled={busy} onChange={(e) => run(() => actions.setCompanion({ enabled: state.enabled, address: e.target.value }))}>
                  {state.addresses.map((a) => <option key={a.address} value={a.address}>{a.address} ({a.tailscale ? 'Tailscale' : a.name})</option>)}
                </select>
              </div>
            )}
            {!state.addresses.some((a) => a.tailscale) && <p className="notice">Tailscale was not found. {state.addresses.length ? 'A home network address works only at home, and the connection is not encrypted: anyone on that network could read it. Use it only on a network you trust.' : 'Install and connect it on this computer and your phone, then come back.'}</p>}
            {state.error && <p className="form-error" role="alert">{state.error} Relay keeps trying.</p>}
            {state.enabled && state.listening && <Pairing state={state} busy={busy} onNewPin={() => run(actions.newPin)} />}
            {state.devices.length > 0 && (
              <>
                <h3>Paired devices</h3>
                <ul className="devices">
                  {state.devices.map((d) => <li key={d.id}><span>{d.name}<span className="hint">Last seen {day(d.seenAt)}</span></span><ConfirmButton className="button" confirm="Sign out?" aria-label={`Sign out ${d.name}`} onConfirm={() => run(() => actions.signOut(d.id))}>Sign out</ConfirmButton></li>)}
                </ul>
                <button type="button" className="button danger" disabled={busy} onClick={() => run(() => actions.signOut())}>Revoke paired devices</button>
              </>
            )}
            <p className="hint">A paired browser stays signed in for 30 days, and the Android app for as long as you use it at least once every 30 days. A paired device cannot read prompts, edit steps, change settings or roll back.</p>
          </>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}

import { useState } from 'react';
import { Icon } from '../ui.jsx';
import { actions, useNow } from '../relay.js';
import { duration } from '../text.jsx';

/** One waiting request. It shows the whole input, because approving something you cannot see is not a choice. */
export function Approval({ request, space, attempt }) {
  const [busy, setBusy] = useState(false);
  const now = useNow(true);
  const decide = async (decision) => {
    setBusy(true);
    window.RelayAndroid?.haptic(decision === 'allow' ? 'approve' : 'click');
    await attempt(() => actions.decide(request.id, decision), decision === 'allow' ? `Approved ${request.tool}` : `Denied ${request.tool}`);
    setBusy(false);
  };
  return (
    <article className="approval" data-approval={request.id}>
      <Icon name="shield" />
      <div className="approval-text">
        <p><strong>{request.from ? `The ${request.from} subagent wants` : 'Claude wants'} to use {request.tool}</strong><span>{space ? `${space} · ` : ''}{request.title}</span></p>
        {request.target && <code title={request.target}>{request.target}</code>}
        <details><summary>Full request{request.clipped && ' (first 16,000 characters)'}</summary><pre tabIndex={0}>{request.detail}</pre></details>
      </div>
      <div className="approval-actions">
        <span className="approval-time" role="timer" title={request.external ? 'After this, Claude asks in its own terminal only' : 'After this, the request is denied'}>{duration(Math.max(0, request.expiresAt - now))}</span>
        <button type="button" className="button danger" disabled={busy} onClick={() => decide('deny')}>Deny</button>
        <button type="button" className="button approve" disabled={busy} onClick={() => decide('allow')}><Icon name="check" />Approve</button>
      </div>
    </article>
  );
}

/** Every space's requests, whichever space is open: each one is an agent standing still. */
export function ApprovalBanner({ relay, attempt }) {
  const { approvals } = relay.hooks;
  return (
    <section className="approvals" role="alert" aria-label="Permission requests" hidden={!approvals.length}>
      {approvals.map((request) => <Approval key={request.id} request={request} space={relay.workspaces.find((w) => w.id === request.workspaceId)?.name} attempt={attempt} />)}
    </section>
  );
}

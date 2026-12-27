import { useState } from 'react';
import { Field, SkillPicker, Toggle, useSubmit } from '../Dialogs.jsx';
import { Dialog, IconButton, ToolBadge } from '../ui.jsx';
import { TOOLS, actions } from '../relay.js';

const ROLES = ['Architect', 'Builder', 'Reviewer', 'Frontend', 'Backend'];

const Head = ({ title, onClose }) => (
  <header className="dialog-head">
    <h2>{title}</h2>
    <IconButton icon="x" label="Close" onClick={onClose} />
  </header>
);

export function NewSessionDialog({ ws, onClose }) {
  const [form, setForm] = useState({ tool: 'claude', role: '', skills: [], prompt: '' });
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const { tool, role, skills, prompt } = form;
  const [start, setStart] = useState(false);
  const { error, busy, submit } = useSubmit(() => actions.addSession({ workspaceId: ws.id, ...form, title: prompt.trim().split('\n')[0].slice(0, 80), start: start && Boolean(prompt.trim()) }), onClose);
  return (
    <Dialog label="New session" className="editor session-editor" onClose={onClose}>
      <form onSubmit={submit} onKeyDown={(e) => e.key === 'Enter' && e.ctrlKey && submit(e)}>
        <Head title="New session" onClose={onClose} />
        <div className="dialog-scroll">
          <div className="editor-top">
            <div className="field">
              <Field label="Role">{(p) => <input {...p} type="text" maxLength={40} value={role} placeholder="Optional" onChange={(e) => set({ role: e.target.value })} />}</Field>
              <div className="presets" role="group" aria-label="Role presets">
                {ROLES.map((name) => <button key={name} type="button" aria-pressed={role === name} onClick={() => set({ role: role === name ? '' : name })}>{name}</button>)}
              </div>
            </div>
            <fieldset className="field">
              <legend>Runs with</legend>
              <div className="tool-picker">
                {['claude', 'agy'].map((id) => <label key={id} data-tool={id}><input type="radio" name="tool" value={id} checked={tool === id} onChange={() => set({ tool: id })} />{TOOLS[id]}</label>)}
              </div>
            </fieldset>
          </div>
          <div className="field grow">
            <label htmlFor="session-prompt">Prompt</label>
            <textarea id="session-prompt" data-autofocus value={prompt} spellCheck={false} placeholder="What this session should do. You can also leave it empty and write to it later." onChange={(e) => set({ prompt: e.target.value })} />
          </div>
          <SkillPicker dir={ws.launchDir} prompt={prompt} value={skills} onChange={(next) => set({ skills: next })} />
          <Toggle label="Start right away" hint="Leave this off to link the session first, so that it knows its peers from its first turn." checked={start} onChange={setStart} />
        </div>
        <footer className="dialog-foot">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy}>{start && prompt.trim() ? 'Create and start' : 'Create session'}</button>
        </footer>
      </form>
    </Dialog>
  );
}

export function DockStepDialog({ ws, attempt, onClose }) {
  const steps = ws.steps.filter((s) => s.tool !== 'shell' && s.status !== 'running');
  return (
    <Dialog label="From queue" className="confirm" onClose={onClose}>
      <Head title="Turn a queued step into a session" onClose={onClose} />
      <div className="dialog-scroll">
        <p className="hint">The session gets the step’s prompt and skills. The step stays in the queue, switched off, so it does not run twice. Its check gate and commit settings are not carried over.</p>
        {steps.length ? (
          <ul className="pick-list">
            {steps.map((step) => (
              <li key={step.id}>
                <button type="button" onClick={async () => { if (await attempt(() => actions.dockStep(ws.id, step.id))) onClose(); }}>
                  <span className="order">#{ws.steps.indexOf(step) + 1}</span><ToolBadge tool={step.tool} /><span className="pick-name">{step.title}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="nothing">This space has no Claude Code or Antigravity step to convert.</p>}
      </div>
    </Dialog>
  );
}

/** The way to link without dragging. */
export function LinkDialog({ session, targets, onPick, onClose }) {
  return (
    <Dialog label={`Link ${session.alias}`} className="confirm" onClose={onClose}>
      <Head title={`Link ${session.alias} with…`} onClose={onClose} />
      <div className="dialog-scroll">
        {targets.length ? (
          <ul className="pick-list">
            {targets.map((target) => (
              <li key={target.id}>
                <button type="button" onClick={() => { onClose(); onPick(target); }}>
                  {target.members.map((m) => <ToolBadge key={m.alias} tool={m.tool} />)}<span className="pick-name">{target.members.map((m) => m.alias).join(' + ')}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="nothing">There is no other session to link with yet. Create a second one first.</p>}
      </div>
    </Dialog>
  );
}

export function ApprovalDialog({ channel, onClose }) {
  const [form, setForm] = useState({ check: channel.check, autoCommit: channel.autoCommit, commitMessage: channel.commitMessage });
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const { error, busy, submit } = useSubmit(() => actions.updatePod(channel.id, form), onClose);
  return (
    <Dialog label="After approval" className="confirm" onClose={onClose}>
      <form onSubmit={submit}>
        <Head title="After approval" onClose={onClose} />
        <div className="dialog-scroll">
          <Field label="Check gate" hint="Runs in the repo folder. If it fails, the output goes back to the builder and the loop continues.">{(p) => <input {...p} type="text" className="mono" value={form.check} placeholder="npm test" onChange={(e) => set({ check: e.target.value })} />}</Field>
          <Toggle label="Commit the approved work" hint="Commits everything changed in the repo folder." checked={form.autoCommit} onChange={(autoCommit) => set({ autoCommit })} />
          {form.autoCommit && <Field label="Commit message">{(p) => <input {...p} type="text" value={form.commitMessage} placeholder="Uses the builder’s title if left empty" onChange={(e) => set({ commitMessage: e.target.value })} />}</Field>}
        </div>
        <footer className="dialog-foot">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy}>Save</button>
        </footer>
      </form>
    </Dialog>
  );
}

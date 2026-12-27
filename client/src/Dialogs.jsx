import { useEffect, useId, useRef, useState } from 'react';
import { ConfirmButton, Dialog, Icon, IconButton, Switch } from './ui.jsx';
import { TOOLS, actions, promptSkills } from './relay.js';
import { HooksPanel } from './views/HooksPanel.jsx';

/** Keeps the dialog open and shows the server's message next to the buttons when a save is refused. */
export function useSubmit(save, onClose) {
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await save();
      onClose();
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  };
  return { error, busy, submit };
}

export function Field({ label, hint, children }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      {hint && <p id={`${id}-hint`} className="hint">{hint}</p>}
    </div>
  );
}

export const Toggle = ({ label, hint, checked, onChange }) => (
  <div className="toggle">
    <div><span>{label}</span>{hint && <p className="hint">{hint}</p>}</div>
    <Switch checked={checked} onChange={onChange} label={label} />
  </div>
);

const PRESETS = {
  'Full-Stack': ['tokenleak', 'ponytail', 'api-and-interface-design', 'frontend-ui-engineering', 'security-and-hardening', 'verification-before-completion'],
  'UI Polish': ['frontend-ui-engineering', 'emil-design-eng', 'impeccable', 'accessibility-engineering', 'browser-testing-with-devtools'],
  'Bug Fix': ['tokenleak', 'systematic-debugging', 'test-driven-development', 'verification-before-completion'],
};

/** Pills for every SKILL.md the launch folder offers. Chosen ones come first and stay visible while searching. */
export function SkillPicker({ dir, prompt, value, onChange }) {
  const [state, setState] = useState({ skills: null, error: null });
  const [query, setQuery] = useState('');
  useEffect(() => {
    let live = true;
    actions.skills(dir).then(({ skills }) => live && setState({ skills }), (error) => live && setState({ skills: [], error: error.message }));
    return () => { live = false; };
  }, [dir]);
  const { skills, error } = state;
  const byName = new Map(skills?.map((s) => [s.name, s]));
  const inPrompt = promptSkills(prompt);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (skills ?? []).filter((s) => !value.includes(s.name) && words.every((w) => `${s.name} ${s.description}`.toLowerCase().includes(w)));
  // A search hit in the name is what people mean most of the time, so those go ahead of description hits.
  if (words.length) matches.sort((a, b) => Number(b.name.includes(words[0])) - Number(a.name.includes(words[0])));
  const toggle = (name) => onChange(value.includes(name) ? value.filter((n) => n !== name) : [...value, name]);
  const pill = (name) => {
    const skill = byName.get(name);
    const missing = skills && !skill;
    return <button key={name} type="button" className="pill" aria-pressed={value.includes(name)} data-missing={missing || undefined} title={missing ? 'Not found in the launch folder. The agent will stop if it cannot load it.' : skill && `${skill.description}\n\n${skill.path}`} onClick={() => toggle(name)}>{name}</button>;
  };
  return (
    <div className="field skills" role="group" aria-label="Skills">
      <div className="field-head">
        <span>Skills <span className="count">{value.length ? `${value.length} on` : skills ? `${skills.length} found` : ''}</span></span>
        <span className="presets">
          {Object.entries(PRESETS).map(([name, wanted]) => {
            const names = wanted.filter((n) => byName.has(n));
            const on = names.length > 0 && names.every((n) => value.includes(n));
            return <button key={name} type="button" aria-pressed={on} disabled={!names.length} title={names.join(', ')} onClick={() => onChange(on ? value.filter((n) => !names.includes(n)) : [...new Set([...value, ...names])])}>{name}</button>;
          })}
          {value.length > 0 && <button type="button" onClick={() => onChange([])}>Clear</button>}
        </span>
        <label className="filter"><Icon name="search" /><input type="search" name="skill-search" aria-label="Search skills" placeholder="Search skills" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.ctrlKey) { e.preventDefault(); if (words.length && matches[0]) { toggle(matches[0].name); setQuery(''); } } }} /></label>
      </div>
      <div className="pills">
        {value.map(pill)}
        {matches.map((s) => pill(s.name))}
        {!skills && <span className="hint">Looking for SKILL.md files…</span>}
        {skills && !matches.length && <span className="hint">{error ?? (words.length ? `No other skill matches “${query}”.` : value.length ? '' : `No SKILL.md files under ${dir}`)}</span>}
      </div>
      {inPrompt.length > 0 && <p className="hint">The prompt already activates {inPrompt.length}: {inPrompt.join(', ')}. Only skills missing from that list are added.</p>}
    </div>
  );
}

export const Choice = ({ label, options, value, onChange }) => (
  <div className="segmented" role="group" aria-label={label}>
    {options.map(([id, name]) => <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>{name}</button>)}
  </div>
);

export function StepEditor({ ws, step, onClose }) {
  const [form, setForm] = useState(() => ({ title: '', tool: 'claude', prompt: '', skills: [], check: '', autoHealRetries: 1, healTool: 'same', autoCommit: false, commitMessage: '', ...step }));
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const { title, tool, prompt, skills, check, autoHealRetries, healTool, autoCommit, commitMessage } = form;
  const { error, busy, submit } = useSubmit(() => {
    const input = { title: title.trim() || prompt.trim().split('\n')[0].slice(0, 80), tool, prompt, skills, check, autoHealRetries, healTool, autoCommit, commitMessage };
    return step ? actions.updateStep(ws.id, step.id, input) : actions.addStep(ws.id, input);
  }, onClose);

  return (
    <Dialog label={step ? 'Edit step' : 'New step'} className="editor" onClose={onClose}>
      <form onSubmit={submit} onKeyDown={(e) => e.key === 'Enter' && e.ctrlKey && submit(e)}>
        <header className="dialog-head">
          <h2>{step ? 'Edit step' : 'New step'}</h2>
          <IconButton icon="x" label="Close" onClick={onClose} />
        </header>
        <div className="dialog-scroll">
          <div className="editor-top">
            <Field label="Title">{(p) => <input {...p} type="text" maxLength={200} value={title} placeholder="Uses the first line of the prompt if left empty" onChange={(e) => set({ title: e.target.value })} />}</Field>
            <fieldset className="field">
              <legend>Runs with</legend>
              <div className="tool-picker">
                {Object.entries(TOOLS).map(([id, name]) => (
                  <label key={id} data-tool={id}><input type="radio" name="tool" value={id} checked={tool === id} onChange={() => set({ tool: id })} />{name}</label>
                ))}
              </div>
            </fieldset>
          </div>
          <div className="field grow">
            <label htmlFor="prompt">{tool === 'shell' ? 'Commands' : 'Prompt'}</label>
            <textarea id="prompt" data-autofocus spellCheck={false} value={prompt} onChange={(e) => set({ prompt: e.target.value })} placeholder={tool === 'shell' ? 'npm run build' : 'Paste or write the full prompt. It is sent over stdin exactly as typed.'} />
            <p className="hint counts">
              <span>{tool === 'shell' ? `Runs in ${ws.repoDir}, line by line, and stops at the first failure.` : `Starts in ${ws.launchDir}.`}</span>
              <span className="mono">{prompt.length.toLocaleString('en')} chars · {prompt ? prompt.split('\n').length : 0} {prompt && !prompt.includes('\n') ? 'line' : 'lines'}</span>
            </p>
          </div>
          {tool !== 'shell' && <SkillPicker dir={ws.launchDir} prompt={prompt} value={skills} onChange={(v) => set({ skills: v })} />}
          <div className="editor-bottom">
            <Field label="Check gate" hint="Runs in the repo folder afterwards. A non-zero exit fails the step.">{(p) => <input {...p} type="text" className="mono" spellCheck={false} value={check} placeholder="npm run check" onChange={(e) => set({ check: e.target.value })} />}</Field>
            <div className="field" data-off={!check.trim() || undefined}>
              <span>Auto-heal</span>
              <div className="heal">
                <Choice label="Auto-heal retries" options={[[0, 'Off'], [1, '1'], [2, '2'], [3, '3']]} value={autoHealRetries} onChange={(v) => set({ autoHealRetries: v })} />
                <Choice label="Heal with" options={[['same', 'Same tool'], ['claude', 'Claude'], ['agy', 'agy']]} value={healTool} onChange={(v) => set({ healTool: v })} />
              </div>
              <p className="hint">{!check.trim() ? 'Needs a check gate.' : tool === 'shell' && healTool === 'same' ? 'A shell step cannot repair itself. Pick Claude or agy.' : 'Times the failing output goes back to an agent to fix.'}</p>
            </div>
            <div>
              <Toggle label="Commit when the step passes" checked={autoCommit} onChange={(v) => set({ autoCommit: v })} />
              {autoCommit && <input type="text" name="commit-message" aria-label="Commit message" maxLength={2000} value={commitMessage} placeholder={title || 'Commit message'} onChange={(e) => set({ commitMessage: e.target.value })} />}
            </div>
          </div>
        </div>
        <footer className="dialog-foot">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy || !prompt.trim()}>{step ? 'Save step' : 'Add step'}<kbd>Ctrl ↵</kbd></button>
        </footer>
      </form>
    </Dialog>
  );
}

export function SpaceSettings({ ws, onClose, onCreated }) {
  const [form, setForm] = useState(() => ws ?? { name: '', launchDir: '', repoDir: '', injectPreamble: true, autoHandoff: true, requireCleanGit: false, stopOnError: true, limitPolicy: 'pause', limitCooldownMinutes: 30, approvalTimeoutSeconds: 120 });
  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value?.target ? value.target.value : value }));
  const { error, busy, submit } = useSubmit(async () => {
    const { name, launchDir, repoDir, claudeArgs, agyArgs, injectPreamble, autoHandoff, requireCleanGit, stopOnError, limitPolicy, limitCooldownMinutes, approvalTimeoutSeconds } = form;
    // Folders are sent only when they changed: the server refuses to move a space while it is running.
    const input = { name, claudeArgs, agyArgs, injectPreamble, autoHandoff, requireCleanGit, stopOnError, limitPolicy, limitCooldownMinutes: Number(limitCooldownMinutes), approvalTimeoutSeconds: Number(approvalTimeoutSeconds), ...(launchDir !== ws?.launchDir && { launchDir }), ...((repoDir || launchDir) !== ws?.repoDir && { repoDir: repoDir || launchDir }) };
    if (ws) await actions.updateWorkspace(ws.id, input);
    else onCreated((await actions.addWorkspace(input)).id);
  }, onClose);
  const remove = useSubmit(() => actions.removeWorkspace(ws.id), onClose);
  const path = { type: 'text', className: 'mono', spellCheck: false };

  return (
    <Dialog label={ws ? 'Space settings' : 'New space'} className="drawer" onClose={onClose}>
      <form onSubmit={submit}>
        <header className="dialog-head">
          <h2>{ws ? 'Space settings' : 'New space'}</h2>
          <IconButton icon="x" label="Close" onClick={onClose} />
        </header>
        <div className="dialog-scroll">
          <Field label="Name">{(p) => <input {...p} data-autofocus type="text" required maxLength={80} value={form.name} onChange={set('name')} />}</Field>
          <Field label="Launch folder" hint="Where claude and agy start, so they pick up the skills in this folder.">{(p) => <input {...p} {...path} required value={form.launchDir} placeholder="D:\Workspace" onChange={set('launchDir')} />}</Field>
          <Field label="Repo folder" hint="Where git, check gates and shell steps run. Defaults to the launch folder.">{(p) => <input {...p} {...path} value={form.repoDir} placeholder="D:\Workspace\web-project" onChange={set('repoDir')} />}</Field>
          <h3>Queue</h3>
          <Toggle label="Tell agents which folder to work in" hint="Adds a short note above each prompt when the two folders differ." checked={form.injectPreamble} onChange={set('injectPreamble')} />
          <Toggle label="Hand off to the next step" hint="Adds the last step's changed files and summary above the next prompt." checked={form.autoHandoff} onChange={set('autoHandoff')} />
          <Toggle label="Require a clean git tree" hint="Asks for a checkpoint before a run starts." checked={form.requireCleanGit} onChange={set('requireCleanGit')} />
          <Toggle label="Stop when a step fails" hint="Off: failed steps are marked and the queue carries on." checked={form.stopOnError} onChange={set('stopOnError')} />
          <h3>When a CLI runs out of quota</h3>
          <Choice label="When a CLI runs out of quota" options={[['pause', 'Wait and resume'], ['failover', 'Switch CLI']]} value={form.limitPolicy} onChange={set('limitPolicy')} />
          <p className="hint">{form.limitPolicy === 'pause' ? 'The step waits for the reset time in the error message and then continues the same conversation.' : 'The other CLI gets the prompt and a note on what is already changed. If both are out, Relay waits for whichever is back first.'}</p>
          <Field label="Wait when no reset time is given" hint="Minutes, 1 to 1440.">{(p) => <input {...p} type="number" className="short" required min="1" max="1440" value={form.limitCooldownMinutes} onChange={set('limitCooldownMinutes')} />}</Field>
          <h3>Permission requests</h3>
          <Field label="Seconds to wait for your answer" hint="10 to 3600. After that the request is denied and Claude carries on without it, so a run never hangs.">{(p) => <input {...p} type="number" className="short" required min="10" max="3600" value={form.approvalTimeoutSeconds} onChange={set('approvalTimeoutSeconds')} />}</Field>
          {ws && (
            <>
              <h3>Relay hooks</h3>
              <HooksPanel ws={ws} />
              <h3>Command flags</h3>
              <Field label="claude" hint="Prompts always arrive over stdin. Keep stream-json for the structured Activity view.">{(p) => <textarea {...p} className="mono flags" spellCheck={false} value={form.claudeArgs} onChange={set('claudeArgs')} />}</Field>
              <Field label="agy" hint="Leave out -p: agy reads stdin only without it.">{(p) => <textarea {...p} className="mono flags" spellCheck={false} value={form.agyArgs} onChange={set('agyArgs')} />}</Field>
              <div className="danger-zone">
                <ConfirmButton className="button danger" confirm="Delete space and its steps?" onConfirm={() => remove.submit()}>Delete space</ConfirmButton>
                {remove.error && <p className="form-error" role="alert">{remove.error}</p>}
              </div>
            </>
          )}
        </div>
        <footer className="dialog-foot">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy}>{ws ? 'Save' : 'Create space'}</button>
        </footer>
      </form>
    </Dialog>
  );
}

/** Shows exactly what goes away before anything does. */
export function RollbackDialog({ ws, step, toast, onClose }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const id = step?.id;
  useEffect(() => {
    if (id) actions.rollbackPlan(id).then(setPlan, (e) => setError(e.message));
  }, [id]);
  const confirm = async () => {
    setBusy(true);
    try {
      const { backupRef } = await actions.rollback(ws.id, id, plan.headSha);
      toast(`Rolled back. A copy is in ${backupRef}`);
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Dialog label="Roll back step" className="confirm" onClose={onClose}>
      <header className="dialog-head"><h2>Roll back to before this step?</h2><IconButton icon="x" label="Close" onClick={onClose} /></header>
      <div className="dialog-scroll">
        <p>{step?.title}</p>
        {plan && (
          <>
            <p className="hint">Resets <code>{plan.branch}</code> in {ws.repoDir} to <code>{plan.preHeadSha.slice(0, 7)}</code>.{plan.restoresUncommitted && ' Changes that were uncommitted when the step started come back.'}</p>
            {plan.commits.length > 0 && (
              <div className="field">
                <span>{plan.commits.length === 1 ? 'Removes this commit' : `Removes these ${plan.commits.length} commits, including any made after this step`}</span>
                <ul className="commits">{plan.commits.map((c) => <li key={c.sha}><code>{c.sha.slice(0, 7)}</code><span>{c.subject}</span></li>)}</ul>
              </div>
            )}
            <p>{plan.dirty ? `Discards ${plan.dirty} uncommitted ${plan.dirty === 1 ? 'change' : 'changes'}, new files included.` : 'There are no uncommitted changes to discard.'}</p>
            <p className="hint">Relay saves a copy under refs/relay/backup first. Ignored files are left alone.</p>
          </>
        )}
        {!plan && !error && <p className="hint" role="status">Checking the repo…</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" className="button" data-autofocus onClick={onClose}>Cancel</button>
        <button type="button" className="button danger" disabled={!plan || busy} onClick={confirm}><Icon name="undo" />Roll back</button>
      </footer>
    </Dialog>
  );
}

export function Palette({ commands, onClose }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef(null);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = commands.filter((c) => words.every((w) => `${c.group} ${c.label}`.toLowerCase().includes(w)));
  const at = Math.min(active, shown.length - 1);
  useEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: 'nearest' }); // returns a promise in current Chrome, so it must not be the effect's return value
  }, [at]);

  const run = (command) => {
    onClose();
    command?.run();
  };
  const onKeyDown = (e) => {
    const move = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (move && shown.length) {
      e.preventDefault();
      setActive((at + move + shown.length) % shown.length);
    } else if (e.key === 'Enter' && shown[at]) {
      e.preventDefault();
      run(shown[at]);
    }
  };
  return (
    <Dialog label="Command palette" className="palette" onClose={onClose}>
      <div className="palette-input">
        <Icon name="search" />
        <input data-autofocus type="text" name="command" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={shown[at] ? `command-${at}` : undefined} aria-label="Search commands" placeholder="Type a command or a step name" value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); }} onKeyDown={onKeyDown} />
        <kbd>Esc</kbd>
      </div>
      <ul id="palette-list" role="listbox" aria-label="Commands" ref={list}>
        {shown.map((c, i) => (
          <li key={c.id} id={`command-${i}`} role="option" aria-selected={i === at} onMouseMove={() => i !== at && setActive(i)} onClick={() => run(c)}>
            <span className="palette-group">{c.group}</span><span className="palette-label">{c.label}</span>{c.keys && <kbd>{c.keys}</kbd>}
          </li>
        ))}
      </ul>
      {!shown.length && <p className="palette-none">No command matches “{query}”.</p>}
    </Dialog>
  );
}

import { useEffect, useState } from 'react';
import { Activity, DiffFile, RunStats, parseDiff } from '../Inspector.jsx';
import { Choice, Field } from '../Dialogs.jsx';
import { Chip, ConfirmButton, Dialog, Elapsed, Icon, IconButton, StatusPill, ToolBadge } from '../ui.jsx';
import { LANE, TOOLS, actions, useLog, useNow } from '../relay.js';
import { duration } from '../text.jsx';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const laneName = (lane, group) => (group.lanes.every((l) => l.title === lane.title) ? TOOLS[lane.tool] : lane.title);

const discardLane = (lane, attempt) => attempt(() => actions.discardLane(lane.id), ({ backupRef }) => (backupRef ? `Discarded. A copy is in ${backupRef}` : 'Discarded'));

/** What the check gate said, as a word and a status. */
function checkOf(lane) {
  if (lane.run) return ['Running', 'running'];
  if (!lane.check.trim()) return ['No check gate', 'idle'];
  if (lane.status === 'done') return ['Check passed', 'done'];
  if (lane.error?.startsWith('Check gate failed')) return ['Check failed', 'failed'];
  return ['Check did not run', 'idle'];
}

const Changes = ({ added, removed, files }) => <span className="lane-changes">{plural(files, 'file')} <span className="diff-add">+{added}</span> <span className="diff-del">−{removed}</span></span>;

function Lane({ ws, group, lane, blocked, attempt }) {
  const log = useLog(LANE, lane.id);
  const now = useNow(lane.run?.phase === 'cooldown');
  const [check, checkStatus] = checkOf(lane);
  const step = { ...lane, hint: undefined };
  return (
    <li className="lane" data-lane={lane.id} data-status={lane.status}>
      <header className="session-head">
        <ToolBadge tool={lane.takenOverBy ?? lane.tool} />
        <h3 title={lane.title}>{laneName(lane, group) === TOOLS[lane.tool] ? lane.branch : lane.title}</h3>
        <StatusPill status={blocked ? 'blocked' : lane.status} stage={lane.run?.stage} />
        <Elapsed step={lane} />
      </header>
      {lane.run?.phase === 'cooldown' && (
        <div className="banner" data-kind="wait" role="status">
          <p><strong>{TOOLS[lane.run.cooldown.tool]} is out of quota.</strong> Goes on in <span className="mono">{duration(Math.max(0, lane.run.cooldown.until - now + 999))}</span></p>
          <button type="button" className="button" onClick={() => attempt(() => actions.runLane(lane.id, 'resume'))}>Resume now</button>
        </div>
      )}
      {lane.error && !lane.run && <p className="notice" data-error role="alert">{lane.error}</p>}
      {lane.notCopied.length > 0 && <p className="notice">{lane.notCopied.join(', ')} is not ignored by git, so it was not copied here.</p>}
      <Activity ws={{ repoDir: lane.dir }} step={step} log={log} />
      <footer className="lane-foot">
        <span className="status" data-status={checkStatus}><span className="dot" />{check}</span>
        {lane.changes && !lane.run && <Changes {...lane.changes} />}
        {lane.takenOverBy && <Chip icon="refresh" kind="used">took over from {TOOLS[lane.tool]}</Chip>}
        <span className="spacer" />
        {lane.run ? <button type="button" className="button danger" onClick={() => attempt(() => actions.runLane(lane.id, 'abort'))}><Icon name="stop" />Stop</button> : (
          <>
            {lane.status !== 'done' && <button type="button" className="button" title="Runs the prompt again on top of what this lane already has" onClick={() => attempt(() => actions.runLane(lane.id, 'retry'))}><Icon name="refresh" />Run again</button>}
            <ConfirmButton confirm="Discard this worktree?" onConfirm={() => discardLane(lane, attempt)}>Discard</ConfirmButton>
          </>
        )}
      </footer>
      {lane.startedAt && <RunStats step={lane} />}
    </li>
  );
}

export function LanesView({ ws, groups, approvals, act, attempt }) {
  if (!groups) return <div className="empty"><h2>Restart Relay to use lanes</h2><p>The daemon that is running is older than this page. Run stop.bat, then start Relay again.</p></div>;
  if (!groups.length) {
    return (
      <div className="empty">
        <h2>No parallel lanes</h2>
        <p>Lanes run agents at the same time, each in a git worktree of its own. Compare the results, merge one, and the rest is cleaned up.</p>
        <button type="button" className="button primary" onClick={() => act.addLanes()}><Icon name="race" />Race Claude vs. agy</button>
      </div>
    );
  }
  return (
    <div className="center-body"><div className="lanes-view">
      {groups.map((group) => {
        const running = group.lanes.filter((l) => l.run).length;
        return (
          <section key={group.id} className="lane-group" aria-label={group.title}>
            <header>
              <h2 title={group.title}>{group.title}</h2>
              <span className="hint">from <code>{group.baseBranch}</code> at <code>{group.baseSha.slice(0, 7)}</code></span>
              <button type="button" className={`button${running ? '' : ' primary'}`} onClick={() => act.compareLanes(group)}><Icon name="merge" />Compare & merge</button>
            </header>
            <ul className="lane-row">
              {group.lanes.map((lane) => <Lane key={lane.id} ws={ws} group={group} lane={lane} blocked={approvals.some((a) => a.targetId === lane.id)} attempt={attempt} />)}
            </ul>
          </section>
        );
      })}
    </div></div>
  );
}

/* ── Compare & merge ───────────────────────────────────────────────── */

const FILES_SHOWN = 8;
function FileList({ files }) {
  const most = Math.max(1, ...files.map((f) => f.added + f.removed));
  return (
    <ul className="compare-files">
      {files.slice(0, FILES_SHOWN).map((f) => (
        <li key={f.path}>
          <span className="diff-path" title={f.path}><bdi>{f.path}</bdi></span>
          <span className="churn" aria-hidden="true"><i style={{ width: `${(f.added / most) * 100}%` }} /><i data-removed style={{ width: `${(f.removed / most) * 100}%` }} /></span>
          <span className="compare-n">{f.binary ? 'binary' : f.untracked ? 'new' : <><span className="diff-add">+{f.added}</span> <span className="diff-del">−{f.removed}</span></>}</span>
        </li>
      ))}
      {files.length > FILES_SHOWN && <li className="hint">and {plural(files.length - FILES_SHOWN, 'more file')}</li>}
    </ul>
  );
}

export function CompareDialog({ ws, group, attempt, toast, onClose }) {
  const [seen, setSeen] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState(null); // { lane, files }
  const [reload, setReload] = useState(0);
  const id = group?.id;
  const state = group?.lanes.map((l) => l.status).join();
  useEffect(() => {
    if (!id) return undefined;
    let live = true;
    actions.compareLanes(id).then((s) => live && setSeen(s), (e) => live && setError(e.message));
    return () => { live = false; };
  }, [id, state, reload]);
  // Once merged or discarded there is nothing left to show.
  useEffect(() => { if (!id) onClose(); }, [id, onClose]);
  if (!group) return null;

  const showDiff = async (lane) => {
    if (diff?.lane === lane.id) return setDiff(null);
    const result = await attempt(() => actions.laneDiff(lane.id));
    if (result) setDiff({ lane: lane.id, name: laneName(lane, group), files: parseDiff(result.diff), truncated: result.truncated });
    return undefined;
  };
  const merge = async (lane) => {
    setBusy(true);
    setError(null);
    try {
      const { mergeSha, branch, warnings } = await actions.mergeLane(ws.id, lane.id, lane.status !== 'done');
      toast(`Merged into ${branch} as ${mergeSha.slice(0, 7)}`);
      warnings.forEach((w) => toast(w, 'failed'));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
      setReload((n) => n + 1);
    }
  };
  const commit = async () => {
    if (await attempt(() => actions.commit(ws.id), 'Checkpoint committed')) setReload((n) => n + 1);
  };
  const others = (lane) => group.lanes.filter((l) => l !== lane && l.run).length;

  return (
    <Dialog label="Compare lanes" className="compare" onClose={onClose}>
      <header className="dialog-head"><h2>{group.title}</h2><IconButton icon="x" label="Close" onClick={onClose} /></header>
      <div className="dialog-scroll">
        {seen?.dirty > 0 && (
          <div className="banner" data-kind="wait" role="alert">
            <p><strong>{plural(seen.dirty, 'uncommitted change')} on {seen.branch}.</strong> Commit or stash before you merge.</p>
            <button type="button" className="button" onClick={commit}>Commit checkpoint</button>
          </div>
        )}
        {seen?.moved > 0 && <p className="hint"><code>{seen.branch}</code> has {plural(seen.moved, 'new commit')} since these lanes started. The merge keeps both.</p>}
        <ul className="compare-lanes" aria-busy={!seen}>
          {group.lanes.map((lane) => {
            const facts = seen?.lanes.find((l) => l.id === lane.id);
            const [check, checkStatus] = checkOf(lane);
            const failed = lane.status !== 'done';
            const cannot = busy || Boolean(lane.run) || !facts || facts.missing || !facts.files.length || facts.conflicts.length > 0 || seen.dirty > 0;
            const risky = failed || others(lane) > 0;
            const label = <><Icon name="merge" />Merge into {seen?.branch ?? '…'}</>;
            return (
              <li key={lane.id} data-lane={lane.id} data-status={lane.status}>
                <header><ToolBadge tool={lane.takenOverBy ?? lane.tool} /><h3 title={lane.title}>{laneName(lane, group) === TOOLS[lane.tool] ? lane.branch.slice(6) : lane.title}</h3></header>
                <dl>
                  <div><dt>Result</dt><dd><span className="status" data-status={checkStatus}><span className="dot" />{check}</span></dd></div>
                  <div><dt>Time</dt><dd><Elapsed step={lane} /></dd></div>
                  <div><dt>Changes</dt><dd>{facts ? <Changes files={facts.files.length} added={facts.added} removed={facts.removed} /> : 'Reading…'}</dd></div>
                  <div><dt>Auto-heal</dt><dd>{lane.healAttempts ? `${lane.healAttempts} used` : 'Not needed'}</dd></div>
                  <div><dt>Merge</dt><dd>{!facts ? 'Reading…' : facts.missing ? <span className="warn">The worktree folder is gone</span> : facts.conflicts.length ? <span className="warn" title={facts.conflicts.join('\n')}>Conflicts in {facts.conflicts.slice(0, 3).join(', ')}</span> : facts.files.length ? 'No conflicts' : 'Nothing to merge'}</dd></div>
                </dl>
                {facts && <FileList files={facts.files} />}
                <div className="compare-actions">
                  <button type="button" className="button" aria-pressed={diff?.lane === lane.id} disabled={!facts?.files.length} onClick={() => showDiff(lane)}>{diff?.lane === lane.id ? 'Hide diff' : 'View diff'}</button>
                  <ConfirmButton className="button" confirm="Discard this worktree?" disabled={busy || Boolean(lane.run)} onConfirm={() => discardLane(lane, attempt)}>Discard</ConfirmButton>
                  {risky && !cannot
                    ? <ConfirmButton className="button" confirm={failed ? 'Merge although it did not pass?' : `Stop ${plural(others(lane), 'other lane')} and merge?`} onConfirm={() => merge(lane)}>{label}</ConfirmButton>
                    : <button type="button" className="button primary" disabled={cannot} onClick={() => merge(lane)}>{label}</button>}
                </div>
              </li>
            );
          })}
        </ul>
        {error && <p className="form-error" role="alert">{error}</p>}
        {diff && (
          <section className="compare-diff" aria-label={`Diff of ${diff.name}`}>
            {diff.truncated && <p className="notice">This diff is larger than 2 MB. Only the first part is shown.</p>}
            {diff.files.map((f, i) => <DiffFile key={`${diff.lane}:${f.path}`} file={f} initiallyOpen={i < 4 && f.lines.length < 400} />)}
          </section>
        )}
      </div>
      <footer className="dialog-foot"><p className="hint">Merging makes a merge commit, then removes every worktree and branch of this group. Work you do not merge is kept under refs/relay/lanes.</p></footer>
    </Dialog>
  );
}

/* ── New lanes ─────────────────────────────────────────────────────── */

export function NewLanesDialog({ ws, sessions, stepId, dirty: firstDirty = null, onClose, onCreated }) {
  const [mode, setMode] = useState('race');
  const steps = ws.steps.filter((s) => s.tool !== 'shell' && s.status !== 'running');
  const usable = (sessions ?? []).filter((s) => s.workspaceId === ws.id && s.prompt.trim() && !['working', 'waiting'].includes(s.state));
  const [source, setSource] = useState(stepId ?? '');
  const [prompt, setPrompt] = useState('');
  const [check, setCheck] = useState('');
  const [picked, setPicked] = useState([]);
  const [dirty, setDirty] = useState(firstDirty);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const list = mode === 'steps' ? steps : usable;
  const ready = mode === 'race' ? source || prompt.trim() : picked.length > 1;
  const chosen = steps.find((s) => s.id === source);

  const create = async (skipCleanCheck) => {
    setBusy(true);
    setError(null);
    const what = mode === 'race' ? { race: source ? { stepId: source } : { prompt } } : { [mode === 'steps' ? 'stepIds' : 'sessionIds']: picked };
    try {
      await actions.addLanes(ws.id, { ...what, check, skipCleanCheck });
      onCreated();
      onClose();
    } catch (e) {
      if (e.code === 'GIT_DIRTY') setDirty(e.message);
      else setError(e.message);
      setBusy(false);
    }
  };
  const commitFirst = async () => {
    setBusy(true);
    try {
      await actions.commit(ws.id);
      setDirty(null);
      await create(false);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const toggle = (id) => setPicked((now) => (now.includes(id) ? now.filter((x) => x !== id) : [...now, id]));

  return (
    <Dialog label="New lanes" className="confirm" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); create(false); }}>
        <header className="dialog-head"><h2>New lanes</h2><IconButton icon="x" label="Close" onClick={onClose} /></header>
        <div className="dialog-scroll">
          <Choice label="Kind of lanes" options={[['race', 'Race: Claude vs. agy'], ['steps', 'Queue steps'], ['sessions', 'Studio sessions']]} value={mode} onChange={(m) => { setMode(m); setPicked([]); setError(null); }} />
          {mode === 'race' ? (
            <>
              <Field label="Prompt">{(p) => (
                <select {...p} value={source} onChange={(e) => setSource(e.target.value)}>
                  <option value="">Write one here</option>
                  {steps.map((s) => <option key={s.id} value={s.id}>#{ws.steps.indexOf(s) + 1} {s.title}</option>)}
                </select>
              )}</Field>
              {!source && <textarea className="mono race-prompt" data-autofocus aria-label="Prompt for both agents" placeholder="Both agents get exactly this prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />}
            </>
          ) : (
            <fieldset className="field">
              <legend>{mode === 'steps' ? 'Steps' : 'Sessions'} to run at the same time (2 to 6)</legend>
              <ul className="check-list">
                {list.map((s) => <li key={s.id}><label><input type="checkbox" checked={picked.includes(s.id)} onChange={() => toggle(s.id)} /><ToolBadge tool={s.tool} /><span className="pick-name">{s.alias ?? s.title}</span></label></li>)}
              </ul>
              {list.length < 2 && <p className="hint">{mode === 'steps' ? 'This space needs at least two agent steps that are not running.' : 'This space needs at least two idle Studio sessions with a prompt.'}</p>}
            </fieldset>
          )}
          {!chosen?.check && <Field label="Check gate" hint={mode === 'steps' ? 'For steps that have none of their own.' : 'Runs in each worktree. node_modules is not copied: packages in the top folder are found, others need installing here first.'}>{(p) => <input {...p} type="text" className="mono" spellCheck={false} value={check} placeholder="npm run check" onChange={(e) => setCheck(e.target.value)} />}</Field>}
          {(mode === 'steps' || (mode === 'race' && source)) && <p className="hint">The step stays in the queue, switched off, so it does not run twice.</p>}
          {dirty && (
            <div className="banner" data-kind="wait" role="alert">
              <p><strong>{dirty}.</strong> Lanes start from the last commit.</p>
              <button type="button" className="button" disabled={busy} onClick={commitFirst}>Commit checkpoint first</button>
              <button type="button" className="button" disabled={busy} onClick={() => create(true)}>Start without them</button>
            </div>
          )}
        </div>
        <footer className="dialog-foot">
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy || !ready || Boolean(dirty)}><Icon name="play" />{busy ? 'Making worktrees…' : 'Start lanes'}</button>
        </footer>
      </form>
    </Dialog>
  );
}

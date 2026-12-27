import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Icon, IconButton } from '../ui.jsx';
import { actions } from '../relay.js';

const RECONNECT = 1000;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const theme = () => ({
  background: css('--bg'), foreground: css('--text'), cursor: css('--working'), cursorAccent: css('--bg'), selectionBackground: '#45d6e647',
  ...Object.fromEntries(COLORS.flatMap((c) => [[c, css(`--ansi-${c}`)], [`bright${c[0].toUpperCase()}${c.slice(1)}`, css(`--ansi-${c}`)]])),
});

/** One terminal. The shell lives in the daemon: this only shows it, and may come and go. */
function Screen({ terminal: { id, build, cwd } }) {
  const host = useRef(null);
  useEffect(() => {
    const term = new Terminal({ theme: theme(), fontFamily: css('--mono'), fontSize: 13, lineHeight: 1.2, cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches, scrollback: 10_000, windowsPty: { backend: 'conpty', buildNumber: build } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    let socket = null;
    let timer = null;
    let gone = false;
    let replaying = false;
    const send = (message) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
    const size = () => send({ type: 'resize', cols: term.cols, rows: term.rows });

    const connect = () => {
      socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminals/${id}/socket`);
      socket.onopen = () => {
        term.reset(); // the daemon sends everything again
        size();
      };
      socket.onmessage = ({ data: raw }) => {
        const { type, data } = JSON.parse(raw);
        if (type !== 'replay') return term.write(data);
        // Old output can hold questions to the terminal. They were answered long ago, so nothing may be typed because of them now.
        replaying = true;
        return term.write(data, () => { replaying = false; });
      };
      // When the shell has ended, the next state event removes this view, and that clears the timer.
      socket.onclose = () => { if (!gone) timer = setTimeout(connect, RECONNECT); };
    };

    term.onData((data) => { if (!replaying) send({ type: 'input', data }); });
    term.onResize(size);
    term.attachCustomKeyEventHandler((e) => {
      if (!e.ctrlKey || e.altKey) return true;
      const key = e.key.toLowerCase();
      if (key === 'l' && e.shiftKey) return false; // Relay's own shortcut, and the way out of here without a mouse
      if (key === 'v') return false; // the browser then pastes
      if (key !== 'c' || !term.hasSelection()) return true;
      if (e.type === 'keydown') {
        e.preventDefault();
        navigator.clipboard.writeText(term.getSelection());
        term.clearSelection(); // so that the next Ctrl+C interrupts
      }
      return false;
    });

    const observer = new ResizeObserver(() => fit.fit());
    // The size of a cell is measured once, so the font has to be there first.
    document.fonts.load(`13px ${css('--mono')}`).catch(() => {}).then(() => {
      if (gone) return;
      term.open(host.current);
      term.textarea.name = 'terminal';
      fit.fit();
      observer.observe(host.current);
      connect();
      term.focus();
    });
    return () => {
      gone = true;
      clearTimeout(timer);
      observer.disconnect();
      socket?.close();
      term.dispose();
    };
  }, [id, build]);
  return <div ref={host} role="group" aria-label={`PowerShell in ${cwd}`} />;
}

const base = (dir) => dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir;

export default function TerminalView({ ws, terminals, attempt }) {
  const mine = terminals?.filter((t) => t.workspaceId === ws.id) ?? [];
  const [chosen, setChosen] = useState(null);
  const active = mine.find((t) => t.id === chosen) ?? mine.at(-1);
  const open = async (folder) => {
    const opened = await attempt(() => actions.openTerminal(ws.id, folder));
    if (opened) setChosen(opened.id);
  };
  // Coming here with no terminal opens one. Closing the last one leaves the view empty, and a forgotten background tab starts nothing.
  const first = useRef(Boolean(terminals && !mine.length && !document.hidden));
  useEffect(() => {
    if (first.current) open('repo');
    first.current = false;
  }, []);

  if (!terminals) return <div className="empty"><h2>Restart Relay to use the terminal</h2><p>The daemon that is running is older than this page.</p></div>;
  const folders = [['repo', ws.repoDir], ...(ws.launchDir === ws.repoDir ? [] : [['launch', ws.launchDir]])];
  const openers = folders.map(([folder, dir]) => (
    <button key={folder} type="button" className="button quiet" title={`New PowerShell in ${dir}`} onClick={() => open(folder)}><Icon name="plus" />{folder === 'repo' ? 'Repo' : 'Launch folder'}</button>
  ));
  const onKeyDown = (e) => {
    const move = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!move || e.target.getAttribute('role') !== 'tab') return;
    const next = mine[(mine.indexOf(active) + move + mine.length) % mine.length];
    setChosen(next.id);
    document.getElementById(`terminal-${next.id}`).focus();
  };
  return (
    <section className="terminals" aria-label="Terminal">
      <div className="terminal-bar">
        {mine.length > 0 && (
          <div role="tablist" aria-label="Terminals" onKeyDown={onKeyDown}>
            {mine.map((t, i) => (
              <span key={t.id} className="terminal-tab" role="presentation">
                <button id={`terminal-${t.id}`} type="button" role="tab" aria-selected={t === active} aria-controls="terminal-panel" tabIndex={t === active ? 0 : -1} title={t.cwd} onClick={() => setChosen(t.id)}><Icon name="terminal" />{i + 1} {base(t.cwd)}</button>
                <IconButton icon="x" label={`Close terminal ${i + 1}`} onClick={() => attempt(() => actions.closeTerminal(t.id))} />
              </span>
            ))}
          </div>
        )}
        {openers}
      </div>
      {active ? <div id="terminal-panel" className="terminal-screen" role="tabpanel" aria-labelledby={`terminal-${active.id}`}><Screen key={active.id} terminal={active} /></div> : <p className="nothing">No terminal is open in this space.</p>}
    </section>
  );
}

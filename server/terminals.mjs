/** Interactive PowerShell terminals. They belong to the daemon, so they outlive a view, a reload and a closed window. */
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { ApiError, oneOf, whole } from './store.mjs';
import { killTree } from './runner.mjs';

const MAX_PER_SPACE = 8;
const REPLAY_CHARS = 512 * 1024;
const MAX_MESSAGE = 4 * 1024 * 1024; // the largest paste
const MAX_UNSENT = 8 * 1024 * 1024;
const cols = whole(2, 1000);
const rows = whole(1, 500);

/** Loaded with the first terminal: the rest of Relay works without these packages. */
async function load(name) {
  try {
    return await import(name);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new ApiError(503, 'NOT_INSTALLED', 'The terminal packages are not installed. Run `npm run setup` in the Relay folder.');
  }
}

export class Terminals {
  /** @param {{ store, changed: () => void }} deps */
  constructor({ store, changed }) {
    Object.assign(this, { store, changed, all: new Map(), server: null, closed: false });
  }

  view() {
    return [...this.all.values()].map(({ id, workspaceId, folder, cwd, startedAt }) => ({ id, workspaceId, folder, cwd, startedAt, build: Number(os.release().split('.')[2]) }));
  }

  #get(id) {
    const terminal = this.all.get(id);
    if (!terminal) throw new ApiError(404, 'TERMINAL_NOT_FOUND', 'That terminal is closed');
    return terminal;
  }

  /** @param {{ workspaceId: string, folder?: 'repo' | 'launch', cols?: number, rows?: number }} input */
  async open({ workspaceId, folder = 'repo', cols: width = 120, rows: height = 30 }) {
    const ws = this.store.workspace(workspaceId);
    const cwd = oneOf(['repo', 'launch'])(folder, 'folder') === 'repo' ? ws.repoDir : ws.launchDir;
    const size = { cols: cols(width, 'cols'), rows: rows(height, 'rows') };
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new ApiError(422, 'VALIDATION_ERROR', `Folder not found: ${cwd}`, { field: 'folder' });
    const { spawn } = await load('node-pty');
    // Checked with no await before the insert, so quick clicks cannot pass the limit.
    if (this.closed) throw new ApiError(503, 'SHUTTING_DOWN', 'Relay is shutting down');
    this.store.workspace(workspaceId);
    if ([...this.all.values()].filter((t) => t.workspaceId === workspaceId).length >= MAX_PER_SPACE) throw new ApiError(409, 'TOO_MANY_TERMINALS', `A space can have ${MAX_PER_SPACE} terminals. Close one first.`);
    // The ConPTY that comes with node-pty: with the one in Windows, every shell that ends leaves a conhost.exe behind.
    const pty = spawn('powershell.exe', ['-NoLogo'], { name: 'xterm-256color', cwd, ...size, useConptyDll: true, env: { ...process.env, COLORTERM: 'truecolor' } });
    const terminal = { id: randomUUID(), workspaceId, folder, cwd, startedAt: Date.now(), pty, output: '', seen: false, sockets: new Set() };
    terminal.gone = new Promise((resolve) => {
      pty.onExit(() => {
        pty._agent?._conoutSocketWorker?.dispose(); // node-pty 1.1.0 keeps this thread for ever; look again before raising the pinned version
        this.all.delete(terminal.id);
        terminal.sockets.forEach((socket) => socket.close(1000, 'exited'));
        this.changed();
        resolve();
      });
    });
    pty.onData((data) => {
      terminal.output += data;
      if (terminal.output.length > REPLAY_CHARS * 2) terminal.output = terminal.output.slice(-REPLAY_CHARS);
      terminal.sockets.forEach((socket) => this.#send(socket, { type: 'output', data }));
    });
    this.all.set(terminal.id, terminal);
    this.changed();
    return this.view().find((t) => t.id === terminal.id);
  }

  #send(socket, message) {
    if (socket.readyState !== 1) return;
    if (socket.bufferedAmount > MAX_UNSENT) return socket.terminate(); // a stalled window; it reconnects and gets the replay
    socket.send(JSON.stringify(message));
  }

  /**
   * Turns an HTTP upgrade that has passed the access checks into the terminal's socket. JSON text frames:
   * in `{ type: 'input', data }`, `{ type: 'resize', cols, rows }`; out `{ type: 'output' | 'replay', data }`.
   */
  async attach(id, req, stream, head) {
    this.#get(id);
    const { WebSocketServer } = await load('ws');
    this.server ??= new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
    const terminal = this.#get(id);
    this.server.handleUpgrade(req, stream, head, (socket) => {
      terminal.sockets.add(socket);
      socket.on('close', () => terminal.sockets.delete(socket));
      socket.on('error', () => {}); // `close` follows
      socket.on('message', (raw, binary) => {
        try {
          if (binary) throw new Error('text frames only');
          this.#receive(terminal, JSON.parse(raw));
        } catch (error) {
          socket.close(1008, error.message.slice(0, 100));
        }
      });
      // The console asks its terminal questions when it starts. The first window has to answer them, a later one must not answer again.
      if (terminal.output || terminal.seen) this.#send(socket, { type: terminal.seen ? 'replay' : 'output', data: terminal.output });
      terminal.seen = true;
    });
  }

  #receive({ id, pty }, message) {
    if (!this.all.has(id)) return;
    if (message?.type === 'input' && typeof message.data === 'string') pty.write(message.data);
    else if (message?.type === 'resize') pty.resize(cols(message.cols, 'cols'), rows(message.rows, 'rows'));
    else throw new Error('unknown message');
  }

  /** Ends the shell and everything started in it. */
  async close(id) {
    const terminal = this.#get(id);
    await killTree(terminal.pty.pid);
    await terminal.gone;
    return { ok: true };
  }

  closeAll(workspaceId) {
    return Promise.all([...this.all.values()].filter((t) => !workspaceId || t.workspaceId === workspaceId).map((t) => this.close(t.id).catch(() => {})));
  }

  async shutdown() {
    this.closed = true;
    await this.closeAll();
    this.server?.close();
  }
}

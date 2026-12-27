import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ApiError, bool, invalid, oneOf, pick, text, whole } from './store.mjs';
import { shellInvocation } from './cli.mjs';
import { stripAnsi } from './parsers.mjs';
import { UNLINKED, boardBlock, inboxBlock, linkBrief } from './prompt.mjs';
import { exec, killTree, slug, stamp } from './runner.mjs';
import * as git from './git.mjs';

export const MODES = ['pair', 'review-loop', 'broadcast'];
export const SECTIONS = ['plan', 'contracts', 'decisions', 'todo'];
const MAX_MEMBERS = 3;
const MAX_MESSAGES = 200;
const MAX_WAIT_SECONDS = 45;
const CHECK_LINES = 80;
const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'relay-bus.mjs');

const SETTINGS = { mode: oneOf(MODES), maxExchanges: whole(1, 20), check: text(4000), autoCommit: bool, commitMessage: text(2000) };
const body = text(16_000, { required: true });

/** The verdict has to be a line of its own at the top or bottom, so "APPROVED once you fix X" or a quoted instruction is not one. */
export function isApproval(reply) {
  const lines = reply.split('\n').map((l) => l.trim()).filter(Boolean);
  return [lines[0], lines.at(-1)].some((line) => /^[*_#`>\s]*APPROVED[*_`]*\s*(?:$|[.!:,—–-])/.test(line ?? ''));
}

const waitsForPeers = (m) => m.from !== 'human' && m.from !== 'relay' && !m.quiet;

/**
 * Channels link two or three sessions. Everything an agent does goes through `op`; everything that wakes one goes
 * through `#pump`, which is the only place that starts a turn because of a message.
 *
 * Every delivery of peer messages costs one exchange, whether it wakes a session or reaches a working one, so agents
 * that keep answering each other mid-turn hit the same fuse as agents that take turns.
 */
export class CollabBus {
  constructor({ store, sessions, runner, port, changed }) {
    Object.assign(this, { store, sessions, runner, port, changed, waiters: new Set(), listening: new Set(), announced: new Map(), gates: new Map(), closing: false });
    sessions.onTurnEnd = (session, result) => this.#turnEnded(session, result);
    for (const channel of this.list) if (channel.status === 'checking') channel.status = 'done'; // Relay stopped during the gate
  }

  get list() {
    return this.store.data.channels;
  }

  /* ── lookups ── */

  channel(id) {
    const channel = this.list.find((c) => c.id === id);
    if (!channel) throw new ApiError(404, 'CHANNEL_NOT_FOUND', 'That link no longer exists');
    return channel;
  }

  channelOf(session) {
    return this.list.find((c) => c.sessionIds.includes(session.id));
  }

  members(channel) {
    return channel.sessionIds.map((id) => this.sessions.get(id));
  }

  /** The member who reviews in `review-loop`: the one with that role, else the last. */
  reviewer(channel) {
    const members = this.members(channel);
    return members.find((m) => /review/i.test(m.role)) ?? members.at(-1);
  }

  /** An agent names itself with a channel and its alias, or with its session id alone, which stays valid when links change. */
  identify(id, alias) {
    const own = this.sessions.list.find((s) => s.id === id);
    if (own) {
      const channel = this.channelOf(own);
      if (!channel) throw new ApiError(409, 'NOT_LINKED', 'You are not linked to another session right now');
      return { channel, session: own };
    }
    const channel = this.channel(id);
    const session = this.members(channel).find((m) => m.alias === alias);
    if (!session) throw invalid('as', `as must be one of ${this.members(channel).map((m) => m.alias).join(', ')}`);
    return { channel, session };
  }

  #unread(channel, alias) {
    return channel.messages.filter((m) => m.from !== alias && (m.to === 'all' || m.to === alias) && !m.readBy.includes(alias));
  }

  /** What stops peer messages from being delivered. */
  #hold(channel) {
    if (channel.status === 'paused') return 'paused';
    return channel.exchangeCount >= channel.maxExchanges ? 'fuse' : null;
  }

  view() {
    return this.list.map((channel) => {
      const members = this.members(channel);
      const pending = members.some((m) => !this.sessions.isWorking(m) && this.#unread(channel, m.alias).some((u) => !u.quiet));
      const held = pending && channel.status !== 'done' ? this.#hold(channel) ?? (this.runner.repoBusy(this.store.workspace(channel.workspaceId)) ? 'repo' : null) : null;
      return { ...channel, held, reviewer: this.reviewer(channel).alias, members: members.map(({ id, alias, tool, role, cwd, resumeId, state }) => ({ sessionId: id, alias, tool, role, cwd, resumeId, state })) };
    });
  }

  #save() {
    this.store.save();
    this.changed();
  }

  /* ── linking ── */

  #joinable(id) {
    const session = this.sessions.get(id);
    if (this.channelOf(session)) throw new ApiError(409, 'ALREADY_LINKED', `${session.alias} is already linked. Unlink it first.`);
    return session;
  }

  link({ sessionIds, ...settings } = {}) {
    if (!Array.isArray(sessionIds) || sessionIds.length < 2 || sessionIds.length > MAX_MEMBERS || new Set(sessionIds).size !== sessionIds.length) throw invalid('sessionIds', `sessionIds must name 2 or ${MAX_MEMBERS} different sessions`);
    const members = sessionIds.map((id) => this.#joinable(id));
    if (members.some((m) => m.workspaceId !== members[0].workspaceId)) throw invalid('sessionIds', 'Only sessions of the same space can be linked');
    const channel = {
      id: randomUUID(), workspaceId: members[0].workspaceId, sessionIds, mode: 'pair', maxExchanges: 6, check: '', autoCommit: false, commitMessage: '', ...pick(settings, SETTINGS),
      exchangeCount: 0, status: 'active', approved: false, messages: [], locks: [], createdAt: Date.now(),
      board: Object.fromEntries(SECTIONS.map((key) => [key, { text: '', rev: 0, updatedBy: null, updatedAt: null }])),
    };
    this.list.push(channel);
    this.#save();
    return channel;
  }

  /** `beforeId` puts the newcomer to the left of that member; otherwise it goes last. */
  join(id, { sessionId, beforeId } = {}) {
    const channel = this.channel(id);
    if (channel.sessionIds.length >= MAX_MEMBERS) throw new ApiError(409, 'POD_FULL', `A pod holds up to ${MAX_MEMBERS} sessions`);
    const session = this.#joinable(sessionId);
    if (session.workspaceId !== channel.workspaceId) throw invalid('sessionId', 'Only sessions of the same space can be linked');
    const at = channel.sessionIds.indexOf(beforeId);
    channel.sessionIds.splice(at < 0 ? channel.sessionIds.length : at, 0, session.id);
    for (const m of channel.messages) m.readBy.push(session.alias); // old talk is not addressed to a newcomer; the Blackboard has what matters
    this.#save();
    return channel;
  }

  leave(id, sessionId) {
    const channel = this.channel(id);
    if (!channel.sessionIds.includes(sessionId)) throw new ApiError(404, 'SESSION_NOT_FOUND', 'That session is not part of this link');
    if (channel.sessionIds.length <= 2) return this.unlink(id);
    const { alias } = this.sessions.get(sessionId);
    channel.sessionIds = channel.sessionIds.filter((s) => s !== sessionId);
    channel.locks = channel.locks.filter((l) => l.ownerAlias !== alias);
    this.#wakeWaiters([sessionId]);
    this.#save();
    return { ok: true, transcript: null };
  }

  /** Unlinking takes one click, so what was said and noted is written to the logs folder first. */
  unlink(id) {
    const channel = this.channel(id);
    this.#stopGate(id);
    const transcript = this.#transcript(channel);
    this.list.splice(this.list.indexOf(channel), 1);
    this.#wakeWaiters(channel.sessionIds);
    this.#save();
    return { ok: true, transcript };
  }

  #transcript(channel) {
    const notes = SECTIONS.filter((key) => channel.board[key].text.trim()).map((key) => `## ${key}\n\n${channel.board[key].text}`);
    const talk = channel.messages.map((m) => `### ${new Date(m.ts).toLocaleString('sv')} · ${m.from} → ${m.to}${m.kind === 'msg' ? '' : ` · ${m.kind}`}\n\n${m.body}`);
    if (!notes.length && !talk.length) return null;
    const names = this.members(channel).map((m) => m.alias);
    const file = path.join(this.runner.logDir, `${stamp()}-pod-${slug(names.join(' '))}-${channel.id.slice(0, 4)}.md`);
    fs.writeFileSync(file, [`# ${names.join(' + ')}`, ...notes, ...(talk.length ? ['## Messages', ...talk] : [])].join('\n\n').concat('\n'));
    return file;
  }

  /** Before a session is deleted. */
  detach(session) {
    const channel = this.channelOf(session);
    if (channel) this.leave(channel.id, session.id);
  }

  configure(id, input) {
    const channel = this.channel(id);
    Object.assign(channel, pick(input, SETTINGS));
    this.#save();
    this.#pump(channel);
    return channel;
  }

  /* ── messages ── */

  #post(channel, message) {
    const entry = { id: randomUUID(), kind: 'msg', readBy: [], ts: Date.now(), ...message };
    channel.messages.push(entry);
    if (channel.messages.length > MAX_MESSAGES) channel.messages.splice(0, channel.messages.length - MAX_MESSAGES);
    this.#save();
    this.#wakeWaiters(channel.sessionIds);
    return entry;
  }

  #wakeWaiters(sessionIds) {
    for (const waiter of [...this.waiters]) if (sessionIds.includes(waiter.sessionId)) waiter.resolve();
  }

  /** What a working session may read now. The user's messages always get through; peers' stop at a pause or the fuse. */
  #readable(channel, session) {
    const held = this.#hold(channel);
    return this.#unread(channel, session.alias).filter((m) => !held || !waitsForPeers(m));
  }

  #deliver(channel, session, peer) {
    const unread = this.#readable(channel, session).filter((m) => !peer || m.from === peer);
    if (!unread.length) return [];
    if (unread.some(waitsForPeers)) channel.exchangeCount++;
    for (const m of unread) m.readBy.push(session.alias);
    this.#save();
    return unread;
  }

  /** The protocol block, when this session has not been told about its current peers and mode yet, and the key that marks it as told. */
  #brief(channel, session) {
    if (!channel) return { key: null, text: session.briefKey ? UNLINKED : '' };
    const members = this.members(channel);
    const key = JSON.stringify([channel.id, channel.mode, members.map((m) => [m.alias, m.role])]);
    if (session.briefKey === key) return { key, text: '' };
    const reviewer = this.reviewer(channel).alias;
    const bus = `node "${CLI}" --session ${session.id}${this.port === 4321 ? '' : ` --port ${this.port}`}`;
    const text = linkBrief({ me: session.alias, tool: session.tool, peers: members.filter((m) => m !== session), mode: channel.mode, reviewer, builders: members.filter((m) => m.alias !== reviewer).map((m) => `\`${m.alias}\``).join(' and '), maxExchanges: channel.maxExchanges, repoDir: this.store.workspace(channel.workspaceId).repoDir, bus });
    return { key, text };
  }

  /** Starts a turn with everything the session needs to know. Not linked is fine: that is a standalone session. */
  wake(session, { text: message = '', messages = [], note = '' } = {}) {
    const channel = this.channelOf(session);
    const before = session.briefKey;
    if (!session.resumeId) session.briefKey = null; // a fresh conversation has not read any earlier brief
    const brief = this.#brief(channel, session);
    session.briefKey = brief.key;
    const extra = brief.text + (channel ? boardBlock(channel.board) : '') + inboxBlock(messages);
    try {
      return this.sessions.start(session, { extra, text: message, note, wokenBy: messages.length ? [...new Set(messages.map((m) => m.from))] : ['human'] });
    } catch (error) {
      session.briefKey = before;
      throw error;
    }
  }

  #pump(channel) {
    if (this.closing || ['checking', 'done'].includes(channel.status) || !this.list.includes(channel)) return;
    for (const session of this.members(channel)) {
      if (this.sessions.isWorking(session) || this.listening.has(session.id)) continue;
      const unread = this.#unread(channel, session.alias);
      if (!unread.some((m) => !m.quiet)) continue;
      // A session that failed or was stopped stays down until the user speaks to it again.
      if (session.state === 'error' && !unread.some((m) => m.from === 'human' && m.ts > session.endedAt)) continue;
      if (this.#hold(channel) || this.runner.repoBusy(this.store.workspace(channel.workspaceId))) continue;
      channel.exchangeCount++;
      for (const m of unread) m.readBy.push(session.alias);
      this.wake(session, { messages: unread, note: `woken by ${[...new Set(unread.map((m) => (m.from === 'human' ? 'you' : m.from)))].join(', ')}` });
    }
    this.changed();
  }

  /** Messages held back because the queue had the repo go out once it is free. */
  pumpAll() {
    for (const channel of this.list) this.#pump(channel);
  }

  /** The user's side: a message, or a control for the link. */
  human(id, { body: message, action } = {}) {
    const channel = this.channel(id);
    if (action !== undefined) {
      oneOf(['pause', 'resume', 'reset', 'start'])(action, 'action');
      if (action === 'start') return this.#startAll(channel);
      if (action === 'pause') {
        if (channel.status !== 'active') throw new ApiError(409, 'WRONG_PHASE', 'Only an active link can be paused');
        channel.status = 'paused';
      } else if (action === 'resume' && channel.status === 'paused') channel.status = 'active';
      else if (action === 'reset') channel.exchangeCount = 0;
      this.#save();
      this.#pump(channel);
      return channel;
    }
    const written = body(message, 'body').trim();
    const mention = written.match(/^@([\w-]+)[\s,:]*/);
    const to = mention?.[1] ?? 'all';
    const rest = mention ? written.slice(mention[0].length) : written;
    this.#recipient(channel, to);
    if (!rest) throw invalid('body', 'Write a message after the mention');
    if (channel.status === 'checking') throw new ApiError(409, 'WRONG_PHASE', 'The check gate is running. Send this when it has finished.');
    if (channel.status === 'done') this.#reopen(channel, { exchangeCount: 0 });
    this.#post(channel, { from: 'human', to, kind: 'human', body: rest });
    this.#pump(channel);
    return channel;
  }

  #reopen(channel, patch = {}) {
    Object.assign(channel, { status: 'active', approved: false, ...patch });
    for (const m of this.members(channel)) if (m.state === 'done') m.state = 'idle';
  }

  #recipient(channel, to, self) {
    const others = this.members(channel).map((m) => m.alias).filter((a) => a !== self);
    if (to !== 'all' && !others.includes(to)) throw invalid('to', `There is no ${typeof to === 'string' ? to.slice(0, 60) : 'such peer'} to write to. Use all, ${others.join(', ')}.`);
    return to;
  }

  /** Every member that has not run yet begins its own prompt. In a review loop the reviewer waits for something to review. */
  #startAll(channel) {
    const reviewer = channel.mode === 'review-loop' ? this.reviewer(channel) : null;
    const ready = this.members(channel).filter((m) => m !== reviewer && !m.turns && m.prompt.trim());
    if (!ready.length) throw new ApiError(409, 'NOTHING_TO_RUN', 'No linked session has a prompt waiting to start');
    if (channel.status === 'done') this.#reopen(channel, { exchangeCount: 0 });
    for (const session of ready) this.wake(session, { note: 'started with its pod' });
    return channel;
  }

  /** A turn for one session, asked for by the user from its own pane. */
  send(session, message) {
    const words = body(message, 'text').trim();
    const channel = this.channelOf(session);
    if (channel) return this.human(channel.id, { body: `@${session.alias} ${words}` });
    return this.wake(session, { text: words, note: `you: ${words}` });
  }

  /* ── agent operations ── */

  /** One entry point for the CLI, the stdio bridge and the HTTP endpoint. `signal` ends a wait whose caller has gone. */
  async op(id, op, { as, ...args } = {}, signal) {
    const { channel, session } = this.identify(id, as);
    switch (op) {
      case 'peers': return this.#peers(channel, session);
      case 'send': return this.#send(channel, session, args);
      case 'inbox': return { messages: this.#deliver(channel, session), ...this.#status(channel) };
      case 'wait': return this.#wait(channel, session, args, signal);
      case 'board': return this.#board(channel, session.alias, args);
      case 'claim': return this.#claim(channel, session, args);
      case 'release': return this.#release(channel, session, args);
      default: throw new ApiError(404, 'NOT_FOUND', 'Unknown bus command');
    }
  }

  #status(channel) {
    const held = this.#hold(channel);
    const notice = { paused: 'The user paused this link. Finish your turn; you will be woken when it resumes.', fuse: 'The exchange limit is reached, so no more peer messages are delivered. Summarise where you are and end your turn.' }[held];
    return { exchanges: `${channel.exchangeCount}/${channel.maxExchanges}`, ...(notice && { notice }) };
  }

  #peers(channel, session) {
    const reviewer = channel.mode === 'review-loop' ? this.reviewer(channel) : null;
    return { you: session.alias, mode: channel.mode, ...this.#status(channel), peers: this.members(channel).filter((m) => m !== session).map((m) => ({ alias: m.alias, tool: m.tool, role: m.role, state: m.state, ...(reviewer && { reviews: m === reviewer }) })) };
  }

  #send(channel, session, { to = 'all', body: message, kind = 'msg' }) {
    oneOf(['msg', 'handoff', 'approval'])(kind, 'kind');
    const target = channel.mode === 'broadcast' ? 'all' : this.#recipient(channel, to, session.alias);
    const words = body(message, 'body').trim();
    const approval = kind === 'approval' && channel.mode === 'review-loop';
    if (approval) {
      const reviewer = this.reviewer(channel);
      if (reviewer !== session) throw new ApiError(403, 'NOT_REVIEWER', `Only ${reviewer.alias} can approve this work`);
      channel.approved = true;
    }
    const entry = this.#post(channel, { from: session.alias, to: target, kind, body: words, ...(approval && { quiet: true }) });
    this.#pump(channel);
    // Approval normally takes effect when the reviewer's turn ends. Sent from outside a turn, there is no such moment.
    if (approval && !this.sessions.isWorking(session)) this.#approve(channel);
    return { id: entry.id, to: target, peers: this.members(channel).filter((m) => m !== session && (target === 'all' || m.alias === target)).map((m) => ({ alias: m.alias, state: m.state, delivered: entry.readBy.includes(m.alias) })), ...this.#status(channel) };
  }

  async #wait(channel, session, { seconds = MAX_WAIT_SECONDS, peer }, signal) {
    whole(1, MAX_WAIT_SECONDS)(seconds, 'seconds');
    if (peer !== undefined) this.#recipient(channel, peer, session.alias);
    const deadline = Date.now() + seconds * 1000;
    const linked = () => this.channelOf(session) === channel;
    let messages = this.#deliver(channel, session, peer);
    const show = (state) => {
      if (this.sessions.isWorking(session) && session.state !== state) this.sessions.update(session, { state });
    };
    this.listening.add(session.id); // whoever is waiting gets the message; do not start a turn for it
    try {
      while (!messages.length && !this.#hold(channel) && !this.closing && !signal?.aborted && Date.now() < deadline) {
        show('waiting');
        await new Promise((resolve) => {
          const waiter = { sessionId: session.id, resolve: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', waiter.resolve);
            this.waiters.delete(waiter);
            resolve();
          } };
          const timer = setTimeout(waiter.resolve, deadline - Date.now());
          signal?.addEventListener('abort', waiter.resolve);
          this.waiters.add(waiter);
        });
        if (!linked()) throw new ApiError(409, 'NOT_LINKED', 'The link ended while you were waiting');
        // Checked before reading: messages given to a caller that has hung up would be lost.
        if (!signal?.aborted) messages = this.#deliver(channel, session, peer);
      }
    } finally {
      this.listening.delete(session.id);
      show('working');
      this.#pump(channel);
    }
    return { messages, timedOut: !messages.length, ...this.#status(channel) };
  }

  #board(channel, author, { section, text: content, append = false, rev }) {
    if (section === undefined) return { board: channel.board };
    oneOf(SECTIONS)(section, 'section');
    const entry = channel.board[section];
    if (content === undefined) return { board: { [section]: entry } };
    if (rev !== undefined && rev !== entry.rev) throw new ApiError(409, 'BOARD_CHANGED', `${entry.updatedBy} changed “${section}” while you were editing it`, { current: entry });
    const next = bool(append, 'append') && entry.text ? `${entry.text.trimEnd()}\n${text(20_000)(content, 'text')}` : content;
    Object.assign(entry, { text: text(20_000)(next, 'text'), rev: entry.rev + 1, updatedBy: author, updatedAt: Date.now() });
    this.#save();
    return { board: { [section]: entry } };
  }

  writeBoard(id, { section, text: content, rev } = {}) {
    if (section === undefined || content === undefined) throw invalid('section', 'section and text are required');
    return this.#board(this.channel(id), 'human', { section, text: content, rev });
  }

  /* ── file claims ── */

  #file(channel, filePath) {
    const { repoDir } = this.store.workspace(channel.workspaceId);
    const relative = path.relative(repoDir, path.resolve(repoDir, text(1000, { required: true })(filePath, 'filePath').trim()));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw invalid('filePath', `filePath must be a file inside ${repoDir}`);
    return relative.replaceAll('\\', '/');
  }

  #lock(channel, file) {
    const same = process.platform === 'win32' ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;
    return channel.locks.find((l) => same(l.filePath, file));
  }

  #claim(channel, session, { filePath }) {
    const file = this.#file(channel, filePath);
    const held = this.#lock(channel, file);
    if (held && held.ownerAlias !== session.alias) throw new ApiError(409, 'FILE_CLAIMED', `${held.filePath} is claimed by ${held.ownerAlias} since ${new Date(held.claimedAt).toLocaleTimeString('sv')}. Message ${held.ownerAlias} or work on another file.`, held);
    if (held) return { claimed: held };
    const lock = { filePath: file, ownerAlias: session.alias, claimedAt: Date.now() };
    channel.locks.push(lock);
    this.#save();
    return { claimed: lock };
  }

  #release(channel, session, { filePath }) {
    const held = this.#lock(channel, this.#file(channel, filePath));
    if (held && held.ownerAlias !== session.alias) throw new ApiError(409, 'FILE_CLAIMED', `${held.filePath} is claimed by ${held.ownerAlias}, so only they or the user can release it`, held);
    return this.#drop(channel, held);
  }

  /** The user can take any claim away. */
  forceRelease(id, { filePath } = {}) {
    const channel = this.channel(id);
    return this.#drop(channel, this.#lock(channel, this.#file(channel, filePath)));
  }

  #drop(channel, lock) {
    if (lock) {
      channel.locks.splice(channel.locks.indexOf(lock), 1);
      this.#save();
    }
    return { released: lock?.filePath ?? null };
  }

  /* ── turns ── */

  /**
   * Claude's PostToolUse hook: what this returns is shown to the agent in the middle of its turn.
   * It only says that something is waiting. Claude rightly distrusts instructions that arrive through a hook, so a
   * message delivered here could be ignored and still count as read. It reads the text with its own inbox tool, and
   * a message it does not read is delivered with its next turn. The same goes for the protocol block.
   */
  hook(session, input = {}) {
    if (input.agent_id || !this.sessions.isWorking(session)) return {}; // a subagent would swallow a message meant for its parent
    const channel = this.channelOf(session);
    const told = this.announced.get(session.id) ?? new Set();
    this.announced.set(session.id, told);
    const once = (key) => !told.has(key) && told.add(key);
    const brief = this.#brief(channel, session);
    const fresh = channel ? this.#readable(channel, session).filter((m) => once(m.id)) : [];
    const context = (brief.text && once(`brief:${brief.key}`) ? brief.text : '') + (fresh.length ? `Relay: ${fresh.length} new ${fresh.length === 1 ? 'message' : 'messages'} from ${[...new Set(fresh.map((m) => (m.from === 'human' ? 'the user' : m.from)))].join(' and ')} in your inbox. Read with relay_read_inbox.` : '');
    if (!context) return {};
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } };
  }

  async #turnEnded(session, { ok, aborted, summary }) {
    this.#wakeWaiters([session.id]);
    this.announced.delete(session.id);
    const channel = this.channelOf(session);
    if (!channel) return;
    channel.locks = channel.locks.filter((l) => l.ownerAlias !== session.alias); // an agent that has stopped is not editing
    this.#save();
    if (this.closing) return;
    if (!ok) {
      if (!aborted) this.#post(channel, { from: 'relay', to: 'all', body: `${session.alias} stopped with an error: ${session.error}`, quiet: true });
    } else if (channel.mode === 'broadcast') {
      if (summary) this.#post(channel, { from: session.alias, to: 'all', body: summary.slice(0, 16_000), quiet: true });
    } else if (channel.mode === 'review-loop') await this.#reviewTurn(channel, session, summary);
    this.#pump(channel);
  }

  async #reviewTurn(channel, session, summary) {
    const reviewer = this.reviewer(channel);
    if (session !== reviewer) {
      channel.approved = false; // whatever was approved before this turn ended is not what is on disk now
      const stat = await git.changeSummary(this.store.workspace(channel.workspaceId).repoDir, session.baseSha, null);
      if (this.channelOf(session) !== channel || channel.mode !== 'review-loop') return;
      this.#post(channel, { from: session.alias, to: this.reviewer(channel).alias, kind: 'handoff', body: `${stat ? `Files changed:\n${stat.slice(0, 6000)}` : 'Git shows no changed files.'}\n\n${summary ? `Summary:\n${summary.slice(0, 6000)}` : 'No summary was given.'}` });
      return;
    }
    if (channel.approved || isApproval(summary)) {
      if (!channel.approved) this.#post(channel, { from: session.alias, to: 'all', kind: 'approval', body: summary.slice(0, 16_000), quiet: true });
      await this.#approve(channel);
      return;
    }
    const builders = this.members(channel).filter((m) => m !== session);
    const spoke = channel.messages.some((m) => m.from === session.alias && m.ts >= session.startedAt && !m.quiet);
    const askedByUserOnly = session.wokenBy.every((from) => from === 'human');
    if (summary && !spoke && !askedByUserOnly) this.#post(channel, { from: session.alias, to: builders.length > 1 ? 'all' : builders[0].alias, body: summary.slice(0, 16_000) });
  }

  /** Approved work goes through the gate and the commit. A failing gate reopens the loop. */
  async #approve(channel) {
    const members = this.members(channel);
    if (members.some((m) => this.sessions.isWorking(m))) return; // that builder's hand-off asks for a new review
    const { repoDir } = this.store.workspace(channel.workspaceId);
    const builder = members.find((m) => m !== this.reviewer(channel));
    if (channel.check.trim()) {
      channel.status = 'checking';
      this.#save();
      const { exitCode, tail, aborted } = await this.#gate(channel, repoDir);
      if (this.closing || aborted || !this.list.includes(channel)) return;
      if (exitCode !== 0) {
        this.#reopen(channel);
        this.#post(channel, { from: 'relay', to: builder.alias, body: `The review passed, but the check gate failed with code ${exitCode}. Fix the cause without weakening the check.\n\n~~~\n${channel.check.trim()}\n${tail.join('\n')}\n~~~`.slice(0, 16_000) });
        return;
      }
      this.#post(channel, { from: 'relay', to: 'all', body: `Check gate passed: ${channel.check.trim()}`, quiet: true });
    }
    if (channel.autoCommit) {
      try {
        const hash = await git.commitAll(repoDir, channel.commitMessage.trim() || builder.title || `Reviewed work by ${builder.alias}`);
        this.#post(channel, { from: 'relay', to: 'all', body: hash ? `Committed ${hash.slice(0, 8)}` : 'Nothing to commit', quiet: true });
      } catch (error) {
        this.#post(channel, { from: 'relay', to: 'all', body: `The commit failed: ${error.message}`, quiet: true });
      }
    }
    channel.status = 'done';
    for (const m of members) Object.assign(m, { state: 'done', baseSha: null });
    this.#save();
  }

  async #gate(channel, repoDir) {
    const run = { child: null, aborted: false };
    this.gates.set(channel.id, run);
    const tail = [];
    try {
      const exitCode = await exec(run, { ...shellInvocation(channel.check), cwd: repoDir }, (line) => {
        tail.push(stripAnsi(line).slice(0, 400));
        if (tail.length > CHECK_LINES) tail.shift();
      }, { write() {} });
      return { exitCode, tail, aborted: run.aborted };
    } catch (error) {
      return { exitCode: 'none', tail: [error.message], aborted: run.aborted };
    } finally {
      this.gates.delete(channel.id);
    }
  }

  #stopGate(id) {
    const run = this.gates.get(id);
    if (!run) return undefined;
    run.aborted = true;
    return run.child?.pid ? killTree(run.child.pid) : undefined;
  }

  /** Sessions and gates that have a repo folder in use. */
  busy() {
    const at = (workspaceId) => this.store.workspace(workspaceId).repoDir;
    return [...this.sessions.list.filter((s) => this.sessions.isWorking(s)).map((s) => ({ id: s.id, repoDir: at(s.workspaceId) })), ...[...this.gates.keys()].map((id) => ({ id, repoDir: at(this.channel(id).workspaceId) }))];
  }

  async shutdown() {
    this.closing = true;
    for (const waiter of [...this.waiters]) waiter.resolve();
    await Promise.all([this.sessions.shutdown(), ...[...this.gates.keys()].map((id) => this.#stopGate(id))]);
  }
}

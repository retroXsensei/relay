#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { busClient, defaultUrl } from './client.mjs';

const USAGE = `Talk to the sessions you are linked with in Relay.

relay-bus [--session <id> | --channel <id> --as <alias>] [--port <n>] <command>

  peers                                  who you are linked with, and their state
  send <alias|all> <text>                send a message (--kind msg|handoff|approval)
  inbox                                  read new messages
  wait [seconds]                         wait for the next message, 45 seconds at most (--peer <alias>)
  board [section] [text]                 read or write plan, contracts, decisions, todo (--append)
  claim <file> / release <file>          take or give back a file before and after editing

Use - as the text to read it from stdin. Answers are JSON. A refusal goes to stderr with exit code 1.`;

const fail = (message) => {
  console.error(message);
  process.exitCode = 1;
};

async function stdin() {
  let all = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) all += chunk;
  return all;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { session: { type: 'string' }, channel: { type: 'string' }, as: { type: 'string' }, port: { type: 'string' }, kind: { type: 'string' }, peer: { type: 'string' }, append: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  const [command, first, ...rest] = positionals;
  if (values.help || !command) return console.log(USAGE);
  const id = values.session ?? values.channel ?? process.env.RELAY_SESSION ?? process.env.RELAY_CHANNEL;
  if (!id) throw new Error('Say who you are with --session <id>, or --channel <id> --as <alias>');
  const call = busClient({ url: values.port ? `http://127.0.0.1:${values.port}` : defaultUrl(), id, as: values.as ?? process.env.RELAY_ALIAS });
  const words = async () => (rest.length === 1 && rest[0] === '-' ? stdin() : rest.length ? rest.join(' ') : undefined);

  const run = {
    peers: () => call('peers'),
    inbox: () => call('inbox'),
    wait: () => call('wait', { seconds: first === undefined ? undefined : Number(first), peer: values.peer }),
    send: async () => call('send', { to: first, body: await words(), kind: values.kind }),
    board: async () => call('board', { section: first, text: await words(), append: values.append }),
    claim: () => call('claim', { filePath: first }),
    release: () => call('release', { filePath: first }),
  };
  if (!Object.hasOwn(run, command)) throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  return console.log(JSON.stringify(await run[command](), null, 1));
}

main().catch((error) => fail(error.message));

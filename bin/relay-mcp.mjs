#!/usr/bin/env node
// MCP over stdio for one Studio session. Relay writes the config that starts it; RELAY_SESSION says whose tools these are.
import { createInterface } from 'node:readline';
import { rpc } from '../server/mcp.mjs';
import { busClient, defaultUrl } from './client.mjs';

const id = process.env.RELAY_SESSION || process.env.RELAY_CHANNEL;
if (!id) {
  console.error('relay-mcp needs RELAY_SESSION, or RELAY_CHANNEL with RELAY_ALIAS');
  process.exit(1);
}
const call = busClient({ url: defaultUrl(), id, as: process.env.RELAY_ALIAS });
const pending = new Set();
const send = (message) => message && process.stdout.write(`${JSON.stringify(message)}\n`);

// Lines are answered as they finish, so a waiting call does not hold up the others.
createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'That line is not JSON' } });
    return;
  }
  const answer = rpc(message, call).then(send);
  pending.add(answer);
  await answer;
  pending.delete(answer);
}).on('close', async () => {
  // Finish quick answers, but do not sit out a long wait for a client that has gone.
  await Promise.race([Promise.all(pending), new Promise((resolve) => setTimeout(resolve, 2000))]);
  process.exit(0);
});

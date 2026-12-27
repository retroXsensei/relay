#!/usr/bin/env node
/**
 * Forwards one Claude Code hook event from stdin to Relay. Only SessionStart needs it: Claude Code sends every other
 * event over HTTP by itself. It never fails and never prints, so a stopped Relay cannot get in Claude's way.
 *
 *   relay-hook.mjs                  inside a run started by Relay (address and token come from the environment)
 *   relay-hook.mjs <url> <token>    from installed hooks
 */
const [url = process.env.RELAY_HOOK_URL, token = process.env.RELAY_HOOK_TOKEN] = process.argv.slice(2);
const installed = process.argv.length > 2;

if (url && token && !(installed && process.env.RELAY_RUN)) {
  try {
    let body = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) body += chunk;
    await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-Hook-Token': token }, body, signal: AbortSignal.timeout(3000) });
  } catch {}
}

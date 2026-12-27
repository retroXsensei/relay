// Stand-in for claude/agy: reads the whole prompt from stdin, saves it, then does what the prompt's directives say.
import fs from 'node:fs';
import { execSync, spawn } from 'node:child_process';

if (process.argv.includes('--version')) {
  console.log('9.9.9');
  process.exit(0);
}

process.stdin.setEncoding('utf8');
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
// `--mock-log` records every call; `--mock-session` makes the output look like claude's stream-json.
if (option('--mock-log')) fs.appendFileSync(option('--mock-log'), `${JSON.stringify({ prompt, argv: process.argv.slice(2), cwd: process.cwd() })}\n`);

// `--mock-script <file>`: what each docked alias does per turn, as { alias: [{ ops: [[op, args]], touch, sleep, reply }] }. The last turn repeats.
if (option('--mock-script') && process.env.RELAY_ALIAS) {
  const { RELAY_ALIAS: alias, RELAY_SESSION: session, RELAY_URL: url } = process.env;
  const turns = JSON.parse(fs.readFileSync(option('--mock-script'), 'utf8'))[alias] ?? [{}];
  const counter = `${option('--mock-script')}.${alias}`;
  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(n + 1));
  const turn = turns[Math.min(n, turns.length - 1)];
  const agy = alias.startsWith('agy');
  const say = (message) => console.log(JSON.stringify(message));
  if (agy) say({ event: 'init', conversation_id: `conv-${alias}`, init: { cwd: process.cwd() } });
  else say({ type: 'system', subtype: 'init', model: 'mock', session_id: `sess-${alias}`, cwd: process.cwd() });
  for (const [op, args] of turn.ops ?? []) {
    const answer = await fetch(`${url}/api/channels/${session}/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args ?? {}) }).then((r) => r.text());
    console.log(`${op}: ${answer}`);
  }
  if (turn.touch) fs.writeFileSync(turn.touch, `turn ${n + 1}\n`);
  await new Promise((r) => setTimeout(r, turn.sleep ?? 0));
  const reply = turn.reply ?? `${alias} finished turn ${n + 1}`;
  if (agy) say({ event: 'result', result: { conversation_id: `conv-${alias}`, status: 'SUCCESS', response: reply, duration_seconds: 0.1, num_turns: 1, usage: { input_tokens: 10, output_tokens: 2 } } });
  else {
    say({ type: 'assistant', message: { id: `m${n}`, content: [{ type: 'text', text: reply }] } });
    say({ type: 'result', subtype: 'success', is_error: false, session_id: `sess-${alias}`, result: reply, num_turns: 1, duration_ms: 5, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 2 } });
  }
  process.exit(turn.exit ?? 0);
}

// `--mock-limit <file>`: a JSON list of error messages. Each call takes the next one and fails with it, like a CLI out of quota.
if (option('--mock-limit')) {
  const [next, ...rest] = JSON.parse(fs.readFileSync(option('--mock-limit'), 'utf8'));
  fs.writeFileSync(option('--mock-limit'), JSON.stringify(rest));
  if (next) {
    if (option('--mock-session')) console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'mock', session_id: option('--mock-session') }));
    if (next[0] === '{') console.log(next);
    else console.error(next);
    process.exit(1);
  }
}

// `@hook {…}` sends one event the way claude does: to the handlers in --settings, with only the allowed variables filled in.
const settings = option('--settings') && JSON.parse(option('--settings')[0] === '{' ? option('--settings') : fs.readFileSync(option('--settings'), 'utf8'));
for (const [, line] of prompt.matchAll(/^@hook (.+)$/gm)) {
  const event = JSON.parse(line);
  for (const { hooks } of settings?.hooks?.[event.hook_event_name] ?? []) {
    for (const hook of hooks.filter((h) => h.type === 'http')) {
      const headers = Object.fromEntries(Object.entries(hook.headers).map(([k, v]) => [k, v.replace(/\$(\w+)/g, (_, name) => (hook.allowedEnvVars.includes(name) ? process.env[name] ?? '' : ''))]));
      const answer = await fetch(hook.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ session_id: 'mock-session', ...event }) }).then((r) => r.text());
      console.log(`hook ${event.hook_event_name}: ${answer}`);
    }
  }
}

const directive = (name) => prompt.match(new RegExp(`^@${name} (.+)$`, 'm'))?.[1].trim();

if (directive('save')) fs.writeFileSync(directive('save'), JSON.stringify({ prompt, argv: process.argv.slice(2), cwd: process.cwd() }));
if (directive('trace')) fs.appendFileSync(directive('trace'), `${directive('name')}\n`);
// `@edit <file> [text]` writes inside the folder the prompt sends the agent to.
for (const [, name, text] of prompt.matchAll(/^@edit (\S+)(?: (.+))?$/gm)) {
  const root = prompt.match(/belong inside `([^`]+)`/)?.[1] ?? process.cwd();
  fs.writeFileSync(`${root}/${name}`, `${text ?? root.split(/[\\/]/).at(-1)}\n`);
}
if (directive('git')) execSync(`git ${directive('git')}`, { cwd: prompt.match(/belong inside `([^`]+)`/)?.[1] ?? process.cwd(), stdio: 'ignore' });
if (directive('touch')) fs.writeFileSync(directive('touch'), 'changed by the agent\n');
// `@hang` is a run that gets cut off: it has said which conversation it is, and never gets to a result.
if (directive('hang')) {
  console.log(JSON.stringify(option('--mock-session') ? { type: 'system', subtype: 'init', model: 'mock', session_id: option('--mock-session') } : { event: 'init', conversation_id: directive('hang'), init: {} }));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
console.log(`agent says ${directive('name') ?? 'hello'}`);
if (option('--mock-session')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'mock', session_id: option('--mock-session') }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: option('--mock-session'), result: `summary of ${directive('name') ?? 'a turn'}`, num_turns: 1, duration_ms: 5, total_cost_usd: process.argv.includes('--resume') ? 0.015 : 0.01, usage: { input_tokens: 10, output_tokens: 2 } }));
}
if (directive('tree')) {
  // Grandchild that would outlive a naive kill.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(directive('tree'), JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
} else {
  await new Promise((r) => setTimeout(r, Number(directive('sleep') ?? 0)));
  const flag = directive('fail-once');
  if (flag && !fs.existsSync(flag)) {
    fs.writeFileSync(flag, '');
    process.exitCode = 3;
  } else process.exitCode = Number(directive('exit') ?? 0);
}

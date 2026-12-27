/**
 * Stream parsers. Each takes raw output lines and writes compact events to a StepLog:
 *   init | text | thinking | tool | subagent | output | section | notice | result
 * Claude and Antigravity both emit NDJSON; anything that is not NDJSON (check gates, stderr) falls through as `output`.
 */
const clip = (value, max) => (value.length > max ? `${value.slice(0, max)}\n… ${value.length - max} more characters in the log file` : value);

const TARGET_KEYS = ['file_path', 'notebook_path', 'command', 'CommandLine', 'pattern', 'query', 'Query', 'url', 'Url', 'skill', 'Path', 'AbsolutePath', 'TargetFile', 'path', 'description', 'prompt'];

export function toolTarget(input, max = 300) {
  if (!input || typeof input !== 'object') return '';
  const key = TARGET_KEYS.find((k) => typeof input[k] === 'string' && input[k]) ?? Object.keys(input).find((k) => typeof input[k] === 'string' && input[k]);
  if (!key) return '';
  const where = key === 'pattern' && typeof input.path === 'string' ? `  in ${input.path}` : '';
  return (input[key].replace(/\s+/g, ' ').trim() + where).slice(0, max);
}

const detail = (input) => (input && Object.keys(input).length ? clip(JSON.stringify(input, null, 2), 4000) : '');

function resultText(content) {
  if (typeof content === 'string') return clip(content, 4000);
  if (!Array.isArray(content)) return '';
  return clip(content.map((c) => (typeof c?.text === 'string' ? c.text : `[${c?.type ?? 'data'}]`)).join('\n'), 4000);
}

const parseJson = (line) => {
  if (line[0] !== '{') return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

export function plainParser(log) {
  return { line: (line) => log.output(line), outcome: () => null, limit: () => null, session: () => null };
}

export function claudeParser(log) {
  const streamed = new Set(); // message ids whose text already arrived as deltas
  const tools = new Map(); // tool_use id -> event
  let messageId = null;
  let open = null; // text/thinking event currently receiving deltas
  let outcome = null;
  let limit = null;
  let sessionId = null;
  const subagents = new Map(); // agent id -> event

  const tool = (block, sub) => {
    const known = tools.get(block.id);
    const patch = { target: toolTarget(block.input), detail: detail(block.input) };
    if (known) log.patch(known, patch);
    else tools.set(block.id, log.push({ type: 'tool', name: block.name, status: 'running', at: Date.now(), sub, ...patch }));
  };

  const partial = (event) => {
    if (event.type === 'message_start') messageId = event.message?.id;
    else if (event.type === 'content_block_start') {
      open = null;
      if (event.content_block?.type === 'tool_use') tool(event.content_block, false);
    } else if (event.type === 'content_block_delta') {
      const type = { text_delta: 'text', thinking_delta: 'thinking' }[event.delta?.type];
      const chunk = event.delta?.text ?? event.delta?.thinking;
      if (!type || !chunk) return;
      streamed.add(messageId);
      if (open?.type === type) open = log.append(open, chunk);
      else open = log.push({ type, text: chunk });
    } else if (event.type === 'content_block_stop') open = null;
  };

  const handlers = {
    system(msg) {
      if (msg.subtype !== 'init') return;
      sessionId = msg.session_id ?? null;
      log.push({ type: 'init', model: msg.model, session: msg.session_id, cwd: msg.cwd });
    },
    stream_event(msg) {
      if (!msg.parent_tool_use_id) partial(msg.event ?? {});
    },
    assistant(msg) {
      const sub = Boolean(msg.parent_tool_use_id);
      for (const block of msg.message?.content ?? []) {
        if (block.type === 'tool_use') tool(block, sub);
        else if (!sub && !streamed.has(msg.message.id)) {
          if (block.type === 'text' && block.text) log.push({ type: 'text', text: block.text });
          if (block.type === 'thinking' && block.thinking) log.push({ type: 'thinking', text: block.thinking });
        }
      }
    },
    user(msg) {
      if (!Array.isArray(msg.message?.content)) return;
      for (const block of msg.message.content) {
        const event = block.type === 'tool_result' && tools.get(block.tool_use_id);
        if (!event) continue;
        log.patch(event, { status: block.is_error ? 'error' : 'ok', result: resultText(block.content), ms: Date.now() - event.at });
        tools.delete(block.tool_use_id);
      }
    },
    rate_limit_event(msg) {
      const info = msg.rate_limit_info;
      if (info?.status === 'rejected') limit = { resetAt: info.resetsAt ? info.resetsAt * 1000 : null };
      else if (info) limit = null;
      if (info && info.status !== 'allowed') log.push({ type: 'notice', text: `Rate limit ${info.status} (${info.rateLimitType ?? 'unknown window'})${info.resetsAt ? `, resets ${new Date(info.resetsAt * 1000).toLocaleTimeString()}` : ''}` });
    },
    /** Written into the stream by Relay when Claude's own SubagentStart and SubagentStop hooks arrive. */
    relay_subagent(msg) {
      const known = subagents.get(msg.id);
      if (msg.phase === 'start' && !known) subagents.set(msg.id, log.push({ type: 'subagent', name: msg.agent, status: 'running', at: msg.at, text: '' }));
      else if (msg.phase === 'stop' && known) log.patch(known, { status: 'ok', ms: msg.at - known.at, text: clip(msg.text ?? '', 4000) });
    },
    result(msg) {
      const usage = msg.usage ?? {};
      const stats = {
        ok: !msg.is_error && msg.subtype === 'success',
        durationMs: msg.duration_ms ?? null,
        turns: msg.num_turns ?? null,
        costUsd: msg.total_cost_usd ?? null,
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        cacheTokens: usage.cache_read_input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        denials: msg.permission_denials?.length ?? 0,
      };
      const error = stats.ok ? null : clip(String(msg.result || msg.errors?.join('; ') || msg.subtype || 'Claude reported an error'), 1000);
      // A background subagent that reports back starts another turn, so one run can print several results.
      outcome = { stats: addStats(outcome?.stats, stats, true), error, sessionId: msg.session_id ?? sessionId, summary: stats.ok && typeof msg.result === 'string' ? msg.result.trim() : '' };
      log.push({ type: 'result', ...stats, text: error ?? '' });
    },
  };

  return {
    line(line) {
      const msg = parseJson(line);
      if (!msg?.type) return log.output(line);
      if (Object.hasOwn(handlers, msg.type)) handlers[msg.type](msg);
    },
    outcome: () => outcome,
    limit: () => limit,
    /** Known from the first line on, so a run that is cut off can still be resumed. */
    session: () => sessionId,
  };
}

export function agyParser(log) {
  const steps = new Map(); // conversation:index -> event
  let sawText = false;
  let conversation = null;
  let outcome = null;

  const update = (step) => {
    const key = `${step.conversation_id}:${step.step_index}`;
    const known = steps.get(key);
    if (step.step_type === 'tool') {
      const status = { ACTIVE: 'running', DONE: 'ok' }[step.state] ?? (/ERR|FAIL|CANCEL/i.test(step.state) ? 'error' : 'running');
      const params = step.tool_info?.parameters;
      const patch = { status, target: toolTarget(params), detail: detail(params), result: resultText(step.tool_info?.output ?? ''), ms: step.duration_seconds == null ? null : Math.round(step.duration_seconds * 1000) };
      if (known) log.patch(known, patch);
      else steps.set(key, log.push({ type: 'tool', name: step.tool_name ?? 'tool', at: Date.now(), ...patch }));
    } else if (step.text_delta) {
      sawText = true;
      steps.set(key, known ? log.append(known, step.text_delta) : log.push({ type: 'text', text: step.text_delta }));
    }
  };

  return {
    line(line) {
      const msg = parseJson(line);
      if (!msg?.event) return log.output(line);
      conversation = msg.conversation_id ?? conversation;
      if (msg.event === 'init') log.push({ type: 'init', model: 'Antigravity', session: msg.conversation_id, cwd: msg.init?.cwd });
      else if (msg.event === 'step_update' && msg.step_update) update(msg.step_update);
      else if (msg.event === 'result' && msg.result) {
        const { status, response, duration_seconds: seconds, num_turns: turns, usage = {}, error } = msg.result;
        const stats = { ok: status === 'SUCCESS', durationMs: seconds == null ? null : Math.round(seconds * 1000), turns: turns ?? null, costUsd: null, inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_tokens ?? 0), cacheTokens: usage.cache_read_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, denials: 0 };
        if (!sawText && response) log.push({ type: 'text', text: response });
        const failure = stats.ok ? null : clip(String((typeof error === 'string' ? error : error?.message) || response || status), 1000);
        outcome = { stats, error: failure, sessionId: msg.result.conversation_id ?? null, summary: stats.ok && typeof response === 'string' ? response.trim() : '' };
        log.push({ type: 'result', ...stats, text: failure ?? '' });
      }
    },
    outcome: () => outcome,
    limit: () => null,
    session: () => conversation,
  };
}

/** Safe without `stream-json` in the flags too: anything that is not NDJSON is shown as plain output. */
export const parserFor = (tool, log) => ({ claude: claudeParser, agy: agyParser })[tool]?.(log) ?? plainParser(log);

const sum = (a, b) => (a == null && b == null ? null : (a ?? 0) + (b ?? 0));
/**
 * Totals for a step whose auto-heal turns are separate CLI runs. With `--resume`, claude counts turns, time and tokens
 * for that run only, but `total_cost_usd` covers the whole session, so a resumed run's cost replaces the sum.
 */
export function addStats(total, stats, resumed = false) {
  if (!total || !stats) return stats ?? total;
  const out = { ok: stats.ok };
  for (const key of ['durationMs', 'turns', 'costUsd', 'inputTokens', 'cacheTokens', 'outputTokens', 'denials']) out[key] = sum(total[key], stats[key]);
  if (resumed) out.costUsd = stats.costUsd ?? total.costUsd;
  return out;
}

// eslint-disable-next-line no-control-regex
export const stripAnsi = (text) => text.replace(/\x1b\[[\d;?:]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

/** Splits chunks into lines. A bare \r (progress bars) rewrites the line, so only the last segment is kept. */
export function lineSplitter(onLine) {
  let rest = '';
  const emit = (line) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    onLine(clean[0] === '{' ? clean : clean.slice(clean.lastIndexOf('\r') + 1));
  };
  return {
    write(chunk) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      parts.forEach(emit);
    },
    end() {
      if (rest) emit(rest);
      rest = '';
    },
  };
}

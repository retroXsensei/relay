import test from 'node:test';
import assert from 'node:assert/strict';
import { StepLog } from '../server/log.mjs';
import { agyParser, claudeParser, lineSplitter } from '../server/parsers.mjs';
import { shellInvocation, splitArgs } from '../server/cli.mjs';

const run = (parserOf, messages) => {
  const log = new StepLog(1);
  const parser = parserOf(log);
  messages.forEach((m) => parser.line(typeof m === 'string' ? m : JSON.stringify(m)));
  return { log, outcome: parser.outcome(), types: log.events.map((e) => e.type) };
};
const partial = (event) => ({ type: 'stream_event', event, parent_tool_use_id: null });
const delta = (d) => partial({ type: 'content_block_delta', index: 0, delta: d });

test('claude: deltas join into one text event and the full message does not repeat them', () => {
  const { log, types } = run(claudeParser, [
    { type: 'system', subtype: 'init', model: 'claude-opus-5-6', session_id: 's', cwd: 'D:\\x' },
    partial({ type: 'message_start', message: { id: 'm1' } }),
    partial({ type: 'content_block_start', content_block: { type: 'thinking' } }),
    delta({ type: 'thinking_delta', thinking: 'Hmm' }),
    partial({ type: 'content_block_stop' }),
    partial({ type: 'content_block_start', content_block: { type: 'text', text: '' } }),
    delta({ type: 'text_delta', text: 'Hel' }),
    delta({ type: 'text_delta', text: 'lo ✓' }),
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello ✓' }] }, parent_tool_use_id: null },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Not streamed' }] }, parent_tool_use_id: null },
  ]);
  assert.deepEqual(types, ['init', 'thinking', 'text', 'text']);
  assert.equal(log.events[2].text, 'Hello ✓');
  assert.equal(log.events[3].text, 'Not streamed');
});

test('claude: a tool call appears once, gains its target, then its result', () => {
  const use = (input) => ({ type: 'tool_use', id: 't1', name: 'Bash', input });
  const { log, types } = run(claudeParser, [
    partial({ type: 'content_block_start', content_block: use({}) }),
    { type: 'assistant', message: { id: 'm', content: [use({ command: 'npm run\n check', description: 'Check' })] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'boom' }] }] } },
  ]);
  assert.deepEqual(types, ['tool']);
  const [tool] = log.events;
  assert.equal(tool.target, 'npm run check');
  assert.equal(tool.status, 'error');
  assert.equal(tool.result, 'boom');
});

test('claude: result carries duration, cost, turns and tokens; errors fail the step', () => {
  const base = { type: 'result', subtype: 'success', is_error: false, duration_ms: 3441, num_turns: 2, total_cost_usd: 0.158, session_id: 's-1', result: 'All done\n', usage: { input_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 } };
  const good = run(claudeParser, [base]).outcome;
  assert.deepEqual(good, { error: null, stats: { ok: true, durationMs: 3441, turns: 2, costUsd: 0.158, inputTokens: 1104, cacheTokens: 1000, outputTokens: 50, denials: 0 }, sessionId: 's-1', summary: 'All done' });
  assert.equal(run(claudeParser, [{ ...base, is_error: true, result: 'Credit balance too low' }]).outcome.error, 'Credit balance too low');
});

test('claude: malformed and unknown lines never throw', () => {
  const { log } = run(claudeParser, ['{"type":"assist', 'plain warning', '{"type":"constructor"}', '{"type":"assistant"}', '{"type":"user","message":{"content":"hi"}}', '{"type":"brand_new"}', '{}']);
  assert.equal(log.events.length, 1);
  assert.match(log.events[0].text, /assist\nplain warning/);
});

test('agy: tool progress, text deltas and the final status', () => {
  const step = (s) => ({ event: 'step_update', step_update: { conversation_id: 'c', ...s } });
  const { log, outcome, types } = run(agyParser, [
    { event: 'init', conversation_id: 'c', init: { cwd: 'D:\\x' } },
    step({ step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: 'C:\\a.txt' } } }),
    step({ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.7, tool_info: { parameters: { Path: 'C:\\a.txt' }, output: '1 lines' } }),
    step({ step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'hel' }),
    step({ step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'lo\n' }),
    { event: 'result', result: { status: 'SUCCESS', response: 'hello\n', duration_seconds: 28, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } } },
  ]);
  assert.deepEqual(types, ['init', 'tool', 'text', 'result']);
  assert.deepEqual([log.events[1].status, log.events[1].target, log.events[1].result, log.events[1].ms], ['ok', 'C:\\a.txt', '1 lines', 700]);
  assert.equal(log.events[2].text, 'hello\n');
  assert.equal(outcome.stats.ok, true);
  assert.equal(run(agyParser, [{ event: 'result', result: { status: 'ERROR', error: { message: 'quota' } } }]).outcome.error, 'quota');
});

test('the in-memory view stays bounded', () => {
  const log = new StepLog(1);
  for (let i = 0; i < 10_000; i++) {
    log.rawLine(`line ${i}`);
    log.push({ type: 'tool', name: 'x' });
  }
  assert.ok(log.raw.length <= 2200 && log.events.length <= 2200);
  assert.equal(log.raw.at(-1), 'line 9999');
});

test('lines split across chunks, CRLF and progress bars', () => {
  const lines = [];
  const splitter = lineSplitter((l) => lines.push(l));
  for (const chunk of ['a', 'b\r\nc\n10%\r50%\r', '100%\n{"a":"x\\ry"}\nlast']) splitter.write(chunk);
  splitter.end();
  assert.deepEqual(lines, ['ab', 'c', '100%', '{"a":"x\\ry"}', 'last']);
});

test('flag strings keep Windows paths and quoted words', () => {
  assert.deepEqual(splitArgs('-p --add-dir "C:\\My Files\\x"  --model=opus ""'), ['-p', '--add-dir', 'C:\\My Files\\x', '--model=opus', '']);
  assert.match(shellInvocation('# note\nnpm run a\r\n\r\nnpm run b').args[3], /^"npm run a&&npm run b"$/);
});

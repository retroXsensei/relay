/** The bus as MCP tools. Used by the stdio bridge in `bin/` and by `POST /api/mcp`. */

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const string = (description) => ({ type: 'string', description });
const tool = (name, op, description, properties = {}, required = []) => ({ op, spec: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } } });
const SECTION = { type: 'string', enum: ['plan', 'contracts', 'decisions', 'todo'], description: 'Blackboard section' };
const PATH = { filePath: string('Path of the file, absolute or relative to the repo folder') };

const TOOLS = [
  tool('relay_list_peers', 'peers', 'List the sessions you are linked with: alias, role and what each is doing now.'),
  tool('relay_send_peer', 'send', 'Send a message, question or hand-off to one linked peer or to all of them. An idle peer is woken to read it.', { to: string('Alias of the peer, or "all"'), body: string('The message, in Markdown'), kind: { type: 'string', enum: ['msg', 'handoff', 'approval'], description: 'Use "approval" only as the reviewer, to accept the work. Default: msg' } }, ['to', 'body']),
  tool('relay_read_inbox', 'inbox', 'Read the messages you have not seen yet, from peers and from the user.'),
  tool('relay_wait_for_peer', 'wait', 'Wait up to 45 seconds for the next message. Use it only when you cannot continue without the answer.', { seconds: { type: 'integer', minimum: 1, maximum: 45, description: 'How long to wait. Default: 45' }, peer: string('Only accept messages from this alias') }),
  tool('relay_board_read', 'board', 'Read the shared Blackboard, or one section of it.', { section: SECTION }),
  tool('relay_board_write', 'board', 'Replace a section of the shared Blackboard, or append to it.', { section: SECTION, text: string('Markdown'), append: { type: 'boolean', description: 'Add below the current text instead of replacing it' } }, ['section', 'text']),
  tool('relay_claim_file', 'claim', 'Claim a file before you edit it. Fails with the name of the owner if a peer holds it.', PATH, ['filePath']),
  tool('relay_release_file', 'release', 'Release a file you claimed.', PATH, ['filePath']),
];

/**
 * Answers one JSON-RPC 2.0 message, or returns null for a notification.
 * @param {(op: string, args: object) => Promise<object>} call runs a bus command
 */
export async function rpc(message, call) {
  const { id, method, params } = message ?? {};
  const reply = (body) => ({ jsonrpc: '2.0', id: id ?? null, ...body });
  const fail = (code, text) => reply({ error: { code, message: text } });
  if (message?.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Not a JSON-RPC 2.0 request');
  if (id === undefined) return null;
  switch (method) {
    case 'initialize': return reply({ result: { protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'relay', version: '1.0.0' } } });
    case 'ping': return reply({ result: {} });
    case 'tools/list': return reply({ result: { tools: TOOLS.map((t) => t.spec) } });
    case 'tools/call': {
      const found = TOOLS.find((t) => t.spec.name === params?.name);
      if (!found) return fail(-32602, `Unknown tool: ${String(params?.name).slice(0, 100)}`);
      const args = params.arguments ?? {};
      const missing = found.spec.inputSchema.required.filter((key) => args[key] === undefined);
      if (missing.length) return fail(-32602, `Missing ${missing.join(', ')}`);
      // A refusal such as a file conflict is an answer the agent has to read, not a protocol error.
      const said = (value, isError) => reply({ result: { content: [{ type: 'text', text: value }], isError } });
      try {
        return said(JSON.stringify(await call(found.op, args), null, 1), false);
      } catch (error) {
        return said(error.message, true);
      }
    }
    default: return fail(-32601, `Unknown method: ${method.slice(0, 100)}`);
  }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge, sessionKey } from '../../src/bridge.js';
import { createBackend } from '../../src/backends.js';
import { loadConfig } from '../../src/config.js';
import { State } from '../../src/state.js';

for (const kind of ['codex', 'claude'] as const) test(kind + ' calls executor_jobs with its native session and actual bridge origin', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'executor-native-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, 'cli.cjs');
  writeFileSync(cli, `#!/usr/bin/env node
const args = process.argv.slice(2), send = value => console.log(JSON.stringify(value));
if (args.includes('--help')) { console.log('--input-format --output-format --permission-mode --permission-prompt-tool --append-system-prompt --tools --settings --resume'); process.exit(); }
if (args[0] === 'auth') { send({ loggedIn: true, authMethod: 'claude.ai' }); process.exit(); }
let connection;
async function submit() {
  const response = await fetch(connection.url, { method: 'POST', headers: { ...connection.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'executor_jobs', arguments: { action: 'run', request_id: 'sample', argv: ['/bin/true'] } } }) });
  const reply = (await response.json()).result;
  if (reply.isError) throw Error(reply.content[0].text);
  return reply.content[0].text;
}
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  try {
    if (args.includes('--print')) {
      connection = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.riftjack_executor;
      if (!args[args.indexOf('--allowedTools') + 1].split(',').includes('mcp__riftjack_executor__executor_jobs')) throw Error('Missing Claude tool');
      send({ type: 'system', subtype: 'init', session_id: 'native-session' });
      send({ type: 'result', subtype: 'success', result: await submit(), session_id: 'native-session' });
      return;
    }
    const { id, method, params } = JSON.parse(line), reply = result => send({ id, result });
    if (method === 'initialize') reply({});
    if (method === 'account/read') reply({ account: { type: 'chatgpt' } });
    if (method === 'thread/start') {
      const server = params.config['mcp_servers.riftjack_executor'];
      if (!server.required || server.enabled_tools.join() !== 'executor_jobs' || server.tools.executor_jobs.approval_mode !== 'approve') throw Error('Missing Codex tool');
      connection = { url: server.url, headers: server.http_headers };
      reply({ thread: { id: 'native-session' } });
    }
    if (method === 'turn/start') {
      reply({ turn: { id: 'turn', status: 'inProgress' } });
      send({ method: 'turn/completed', params: { threadId: 'native-session', turn: { id: 'turn', status: 'completed',
        items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: await submit() }] } } });
    }
  } catch (error) { console.error(error); process.exit(2); }
});
`, { mode: 0o700 });
  const room = '!dm:example.com', sender = '@alice:example.com';
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: sender, RIFTJACK_WORKSPACE: root, CODEX_PATH: cli, CLAUDE_PATH: cli });
  const state = new State(join(root, 'state.json')), replies: string[] = [];
  const event = { type: 'm.room.message', sender, origin_server_ts: Date.now(), event_id: '$question', content: {
    msgtype: 'm.text', body: 'Build the sample', 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } };
  const bridge = new Bridge({ kind, botId: '@builder:example.com', since: 0, timeoutMs: 20000, state, isAuthorized: () => true,
    isPrivateRoom: async () => true, run: createBackend(config, state), report: err => { throw err; },
    executorJobs: { permitted: user => user === sender, call: (input, origin) => {
      assert.deepEqual(input, { action: 'run', request_id: 'sample', argv: ['/bin/true'] });
      assert.deepEqual(origin, { room, thread: '$thread', key: sessionKey(room, event), sender, event: '$question', session: 'native-session' });
      return 'Submission saved.';
    } }, reply: async (_room, _event, text) => { replies.push(text); } });
  t.after(() => bridge.stop());
  await bridge.handle(room, event); assert.deepEqual(replies, ['Submission saved.']);
});

import { claudeHelp } from '../fixtures/claude-help.js';
import { createHash } from 'node:crypto';
import { taskBranchAction } from '../../src/task-branch.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge, sessionKey } from '../../src/bridge.js';
import { createBackend } from '../../src/backends.js';
import { loadConfig } from '../../src/config.js';
import { State } from '../../src/state.js';

for (const kind of ['codex', 'claude'] as const) for (const scenario of ['owner', 'restart', 'disabled', 'guest']) test(kind + ' executor jobs and task branches: ' + scenario, async t => {
  const advertised = scenario === 'owner' || scenario === 'restart';
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'executor-native-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, 'cli.cjs');
  writeFileSync(cli, `#!/usr/bin/env node
const args = process.argv.slice(2), send = value => console.log(JSON.stringify(value));
if (args.includes('--help')) { console.log(${JSON.stringify(claudeHelp)}); process.exit(); }
if (args[0] === 'auth') { send({ loggedIn: true, authMethod: 'claude.ai' }); process.exit(); }
let connection;
async function submit() {
  let id = 0;
  async function rpc(method, params) {
    const response = await fetch(connection.url, { method: 'POST', headers: { ...connection.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const message = await response.json();
    if (message.error) throw Error(message.error.message);
    return message.result;
  }
  const tools = await rpc('tools/list', {});
  const schema = tools.tools.find(tool => tool.name === 'executor_jobs').inputSchema;
  for (const name of ['finish_task_branch', 'publish_task_branch']) {
    if (schema.properties.action.enum.includes(name) !== ${advertised}) throw Error('Unexpected discovery of ' + name);
  }
  for (const field of ['branch', 'head', 'base']) {
    if ((field in schema.properties) !== ${advertised}) throw Error('Unexpected field ' + field);
  }
  const job = await rpc('tools/call', { name: 'executor_jobs', arguments: { action: 'run', request_id: 'sample', argv: ['/bin/true'] } });
  if (job.isError) throw Error(job.content[0].text);
  const branch = await rpc('tools/call', { name: 'executor_jobs', arguments: { action: 'publish_task_branch', branch: 'topic', head: 'a'.repeat(40), base: 'b'.repeat(40) } });
  return job.content[0].text + ' ' + (branch.isError ? 'denied' : branch.content[0].text);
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
    if (method === 'thread/start' || method === 'thread/resume') {
      const server = params.config['mcp_servers.riftjack_executor'];
      if (!server.required || server.enabled_tools.join() !== 'executor_jobs' || server.tools.executor_jobs.approval_mode !== 'approve') throw Error('Missing Codex tool');
      if (server.tool_timeout_sec !== ${advertised ? '347' : 'undefined'}) throw Error('Unexpected helper deadline');
      connection = { url: server.url, headers: server.http_headers };
      reply({ thread: { id: 'native-session' } });
    }
    if (method === 'thread/inject_items') reply({});
    if (method === 'turn/start') {
      reply({ turn: { id: 'turn', status: 'inProgress' } });
      send({ method: 'turn/completed', params: { threadId: 'native-session', turn: { id: 'turn', status: 'completed',
        items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: await submit() }] } } });
    }
  } catch (error) { require('node:fs').writeFileSync(__filename + '.error', String(error)); process.exit(2); }
});
`, { mode: 0o700 });
  const room = '!dm:example.com', owner = '@alice:example.com', sender = scenario === 'guest' ? '@bob:example.com' : owner;
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: owner, RIFTJACK_WORKSPACE: root, CODEX_PATH: cli, CLAUDE_PATH: cli, TASK_TIMEOUT_SECONDS: '347' });
  const state = new State(join(root, 'state.json')), replies: string[] = [];
  const event = { type: 'm.room.message', sender, origin_server_ts: Date.now(), event_id: '$question', content: {
    msgtype: 'm.text', body: 'Build the sample', 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } };
  const calls: string[][] = [], bot = '@builder:example.com';
  const taskBranch = scenario === 'disabled' ? undefined : taskBranchAction('/opt/demo/helper', root, bot, owner, async (_file, args) => { calls.push(args); return 'published'; });
  const bridge = new Bridge({ kind, owner, taskBranch, botId: bot, since: 0, timeoutMs: 20000, state, isAuthorized: () => true,
    isPrivateRoom: async () => true, run: createBackend(config, state), report: err => { throw err; },
    executorJobs: { permitted: user => user === sender, call: (input, origin) => {
      if (scenario === 'disabled' && (input as { action: string }).action === 'publish_task_branch') throw Error('Unknown executor job action');
      assert.deepEqual(input, { action: 'run', request_id: 'sample', argv: ['/bin/true'] });
      assert.deepEqual(origin, { room, thread: '$thread', key: sessionKey(room, event), sender, event: '$question', session: 'native-session' });
      return 'Submission saved.';
    } }, reply: async (_room, _event, text) => { replies.push(text); } });
  t.after(() => bridge.stop());
  const key = sessionKey(room, event);
  if (scenario === 'restart') {
    state.update(key, { [kind]: 'native-session' });
    bridge.scheduleRestart('boot', room, sender, 'native-session', '$thread');
  }
  try { await bridge.handle(room, event); }
  catch (error) { if (existsSync(cli + '.error')) assert.fail(readFileSync(cli + '.error', 'utf8')); throw error; }
  assert.deepEqual(replies, [scenario === 'owner' ? 'Submission saved. published' : 'Submission saved. denied']);
  const digest = createHash('sha256').update(JSON.stringify([bot, sender, room, '$thread', key, 'native-session'])).digest('hex');
  assert.deepEqual(calls, scenario === 'owner' ? [['publish_task_branch', digest, 'topic', 'a'.repeat(40), 'b'.repeat(40)]] : []);
});

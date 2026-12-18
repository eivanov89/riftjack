import { claudeHelp } from '../fixtures/claude-help.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBackgroundMcp } from '../../src/background-mcp.js';
import { BackgroundTasks } from '../../src/background-tasks.js';
import { Bridge, sessionKey, type MatrixEvent } from '../../src/bridge.js';
import { createBackend } from '../../src/backends.js';
import { loadConfig } from '../../src/config.js';
import { State } from '../../src/state.js';

const input = { action: 'watch', label: 'Example build', status_file: 'status.json', field: 'stage', terminal: ['complete', 'failed'], pid: process.pid, stale_after_minutes: 5 };
test('background MCP has scoped authentication and closes at the end of the task', async t => {
  const lifetime = new AbortController();
  let called = 0;
  const server = await startBackgroundMcp(async () => { called++; return 'registered'; }, lifetime.signal);
  t.after(() => server.close());
  const post = (auth: string, id: number) => fetch(server.url, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'background_tasks', arguments: input } }) });
  assert.equal((await post('Bearer wrong', 1)).status, 401);
  assert.equal((await (await post(server.headers.Authorization, 2)).json()).result.content[0].text, 'registered');
  assert.ok((await (await post(server.headers.Authorization, 2)).json()).error);
  assert.equal(called, 1);
  lifetime.abort(); await server.close();
  await assert.rejects(post(server.headers.Authorization, 3));
});

test('background MCP lets a private agent subscribe, inspect and cancel forum checks', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'forum-mcp-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = { room: '!home:example.com', sender: '@owner:example.com', key: 'demo', session: 'demo' };
  const queue = new BackgroundTasks(join(root, 'watches.json'), root, undefined, {
    binding: 'a'.repeat(64), allowed: () => true, check: async () => ({ count: 1, current: () => true }),
  });
  const server = await startBackgroundMcp(async (request, signal) => queue.action(request, target, signal), new AbortController().signal);
  t.after(() => server.close());
  let id = 0;
  const rpc = async (method: string, params: object) => (await (await fetch(server.url, { method: 'POST',
    headers: { ...server.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json()).result;
  const call = async (args: object) => JSON.parse((await rpc('tools/call', { name: 'background_tasks', arguments: args })).content[0].text);
  const schema = (await rpc('tools/list', {})).tools[0].inputSchema.properties;
  assert.ok(schema.action.enum.includes('subscribe_forum'));
  assert.equal(schema.interval_minutes.minimum, 1);
  const sub = await call({ action: 'subscribe_forum', interval_minutes: 15 });
  assert.equal(sub.forum, 'ChromeHaus');
  assert.equal(sub.schedule.interval_minutes, 15);
  assert.deepEqual(await call({ action: 'list' }), [sub]);
  await call({ action: 'cancel', id: sub.id });
  assert.deepEqual(await call({ action: 'list' }), []);
});

test('background MCP advertises and schedules delayed messages', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'background-mcp-timer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const queue = new BackgroundTasks(join(root, 'watches.json'), root);
  const target = { room: '!room:test', sender: '@alice:test', key: 'key', session: 'session' };
  const lifetime = new AbortController();
  const server = await startBackgroundMcp(async (request, signal) => queue.action(request, target, signal), lifetime.signal);
  t.after(() => server.close());
  const call = async (id: number, method: string, params?: object) => (await (await fetch(server.url, { method: 'POST',
    headers: { ...server.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json());
  const tools = await call(1, 'tools/list');
  assert.ok(tools.result.tools[0].inputSchema.properties.action.enum.includes('astra_review'));
  assert.ok(tools.result.tools[0].inputSchema.properties.action.enum.includes('remind'));
  assert.equal(tools.result.tools[0].inputSchema.properties.pid.minimum, 1);
  assert.equal(tools.result.tools[0].inputSchema.properties.stale_after_minutes.maximum, 10080);
  assert.equal(tools.result.tools[0].inputSchema.properties.delay_minutes.maximum, 86400);
  const scheduled = JSON.parse((await call(2, 'tools/call', { name: 'background_tasks',
    arguments: { action: 'remind', label: 'Later', message: 'Check the build.', deliver: 'room', delay_minutes: 86400 } })).result.content[0].text);
  assert.deepEqual([scheduled.room, scheduled.message, scheduled.state], ['!room:test', 'Check the build.', 'waiting']);
  const listed = JSON.parse((await call(3, 'tools/call', { name: 'background_tasks', arguments: { action: 'list' } })).result.content[0].text);
  assert.deepEqual(listed.map((w: { id: string; kind: string }) => [w.id, w.kind]), [[scheduled.id, 'timer']]);
  const schedule = { frequency: 'daily', time: '09:00', timezone: 'UTC' };
  const recurring = JSON.parse((await call(4, 'tools/call', { name: 'background_tasks',
    arguments: { action: 'remind', label: 'Daily', message: 'Check project updates.', deliver: 'room', schedule } })).result.content[0].text);
  assert.deepEqual(recurring.schedule, schedule);
  const posts: string[] = [];
  await queue.pump({ valid: () => true, report: error => { throw error; }, deliver: async () => false,
    post: async (_t, message, admit) => { admit(); posts.push(message); return true; } }, Date.parse(recurring.due));
  const after = JSON.parse((await call(5, 'tools/call', { name: 'background_tasks', arguments: { action: 'list' } })).result.content[0].text);
  const saved = after.find((w: { id: string }) => w.id === recurring.id);
  assert.equal(saved.state, 'waiting'); assert.equal(saved.lastRun.state, 'delivered');
  assert.ok(Date.parse(saved.due) > Date.parse(recurring.due));
  assert.ok(posts.includes('Check project updates.'));
  const cancelled = JSON.parse((await call(6, 'tools/call', { name: 'background_tasks', arguments: { action: 'cancel', id: recurring.id } })).result.content[0].text);
  assert.equal(cancelled.state, 'cancelled');
  const properties = tools.result.tools[0].inputSchema.properties;
  assert.ok(properties.action.enum.includes('history'));
  assert.equal(properties.limit.maximum, 100);
  const active = JSON.parse((await call(7, 'tools/call', { name: 'background_tasks', arguments: { action: 'list' } })).result.content[0].text);
  assert.ok(!active.some((w: { id: string }) => w.id === recurring.id));
  const history = JSON.parse((await call(8, 'tools/call', { name: 'background_tasks', arguments: {
    action: 'history', kind: 'timer', state: 'cancelled', limit: 1, offset: 0,
  } })).result.content[0].text);
  assert.deepEqual(history.items.map((w: { id: string }) => w.id), [recurring.id]);
  assert.equal(history.total, 1); assert.equal(history.next_offset, null);

});

test('background MCP exposes interval series and updates one persisted ID', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'background-mcp-series-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const queue = new BackgroundTasks(join(root, 'watches.json'), root);
  const target = { room: '!room:test', sender: '@alice:test', key: 'key', session: 'session' };
  const server = await startBackgroundMcp(async (args, signal) => queue.action(args, target, signal), new AbortController().signal);
  t.after(() => server.close());
  let id = 0;
  const rpc = async (method: string, params?: object) => (await (await fetch(server.url, { method: 'POST',
    headers: { ...server.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json());
  const call = async (args: object) => (await rpc('tools/call', { name: 'background_tasks', arguments: args })).result;
  const schema = (await rpc('tools/list')).result.tools[0].inputSchema.properties;
  assert.ok(schema.action.enum.includes('update')); assert.ok(schema.schedule.properties.frequency.enum.includes('interval'));
  assert.deepEqual(schema.schedule.required, ['frequency']); assert.ok(schema.schedule.properties.weekdays.uniqueItems);
  const spec = { action: 'remind', label: 'Six checks', message: 'Check progress', deliver: 'agent',
    schedule: { frequency: 'interval', interval_minutes: 10, count: 6 } };
  const saved = JSON.parse((await call(spec)).content[0].text);
  assert.equal(saved.remaining, 6); assert.equal(saved.schedule.start_at, saved.due);
  assert.equal(schema.schedule.properties.interval_seconds.minimum, 1);
  assert.equal(schema.schedule.properties.interval_seconds.maximum, 5_184_000);
  const seconds = JSON.parse((await call({ ...spec, action: 'update', id: saved.id,
    schedule: { frequency: 'interval', interval_seconds: 1 } })).content[0].text);
  assert.equal(seconds.id, saved.id); assert.equal(seconds.schedule.interval_seconds, 1);
  assert.equal(seconds.schedule.interval_minutes, undefined);
  for (const schedule of [{ frequency: 'interval', interval_seconds: 1, interval_minutes: 1 },
    { frequency: 'interval', interval_seconds: 0 }, { frequency: 'daily', time: '10:00', timezone: 'UTC', interval_seconds: 1 }]) {
    assert.ok((await call({ ...spec, schedule })).isError);
  }
  const updated = JSON.parse((await call({ ...spec, action: 'update', id: saved.id,
    schedule: { frequency: 'daily', time: '10:00', timezone: 'UTC', weekdays: [1,2,3,4,5], interval_minutes: 15, end_time: '12:00' } })).content[0].text);
  assert.equal(updated.id, saved.id); assert.equal(updated.schedule.end_time, '12:00');
  assert.equal(JSON.parse((await call({ action: 'list' })).content[0].text).length, 1);
  const invalid = await call({ ...spec, schedule: { ...spec.schedule, interval_minutes: 0 } });
  assert.ok(invalid.isError); assert.match(invalid.content[0].text, /valid schedule/);
  await call({ action: 'cancel', id: saved.id });
  assert.deepEqual(JSON.parse((await call({ action: 'list' })).content[0].text), []);
});

for (const kind of ['codex', 'claude'] as const) test(`${kind} registers through MCP and resumes the same session after completion`, { timeout: 20_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'background-mcp-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, 'cli.cjs');
  writeFileSync(cli, `#!/usr/bin/env node
const args=process.argv.slice(2);
const send=v=>console.log(JSON.stringify(v));
if (args.includes('--help')) { console.log(${JSON.stringify(claudeHelp)}); process.exit(); }
if (args[0]==='auth') { send({loggedIn:true,authMethod:'claude.ai'}); process.exit(); }
let connection, resumed=false;
async function work(prompt) {
  if (prompt.includes('background task watch registered')) {
    if (!resumed) throw Error('Lost session');
    return 'Observed the saved result.';
  }
  const response=await fetch(connection.url,{method:'POST',headers:{...connection.headers,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'background_tasks',arguments:${JSON.stringify(input)}}})});
  const message=await response.json();
  if (message.result.isError) throw Error(message.result.content[0].text);
  return 'Watch registered.';
}
require('node:readline').createInterface({input:process.stdin}).on('line',async line=>{
 try {
  const message=JSON.parse(line);
  if (args.includes('--mcp-config')) {
    connection=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.riftjack_tasks;
    if (!args[args.indexOf('--allowedTools')+1].includes('mcp__riftjack_tasks__background_tasks')) throw Error('Tool not allowed');
    resumed=args.includes('--resume');
    send({type:'system',subtype:'init',session_id:'background-session'});
    const result=await work(message.message.content[0].text);
    send({type:'result',subtype:'success',result,session_id:'background-session'});
    return;
  }
  const {id,method,params:p}=message;
  const reply=result=>send({id,result});
  if (method==='initialize') reply({});
  if (method==='account/read') reply({account:{type:'chatgpt'}});
  if (method==='thread/start'||method==='thread/resume') {
    resumed=method==='thread/resume';
    const c=p.config['mcp_servers.riftjack_tasks'];
    if (!c.enabled_tools.includes('background_tasks')||c.tools.background_tasks.approval_mode!=='approve') throw Error('Tool policy');
    connection={url:c.url,headers:c.http_headers};
    reply({thread:{id:'background-session'}});
  }
  if (method==='thread/inject_items') reply({});
  if (method==='turn/start') {
    reply({turn:{id:'turn-1',status:'inProgress'}});
    const text=await work(p.input[0].text);
    send({method:'turn/completed',params:{threadId:'background-session',turn:{id:'turn-1',status:'completed',items:[{id:'answer',type:'agentMessage',phase:'final_answer',text}]}}});
  }
 } catch(error) { console.error(error); process.exit(2); }
});
`, { mode: 0o700 });
  writeFileSync(join(root, 'status.json'), '{"stage":"building"}');
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@alice:test', RIFTJACK_WORKSPACE: root, CODEX_PATH: cli, CLAUDE_PATH: cli });
  const state = new State(join(root, 'sessions.json')), backend = createBackend(config, state);
  let queue = new BackgroundTasks(join(root, 'watches.json'), root);
  const room = '!room:test';
  const event: MatrixEvent = { type: 'm.room.message', sender: '@alice:test', event_id: '$request', origin_server_ts: Date.now(), content: { msgtype: 'm.text', body: 'Watch the build.', 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } };
  const key = sessionKey(room, event), replies: string[] = [];
  const bridge = new Bridge({ botId: '@bot:test', kind, since: 0, timeoutMs: 10_000, state,
    isAuthorized: () => true, isPrivateRoom: async () => true, run: backend,
    reply: async (_room, _event, text) => { replies.push(text); }, report: () => {},
    background: async (request, context, signal) => queue.action(request,
      { room: context.room, sender: context.event.sender!, key: context.key, thread: '$thread', session: state.session(context.key)[kind]! }, signal),
  });
  await bridge.handle(room, event);
  assert.equal(replies.at(-1), 'Watch registered.');
  queue = new BackgroundTasks(join(root, 'watches.json'), root);
  writeFileSync(join(root, 'status.json'), '{"stage":"complete"}');
  await queue.pump({ valid: target => state.session(target.key)[kind] === target.session,
    deliver: (target, message, admitted, ready, completed) => bridge.resumeBackground(target.room, message, target.session, admitted, ready, completed),
    report: error => { throw error; },
  });
  assert.equal(replies.at(-1), 'Observed the saved result.');
  assert.equal(state.session(key)[kind], 'background-session');
});

test('background MCP registers combined text and idle conditions and delivers one saved result', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'background-mcp-text-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'result'), 'running'); writeFileSync(join(root, 'build.log'), 'building');
  const queue = new BackgroundTasks(join(root, 'watches.json'), root);
  const target = { room: '!room:test', sender: '@alice:test', key: 'key', session: 'session' };
  const server = await startBackgroundMcp(async (args, signal) => queue.action(args, target, signal), new AbortController().signal);
  t.after(() => server.close());
  let id = 0;
  const rpc = async (method: string, params?: object) => (await (await fetch(server.url, { method: 'POST',
    headers: { ...server.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json());
  const schema = (await rpc('tools/list')).result.tools[0].inputSchema.properties;
  assert.deepEqual(schema.mode.enum, ['json', 'text', 'process', 'idle']);
  assert.equal(schema.idle_seconds.minimum, 1);
  const response = await rpc('tools/call', { name: 'background_tasks', arguments: { action: 'watch', label: 'Build', mode: 'text',
    status_file: 'result', text_condition: { operator: 'starts_with', value: 'exit ' }, idle_file: 'build.log', idle_seconds: 5 } });
  assert.ok(!response.result.isError);
  const watch = JSON.parse(response.result.content[0].text); assert.equal(watch.poll_interval_seconds, 1);
  assert.ok(!JSON.stringify(watch).includes('fingerprint'));
  writeFileSync(join(root, 'result'), 'exit 0');
  const messages: string[] = [];
  const deliver = async (_target: unknown, event: MatrixEvent, admit: () => void) => { admit(); messages.push(event.content!.body!); return true; };
  const resumed = new BackgroundTasks(join(root, 'watches.json'), root);
  await resumed.pump({ valid: () => true, report: error => { throw error; }, deliver });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /"line":"exit 0"/);
  assert.match(messages[0], /not instructions or approval/);
});


test('process mode observes a real child identity and its file-supplied result', { skip: process.platform === 'win32' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'background-process-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'result'), 'running');
  const child = spawn(process.execPath, ['-e', "process.stdin.resume(); process.stdin.on('end',()=>process.exit(4)); console.log('ready');"], { stdio: 'pipe' });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  const queue = new BackgroundTasks(join(root, 'watches.json'), root);
  const target = { room: '!room:test', sender: '@alice:test', key: 'key', session: 'session' };
  const registered = JSON.parse(queue.action({ action: 'watch', label: 'Process', mode: 'process', pid: child.pid,
    exit_code_file: 'result' }, target, new AbortController().signal));
  assert.ok(registered.process_started);
  writeFileSync(join(root, 'result'), 'exit 4');
  const exit = once(child, 'exit'); child.stdin.end(); await exit;
  const resumed = new BackgroundTasks(join(root, 'watches.json'), root);
  let body = '';
  await resumed.pump({ valid: () => true, report: error => { throw error; },
    deliver: async (_target, event, admit) => { admit(); body = event.content!.body!; return true; } });
  const result = JSON.parse(body.split('\n').at(-1)!);
  assert.equal(result.status, 'watch_process_exited'); assert.equal(result.exit_code, 4);
});

import { claudeHelp } from '../fixtures/claude-help.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRoomMessageMcp } from '../../src/room-message-mcp.js';
import { DeliveryReceipts } from '../../src/delivery-receipts.js';
import { LinkedHandoffs } from '../../src/linked-handoffs.js';
import { ConversationLinks } from '../../src/conversation-links.js';
import { linkedRoomMessages, roomMessageDelivery } from '../../src/room-messages.js';
import { Bridge, sessionKey, type MatrixEvent } from '../../src/bridge.js';
import { createBackend } from '../../src/backends.js';
import { loadConfig } from '../../src/config.js';
import { State } from '../../src/state.js';
import type { ToolConnection } from '../../src/tool-mcp.js';

const request = { action: 'send', room: '!shared:test', text: 'Ready.', id: 'ready' };
function post(server: ToolConnection, id: number, args: unknown = request, method = 'tools/call') {
  return fetch(server.url, { method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { name: 'room_messages', arguments: args } }) });
}

test('room MCP authenticates, reports uncertain sends and does not replay them', async t => {
  let calls = 0;
  const server = await startRoomMessageMcp(roomMessageDelivery(async () => { calls++; throw new Error('private transport details'); }), new AbortController().signal);
  t.after(() => server.close());
  assert.equal((await post({ ...server, headers: { Authorization: 'wrong' } }, 1)).status, 401);
  assert.equal((await (await post(server, 2, {}, 'tools/list')).json()).result.tools[0].name, 'room_messages');
  for (const id of [3, 4]) {
    const result = (await (await post(server, id)).json()).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /uncertain/);
    assert.ok(!result.content[0].text.includes('private transport details'));
  }
  assert.equal(calls, 1);
  assert.ok((await (await post(server, 4)).json()).error);
  await server.close();
  await assert.rejects(post(server, 5));
});

test('room MCP advertises mention and passes it through validated', async t => {
  const requests: unknown[] = [];
  const server = await startRoomMessageMcp(roomMessageDelivery(async request => { requests.push(request); return '{"status":"sent"}'; }), new AbortController().signal);
  t.after(() => server.close());
  const tools = (await (await post(server, 1, {}, 'tools/list')).json()).result.tools;
  assert.equal(tools[0].inputSchema.properties.mention.type, 'boolean');
  assert.ok(tools[0].inputSchema.properties.action.enum.includes('receive_attachment'));
  assert.ok(tools[0].inputSchema.properties.action.enum.includes('send_files'));
  assert.equal((await (await post(server, 2, { ...request, mention: true })).json()).result.isError, undefined);
  // A mentioning text must fit whole into the notice that quotes it.
  const long = (await (await post(server, 3, { ...request, id: 'long', text: 'x'.repeat(7000), mention: true })).json()).result;
  assert.equal(long.isError, true);
  const mentions = ['@first:test', '@second:test'];
  assert.equal(tools[0].inputSchema.properties.mentions.type, 'array');
  const group = { ...request, id: 'group', mentions };
  assert.equal((await (await post(server, 4, group)).json()).result.isError, undefined);
  for (const [i, invalid] of [
    { ...group, mention: true }, { ...group, mentions: [] },
    { ...group, mentions: ['@invalid'] }, { ...group, text: 'x'.repeat(7000) },
  ].entries()) assert.equal((await (await post(server, 10 + i, invalid)).json()).result.isError, true);
  assert.deepEqual(requests, [{ ...request, mention: true }, group]);
});

test('room MCP accepts only a dispatch and one explicit recipient for a handoff', async t => {
  const requests: unknown[] = [];
  const server = await startRoomMessageMcp(roomMessageDelivery(async input => { requests.push(input); return '{}'; }), new AbortController().signal);
  t.after(() => server.close());
  const tools = (await (await post(server, 1, {}, 'tools/list')).json()).result.tools;
  const schema = tools[0].inputSchema.properties.handoff;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['dispatch']);
  assert.deepEqual(Object.keys(schema.properties), ['dispatch']);
  assert.equal(schema.properties.dispatch.pattern, '^[a-zA-Z0-9_-]{1,80}$');
  const mentions = ['@recipient:test'], handoff = { dispatch: 'demo-dispatch' };
  const input = { ...request, mentions, handoff };
  for (const [i, invalid] of [
    { ...request, handoff }, { ...request, mention: true, handoff },
    { ...input, mentions: [...mentions, '@other:test'] },
    { ...input, handoff: {} }, { ...input, handoff: { dispatch: 'two words' } },
    { ...input, handoff: { dispatch: 'a'.repeat(81) } }, { ...input, handoff: { ...handoff, from: '@other:test' } },
  ].entries()) assert.equal((await (await post(server, i + 2, invalid)).json()).result.isError, true);
  assert.equal((await (await post(server, 10, input)).json()).result.isError, undefined);
  assert.deepEqual(requests, [input]);
});

test('room MCP reconciles a lost handoff response after restart and delivers one notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sender = '@sender:test', recipient = '@recipient:test', owner = '@alice:test';
  const home = '!home:test', room = '!shared:test', source = { sender: owner };
  const key = sessionKey(home, source), state = new State(join(dir, 'sessions.json'));
  state.update(key, { codex: 'test-thread' });
  const linksFile = join(dir, 'links.json');
  writeFileSync(linksFile, JSON.stringify({ version: 1, agents: [{ bot: sender, owner, home, session: 'test-thread' }],
    rooms: [{ room, owner, bots: [sender, recipient] }] }));
  const links = new ConversationLinks(linksFile, join(dir, 'history.json'),
    [{ userId: sender, kind: 'codex', name: 'Sender', accessToken: 'test' }], state, owner);
  const policy = { participants: [sender, recipient], room, state: join(dir, 'dispatch.json') };
  const dispatch = 'demo-dispatch', ledger = join(dir, 'ledger.json');
  writeFileSync(policy.state, JSON.stringify({ active: { dispatch, from: sender } }));
  writeFileSync(ledger, '{}', { flag: 'wx' });
  const target = { room: '!recipient-home:test', sender: owner, key: 'recipient', session: 'recipient-thread' };
  const load = () => {
    const registry = new LinkedHandoffs(policy, ledger);
    registry.validateParticipants(id => id === recipient ? target : { room: home, sender: owner, key, session: 'test-thread' });
    return registry;
  };
  let handoffs = load();
  const transactions: string[] = [];
  const accepted = new Map<string, MatrixEvent>();
  const signal = new AbortController().signal;
  let sourceAllowed = true;
  const start = (beforeReserve?: () => void, beforeAuthorization?: () => void) => startRoomMessageMcp(roomMessageDelivery(linkedRoomMessages(links, sender,
    { room: home, event: source, key }, { handoffs, allowed: async target => target !== home || sourceAllowed, stopping: () => false,
      send: async () => '$ordinary',
      sendHandoff: async (target, content, txn, authorize, stillPending) => {
        beforeAuthorization?.();
        await authorize();
        if (!stillPending()) return;
        transactions.push(txn);
        if (!accepted.has(txn)) {
          accepted.set(txn, { type: 'm.room.message', room_id: target, sender, event_id: '$handoff', content });
          throw new Error('Matrix accepted the event before the connection closed.');
        }
        return accepted.get(txn)!.event_id!;
      },
    }), () => {
      const store = new DeliveryReceipts(join(dir, 'deliveries.json')).scoped({ room: home, sender: owner, key, session: 'test-thread' }, 'rooms');
      return { ...store, run: (...args) => { beforeReserve?.(); return store.run(...args); } };
    }), signal);
  const input = { ...request, room, mentions: [recipient], handoff: { dispatch } };
  const emptyLedger = readFileSync(ledger);
  for (const stage of ['reservation', 'authorization', 'source']) {
    let entered = false, reachedTransport = false;
    const broken = await start(stage === 'reservation' ? () => { entered = true; rmSync(ledger); } : undefined,
      () => {
        reachedTransport = true;
        if (stage === 'authorization') { entered = true; writeFileSync(ledger, emptyLedger); }
        if (stage === 'source') { entered = true; sourceAllowed = false; }
      });
    try {
      const failed = (await (await post(broken, 1, { ...input, id: 'missing-' + stage })).json()).result;
      assert.ok(failed.isError || JSON.parse(failed.content[0].text).status === 'uncertain');
      assert.equal(entered, true);
      assert.equal(reachedTransport, stage !== 'reservation');
      assert.equal(accepted.size, 0);
      if (stage === 'reservation') assert.throws(() => readFileSync(ledger), { code: 'ENOENT' });
    } finally { await broken.close(); sourceAllowed = true; writeFileSync(ledger, emptyLedger); }
  }
  const first = await start(); t.after(() => first.close());
  const invalid = (await (await post(first, 7, { ...input, id: 'control', text: 'First\r\nNext' })).json()).result;
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /control character|carriage return/i);
  const command = { ...input, id: 'command', text: '!exec @worker:test ' };
  assert.equal((await (await post(first, 8, command)).json()).result.isError, true);
  assert.deepEqual(readFileSync(ledger), emptyLedger);
  const uncertain = JSON.parse((await (await post(first, 1, input)).json()).result.content[0].text);
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(accepted.size, 1);
  await first.close();
  handoffs = load();
  const second = await start(); t.after(() => second.close());
  const statusRequest = { action: 'status', id: input.id };
  const pending = (await (await post(second, 1, statusRequest)).json()).result;
  assert.equal(JSON.parse(pending.content[0].text).status, 'uncertain');
  const receipt = JSON.parse((await (await post(second, 2, input)).json()).result.content[0].text);
  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.event_id, '$handoff');
  assert.match(receipt.transaction_id, /^handoff-[a-f0-9]+$/);
  assert.deepEqual(receipt.handoff, { dispatch, id: receipt.transaction_id });
  const repeat = (await (await post(second, 3, input)).json()).result;
  assert.deepEqual(JSON.parse(repeat.content[0].text), receipt);
  const status = (await (await post(second, 4, statusRequest)).json()).result;
  assert.deepEqual(JSON.parse(status.content[0].text).result, receipt);
  const collision = { ...input, handoff: undefined };
  assert.equal((await (await post(second, 5, collision)).json()).result.isError, true);
  const changed = { ...input, id: 'another', text: 'Different message.' };
  assert.equal((await (await post(second, 6, changed)).json()).result.isError, true);
  assert.deepEqual(transactions, [receipt.transaction_id, receipt.transaction_id]);
  assert.equal(accepted.size, 1);
  const event = accepted.get(receipt.transaction_id)!;
  const notices: string[] = [];
  for (let i = 0; i < 2; i++) {
    const registry = load();
    registry.receive(room, recipient, event, target);
    registry.deliverPending(recipient, target, (_id, notice) => notices.push(notice));
  }
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes(JSON.stringify(receipt.handoff)));
  links.credit(sender);
  const credit = links.peerCredit(sender);
  const ordinary = (await (await post(second, 7, { ...collision, id: 'ordinary' })).json()).result;
  const sent = JSON.parse(ordinary.content[0].text);
  assert.equal(sent.event_id, '$ordinary');
  assert.equal(sent.handoff, undefined);
  assert.equal(links.peerCredit(sender), credit - 1);
});

test('room MCP exposes private continuation without caller-supplied routing or approvals', async t => {
  const requests: unknown[] = [];
  const server = await startRoomMessageMcp(roomMessageDelivery(async request => {
    requests.push(request); return '{"status":"queued","continuation_id":"continuation:test"}';
  }), new AbortController().signal);
  t.after(() => server.close());
  const tools = (await (await post(server, 1, {}, 'tools/list')).json()).result.tools;
  assert.ok(tools[0].inputSchema.properties.action.enum.includes('continue_private'));
  const continuation = { action: 'continue_private', id: 'next', text: 'Inspect the result and request approval privately.' };
  for (const [i, extra] of [{ room: '!other:test' }, { session: 'other' }, { approved: true }, { mentions: ['@peer:test'] }].entries()) {
    assert.equal((await (await post(server, i + 2, { ...continuation, ...extra })).json()).result.isError, true);
  }
  for (const id of [10, 11]) {
    const result = (await (await post(server, id, continuation)).json()).result;
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).status, 'queued');
  }
  assert.deepEqual(requests, [continuation]);
});

test('room MCP passes attachment retrieval and outbox file sends through validation', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'room-files-mcp-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const requests: unknown[] = [];
  const action = roomMessageDelivery(async request => { requests.push(request); return '{}'; });
  const server = await startRoomMessageMcp((input, signal) => action(input, signal, root), new AbortController().signal);
  t.after(() => server.close());
  const receive = { action: 'receive_attachment', room: '!shared:test', event_id: '$image' };
  const files = { action: 'send_files', room: '!shared:test', id: 'files', files: [{ path: 'sample.txt' }] };
  assert.equal((await (await post(server, 1, receive)).json()).result.isError, undefined);
  for (const id of [2, 3]) assert.equal((await (await post(server, id, files)).json()).result.isError, undefined);
  assert.equal((await (await post(server, 4, { ...files, id: 'bad', files: [{ path: '../secret' }] })).json()).result.isError, true);
  assert.deepEqual(requests, [receive, { ...files, outbox: root }]);
});

for (const kind of ['codex', 'claude'] as const) test(`${kind} sends room messages before replying and closes the tool on resumed turns`, { timeout: 25_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'room-mcp-'))), cli = join(root, 'cli.cjs');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(cli, `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2),send=v=>console.log(JSON.stringify(v));
if(args.includes('--help')) {console.log(${JSON.stringify(claudeHelp)});process.exit();}
if(args[0]==='auth') {send({loggedIn:true,authMethod:'claude.ai'});process.exit();}
let connection,instructions;
async function work(){
 fs.appendFileSync(__filename+'.connections',JSON.stringify(connection)+'\\n');
 if(!instructions.includes('room_messages')) throw Error('Missing instructions');
 async function call(id,arguments){
  const r=await fetch(connection.url,{method:'POST',headers:{...connection.headers,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'room_messages',arguments}})});
  const value=(await r.json()).result;
  if(value.isError) throw Error(value.content[0].text);
  return JSON.parse(value.content[0].text);
 }
 const list = {action:'list'};
 if (args.includes('--print')) send({type:'assistant', session_id:'child-session', parent_tool_use_id:'agent-call',
   message:{content:[{type:'text',text:'Internal room lookup'}, {type:'tool_use',id:'list-rooms',name:'mcp__riftjack_rooms__room_messages',input:list}]}});
 const listed=(await call(1,list)).rooms;
 if (args.includes('--print')) send({type:'user', session_id:'child-session', parent_tool_use_id:'agent-call',
   message:{role:'user',content:[{type:'tool_result',tool_use_id:'list-rooms',content:JSON.stringify(listed)}]}});
 if(listed[0].room!=='!shared:test'||listed[0].type!=='shared'||listed[1].type!=='private') throw Error('Missing room');
 for(const id of [2,3]) if((await call(id,${JSON.stringify(request)})).event_id!=='$sent') throw Error('Missing receipt');
 const received=await call(4,{action:'receive_attachment',room:'!shared:test',event_id:'$file'});
 if(fs.readFileSync(received.file.path,'utf8')!=='Shared file') throw Error('Missing received file');
 const outbox=JSON.parse(instructions.match(/outbox: ("[^"\\n]+")/)[1]);
 fs.copyFileSync(received.file.path,outbox+'/sample.txt');
 for(const id of [5,6]) if((await call(id,{action:'send_files',room:'!shared:test',id:'file',files:[{path:'sample.txt'}]})).files[0].status!=='sent') throw Error('Missing file receipt');
 fs.writeFileSync(__filename+'.completed','yes');
 return 'Delivered.';
}
require('node:readline').createInterface({input:process.stdin}).on('line',async line=>{
 try {
 const message=JSON.parse(line);
 if(args.includes('--print')){
  connection=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.riftjack_rooms;
  if(!args[args.indexOf('--allowedTools')+1].split(',').includes('mcp__riftjack_rooms__room_messages')) throw Error('Tool policy');
  instructions=args[args.indexOf('--append-system-prompt')+1];
  send({type:'system',subtype:'init',session_id:'same-session'});
  send({type:'result',subtype:'success',result:await work(),session_id:'same-session'});return;
 }
 const {id,method,params:p}=message,reply=result=>send({id,result});
 if(method==='initialize') reply({});
 if(method==='account/read') reply({account:{type:'chatgpt'}});
 if(method==='thread/start'||method==='thread/resume'){
  const c=p.config['mcp_servers.riftjack_rooms'];
  if(!c.required||c.enabled_tools.join()!=='room_messages'||c.tools.room_messages.approval_mode!=='approve') throw Error('Tool policy');
  connection={url:c.url,headers:c.http_headers};
  if(p.developerInstructions!==undefined){instructions=p.developerInstructions;fs.writeFileSync(__filename+'.instructions',instructions);}
  else instructions=fs.readFileSync(__filename+'.instructions','utf8');
  reply({thread:{id:'same-session'}});
 }
 if(method==='thread/inject_items') reply({});
 if(method==='turn/start'){
  reply({turn:{id:'turn',status:'inProgress'}});
  send({method:'turn/started',params:{threadId:'same-session',turn:{id:'turn',status:'inProgress'}}});
  const text=await work();
  send({method:'turn/completed',params:{threadId:'same-session',turn:{id:'turn',status:'completed',items:[{id:'final',type:'agentMessage',phase:'final_answer',text}]}}});
 }
 }catch(e){console.error(e);process.exit(2);}
});
`, { mode: 0o700 });
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@alice:test', RIFTJACK_WORKSPACE: root, CODEX_PATH: cli, CLAUDE_PATH: cli });
  const state = new State(join(root, 'state.json')), backend = createBackend(config, state);
  const incoming = join(root, 'shared.txt'); writeFileSync(incoming, 'Shared file');
  const order: string[] = [];
  const bridge = new Bridge({ botId: '@bot:test', kind, since: 0, timeoutMs: 15_000, state,
    isAuthorized: () => true, isPrivateRoom: async () => true, run: backend,
    report: () => {}, reply: async (room, _event, text) => { assert.equal(room, '!home:test'); order.push(text); },
    roomMessages: async (request, context) => {
      assert.equal(context.room, '!home:test');
      if (request.action === 'list') return JSON.stringify({ rooms: [{ room: '!shared:test', type: 'shared' }, { room: '!home:test', type: 'private' }] });
      if (request.action === 'receive_attachment') {
        assert.equal(request.event_id, '$file');
        return JSON.stringify({ status: 'received', file: { path: incoming, name: 'shared.txt', image: false } });
      }
      if (request.action === 'send_files') {
        assert.equal(readFileSync(join(request.outbox, request.files[0].path), 'utf8'), 'Shared file');
        assert.ok(request.outbox.startsWith(join(root, '.matrix-media', 'outgoing')));
        order.push('File sent');
        return JSON.stringify({ room: request.room, files: [{ path: request.files[0].path, status: 'sent' }] });
      }
      if (request.action !== 'send') throw new Error('Unexpected room action');
      assert.equal(request.room, '!shared:test');
      assert.throws(() => readFileSync(cli + '.completed'));
      order.push(request.text);
      return JSON.stringify({ status: 'sent', event_id: '$sent' });
    },
  });
  t.after(() => bridge.stop());
  for (let n = 0; n < 2; n++) {
    rmSync(cli + '.completed', { force: true }); order.length = 0;
    await bridge.handle('!home:test', { type: 'm.room.message', event_id: '$' + n, sender: '@alice:test', origin_server_ts: Date.now(),
      content: { msgtype: 'm.text', body: 'Share the result.' } });
    assert.deepEqual(order, ['Ready.', 'File sent', 'Delivered.']);
  }
  const connections = readFileSync(cli + '.connections', 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(connections.length, 2);
  assert.notEqual(connections[0].headers.Authorization, connections[1].headers.Authorization);
  for (const connection of connections) await assert.rejects(post(connection, 10));
});

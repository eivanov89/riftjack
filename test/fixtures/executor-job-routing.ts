import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { Bridge } from '../../src/bridge.js';
import { ExecutorJobs } from '../../src/executor-jobs.js';
import type { ExecutorOperation } from '../../src/executor-protocol.js';
import { WorkerServer } from '../../src/worker-server.js';

const bot = '@builder:example.com', owner = '@alice:example.com', host = '@executor:example.com';
const dm = '!dm:example.com', otherDm = '!other:example.com', execution = '!build:example.com';
const origin = { room: dm, sender: owner, event: '$input', session: 'native', key: 'conversation', thread: '$thread' };
const run = { action: 'run', request_id: 'compile', argv: ['/bin/echo', 'hello'] };
const dispatch = process.env.RIFTJACK_FIXTURE_PENDING_DISPATCH;
const legacyFault = process.env.RIFTJACK_FIXTURE_LEGACY_FAULT;
let originalLookups = 0;
const stalePhase = process.env.RIFTJACK_FIXTURE_STALE_PHASE;
const replacementPolicy = process.env.RIFTJACK_FIXTURE_REPLACEMENT_POLICY;
const pendingNotice = process.env.RIFTJACK_FIXTURE_PENDING_NOTICE;
const legacyRouting = !dispatch && !stalePhase && !replacementPolicy && !pendingNotice;
const timeout = setTimeout;
if (!process.argv[2] && !process.env.RIFTJACK_FIXTURE_OFFLINE) {
  mock.timers.enable({apis:['setInterval', 'setTimeout']});
  syncBuiltinESMExports();
}
async function advance(ms = 1000) {
  mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
}

type TimelineEvent = {type:string; sender:string; event_id:string; origin_server_ts:number; content:Record<string, unknown>};
const ownerCommand = (event: string, body: string): TimelineEvent => ({
  type:'m.room.message', sender:owner, event_id:event, origin_server_ts:Date.now(), content:{msgtype:'m.text', body},
});
const taskStart = (event: string, revision: string) => ownerCommand(event, '!task start check feature/test ' + revision.repeat(40));

const wire = (event: TimelineEvent) => ({...event, type:'m.room.encrypted', content:{fixture:event}});
let delayed: TimelineEvent | undefined = process.env.RIFTJACK_FIXTURE_DELAYED_EVENT &&
  JSON.parse(process.env.RIFTJACK_FIXTURE_DELAYED_EVENT);
let roomKey = false, recoveredControl = false;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return {promise, resolve};
}
type Batch = {next_batch:string; rooms?:Record<string, unknown>; to_device?:{events:object[]}};
let poll = deferred<{since:string; respond:(batch:Batch) => void}>();
// Receiving the next HTTP poll demonstrates that the SDK processed the previous
// batch and that the application committed its checkpoint.
async function sync(room?: string, event?: TimelineEvent, encrypted = true, token?: string) {
  const request = await poll.promise;
  poll = deferred();
  const next = token ?? (event ? event.event_id.slice(1) : request.since || 'fixture-checkpoint');
  const wireEvent = encrypted && event ? wire(event) : event;
  request.respond({next_batch:next, ...(room && {rooms:{join:{[room]:{timeline:{events:[wireEvent]}}}}})});
  assert.equal((await poll.promise).since, next);
}

let peer = owner;
let membership = process.env.RIFTJACK_FIXTURE_MEMBERSHIP ?? '$state3';
let inOwnerRoom = true;
const replies: string[] = [];
const attempts: ExecutorOperation[] = [], submitted: string[] = [];
const roomState = (room: string) => [
  { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
  { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
  ...[bot, room === execution ? peer : owner].map(id => ({ type: 'm.room.member', state_key: id, content: { membership: 'join' } })),
].map((state, index) => ({ ...state, event_id: state.type === 'm.room.member' && state.state_key === bot && room === dm ? membership : '$state' + index, origin_server_ts: Date.now(), room_id: room, sender: bot, unsigned: {} }));
// Suspend exactly one room read. Other operations continue through the usual
// fixture transport while the sync inbox or a stage is awaiting this read.
let nextStateRead: {room:string; wait:(client:MatrixClient) => Promise<void>} | undefined;
function holdState(room: string, retry = false) {
  const entered = deferred<void>(), release = deferred<void>();
  nextStateRead = {room, wait:async client => {
    entered.resolve();
    await release.promise;
    if (retry) await client.doRequest('GET', '/_matrix/client/v3/rooms/' + encodeURIComponent(room) + '/state');
  }};
  return {entered:entered.promise, release:() => release.resolve()};
}
MatrixClient.prototype.getRoomState = async function(room) {
  if (nextStateRead?.room === room) {
    const read = nextStateRead;
    nextStateRead = undefined;
    await read.wait(this);
  }
  if (legacyFault === 'current state' && room === dm && originalLookups === 1) {
    throw Object.assign(new Error('Fixture room state service unavailable.'), {statusCode:503});
  }
  return roomState(room);
};
// Stub the SDK's transport, below the connector's request authorization and retry logic.
MatrixClient.prototype.doRequest = async function (method, endpoint, params, body): ReturnType<MatrixClient['doRequest']> {
  if (method === 'GET') {
    if (endpoint.endsWith('/state')) throw Object.assign(new Error('Fixture room state unavailable'), {statusCode:Number(process.env.RIFTJACK_FIXTURE_DENIED ?? 502)});
    if (endpoint.endsWith('/account/whoami')) {
      if (process.env.RIFTJACK_FIXTURE_OFFLINE) {
        const expected = process.env.RIFTJACK_FIXTURE_EXPECT_TOKEN;
        process.exit(!expected || this.accessToken === expected ? 76 : 77);
      }
      Object.defineProperty(this, 'crypto', {configurable:true, value:{
        isReady:false, prepare:async () => {}, onRoomEvent:async () => {},
        updateSyncData:async (events: {type:string}[]) => {
          if (events.some(e => e.type === 'm.room_key')) roomKey = true;
        },
        isRoomEncrypted:async () => true,
        decryptRoomEvent:async (event: {raw:{content:{fixture:TimelineEvent}}}) => {
          const clear = event.raw.content.fixture;
          if (clear.event_id === '$delayed-control') {
            if (!roomKey) throw new Error('Fixture room key unavailable.');
            recoveredControl = true;
          }
          if (clear.event_id === '$prepare' && legacyFault === 'ciphertext')
            throw new Error('Fixture decryption failed: room key unavailable.');
          return {raw:clear};
        },
        encryptRoomEvent:async (_room: string, _type: string, content: object) => content,
      }});
      return {user_id:bot, device_id:'device'};
    }
    if (endpoint.endsWith('/sync')) {
      const response = deferred<Batch>();
      poll.resolve({since:String(params?.since ?? ''), respond:response.resolve});
      return response.promise;
    }
    if (delayed && endpoint.endsWith('/rooms/' + encodeURIComponent(dm) + '/event/' + encodeURIComponent(delayed.event_id)))
      return wire(delayed);
    if (endpoint.endsWith('/account_data/m.direct')) return {};
    if (endpoint.includes('/context/')) {
      assert.equal(Number(params?.limit), 0);
      const [, room, event] = /\/rooms\/([^/]+)\/context\/([^/]+)$/.exec(endpoint)!;
      const event_id = decodeURIComponent(event);
      if (event_id === '$prepare' && legacyFault) {
        originalLookups++;
        if (legacyFault === 'context' && originalLookups === 1)
          throw Object.assign(new Error('Fixture event context service unavailable.'), {statusCode:503});
      }
      const state = roomState(decodeURIComponent(room));
      if (event_id === '$before-membership-change' || (event_id === '$prepare' && process.env.RIFTJACK_FIXTURE_OLD_START)) state.find(e => e.state_key === bot)!.event_id = '$older-join';
      if (event_id === '$wrong-room') state.find(e => e.state_key === bot)!.room_id = otherDm;
      return {event:{event_id, room_id:decodeURIComponent(room), sender:owner, type:'m.room.encrypted',
        content:{fixture:taskStart(event_id, 'a')}}, events_before:[], events_after:event_id === '$later-state' ? [ownerCommand('$next', 'hello')] : [], state};
    }
    if (endpoint.endsWith('/joined_rooms')) return {joined_rooms:inOwnerRoom ? [dm, otherDm, execution] : [otherDm, execution]};
  }
  assert.equal(method, 'PUT', endpoint);
  assert.match(endpoint, /\/send\/m\.room\.encrypted\//);
  if (dispatch === 'linked' && body.owner === owner && body.request) return {event_id:'$discovery'};
  const op = body['riftjack.executor_request'];
  assert.ok(op);
  attempts.push(op);
  if ((stalePhase === 'retry' || dispatch === 'retry' || dispatch === 'membership-retry' || dispatch === 'batch-send-retry') && attempts.length === 1)
    throw Object.assign(new Error('Fixture rate limit'), {statusCode:429, retryAfterMs:250});
  if (dispatch === 'send' || dispatch === 'fresh') {
    const command = JSON.parse(body.body.slice(('!exec ' + host + ' ').length));
    assert.deepEqual(command.argv, ['/bin/echo', (dispatch === 'fresh' ? 'b' : 'a').repeat(40)]);
  }
  submitted.push(op.jobId);
  return {event_id:'$submission'};
};
MatrixClient.prototype.sendMessage = async (room, content) => {
  assert.ok(room === dm || (dispatch === 'room-leave' && room === otherDm));
  replies.push(String(content.body));
  return '$ack';
};

async function command(event: TimelineEvent, expected: RegExp, room = dm) {
  const before = replies.length;
  await sync(room, event);
  const reply = replies.slice(before).join('\n');
  assert.match(reply, expected, 'Owner response to ' + event.event_id + ': ' + reply);
  return reply;
}

let bridge: Bridge, route: NonNullable<Parameters<Bridge['recoverMessages']>[0]>;
const captured: string[] = [];
if (legacyRouting) {
  // The original restart-reservation case exercises two concurrent inputs while
  // its acknowledgement is held. Task startup and withdrawal cases run the normal bridge.
  Bridge.prototype.recoverMessages = async function (filter) { bridge = this; route = filter!; };
  const capture = Bridge.prototype.capture;
  Bridge.prototype.capture = function (room, event) { captured.push(room); capture.call(this, room, event); };
}

function rejectReplacement(env: NodeJS.ProcessEnv, reason: RegExp) {
  const rejected = spawnSync(process.execPath, [...process.execArgv, process.argv[1], '--prepare-start'], {
    env:{...process.env, ...env}, encoding:'utf8', timeout:10000,
  });
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 78, rejected.stderr);
  assert.match(rejected.stderr, reason);
}

function withdrawRunningGrants(data: string) {
  const file = join(data, 'task-grant-generation'), before = readFileSync(file, 'utf8');
  rejectReplacement({MATRIX_OWNER_ID:'invalid'}, /MATRIX_OWNER_ID/);
  assert.notEqual(readFileSync(file, 'utf8'), before);
}

async function heldControlBatch(mode: string) {
  peer = host;
  await sync(undefined, undefined, true, 'prior-checkpoint');
  const closing = mode === 'batch-read-retry' || mode === 'batch-receipt';
  const rooms: Record<string, unknown> = {};
  let earlierRead: ReturnType<typeof holdState> | undefined;
  let admissions = 0;
  if (mode === 'batch-admission' || mode === 'batch-receipt') {
    await command(taskStart('$before-batch', 'a'), /Started task/);
    const taskRun = ExecutorJobs.prototype.taskRun;
    ExecutorJobs.prototype.taskRun = function(request) { admissions++; return taskRun.call(this, request); };
    if (mode === 'batch-admission') {
      const roomAllowed = ExecutorJobs.prototype.taskRoomAllowed;
      const entered = deferred<void>(), release = deferred<void>();
      earlierRead = {entered:entered.promise, release:() => release.resolve()};
      ExecutorJobs.prototype.taskRoomAllowed = async function(id, target) {
        const allowed = await roomAllowed.call(this, id, target);
        entered.resolve();
        await release.promise;
        return allowed;
      };
    }
    await advance();
    if (earlierRead) await earlierRead.entered;
    else {
      await advance();
      assert.equal(submitted.length, 1);
      const receipt = ownerCommand('$build-result', 'finished');
      receipt.sender = host;
      receipt.content['riftjack.executor_observation'] = {...attempts[0], request:'$submission', sequence:1, state:'succeeded'};
      receipt.content['m.relates_to'] = {rel_type:'m.thread', event_id:'$submission'};
      rooms[execution] = {timeline:{events:[wire(receipt)]}};
    }
  } else if (mode === 'batch-send-retry') {
    await advance();
    assert.equal(attempts.length, 1);
    assert.deepEqual(submitted, []);
  }
  rooms[dm] = {timeline:{events:[wire(ownerCommand('$control', closing ? '!task close' : '!task profiles'))]}};
  const request = await poll.promise;
  const batch = {next_batch:mode === 'batch-release' ? request.since : 'after-control', rooms:{join:rooms}};
  const held = holdState(dm, mode === 'batch-read-retry');
  poll = deferred();
  request.respond(batch);
  await held.entered;
  earlierRead?.release();
  await advance();
  await advance();
  const ordinary = process.env.RIFTJACK_FIXTURE_ORDINARY_JOB;
  if (mode === 'batch-receipt') {
    assert.equal(admissions, 1, 'The same-batch receipt must wait before admitting a successor');
    assert.equal(submitted.length, 1);
  } else {
    assert.deepEqual(submitted, ordinary ? [ordinary] : [], 'Only ordinary work may submit while the inbox is held');
    assert.equal(admissions, 0, 'Recheck the gate after an in-flight stage room read');
  }
  if (mode === 'batch-send-retry') assert.equal(attempts.length, 1);
  held.release();
  if (mode === 'batch-read-retry') {
    await new Promise(resolve => setImmediate(resolve));
    await advance(16_000);
    const replay = await poll.promise;
    assert.equal(replay.since, request.since);
    assert.deepEqual(submitted, [ordinary], 'The gate stays closed during backoff and the replay poll');
    poll = deferred();
    replay.respond(batch);
  }
  assert.equal((await poll.promise).since, batch.next_batch);
  await advance();
  await advance();
  assert.equal(submitted.length, (ordinary ? 1 : 0) + (mode === 'batch-receipt' || !closing ? 1 : 0));
}

async function scenario() {
  const data = process.env.DATA_DIR!;
  if (dispatch?.startsWith('delayed-')) {
    peer = host;
    const close = dispatch === 'delayed-close';
    const disabled = dispatch === 'delayed-reset' || dispatch === 'delayed-cancel';
    if (!delayed) {
      const verb = dispatch.slice('delayed-'.length);
      delayed = ownerCommand('$delayed-control', (disabled ? '!' : '!task ') + verb);
      await sync(dm, delayed);
      assert.equal(attempts.length, 0);
      if (process.env.RIFTJACK_FIXTURE_RESTART_BEFORE_KEY) {
        // Preserve the exact server event across the fixture process restart.
        console.error(JSON.stringify(delayed));
        process.exit(0);
      }
    }
    const request = await poll.promise;
    assert.equal(request.since, 'delayed-control');
    poll = deferred();
    request.respond({next_batch:'key-delivered', to_device:{events:[{type:'m.room_key'}]}});
    assert.equal((await poll.promise).since, 'key-delivered');
    assert.ok(recoveredControl, 'The saved event must be fetched and decrypted after key delivery');
    if (disabled) {
      await sync(dm, delayed, true, 'duplicate');
      await advance();
      assert.equal(attempts.length, 0);
      process.exit(0);
    }
    await advance();
    await advance();
    assert.equal(attempts.length, close ? 0 : 1, 'Unexpected executor attempts after recovering the owner command');
    if (close) {
      await command(taskStart('$new-grant', 'b'), /Started task/);
      await sync(dm, delayed, true, 'duplicate');
      await advance();
      await advance();
      assert.equal(submitted.length, 1, 'Replaying a recovered close must preserve a fresh grant');
    }
    process.exit(0);
  }
  if (dispatch?.startsWith('batch-')) {
    await heldControlBatch(dispatch);
    process.exit(0);
  }
  if (dispatch === 'recover-membership') {
    peer = host;
    await sync();
    await advance();
    await advance();
    if (legacyFault) {
      await advance();
      await advance();
      console.error(JSON.stringify({originalLookups}));
    }
    assert.equal(submitted.length, process.env.RIFTJACK_FIXTURE_EXPECT_RESTORED === '1' ? 1 : 0);
    process.exit(0);
  }
  if (dispatch === 'membership-uncertain') {
    for (const id of ['$wrong-room', '$later-state']) await command(taskStart(id, 'a'), /membership/i);
    inOwnerRoom = false;
    await command(taskStart('$visible-old-state', 'a'), /membership/i);
    process.exit(0);
  }
  if (dispatch === 'membership-start') {
    await command(taskStart('$new-owner', 'a'), /Started task/);
    process.exit(0);
  }
  if (dispatch === 'membership-rejoin') {
    peer = host;
    await command(ownerCommand('$joined-again', '!task profiles'), /supervised_run/);
    await advance();
    await advance();
    assert.equal(submitted.length, 1, 'Only the ordinary queued job may submit');
    await command(taskStart('$before-membership-change', 'b'), /membership/i);
    await command(taskStart('$fresh-rejoin', 'b'), /Started task/);
    await advance();
    await advance();
    assert.equal(submitted.length, 2);
    process.exit(0);
  }
  if (dispatch === 'membership-retry') {
    peer = host;
    await sync();
    await advance();
    assert.equal(attempts.length, 1);
    membership = '$next-join';
    await advance(250);
    assert.equal(attempts.length, 1);
    assert.deepEqual(submitted, []);
    process.exit(0);
  }
  if (dispatch === 'room-leave') {
    const thread = taskStart('$owner-in-thread', 'a');
    thread.content['m.relates_to'] = {rel_type:'m.thread', event_id:'$thread'};
    await command(thread, /Started task/);
    await command(taskStart('$owner-elsewhere', 'a'), /Started task/, otherDm);
    const request = await poll.promise;
    poll = deferred();
    request.respond({next_batch:'departed', rooms:{leave:{[dm]:{timeline:{limited:true, events:[]}}}}});
    assert.equal((await poll.promise).since, 'departed');
    process.exit(0);
  }
  if (dispatch === 'room-rejoin') {
    peer = host;
    await command(ownerCommand('$after-rejoin', '!task profiles'), /supervised_run/);
    await advance();
    await advance();
    assert.equal(submitted.length, 1, 'Only the other room can submit after rejoining');
    await command(taskStart('$owner-after-rejoin', 'b'), /Started task/);
    await advance();
    await advance();
    assert.equal(submitted.length, 2);
    process.exit(0);
  }
  if (dispatch === 'initial-sync') {
    peer = host;
    await advance();
    await advance();
    const beforeSync = submitted.slice();
    if (process.env.RIFTJACK_FIXTURE_FIRST_SYNC_CLOSE)
      await command(ownerCommand('$after-close', '!task close'), /continuation revoked/i);
    else await sync();
    await advance();
    console.error(JSON.stringify({beforeSync, afterSync:submitted.slice(beforeSync.length)}));
    process.exit(0);
  }
  await sync();
  if (replacementPolicy) {
    const generationFile = join(data, 'task-grant-generation');
    const before = readFileSync(generationFile, 'utf8');
    rejectReplacement({TASK_CONTINUATION_FILE:replacementPolicy, MATRIX_HTTP_VERSION:'invalid'}, /MATRIX_HTTP_VERSION/);
    const withdrawn = process.env.RIFTJACK_FIXTURE_EXPECT_WITHDRAWAL === '1';
    assert.equal(readFileSync(generationFile, 'utf8') !== before, withdrawn);
    peer = host;
    await advance();
    assert.equal(attempts.length, withdrawn ? 0 : 1);
    process.exit(0);
  }
  if (stalePhase || dispatch || pendingNotice) {
    peer = host;
    if (stalePhase && stalePhase !== 'retry') withdrawRunningGrants(data);
    if (stalePhase === 'admission')
      await command(taskStart('$after-withdrawal', 'b'), /expected an enabled task profile/i);
    if (dispatch === 'disabled' || dispatch === 'linked') {
      const help = await command(ownerCommand('$help-' + process.pid, '!help'), /!cancel/);
      assert.doesNotMatch(help, /!task profiles/);
      if (dispatch === 'linked') {
        await command(taskStart('$linked-start', 'b'), /unknown command/i);
        const control = process.env.RIFTJACK_FIXTURE_LINKED_CONTROL;
        if (control && process.env.RIFTJACK_FIXTURE_DENIED) {
          const before = replies.length;
          nextStateRead = {room:dm, wait:async client => {
            await client.doRequest('GET', '/_matrix/client/v3/rooms/' + encodeURIComponent(dm) + '/state');
          }};
          await sync(dm, ownerCommand('$denied-stop', control));
          assert.equal(nextStateRead, undefined);
          await sync(otherDm, ownerCommand('$after-denial', '!cancel'));
          assert.equal(replies.length, before);
          process.exit(0);
        }
        if (control) await command(ownerCommand('$linked-control', control), /\S/);
      } else await command(ownerCommand('$cancel-' + process.pid, '!cancel'), /no active task/i);
      await command(ownerCommand('$profiles-' + process.pid, '!task profiles'), /unknown command/i);
    }
    await advance();
    if (stalePhase === 'retry' || dispatch === 'retry') {
      assert.equal(attempts.length, 1, 'Expected a rate-limited request before withdrawal');
      if (stalePhase) withdrawRunningGrants(data);
      else await command(ownerCommand('$late-close', '!task close'), /continuation revoked/i);
      await advance(250);
      assert.equal(attempts.length, 1, 'The retry must recheck the grant');
      assert.deepEqual(submitted, []);
    } else {
      assert.equal(attempts.length, dispatch === 'send' ? 1 : 0);
    }
    if (dispatch === 'fresh') {
      await command(taskStart('$fresh-owner-start-' + process.pid, 'b'), /Started task/);
      await advance();
      await advance();
      assert.equal(submitted.length, 1);
    }
    process.exit(0);
  }

  const options = bridge['options'];
  const event = taskStart('$chat', 'a');
  for (const room of [execution, dm]) {
    assert.equal(await options.isPrivateRoom(room, owner), room === dm);
    assert.equal(await route(room, event), room === dm);
    if (room === dm) await command(event, /Started task/);
    else await sync(room, {...event, event_id:'$execution-chat'});
  }
  assert.ok(captured.length > 0 && captured.every(room => room === dm));
  await command(ownerCommand('$cancel-task', '!cancel'), /authorization revoked/i);

  peer = host;
  const jobs = options.executorJobs;
  assert.ok(jobs instanceof ExecutorJobs);
  jobs.call(run, origin);
  await advance();
  assert.equal(submitted.length, 1);
  const reply = {...event, event_id:'$result', sender:host, content:{msgtype:'m.text',
    'riftjack.executor_observation':{...attempts[0], request:'$submission', sequence:3, state:'succeeded'},
    'm.relates_to':{rel_type:'m.thread', event_id:'$submission'}}};
  await sync(execution, reply, false);
  assert.equal(JSON.parse(jobs.call(run, origin)).state, 'sent');

  // Exercise the real restart reservation before its acknowledgement triggers shutdown.
  await options.restart!(async () => {
    assert.throws(() => jobs.call({...run, request_id:'later'}, origin), /stopping/);
    await sync(execution, reply);
  }, {botId:bot, roomId:dm, sender:owner, eventId:'$restart'}, 'connector');
  await advance(1500);
  return 8788;
}

WorkerServer.prototype.start = async () => {
  timeout(() => { throw new Error('Offline routing scenario did not finish.'); }, 7000);
  try { return await scenario(); }
  catch (error) { console.error(error); process.exit(1); }
};
globalThis.fetch = async () => { throw new Error('Unexpected network request'); };

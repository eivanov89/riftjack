import assert from 'node:assert/strict';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { Bridge } from '../../src/bridge.js';
import { ExecutorJobs } from '../../src/executor-jobs.js';
import type { ExecutorOperation } from '../../src/executor-protocol.js';
import { RateLimitedMatrixClient } from '../../src/rate-limited-matrix-client.js';
import { WorkerServer } from '../../src/worker-server.js';

const bot = '@builder:example.com', owner = '@alice:example.com', host = '@executor:example.com';
const dm = '!dm:example.com', execution = '!build:example.com';
const origin = { room: dm, sender: owner, event: '$input', session: 'native', key: 'conversation', thread: '$thread' };
const run = { action: 'run', request_id: 'compile', argv: ['/bin/echo', 'hello'] };
let peer = owner;
let operation: ExecutorOperation;
let emit: NonNullable<Parameters<MatrixClient['startSync']>[0]>;
let bridge: Bridge, route: NonNullable<Parameters<Bridge['recoverMessages']>[0]>;
const captured: string[] = [], handled: string[] = [];

MatrixClient.prototype.getWhoAmI = async function () {
  Object.defineProperty(this, 'crypto', { value: { isReady: false, prepare: async () => {},
    encryptRoomEvent: async (_room: string, _type: string, content: object) => content } });
  return { user_id: bot, device_id: 'device' };
};
MatrixClient.prototype.getRoomState = async room => [
  { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
  { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
  ...[bot, room === execution ? peer : owner].map(id => ({ type: 'm.room.member', state_key: id, content: { membership: 'join' } })),
].map((state, index) => ({ ...state, event_id: '$state' + index, origin_server_ts: Date.now(), room_id: room, sender: bot, unsigned: {} }));
RateLimitedMatrixClient.prototype['requestOnce'] = async (method, endpoint, _params, body) => {
  assert.equal(method, 'PUT');
  assert.match(endpoint, /\/send\/m\.room\.encrypted\//);
  operation = body['riftjack.executor_request'];
  return { event_id: '$submission' };
};
MatrixClient.prototype.start = function () { return this['startSyncInternal'](); };
MatrixClient.prototype['startSync'] = async callback => { emit = callback!; };
Bridge.prototype.recoverMessages = async function (filter) { bridge = this; route = filter!; };
Bridge.prototype.capture = room => { captured.push(room); };
Bridge.prototype.handle = async room => { handled.push(room); };

WorkerServer.prototype.start = async () => {
  const options = bridge['options'];
  const event = { type: 'm.room.message', sender: owner, event_id: '$chat',
    origin_server_ts: Date.now(), content: { msgtype: 'm.text', body: 'Hello' } };
  for (const room of [execution, dm]) {
    assert.equal(await options.isPrivateRoom(room, owner), room === dm);
    assert.equal(await route(room, event), room === dm);
    await emit('room.message', room, event);
  }
  assert.deepEqual(captured, [dm]);
  assert.deepEqual(handled, [dm]);

  peer = host;
  const jobs = options.executorJobs;
  assert.ok(jobs instanceof ExecutorJobs);
  jobs.call(run, origin); await jobs.pump();
  const reply = { ...event, event_id: '$result', sender: host, content: { msgtype: 'm.text',
    'riftjack.executor_observation': { ...operation, request: '$submission', sequence: 3, state: 'succeeded' },
    'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' } } };
  await emit('room.message', execution, reply);
  assert.equal(JSON.parse(jobs.call(run, origin)).state, 'sent');

  // Exercise the real restart reservation before its acknowledgement triggers shutdown.
  await options.restart!(async () => {
    assert.throws(() => jobs.call({ ...run, request_id: 'later' }, origin), /stopping/);
    await emit('room.decrypted_event', execution, reply);
    await emit('room.message', execution, reply);
  }, { botId: bot, roomId: dm, sender: owner, eventId: '$restart' }, 'connector');
  return 8788;
};
globalThis.fetch = async () => { throw new Error('Unexpected network request'); };

import { appendFileSync, writeFileSync } from 'node:fs';
import { setTimeout as realTimeout } from 'node:timers';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { WorkerServer } from '../../src/worker-server.js';

const record = (event: string) => appendFileSync('lifecycle', event + '\n');
// Exercise the real retry path without waiting half a minute for each failure.
globalThis.setTimeout = new Proxy(realTimeout, {
  apply(target, self, args) {
    if (args[1] === 30_000) { record('backoff'); args[1] = 100; }
    return Reflect.apply(target, self, args);
  },
});
MatrixClient.prototype.getWhoAmI = async function () {
  Object.defineProperty(this, 'crypto', { value: { prepare: async () => {}, isReady: false } });
  return { user_id: '@' + this.accessToken + ':test', device_id: 'test-device' };
};
MatrixClient.prototype.getRoomState = async () => [
  { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
  { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
  ...['@grok:test', '@owner:test'].map(state_key => ({ type: 'm.room.member', state_key, content: { membership: 'join' } })),
].map((event, i) => ({ ...event, event_id: '$' + i, origin_server_ts: 1, room_id: '!grok:test', sender: '@owner:test', unsigned: {} }));
MatrixClient.prototype.createRoom = async () => { record('create-room'); return '!grok:test'; };
let attempts = 0;
MatrixClient.prototype.start = async function () {
  record('start:' + this.accessToken);
  if (this.accessToken === 'grok' && ++attempts <= 2) throw Object.assign(new Error('Offline'), { code: 'ENETUNREACH' });
};
const add = WorkerServer.prototype.add;
WorkerServer.prototype.add = function (bot, token, service) {
  add.call(this, bot, token, service);
  record('worker-online');
};
const listen = WorkerServer.prototype.start;
WorkerServer.prototype.start = async function () {
  const port = await listen.call(this, 0);
  writeFileSync('port', String(port));
  return port;
};

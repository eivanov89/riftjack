import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { setTimeout as realTimeout } from 'node:timers';
import { BackgroundTasks } from '../../src/background-tasks.js';
import { MessageMatrixClient } from '../../src/message-matrix-client.js';

const owner = '@alice:example.com', room = '!manager:example.com';
function message(client: MatrixClient, id: string, text: string) {
  client.emit('room.message', room, { type: 'm.room.message', sender: owner, event_id: id,
    origin_server_ts: Date.now(), content: { msgtype: 'm.text', body: text } });
}
MatrixClient.prototype.getWhoAmI = async function () {
  Object.defineProperty(this, 'crypto', { value: { prepare: async () => {}, isReady: false } });
  return { user_id: '@' + this.accessToken + ':example.com', device_id: 'test-device' };
};
MatrixClient.prototype.createRoom = async () => '!builder:example.com';
MatrixClient.prototype.getRoomState = async function (roomId) {
  return [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
    { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
    ...[owner, '@' + this.accessToken + ':example.com'].map(state_key => ({ type: 'm.room.member', state_key, content: { membership: 'join' } })),
  ].map((event, i) => ({ ...event, event_id: '$state' + i, origin_server_ts: 1, room_id: roomId, sender: owner, unsigned: {} }));
};
MatrixClient.prototype.start = async function () {
  if (this.accessToken === 'manager') {
    writeFileSync(join(process.env.DATA_DIR!, 'publication-defaults.json'), '{}');
    setImmediate(() => message(this, '$create', 'create a Codex bot called Builder in next'));
  } else if (this instanceof MessageMatrixClient) {
    // The first conversation has no native session. The second uses the saved thread.
    setImmediate(() => this.inbox!('!builder:example.com', { type: 'm.room.message', sender: owner, event_id: '$review',
      origin_server_ts: Date.now(), content: { msgtype: 'm.text', body: '!publish ' +
        (process.env.TEST_PUBLICATION_REQUEST ?? '{"repository":"missing","remote":"origin","branch":"review/fixture"}') } }));
  }
};
let receivedReply = false;
MatrixClient.prototype.sendMessage = async function (_room, content) {
  if (this.accessToken === 'manager' && content['riftjack.service'] === 'confirmation') setImmediate(() => message(this, '$approve', '!approve'));
  if (this.accessToken === 'builder' && content['riftjack.service'] === true && !receivedReply) {
    receivedReply = true;
    writeFileSync('builder-reply', String(content.body));
    if (this instanceof MessageMatrixClient) {
      setImmediate(() => this.inbox!('!builder:example.com', { type: 'm.room.message', sender: owner, event_id: '$publish',
        origin_server_ts: Date.now(), content: { msgtype: 'm.text', body: '!publish ' + (process.env.TEST_PUBLICATION_REQUEST ?? '{"repository":".","remote":"origin","branch":"release/demo"}'),
          'm.relates_to': { rel_type: 'm.thread', event_id: '$release' } } }));
    }
  }
  return '$sent';
};
MatrixClient.prototype.sendRawEvent = async () => '$reaction';
MatrixClient.prototype.stop = () => {};
const notify = BackgroundTasks.prototype.notify;
BackgroundTasks.prototype.notify = function (...args) {
  notify.apply(this, args);
  if (args[0].startsWith('publication:')) setImmediate(() => process.kill(process.pid, 'SIGTERM'));
};
globalThis.fetch = async (input, init) => {
  if (String(input).endsWith('/_synapse/admin/v1/register')) {
    if (init?.method === 'GET') return Response.json({ nonce: 'fixture' });
    if (init?.method === 'POST') return Response.json({ user_id: '@builder:example.com', access_token: 'builder', device_id: 'test-device' });
  }
  if (String(input).includes('/typing/')) return Response.json({});
  throw Error('Unexpected request in manager fixture.');
};

// Restore the missing workspace and optionally the store before the retry.
const recoveringPolicy = process.env.TEST_RECOVER_POLICY;
if (recoveringPolicy) {
  globalThis.setTimeout = new Proxy(realTimeout, {
    apply(target, receiver, args) {
      if (args[1] === 30_000) {
        globalThis.setTimeout = target;
        renameSync('offline', join(process.env.RIFTJACK_WORKSPACE!, 'next'));
        if (process.env.TEST_RESTORE_STORE) renameSync('store', process.env.TEST_RESTORE_STORE);
        else writeFileSync(recoveringPolicy, 'null');
        args[1] = 50;
      }
      return Reflect.apply(target, receiver, args);
    },
  });
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { RateLimitedMatrixClient } from '../src/rate-limited-matrix-client.js';
import { isPrivateRoom } from '../src/private-room.js';
import { isSharedRoomState } from '../src/conversation-links.js';

const room = '!room:test', bot = '@bot:test', owner = '@owner:test', peer = '@peer:test';
const member = (state_key: string, membership: string) => ({ type: 'm.room.member', state_key, content: { membership } });
const setting = (type: string, content: object) => ({ type, state_key: '', content });
const initial = [
  setting('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }),
  setting('m.room.join_rules', { join_rule: 'invite' }),
  setting('m.room.history_visibility', { history_visibility: 'joined' }),
  member(bot, 'join'), member(owner, 'join'),
];

class Client extends RateLimitedMatrixClient {
  query?: Parameters<MatrixClient['doRequest']>[2];
  response: unknown;
  reads: string[] = [];
  stateReply: unknown = [...initial, member(peer, 'invite')];
  constructor() { super('https://matrix.example.org', 'test'); }
  protected override async requestOnce(...[method, path, query]: Parameters<MatrixClient['doRequest']>) {
    if (path.endsWith('/sync')) {
      this.query = query;
      if (this.response instanceof Error) throw this.response;
      return this.response;
    }
    if (method === 'POST' && path.endsWith('/invite')) return {};
    assert.equal(method, 'GET');
    this.reads.push(path.split('/').at(-1)!);
    if (path.endsWith('/members')) return { chunk: [member(peer, 'join')] };
    assert.ok(path.endsWith('/state'));
    return this.stateReply;
  }
  sync(since: string, next: string, update: object) {
    this.response = { next_batch: next, rooms: { join: { [room]: update } } };
    return this.doSync(since);
  }
  allowed() { return isPrivateRoom(this, room, bot, owner, () => true); }
}

test('one connection snapshot serves repeated checks and encryption recipients until sync changes them', async () => {
  const client = new Client();
  await client.sync('saved', 'a', { state_after: { events: initial } });
  assert.equal(client.query?.full_state, true);
  assert.equal(client.query?.since, 'saved');
  for (let i = 0; i < 3; i++) {
    assert.equal(await client.allowed(), true);
    assert.deepEqual((await client.getRoomMembersByMembership(room, 'join')).map(m => m.membershipFor), [bot, owner]);
  }
  await client.sync('a', 'b', { state_after: { events: [member(peer, 'invite')] },
    timeline: { events: [member(peer, 'leave')] } });
  assert.equal(client.query?.full_state, false);
  assert.equal(await client.allowed(), false);
  await client.sync('b', 'c', { state_after: { events: [member(peer, 'join')] } });
  assert.equal(isSharedRoomState(await client.getRoomAccessState(room), [bot, owner, peer]), true);
  await client.sync('c', 'd', { state_after: { events: [member(peer, 'leave')] } });
  assert.equal(await client.allowed(), true);
  assert.deepEqual((await client.getRoomMembersByMembership(room, 'join')).map(m => m.membershipFor), [bot, owner]);
  assert.deepEqual(client.reads, []);
  await client.getRoomMembersByMembership(room, 'join', 'historical');
  assert.deepEqual(client.reads, ['members']);
});

test('live access checks for handoffs and executors keep both state and recipient lookups', async () => {
  const client = new Client();
  client.useSyncedRoomAccess = false;
  await client.sync('saved', 'a', { state_after: { events: initial } });
  assert.equal(client.query?.full_state, false);
  assert.equal(client.query?.use_state_after, undefined);
  assert.equal(await client.allowed(), false);
  assert.deepEqual((await client.getRoomMembersByMembership(room, 'join')).map(m => m.membershipFor), [peer]);
  assert.deepEqual(client.reads, ['state', 'members']);
});

test('legacy sync applies state before timeline and invalidates uncertain data until resynchronized', async () => {
  const client = new Client();
  await client.sync('saved', 'a', { state: { events: initial } });
  await client.sync('a', 'b', { state: { events: [member(peer, 'invite')] }, timeline: { events: [member(peer, 'leave')] } });
  assert.equal(await client.allowed(), true);
  await client.sync('b', 'c', { timeline: { events: [setting('m.room.history_visibility', { history_visibility: 'shared' })] } });
  assert.equal(await client.allowed(), false);
  assert.deepEqual(client.reads, []);
  await client.sync('c', 'd', { timeline: { limited: true, events: [] } });
  assert.equal(await client.allowed(), false);
  assert.deepEqual(client.reads, ['state']);
  await client.sync('d', 'e', { state: { events: initial } });
  assert.equal(client.query?.full_state, true);
  assert.equal(await client.allowed(), true);
  await client.sync('e', 'f', { timeline: { events: [{ type: 'm.room.redaction' }] } });
  assert.equal(await client.allowed(), false);
  assert.deepEqual(client.reads, ['state', 'state']);
});

test('leave, sync failure and reconnect never reuse the previous membership', async () => {
  const client = new Client();
  await client.sync('saved', 'a', { state_after: { events: initial } });
  client.response = { next_batch: 'b', rooms: { leave: { [room]: {} } } };
  await client.doRequest('GET', '/_matrix/client/v3/sync', { since: 'a' });
  assert.equal(await client.allowed(), false);
  assert.deepEqual(await client.getRoomMembersByMembership(room, 'join'), []);
  client.response = new Error('disconnected');
  await assert.rejects(client.doRequest('GET', '/_matrix/client/v3/sync', { since: 'b' }), /disconnected/);
  assert.equal(await client.allowed(), false);
  assert.deepEqual(client.reads, ['state']);
  await client.sync('b', 'c', { state_after: { events: initial } });
  assert.equal(client.query?.full_state, true);
  assert.equal(await client.allowed(), true);
});

test('a disconnected poll invalidates cached access before retrying with full state', async () => {
  class ReconnectingClient extends Client {
    protected override async waitForRetry() {
      assert.equal(await this.allowed(), false);
      this.response = { next_batch: 'b', rooms: { join: { [room]: { state_after: { events: initial } } } } };
    }
  }
  const client = new ReconnectingClient();
  await client.sync('saved', 'a', { state_after: { events: initial } });
  client.response = Object.assign(new Error('disconnected'), { code: 'ECONNRESET' });
  await client.doRequest('GET', '/_matrix/client/v3/sync', { since: 'a' });
  assert.deepEqual(client.reads, ['state']);
  assert.equal(client.query?.since, 'a');
  assert.equal(client.query?.full_state, true);
  assert.equal(await client.allowed(), true);
});

test('a local invitation supersedes any in-flight sync and historical room view', async () => {
  const client = new Client();
  await client.sync('saved', 'a', { state_after: { events: initial } });
  let release!: (value: unknown) => void;
  client.response = new Promise(resolve => { release = resolve; });
  const pending = client.doRequest('GET', '/_matrix/client/v3/sync', { since: 'a' });
  await client.inviteUser(peer, room);
  assert.equal(await client.allowed(), false);
  release({ next_batch: 'b' });
  await pending;
  assert.equal(await client.allowed(), false);
  await client.sync('b', 'c', { state_after: { events: [...initial, member(peer, 'invite')] } });
  assert.equal(client.query?.full_state, true);
  assert.equal(await client.allowed(), false);
  assert.deepEqual(client.reads, ['state', 'state']);
});

test('a stalled poll or filtered sync cannot authorize using stale or partial state', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const client = new Client();
  await client.sync('saved', 'a', { state_after: { events: initial } });
  now += client.syncingTimeout + 10_001;
  assert.equal(await client.allowed(), false);
  await client.sync('a', 'b', { state_after: { events: initial } });
  assert.equal(client.query?.full_state, true);
  assert.equal(await client.allowed(), true);
  client.response = { next_batch: 'c', rooms: { join: { [room]: { state: { events: initial } } } } };
  await client.doRequest('GET', '/_matrix/client/v3/sync', { since: 'b', filter: 'lazy' });
  assert.equal(await client.allowed(), false);
  assert.deepEqual(client.reads, ['state', 'state']);
});

test('an in-flight state read cannot grant access after a local membership change', async () => {
  const client = new Client();
  let release!: (value: unknown) => void;
  client.stateReply = new Promise(resolve => { release = resolve; });
  const access = client.allowed();
  await client.inviteUser(peer, room);
  client.stateReply = [...initial, member(peer, 'invite')];
  release(initial);
  assert.equal(await access, false);
  assert.deepEqual(client.reads, ['state', 'state']);
});

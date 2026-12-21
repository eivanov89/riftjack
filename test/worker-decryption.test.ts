import { Bridge, sessionKey, type MatrixEvent } from '../src/bridge.js';
import { State } from '../src/state.js';
import { detachedApproval } from './fixtures/detached-approval.js';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { ExecutorRunOptions } from '../src/executor-protocol.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { MatrixStorage } from '../src/matrix-storage.js';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { LINKED_HANDOFF, LinkedHandoffs, linkedNotices } from '../src/linked-handoffs.js';
import { ConversationLinks } from '../src/conversation-links.js';
import { dispatchOutcome } from '../src/dispatch-evidence.js';
import { DeliveryReceipts } from '../src/delivery-receipts.js';
import { linkedRoomMessages, roomMessageDelivery } from '../src/room-messages.js';
import { executorCompletion, evidenceSetup, linkedToolsFixture, bot, peer, shared, owner, home, homeTarget, key, event, signal } from './fixtures/linked-tools.js';
import { bindExecutorInbox } from '../src/executor-main.js';
import { executorDecryptionBacklog } from '../src/executor-decryption-backlog.js';
import { ExecutorQueue } from '../src/executor-queue.js';

const JOURNAL = 'riftjack.worker.failed_decryptions.v1';
const room = '!room:test';
const reference = (id = '$late') => ({ room, event: id });
const message = (id = '$late', type = 'm.room.message') => ({
  type, event_id: id, sender: '@alice:test', origin_server_ts: 1000,
  content: { msgtype: 'm.text', body: 'hello' },
});
const encrypted = (id = '$late') => ({ ...message(id), type: 'm.room.encrypted', content: {} });
const timeline = (events: unknown[]) => ({ rooms: { join: { [room]: { timeline: { events } } } } });

function storage(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'riftjack-decryption-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return Object.assign(new SimpleFsStorageProvider(join(dir, 'matrix.json')), { filePath: join(dir, 'matrix.json') });
}

class Client extends MessageMatrixClient {
  events = new Map<string, any>();
  fetched: string[] = [];
  raw: any = { next_batch: 'next' };
  rawEvents = new Map<string, any>();
  fetchFailure?: Error;
  stopAfterBatch = true;
  constructor(store: SimpleFsStorageProvider | MatrixStorage) {
    super('https://matrix.test', 'synthetic-token', store);
    Object.defineProperty(this, 'crypto', { value: {
      updateSyncData: async () => {},
      isRoomEncrypted: async () => true,
      decryptRoomEvent: async (event: { raw: { event_id: string } }) => {
        if (!this.events.has(event.raw.event_id)) throw new Error('room key unavailable');
        return { raw: this.events.get(event.raw.event_id) };
      },
    } });
  }
  batch(raw: any) { return super.processSync(raw); }
  async run() {
    await this.startSyncInternal();
    await new Promise(resolve => setImmediate(resolve));
  }
  protected override async doSync() { return this.raw; }
  protected override async processSync(raw: any, emit: any) {
    try { await super.processSync(raw, emit); } finally { if (this.stopAfterBatch) this.stop(); }
  }
  override async getRawEvent(_room: string, id: string): Promise<any> {
    this.fetched.push(id);
    if (this.fetchFailure) throw this.fetchFailure;
    return this.rawEvents.get(id) ?? encrypted(id);
  }
}

for (const source of ['history', 'decryption retry', 'timeline retry', 'offline', 'routing retry', 'interrupted batch']) test(
  source + ' requires launch confirmation only for recovered input', async t => {
  const store = storage(t);
  store.setSyncToken('previous');
  if (source === 'decryption retry' || source === 'timeline retry') store.storeValue(JOURNAL, JSON.stringify([reference()]));
  const interrupted = source === 'interrupted batch', retry = source === 'routing retry' || interrupted;
  const inputs = new Map<string, MatrixEvent>(), tokens: string[] = [];
  class RoutingRetry extends Client {
    attempts = 0;
    protected override async requestOnce() {
      if (this.attempts++ < 3) throw Object.assign(new Error('timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
      return [];
    }
    protected override async waitForRetry() {}
  }
  const client = new RoutingRetry(store), liveAt = Date.now() + 10_000;
  const incoming = (id: string) => ({ ...message(id), origin_server_ts: id === '$late' && source === 'offline' ? 1000 : liveAt });
  const envelope = (id: string) => ({ ...encrypted(id), origin_server_ts: incoming(id).origin_server_ts });
  client.events.set('$late', incoming('$late'));
  client.events.set('$live', incoming('$live'));
  const events = [envelope('$live')];
  if (source === 'timeline retry' || source === 'offline' || retry) events.unshift(envelope('$late'));
  client.raw = { ...timeline(events), next_batch: 'next' };
  if (source === 'history') {
    client.history = { since: 0, heads: () => ({}), save: () => {} };
    Object.assign(client.raw.rooms.join[room].timeline, { limited: true, prev_batch: 'earlier' });
    client.doRequest = (async () => ({ chunk: [envelope('$late')] })) as typeof client.doRequest;
  }
  if (retry) {
    client.stopAfterBatch = false;
    client.events.set('$later', incoming('$later'));
    const first = interrupted ? [envelope('$late'), envelope('$later')] : [envelope('$late')];
    client.raw = { ...timeline(first), next_batch: 'missed' };
  }
  const owner = message().sender, state = new State(store.filePath + '.state');
  const { jobs, launchState } = detachedApproval(t, owner);
  const results: string[] = [];
  let failAdmission = interrupted, admission: Promise<void> | undefined;
  const liveInput = client.trackLiveInputs();
  const bridge = new Bridge({ botId: '@bot:test', owner, kind: 'codex', state, recoverMessages: true,
    liveInput,
    since: 0, timeoutMs: 2000, isAuthorized: sender => sender === owner, isPrivateRoom: async () => {
      if (failAdmission) { failAdmission = false; throw Error('room unavailable'); }
      return true;
    },
    detachedJobs: jobs, detached: async () => assert.fail('Expected durable preparation'),
    reply: async () => {}, report: error => { throw error; },
    run: async (_mode, _prompt, key, signal, _sender, _files, _interact, _publish, hooks) => {
      state.update(key, { codex: 'session' });
      results.push(await launchState(room, key, signal, hooks));
      return 'Done';
    } });
  client.inbox = async (target, event) => {
    bridge.capture(target, event);
    if (interrupted && !admission) {
      // The inbox completes before asynchronous bridge admission.
      admission = assert.rejects(bridge.handle(target, event), /room unavailable/);
      return;
    }
    if (interrupted && event.event_id === '$later') {
      await admission;
      client.raw = { ...timeline(events), next_batch: 'next' };
      client.events.set('$late', incoming('$late'));
      await client.getRoomState(target);
    }
    if (source === 'routing retry' && event.event_id === '$late') {
      tokens.push(store.getSyncToken()!);
      client.raw = { ...timeline(events), next_batch: 'next' };
      client.events.set('$late', incoming('$late'));
      await client.getRoomState(target);
    }
    if (!inputs.has(event.event_id)) inputs.set(event.event_id, event);
    if (retry && inputs.size === 2) client.stop();
  };
  await client.run();
  assert.equal(store.getSyncToken(), 'next');
  if (source === 'routing retry') {
    assert.deepEqual(tokens, ['previous', 'previous']);
    // Quota recovery can reuse the object captured before the failed room check.
    const first = state.recoverable('@bot:test').find(input => input.event.event_id === '$late')!;
    assert.notEqual(first.event, inputs.get('$late'));
    assert.equal(liveInput(first.event), false);
  }
  for (const id of ['$live', '$late']) {
    const event = inputs.get(id)!;
    assert.ok(event);
    if (interrupted && id === '$late') {
      state.queueForQuota('@bot:test', { key: sessionKey(room, event) }, [{room, event, feedback: false}]);
      await bridge.drainQueued();
    } else if (source === 'history') {
      assert.ok(state.enqueue('@bot:test', { room, event, feedback: false }));
      await bridge.drainQueued();
    } else await bridge.handle(room, event);
  }
  assert.deepEqual(results, ['prepared', 'awaiting_approval']);
});

for (const timing of ['before admission', 'during execution', 'after checkpoint', 'failed checkpoint']) test(
  'launch eligibility in a running turn depends on a committed sync: ' + timing, async t => {
  const store = storage(t), client = new Client(store), owner = message().sender;
  const state = new State(store.filePath + '.state');
  let started!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const interrupted = new Promise<void>(resolve => { release = resolve; });
  let authorizations = 0;
  const { jobs, launchState } = detachedApproval(t, owner, {
    authorize: async () => {
      if (++authorizations === 2 && timing === 'during execution') { started(); await interrupted; }
    },
  });
  let turn!: Promise<void>, result: string | undefined;
  const liveInput = client.trackLiveInputs();
  const bridge = new Bridge({ botId: '@bot:test', owner, kind: 'codex', state, recoverMessages: true,
    liveInput, since: 0, timeoutMs: 2000,
    isAuthorized: sender => sender === owner, isPrivateRoom: async () => true,
    detachedJobs: jobs, detached: async () => assert.fail('Expected durable preparation'),
    reply: async () => {}, report: error => { throw error; },
    run: async (_mode, _prompt, key, signal, _sender, _files, _interact, _publish, hooks) => {
      state.update(key, { codex: 'session' });
      if (timing !== 'during execution') { started(); await interrupted; }
      result = await launchState(room, key, signal, hooks);
      return 'Done';
    } });
  const liveAt = Date.now() + 10_000;
  client.raw = { ...timeline(['$first', '$later'].map(id => ({ ...message(id), origin_server_ts: liveAt }))), next_batch: 'next' };
  const failed = new Error('inbox unavailable');
  client.inbox = async (target, event) => {
    if (event.event_id === '$first') {
      turn = bridge.handle(target, event);
    } else {
      await running;
      if (timing === 'before admission' || timing === 'during execution') throw failed;
    }
  };
  if (timing === 'failed checkpoint') store.setSyncToken = () => { throw failed; };
  let error: unknown;
  client.on('worker.inbox_failure', failure => { error = failure; });
  await client.run();
  release();
  await turn;
  const committed = timing === 'after checkpoint';
  assert.equal(error, committed ? undefined : failed);
  assert.equal(result, committed ? 'prepared' : 'awaiting_approval');
});

test('only a committed timeline reaction can count as a live answer', async t => {
  const client = new Client(storage(t)), eligible = client.trackLiveInputs();
  let answer!: MatrixEvent;
  client.raw = { ...timeline([{ ...message('$decision', 'm.reaction'), origin_server_ts: Date.now() + 1000 }]), next_batch: 'after' };
  client.inbox = async (_, event) => { answer = event; assert.equal(eligible(event), false); };
  await client.run();
  assert.ok(answer);
  assert.equal(eligible(answer), true);
});

test('live input tracking falls back to confirmation at capacity and resets after sync', async t => {
  const client = new Client(storage(t)), liveAt = Date.now() + 10_000;
  client.stopAfterBatch = false;
  const eligible = client.trackLiveInputs();
  const inputs = new Map<string, MatrixEvent>();
  const live = (id: string) => ({ ...message(id), origin_server_ts: liveAt });
  client.raw = { ...timeline(Array.from({ length: 10_001 }, (_, i) => live('$' + i))), next_batch: 'next' };
  client.inbox = async (_room, event) => {
    if (event.event_id === '$10000') {
      inputs.set(event.event_id, event);
      client.raw = { ...timeline([live('$new')]), next_batch: 'after' };
    }
    if (event.event_id === '$new') {
      inputs.set(event.event_id, event);
      client.stop();
    }
  };
  await client.run();
  assert.equal(eligible(inputs.get('$10000')!), false);
  assert.equal(eligible(inputs.get('$new')!), true);
});

for (const mode of ['active', 'removed', 'unlinked', 'replacement']) {
  test('late decryption reconciles a named handoff after restart with recipient ' + mode, async t => {
    const f = linkedToolsFixture(t), store = storage(t);
    const recipient = '@carol:example.com', home = '!carol:example.com';
    const accounts = [bot, peer, recipient].map(userId => ({ userId, kind: 'codex' as const, name: userId, accessToken: 'test' }));
    const config = join(f.dir, 'links.json'), defaults = JSON.parse(readFileSync(config, 'utf8'));
    const state = join(f.dir, 'active.json'), ledger = join(f.dir, 'linked-handoff-ledger.json');
    const phase = { name: 'check', from: bot, to: recipient, room }, handoff = { dispatch: 'one' };
    const reload = (status: string) => {
      const data = structuredClone(defaults);
      if (status !== 'unlinked') {
        const session = status === 'replacement' ? 'new-session' : 'demo';
        f.state.update(JSON.stringify([home, owner, null]), { codex: session });
        data.agents.push({ bot: recipient, owner, home, session });
        data.rooms.push({ room, owner, bots: [bot, recipient] });
      }
      writeFileSync(config, JSON.stringify(data));
      const links = new ConversationLinks(config, join(f.dir, 'history.json'), accounts, f.state, owner);
      const registry = new LinkedHandoffs({ state, participants: [bot, peer], room: shared,
        phases: status === 'removed' || status === 'unlinked' ? [] : [phase] }, ledger);
      registry.validateLinks(links, accounts, f.state);
      return registry;
    };
    writeFileSync(ledger, '{}');
    writeFileSync(state, JSON.stringify({ active: { ...handoff, phase: phase.name } }));
    const body = 'Ready.', entry = reload('active').reserve(bot, room, recipient, handoff, body);
    const first = new Client(store);
    await first.batch(timeline([encrypted()]));
    assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [reference()]);
    const resumed = new SimpleFsStorageProvider(store.filePath), client = new Client(resumed);
    const current = reload(mode), target = current.target(recipient), ids: string[] = [];
    const notices = target && linkedNotices(current, recipient, target, async () => true, id => ids.push(id));
    if (notices) client.protocol = async (room, event) => notices.receive(room, event);
    client.events.set('$late', { ...message(), sender: bot, room_id: room,
      content: { msgtype: 'm.text', body, 'm.mentions': { user_ids: [recipient] }, [LINKED_HANDOFF]: entry.grant } });
    await client.run();
    assert.equal(resumed.getSyncToken(), 'next');
    assert.deepEqual(JSON.parse(resumed.readValue(JOURNAL)!), []);
    await notices?.flush();
    const receipt = JSON.parse(readFileSync(ledger, 'utf8'))[entry.grant.id];
    assert.equal(receipt.event, mode === 'unlinked' ? null : '$late');
    assert.equal(receipt.pending, undefined);
    assert.deepEqual(ids, mode === 'active' ? [entry.grant.id] : []);
    const restored = reload('active');
    if (mode === 'active') assert.equal(restored.recheck(entry), '$late');
    else assert.throws(() => restored.recheck(entry));
  });
}

test('failed decryptions survive restart and re-enter discovery/inbox before the sync checkpoint', async t => {
  const store = storage(t);
  let client = new Client(store);
  await client.batch(timeline([encrypted(), encrypted()]));
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [reference()]);
  assert.deepEqual(client.fetched, []);

  client = new Client(new SimpleFsStorageProvider(store.filePath));
  await client.batch({});
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [reference()]);

  const resumed = new SimpleFsStorageProvider(store.filePath);
  resumed.setSyncToken('previous');
  client = new Client(resumed);
  client.events.set('$late', message());
  const order: string[] = [];
  client.protocol = async () => { order.push('discovery'); };
  client.inbox = async () => {
    assert.equal(resumed.getSyncToken(), 'previous');
    order.push('inbox');
  };
  await client.run();
  assert.deepEqual(order, ['discovery', 'inbox']);
  assert.equal(resumed.getSyncToken(), 'next');
  assert.deepEqual(JSON.parse(resumed.readValue(JOURNAL)!), []);
  await client.batch({});
  assert.deepEqual(order, ['discovery', 'inbox']);
});

for (const stage of ['protocol', 'inbox'] as const) {
  test(`failed recovered ${stage} admission retains the journal and previous sync checkpoint`, async t => {
    const store = storage(t);
    store.setSyncToken('previous');
    store.storeValue(JOURNAL, JSON.stringify([reference()]));
    const client = new Client(store), failure = new Error('admission write failed');
    client.events.set('$late', message());
    let fatal = 0, inbox = 0;
    client.on('worker.inbox_failure', error => { fatal++; assert.equal(error, failure); });
    client.protocol = async () => { if (stage === 'protocol') throw failure; };
    client.inbox = async () => { inbox++; if (stage === 'inbox') throw failure; };
    await client.run();
    assert.equal(fatal, 1);
    assert.equal(inbox, stage === 'inbox' ? 1 : 0);
    assert.equal(store.getSyncToken(), 'previous');
    assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [reference()]);
  });
}

test('a failed journal write stops sync without advancing its checkpoint', async t => {
  const store = storage(t);
  store.setSyncToken('previous');
  const failure = new Error('journal disk unavailable');
  store.storeValue = () => { throw failure; };
  const client = new Client(store);
  client.raw = { next_batch: 'next', ...timeline([encrypted()]) };
  const fatal: unknown[] = [];
  client.on('worker.inbox_failure', error => fatal.push(error));
  await client.run();
  assert.deepEqual(fatal, [failure]);
  assert.equal(store.getSyncToken(), 'previous');
});

test('failure to clear the journal retains its durable references for restart replay', async t => {
  const store = storage(t);
  store.setSyncToken('previous');
  store.storeValue(JOURNAL, JSON.stringify([reference()]));
  const failure = new Error('journal disk unavailable');
  store.storeValue = () => { throw failure; };
  const client = new Client(store);
  client.events.set('$late', message());
  const admitted: string[] = [], fatal: unknown[] = [];
  client.inbox = async (_room, event) => { admitted.push(event.event_id); };
  client.on('worker.inbox_failure', error => fatal.push(error));
  await client.run();
  assert.deepEqual(admitted, ['$late']);
  assert.deepEqual(fatal, [failure]);
  assert.equal(store.getSyncToken(), 'previous');
  assert.deepEqual(JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!), [reference()]);
});

test('bounded retry batches rotate missing keys so later events can recover', async t => {
  const store = storage(t), references = Array.from({ length: 51 }, (_, i) => reference('$event' + i));
  store.storeValue(JOURNAL, JSON.stringify(references));
  const client = new Client(store);
  client.events.set('$event50', message('$event50'));
  const recovered: string[] = [];
  client.on('room.message', (_room, event) => recovered.push(event.event_id));
  await client.batch({});
  assert.equal(client.fetched.length, 50);
  assert.deepEqual(recovered, []);
  await client.batch({});
  assert.equal(client.fetched.length, 100);
  assert.deepEqual(recovered, ['$event50']);
  assert.equal(JSON.parse(store.readValue(JOURNAL)!).length, 50);
});

for (const type of ['m.reaction', 'org.example.protocol']) {
  test(`recovered ${type} events retain discovery ordering and event routing`, async t => {
    const store = storage(t);
    store.storeValue(JOURNAL, JSON.stringify([reference()]));
    const client = new Client(store), order: string[] = [];
    client.events.set('$late', message('$late', type));
    client.protocol = async () => { order.push('discovery'); };
    client.inbox = async () => { order.push('inbox'); };
    await client.run();
    assert.deepEqual(order, type === 'm.reaction' ? ['discovery', 'inbox'] : ['discovery']);
  });
}

test('a full journal admits an old message before recording a new decryption failure', async t => {
  const store = storage(t), references = Array.from({ length: 1000 }, (_, i) => reference('$event' + i));
  store.setSyncToken('previous');
  store.storeValue(JOURNAL, JSON.stringify(references));
  const client = new Client(store);
  // The SDK imports to-device keys in this sync before it visits the timeline.
  client.crypto!.updateSyncData = async () => { client.events.set('$event0', message('$event0')); };
  client.raw = { next_batch: 'next', ...timeline([encrypted()]) };
  const admitted: string[] = [];
  client.inbox = async (_room, event) => {
    assert.equal(store.getSyncToken(), 'previous');
    admitted.push(event.event_id);
  };
  await client.run();
  assert.deepEqual(admitted, ['$event0']);
  assert.equal(client.fetched.length, 50);
  assert.equal(store.getSyncToken(), 'next');
  const pending = JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!);
  assert.deepEqual(pending, [...references.slice(50), ...references.slice(1, 50), reference()]);
});

test('a full journal preserves the checkpoint and rotates missing keys across restart', async t => {
  const store = storage(t), references = Array.from({ length: 1000 }, (_, i) => reference('$event' + i));
  store.setSyncToken('previous');
  store.storeValue(JOURNAL, JSON.stringify(references));
  const client = new Client(store);
  client.raw = { next_batch: 'next', ...timeline([encrypted()]) };
  const failures: Error[] = [];
  client.on('worker.inbox_failure', error => failures.push(error));
  await client.run();
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /journal is full/);
  const reopened = new SimpleFsStorageProvider(store.filePath);
  assert.equal(reopened.getSyncToken(), 'previous');
  assert.deepEqual(JSON.parse(reopened.readValue(JOURNAL)!), [...references.slice(50), ...references.slice(0, 50)]);

  const resumed = new Client(reopened);
  resumed.raw = client.raw;
  resumed.events.set('$event50', message('$event50'));
  const admitted: string[] = [];
  resumed.inbox = async (_room, event) => { admitted.push(event.event_id); };
  await resumed.run();
  assert.deepEqual(admitted, ['$event50']);
  assert.equal(reopened.getSyncToken(), 'next');
  assert.equal(JSON.parse(reopened.readValue(JOURNAL)!).length, 1000);
});

function executor(t: { after(fn: () => void): void }, client: Client) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'executor-inbox-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const queue = new ExecutorQueue(dir, '@build:test', {
    workspace: dir, mode: 'limited', rooms: [room], senders: ['@alice:test'], sudoActions: {},
  });
  client.retryDecryption = (r, event) => queue.mayNeedDecryption(r, event);
  return queue;
}

test('executor filters impossible commands from new and legacy decryption failures', async t => {
  const store = storage(t), client = new Client(store);
  const queue = executor(t, client);
  const envelope = (id: string) => ({ ...encrypted(id), origin_server_ts: queue.since });
  const seen = { ...message('$seen'), origin_server_ts: queue.since,
    content: { msgtype: 'm.text', body: '!exec @build:test {"action":"status","id":"one"}' } };
  await queue.receive(room, seen, async () => true);
  const old = { ...envelope('$old'), origin_server_ts: queue.since - 1 };
  const own = { ...envelope('$own'), sender: '@build:test' };
  const outsider = { ...envelope('$outside'), sender: '@other:test' };
  for (const event of [old, own, outsider, envelope('$possible')]) client.rawEvents.set(event.event_id, event);
  store.storeValue(JOURNAL, JSON.stringify([reference('$seen'), reference('$old'), reference('$own'),
    reference('$outside'), { room: '!else:test', event: '$else' }]));
  await client.batch(timeline([own, old, outsider, envelope('$seen'), envelope('$possible')]));
  assert.deepEqual(client.fetched, ['$old', '$own', '$outside', '$possible']);
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [reference('$possible')]);
});

test('executor rotates a full journal without exiting or skipping a possible command', async t => {
  const store = storage(t);
  const pending = Array.from({ length: 1000 }, (_, i) => reference('$' + i));
  store.storeValue(JOURNAL, JSON.stringify(pending));
  store.setSyncToken('previous');
  const tokens: string[] = [];
  class Resuming extends Client {
    protected override async doSync(token = '') {
      tokens.push(token);
      if (tokens.length > 1) this.stopAfterBatch = true;
      return this.raw;
    }
    protected override async waitForRetry() {}
  }
  const client = new Resuming(store);
  client.stopAfterBatch = false;
  const queue = executor(t, client);
  const event = (id: string) => ({ ...encrypted(id), origin_server_ts: queue.since });
  for (const ref of pending) client.rawEvents.set(ref.event, event(ref.event));
  client.rawEvents.set('$50', { ...event('$50'), sender: '@build:test' });
  client.raw = { ...timeline([event('$new')]), next_batch: 'next' };
  const fatal: unknown[] = [];
  client.on('worker.inbox_failure', error => fatal.push(error));
  await client.run();
  assert.deepEqual(fatal, []);
  assert.deepEqual(tokens, ['previous', 'previous']);
  assert.equal(store.getSyncToken(), 'next');
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!),
    [...pending.slice(100), ...pending.slice(0, 50), ...pending.slice(51, 100), reference('$new')]);
});

test('a blocked executor can receive a later command without losing the overflow or replaying the job', async t => {
  const store = storage(t);
  const pending = Array.from({ length: 1000 }, (_, i) => reference('$' + i));
  store.storeValue(JOURNAL, JSON.stringify(pending));
  store.setSyncToken('previous');
  const client = new Client(store);
  const queue = executor(t, client);
  bindExecutorInbox(client, queue, async () => true);
  const event = (id: string) => ({ ...encrypted(id), origin_server_ts: queue.since });
  for (const ref of pending) client.rawEvents.set(ref.event, event(ref.event));
  const command = (id: string) => ({ ...message(id), origin_server_ts: queue.since,
    content: { msgtype: 'm.text', body: '!exec @build:test ' + JSON.stringify({
      action: 'run', id: id.slice(1), argv: [process.execPath, '--version'], timeoutSeconds: 5,
    }) } });
  const jobs = () => JSON.parse(readFileSync(join(queue.policy.workspace, 'queue.json'), 'utf8')).jobs
    .map((job: { event: string }) => job.event);
  client.events.set('$current', command('$current'));
  const batch = () => ({ ...timeline([event('$overflow'), event('$current')]), next_batch: 'next' });
  client.raw = batch();
  client.history = { since: queue.since, heads: () => queue.heads, save: heads => queue.saveHeads(heads) };
  await client.run();
  assert.deepEqual(jobs(), ['$current']);
  assert.equal(queue.mayNeedDecryption(room, event('$current')), false);
  assert.equal(queue.mayNeedDecryption(room, event('$overflow')), true);
  assert.deepEqual(queue.heads, {});
  const reopened = new SimpleFsStorageProvider(store.filePath);
  assert.equal(reopened.getSyncToken(), 'previous');
  assert.equal(JSON.parse(reopened.readValue(JOURNAL)!).length, 1000);

  const resumed = new Client(reopened);
  const restored = new ExecutorQueue(queue.policy.workspace, queue.bot, queue.policy);
  resumed.retryDecryption = (r, e) => restored.mayNeedDecryption(r, e);
  resumed.history = { since: restored.since, heads: () => restored.heads, save: heads => restored.saveHeads(heads) };
  let admissions = 0;
  bindExecutorInbox(resumed, restored, async () => { admissions++; return true; });
  resumed.events.set('$overflow', command('$overflow'));
  resumed.events.set('$current', command('$current'));
  resumed.raw = batch();
  await resumed.run();
  assert.equal(admissions, 1);
  assert.deepEqual(jobs(), ['$current', '$overflow']);
  assert.equal(reopened.getSyncToken(), 'next');
  assert.equal(restored.heads[room], '$current');
});

test('an executor can advance to a later key delivery after persisting overflow across restart', async t => {
  const store = storage(t);
  const pending = Array.from({ length: 1000 }, (_, i) => reference('$' + i));
  store.storeValue(JOURNAL, JSON.stringify(pending));
  store.setSyncToken('previous');
  const client = new Client(store);
  const queue = executor(t, client);
  const event = (id: string) => ({ ...encrypted(id), origin_server_ts: queue.since });
  for (const ref of pending) client.rawEvents.set(ref.event, event(ref.event));
  const first = executorDecryptionBacklog(queue.policy.workspace);
  client.decryptionBacklog = first;
  client.raw = { ...timeline([event('$late'), event('$late'), event('$missing')]), next_batch: 'keys' };
  await client.run();
  assert.equal(store.getSyncToken(), 'keys');
  assert.deepEqual(first.load(), [reference(), reference('$missing')]);
  first.close();
  assert.equal(client.fetched.length, 50);

  const reopened = new SimpleFsStorageProvider(store.filePath);
  const resumed = new Client(reopened);
  resumed.retryDecryption = client.retryDecryption;
  const second = executorDecryptionBacklog(queue.policy.workspace);
  t.after(second.close);
  resumed.decryptionBacklog = second;
  resumed.raw = { to_device: { events: [{}] }, next_batch: 'next' };
  resumed.crypto!.updateSyncData = async () => {
    assert.equal(reopened.getSyncToken(), 'keys');
    resumed.events.set('$late', message());
  };
  for (const id of ['$late', '$missing']) resumed.rawEvents.set(id, event(id));
  const received: string[] = [];
  resumed.inbox = async (_room, e) => { received.push(e.event_id); };
  await resumed.run();
  assert.deepEqual(received, ['$late']);
  assert.deepEqual(second.load(), [reference('$missing')]);
  assert.equal(reopened.getSyncToken(), 'next');
  assert.equal(JSON.parse(reopened.readValue(JOURNAL)!).length, 1000);
  resumed.crypto!.updateSyncData = async () => {};
  await resumed.batch({});
  assert.equal(resumed.fetched.length, 52);
});

test('an executor keeps both checkpoints if the overflow cannot be saved', async t => {
  const store = storage(t), client = new Client(store);
  const queue = executor(t, client);
  const pending = Array.from({ length: 1000 }, (_, i) => reference('$' + i));
  store.storeValue(JOURNAL, JSON.stringify(pending));
  store.setSyncToken('previous');
  const event = (id: string) => ({ ...encrypted(id), origin_server_ts: queue.since });
  for (const ref of pending) client.rawEvents.set(ref.event, event(ref.event));
  const failure = new Error('disk full');
  client.decryptionBacklog = { load: () => [], has: () => false, save: () => { throw failure; } };
  client.history = { since: queue.since, heads: () => queue.heads, save: heads => queue.saveHeads(heads) };
  client.raw = { ...timeline([event('$late')]), next_batch: 'next' };
  const fatal: unknown[] = [];
  client.on('worker.inbox_failure', e => fatal.push(e));
  await client.run();
  assert.deepEqual(fatal, [failure]);
  assert.deepEqual(queue.heads, {});
  assert.equal(store.getSyncToken(), 'previous');
});

test('a corrupt decryption journal fails closed instead of silently resetting pending events', async t => {
  const store = storage(t);
  store.storeValue(JOURNAL, JSON.stringify([{ room, event: 'invalid' }]));
  const client = new Client(store);
  await assert.rejects(client.batch({}), /Invalid failed-decryption journal/);
});

test('an invalid executor backlog cannot be replaced by a new sync', async t => {
  const client = new Client(storage(t));
  executor(t, client);
  client.decryptionBacklog = { load: () => [reference('invalid')], has: () => false, save: () => assert.fail() };
  await assert.rejects(client.batch({}), /Invalid failed-decryption journal/);
});

test('a full legacy backlog migrates once and accepts new events beyond the old limit', async t => {
  const store = storage(t), client = new Client(store);
  const dir = executor(t, client).policy.workspace;
  const file = join(dir, 'decryption-backlog.json');
  const old = Array.from({ length: 10000 }, (_, i) => reference('$old' + i));
  writeFileSync(file, JSON.stringify(old));
  const first = executorDecryptionBacklog(dir);
  const selected = [...old.slice(0, 25), ...old.slice(-25)];
  assert.deepEqual(first.load(), selected);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
  first.close();
  writeFileSync(file, JSON.stringify(old));
  const second = executorDecryptionBacklog(dir);
  client.decryptionBacklog = second;
  store.storeValue(JOURNAL, JSON.stringify(Array.from({ length: 1000 }, (_, i) => reference('$main' + i))));
  const event = (id: string) => ({ ...encrypted(id), origin_server_ts: Date.now() });
  for (const ref of selected) client.rawEvents.set(ref.event, event(ref.event));
  client.raw = { ...timeline([event('$new'), event('$new'), event('$old99')]), next_batch: 'later' };
  await client.run();
  assert.equal(store.getSyncToken(), 'later');
  assert.equal(client.fetched.length, 50);
  second.close();
  const final = executorDecryptionBacklog(dir);
  try {
    assert.deepEqual(final.load(10002), [...old.slice(25, -25), ...selected, reference('$new')]);
    assert.deepEqual(final.load(2), [reference('$old25'), reference('$new')]);
    assert.throws(() => final.save([], [reference('$old50'), reference('$absent')]), /page changed/);
    assert.equal(final.has(room, '$old50'), true);
  } finally { final.close(); }
});

test('plaintext returned for a pending encrypted event never acquires verified-decryption authority', async t => {
  const store = storage(t);
  store.storeValue(JOURNAL, JSON.stringify([reference()]));
  const client = new Client(store), observed: string[] = [];
  client.rawEvents.set('$late', message());
  client.events.set('$late', message());
  client.on('room.decrypted_event', () => observed.push('decrypted'));
  client.protocol = async () => { observed.push('protocol'); };
  bindExecutorInbox(client, { receive: async () => { observed.push('executor'); } }, async () => true);
  await client.run();
  assert.deepEqual(observed, []);
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [reference()]);
});

test('a transport failure ends the retry batch and retains unattempted events', async t => {
  const store = storage(t), references = [reference('$one'), reference('$two')];
  store.storeValue(JOURNAL, JSON.stringify(references));
  const client = new Client(store);
  client.fetchFailure = new Error('homeserver rate-limit retry budget exhausted');
  await client.batch({});
  assert.deepEqual(client.fetched, ['$one']);
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [references[1], references[0]]);
  client.fetchFailure = undefined;
  client.events.set('$two', message('$two'));
  const recovered: string[] = [];
  client.on('room.message', (_room, event) => recovered.push(event.event_id));
  await client.batch({});
  assert.deepEqual(recovered, ['$two']);
  assert.deepEqual(JSON.parse(store.readValue(JOURNAL)!), [references[0]]);
});

function evidenceFixture(t: TestContext, command: ExecutorRunOptions = { argv: ['/bin/true'] }, issue = true, requestedRevision?: string) {
  const store = storage(t), executor = '@runner:example.com', job = 'build';
  const f = evidenceSetup(t, room, executor);
  const { stateFile: state, read, ledger, links } = f;
  const body = '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: job, ...command });
  writeFileSync(state, JSON.stringify({ active: { dispatch: 'one', from: peer },
    executorRequest: { room, sender: bot, id: 'send-run', text: body, requestedRevision } }));
  const original = { ...message('$original'), sender: bot, content: { msgtype: 'm.text', body,
    'riftjack.dispatch': issue ? f.start().evidence!.tag(bot, room, body, 'send-run') : undefined } };
  const done = { ...message('$done'), sender: executor, origin_server_ts: 1100, content: executorCompletion('$original', job) };
  const start = (allowed = async (target: string) => target === room, ClientType = Client) => {
    const client = new ClientType(new MatrixStorage(store.filePath));
    client.events.set('$done', done);
    const registry = f.start(), evidence = registry.evidence!.bind(bot, owner, allowed)!;
    client.protocol = evidence.observe;
    return Object.assign(client, { links, registry, invalidate: () => registry.invalidateRoom(room, owner), evidenceTag: evidence.tag });
  };
  return { store, state, ledger, read, executor, job, start, original, done, f };
}

function unrelatedDelivery(f: ReturnType<typeof evidenceSetup>, body: string,
  evidenceTag: (room: string, text: string, id: string) => string | undefined) {
  let sends = 0;
  const deliver = () => roomMessageDelivery(linkedRoomMessages(f.links, bot, { room: home, event: event('$home-thread'), key }, {
    allowed: async () => true, stopping: () => false, evidenceTag,
    send: async () => { sends++; return '$other'; },
  }), () => new DeliveryReceipts(join(f.dir, 'deliveries.json')).scoped(homeTarget, 'rooms'));
  const other = { action: 'send', room, id: 'send-b', text: body.replace('"build"', '"other"') };
  return { deliver, other, sends: () => sends };
}

test('an unconfirmed retirement lets an unrelated delivery finish but holds the evidence checkpoint', async t => {
  const { start, original, f, ledger, store, state, read } = evidenceFixture(t);
  // Fail only the evidence directory, leaving actual receipt storage available.
  const dir = join(f.dir, 'evidence'), path = join(dir, 'ledger');
  fs.mkdirSync(dir);
  renameSync(ledger, path);
  fs.symlinkSync(path, ledger);
  const client = start(), text = original.content.body;
  const { deliver, other, sends } = unrelatedDelivery(f, text, client.evidenceTag);
  writeFileSync(state, JSON.stringify({ active: { dispatch: 'next', from: peer },
    executorRequest: { room, sender: bot, id: 'next', text } }));
  const sync = fs.fsyncSync, target = fs.statSync(dir);
  const fault = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).ino === target.ino) throw Error('Unconfirmed retirement');
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    await deliver()(other, signal());
    const receipt = JSON.parse(await deliver()({ action: 'status', id: other.id }, signal()));
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.result.event_id, '$other');
    assert.equal(JSON.parse(await deliver()(other, signal())).status, 'sent');
    assert.equal(sends(), 1);
    assert.deepEqual(read().retired, ['one']);
    assert.ok(client.registry.reserve(peer, shared, bot, { dispatch: 'next' }, 'Ready'));
    assert.throws(() => client.evidenceTag(room, text, 'next'), /Unconfirmed retirement/);
    let failure: Error | undefined;
    client.once('worker.inbox_failure', error => { failure = error; });
    client.raw = { next_batch: 'held', ...timeline([encrypted('$done')]) };
    await client.run();
    assert.equal(failure?.message, 'Unconfirmed retirement');
    assert.equal(new MatrixStorage(store.filePath).getSyncToken(), null);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(client.evidenceTag(room, text, 'next'));
  assert.deepEqual(read().retired, ['one']);
});

for (const outage of ['send', 'completion', 'withdrawal', 'handoffs', 'malformed state']) test('unrelated work survives evidence storage failure during ' + outage, async t => {
  const { start, original, done, f, ledger: evidence, store, state, read } = evidenceFixture(t);
  const ledger = outage === 'handoffs' ? join(f.dir, 'linked-handoff-ledger.json') : evidence;
  const live = readFileSync(state, 'utf8');
  const client = start(), { links, evidenceTag } = client;
  const { deliver, other, sends } = unrelatedDelivery(f, original.content.body, evidenceTag);
  if (outage === 'withdrawal') writeFileSync(state, JSON.stringify({ active: null }));
  if (outage === 'malformed state') writeFileSync(state, '{');
  if (outage !== 'completion') renameSync(ledger, ledger + '.saved');
  assert.equal(JSON.parse(await deliver()(other, signal())).status, 'sent');
  if (outage === 'completion') renameSync(ledger, ledger + '.saved');
  client.events.set('$success', { ...done, event_id: '$success', content: executorCompletion('$other', 'other') });
  const targets: unknown[] = [];
  client.inbox = async (target, observed) => { targets.push(links.executorResult(bot, target, observed)?.target); };
  client.raw = { next_batch: 'ordinary', ...timeline([encrypted('$success')]) };
  await client.run();
  assert.deepEqual(targets, [homeTarget]);
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'ordinary');
  renameSync(ledger + '.saved', ledger);
  assert.equal(JSON.parse(await deliver()(other, signal())).status, 'sent');
  assert.equal(sends(), 1);
  if (outage === 'withdrawal') {
    writeFileSync(state, live);
    await client.protocol!(room, original);
    assert.deepEqual(read().requests, {});
    assert.deepEqual(read().retired, ['one']);
  }
});

function requesterSession(f: ReturnType<typeof linkedToolsFixture>, links: ConversationLinks) {
  const prompts: string[] = [];
  const bridge = new Bridge({ botId: bot, kind: 'codex', state: f.state, since: 0, timeoutMs: 2000,
    linkedSession: (room, event) => links.key(bot, room, event), isAuthorized: sender => sender === owner,
    isPrivateRoom: async () => true, reply: async () => {}, report: error => { throw error; },
    run: async (_kind, prompt, sessionKey) => { assert.equal(sessionKey, key); prompts.push(prompt); return 'Received'; } });
  // The worker can admit one backend turn at a time in this home session.
  const pump = () => f.background.pump({ valid: () => true, report: error => { throw error; },
    deliver: ({ room, sender, key, session, thread }, event, admitted, ready, completed) => {
      assert.deepEqual({ room, sender, key, session, thread }, homeTarget);
      return bridge.resumeBackground(room, event, session, admitted, ready, completed);
    } });
  const inbox = async (target: string, observed: MatrixEvent) => {
    links.observe(bot, target, observed);
    const notice = links.executorResult(bot, target, observed);
    if (notice) f.background.notify(notice.id, notice.target, notice.body, { group: notice.group, progress: notice.progress });
  };
  return { inbox, flush: async () => { await pump(); await pump(); return prompts; } };
}

async function requesterPrompts(f: ReturnType<typeof linkedToolsFixture>, links: ConversationLinks) {
  return requesterSession(f, links).flush();
}

for (const origin of [home, shared]) for (const enabled of [false, true]) test(
  'replay after a lost send response delivers once to the configured home, origin=' + origin + ', evidence=' + enabled, async t => {
  const requestedRevision = 'f'.repeat(40);
  const { start, original, ledger, store, f, read } = evidenceFixture(t, { argv: ['/opt/build', requestedRevision] }, false, requestedRevision);
  const first = start(), { links, evidenceTag } = first;
  const session = requesterSession(f, links);
  let accepted: MatrixEvent | undefined;
  const send = roomMessageDelivery(linkedRoomMessages(links, bot, { room: origin, event: event(origin === home ? '$home-thread' : '$other-thread'), key }, {
    allowed: async () => true, stopping: () => false, evidenceTag: enabled ? evidenceTag : undefined,
    send: async (_room, content) => {
      accepted = { ...original, content };
      throw Error('Lost Matrix send response');
    },
  }));
  await assert.rejects(send({ action: 'send', room, id: 'send-run', text: original.content.body }, signal()), /Lost Matrix/);
  assert.equal(!!accepted?.content?.['riftjack.dispatch'], enabled);
  if (!enabled) first.protocol = undefined;
  const batch = () => ({ next_batch: 'replayed', ...timeline(['$original', '$done'].map(encrypted)) });
  const errors: Error[] = [], failure = Error('Interrupted before checkpoint');
  first.inbox = session.inbox;
  first.on('worker.inbox_failure', error => errors.push(error));
  first.history = { heads: () => ({}), save: () => { throw failure; }, since: 0 };
  first.raw = batch();
  if (enabled) renameSync(ledger, ledger + '.saved');
  await first.run();
  assert.deepEqual(errors, [failure]);
  assert.equal(new MatrixStorage(store.filePath).getSyncToken(), null);
  assert.deepEqual(await session.flush(), []);
  if (enabled) renameSync(ledger + '.saved', ledger);
  for (let replay = 0; replay < 2; replay++) {
    const next = start();
    if (!enabled) next.protocol = undefined;
    next.events.set('$original', accepted);
    next.inbox = session.inbox;
    next.raw = batch();
    await next.run();
    assert.equal(new MatrixStorage(store.filePath).getSyncToken(), 'replayed');
    const prompts = await session.flush();
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes('$original') && prompts[0].includes('$done'));
    const snapshot = read();
    const summaries = Object.keys(snapshot.requests).map(id => dispatchOutcome(snapshot, snapshot.requests[id].dispatch))
      .filter(Boolean);
    assert.equal(summaries.length, Number(enabled));
    if (enabled) {
      assert.equal(snapshot.requests.$original.result.event, '$done');
      assert.deepEqual(summaries[0], { dispatch: 'one', requestedRevision, outcome: 'unknown' });
    }
  }
});

test('a mixed batch admits both ordinary notices and recovers evidence without refetch', async t => {
  const { start, original, done, read, store, ledger, f } = evidenceFixture(t);
  const client = start(), { links } = client;
  const other = { ...original, event_id: '$other', content: { msgtype: 'm.text', body: original.content.body.replace('"build"', '"other"') } };
  for (const request of [original, other]) links.observe(bot, room, request);
  await client.protocol!(room, original);
  client.events.set('$success', { ...done, event_id: '$success', content: executorCompletion('$other', 'other', 'succeeded') });
  const admitted: string[] = [];
  client.inbox = async (target, observed) => {
    const notice = links.executorResult(bot, target, observed)!;
    f.background.notify(notice.id, notice.target, notice.body, { group: notice.group, progress: notice.progress });
    admitted.push(observed.event_id);
  };
  const failed: Error[] = [];
  client.on('worker.inbox_failure', error => failed.push(error));
  renameSync(ledger, ledger + '.saved');
  client.raw = { next_batch: 'held', ...timeline(['$done', '$success'].map(encrypted)) };
  await client.run();
  assert.deepEqual(admitted, ['$done', '$success']);
  const prompts = await requesterPrompts(f, links);
  assert.equal(prompts.filter(prompt => prompt.includes('$done')).length, 1);
  assert.equal(prompts.filter(prompt => prompt.includes('$success')).length, 1);
  assert.deepEqual(failed, []);
  const saved = () => new SimpleFsStorageProvider(store.filePath);
  assert.equal(saved().getSyncToken(), 'held');
  assert.equal(saved().readValue(JOURNAL) ?? null, null);
  renameSync(ledger + '.saved', ledger);
  const retry = start();
  retry.inbox = async (_room, observed) => { admitted.push(observed.event_id); };
  retry.events.set('$later', { ...done, event_id: '$later' });
  retry.raw = { next_batch: 'recovered', ...timeline([encrypted('$later')]) };
  await retry.run();
  assert.equal(saved().getSyncToken(), 'recovered');
  assert.equal(read().requests.$original.result.event, '$done');
  assert.deepEqual(admitted, ['$done', '$success', '$later']);
  assert.deepEqual(retry.fetched, []);
  assert.deepEqual(await requesterPrompts(f, links), []);
});

for (const access of ['valid', 'denied', 'unstable']) test('stale evidence access during sync, fresh access=' + access, async t => {
  const { start, read, store, original } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'before', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  let checks = 0;
  const tokens: string[] = [], delays: number[] = [], failures: unknown[] = [];
  class Resuming extends Client {
    protected override async doSync(token = '') {
      tokens.push(token);
      if (tokens.length > 1) this.stopAfterBatch = true;
      return this.raw;
    }
    protected override async waitForRetry(ms: number) {
      const storage = new MatrixStorage(store.filePath);
      assert.equal(storage.getSyncToken(), 'before');
      assert.deepEqual(JSON.parse(storage.readValue(JOURNAL)!), [reference('$original')]);
      assert.deepEqual(read().requests, {});
      delays.push(ms);
    }
  }
  const retry = start(async () => {
    if (++checks === 1 || (access === 'unstable' && checks === 2)) { queueMicrotask(retry.invalidate); return true; }
    return access !== 'denied';
  }, Resuming);
  retry.stopAfterBatch = access !== 'unstable';
  retry.on('worker.inbox_failure', reason => failures.push(reason));
  retry.events.set('$original', original);
  retry.raw = { next_batch: 'after' };
  await retry.run();
  const storage = new MatrixStorage(store.filePath);
  assert.deepEqual(failures, []);
  assert.equal(checks, access === 'unstable' ? 3 : 2);
  assert.deepEqual(tokens, access === 'unstable' ? ['before', 'before'] : ['before']);
  assert.equal(delays.length, access === 'unstable' ? 1 : 0);
  assert.ok(delays.every(ms => ms >= 5000 && ms < 15000));
  assert.equal(storage.getSyncToken(), 'after');
  assert.deepEqual(JSON.parse(storage.readValue(JOURNAL)!), []);
  assert.equal(read().requests.$original?.result?.event, access === 'denied' ? undefined : '$done');
});

for (const replace of [false, true]) test('same revision builds keep requester notices separate from dispatch evidence, replace=' + replace, async t => {
  const requestedRevision = 'a'.repeat(40), argv = ['/usr/bin/git', 'show', requestedRevision];
  const { f, start, read, state, store, job, executor, original, done } = evidenceFixture(t, { argv }, false, requestedRevision);
  const checkpoint = () => new SimpleFsStorageProvider(store.filePath).getSyncToken();
  const first = start(), { links, evidenceTag } = first;
  assert.equal(links.room(peer, room), undefined);
  const sent = new Map<string, MatrixEvent>();
  const send = roomMessageDelivery(linkedRoomMessages(links, bot, { room: home, event: event('$home-thread'), key }, {
    allowed: async () => true, stopping: () => false, evidenceTag,
    send: async (_room, content) => {
      const id = content.body === original.content.body ? '$original' : '$other';
      sent.set(id, { ...original, event_id: id, content });
      return id;
    },
  }));
  const request = { action: 'send', room, id: 'send-run', text: original.content.body };
  const other = { ...request, id: 'send-b', text: '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: 'build-b', argv }) };
  await Promise.all([send(other, signal()), send(request, signal())]);
  assert.ok(sent.get('$original')!.content?.['riftjack.dispatch']);
  assert.equal(sent.get('$other')!.content?.['riftjack.dispatch'], undefined);
  const marker = 'private-build-detail-42';
  const failure = { ...done, content: { ...done.content, body: 'Failed, exit code 1, ' + marker,
    'riftjack.executor_result': { ...done.content['riftjack.executor_result'], state: 'failed' } } };
  first.events.set('$other', sent.get('$other'));
  first.events.set('$success', { ...done, event_id: '$success', content: { ...executorCompletion('$other', 'build-b', 'succeeded'), body: 'Passed' } });
  first.events.set('$done', failure);
  first.inbox = requesterSession(f, links).inbox;
  first.raw = { next_batch: 'missing-a', ...timeline(['$original', '$other', '$success', '$done'].map(encrypted)) };
  await first.run();
  assert.equal(checkpoint(), 'missing-a');
  const prompts = await requesterPrompts(f, links);
  assert.ok(prompts.some(p => p.includes('build-b') && p.includes('$other') && p.includes('$success') && p.includes('Passed')));
  assert.ok(prompts.some(p => p.includes('$original') && p.includes('$done') && p.includes(marker)));
  assert.equal(read().active.from, peer);
  assert.equal(JSON.stringify(read()).includes(marker), false);
  assert.equal(dispatchOutcome(read(), 'one'), undefined);
  assert.deepEqual(read().requests, {});
  assert.deepEqual(Object.keys(read().pending), ['$original']);
  if (replace) writeFileSync(state, JSON.stringify({ active: { dispatch: 'two', from: peer },
    executorRequest: { room, sender: bot, id: 'next', text: request.text, requestedRevision } }));
  const recovered = start();
  if (replace) assert.ok(recovered.evidenceTag!(room, request.text, 'next'));
  recovered.events.set('$original', sent.get('$original'));
  recovered.raw = { next_batch: 'after-key' };
  await recovered.run();
  assert.equal(checkpoint(), 'after-key');
  assert.deepEqual(recovered.fetched, ['$original']);
  assert.deepEqual(read().pending, {});
  const expected = replace ? {} : { $original: { dispatch: 'one', room, sender: bot, executor, job, message: 'send-run',
    argv, requestedRevision, started: 1000, result: { outcome: 'failed', ended: 1100, event: '$done' } } };
  assert.equal(JSON.stringify(read()).includes(marker), false);
  assert.deepEqual(dispatchOutcome(read(), 'one'), replace ? undefined : { dispatch: 'one', requestedRevision, outcome: 'failed' });
  assert.equal(dispatchOutcome(read(), 'two'), undefined);
  assert.deepEqual(read().requests, expected);
  const before = read(), replay = start();
  replay.events.set('$original', sent.get('$original'));
  replay.events.set('$done', failure);
  replay.raw = { next_batch: 'duplicate', ...timeline(['$original', '$done'].map(encrypted)) };
  await replay.run();
  assert.equal(checkpoint(), 'duplicate');
  assert.deepEqual(read(), before);
});

for (const command of [{ argv: ['/bin/true'], sudo: true, cwd: 'project', timeoutSeconds: 30, wakeIntervalSeconds: 10 }, { sudoAction: 'inventory' }]) {
  const kind = command.sudoAction ? 'named action' : 'argv';
  test('a decrypted completion binds to its original ' + kind + ' request across restart', async t => {
    const { store, executor, job, start, original, read } = evidenceFixture(t, command);
    const admitted: string[] = [];
    const open = () => {
      const client = start();
      client.inbox = async (_room, event) => { admitted.push(event.event_id); };
      return client;
    };
    const first = open();
    first.raw = { next_batch: 'first', ...timeline([encrypted('$original'), encrypted('$done')]) };
    await first.run();
    for (let i = 0; i < 2; i++) {
      const waiting = open();
      await waiting.run();
      assert.deepEqual(admitted, ['$done']);
      assert.deepEqual(waiting.fetched, ['$original']);
    }
    const saved = () => JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!);
    assert.deepEqual(read().requests, {});
    const recovered = open();
    recovered.events.set('$original', original);
    await recovered.run();
    assert.deepEqual(admitted, ['$done', '$original']);
    assert.deepEqual(read().requests.$original, {
      dispatch: 'one', room, sender: bot, executor, job, message: 'send-run', ...command, started: 1000,
      result: { ended: 1100, event: '$done' },
    });
    assert.deepEqual(saved(), []);
  });
}

test('a late completion key records a candidate while the original is still awaiting decryption', async t => {
  const { start, original, read } = evidenceFixture(t);
  const first = start();
  first.events.delete('$done');
  first.raw = { next_batch: 'missing-both', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  const admitted: string[] = [];
  const open = () => {
    const client = start();
    client.inbox = async (_room, event) => { admitted.push(event.event_id); };
    return client;
  };
  await open().run();
  assert.deepEqual(admitted, ['$done']);
  await open().run();
  assert.deepEqual(admitted, ['$done']);
  const recovered = open();
  recovered.events.set('$original', original);
  await recovered.run();
  assert.deepEqual(admitted, ['$done', '$original']);
  assert.equal(read().requests.$original.result.event, '$done');
});

test('a deferred completion keeps priority across a full decryption retry batch', async t => {
  const { start, original, done, read, store } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'first', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  const storage = new SimpleFsStorageProvider(store.filePath);
  const pending = Array.from({ length: 49 }, (_, i) => reference('$pending' + i));
  storage.storeValue(JOURNAL, JSON.stringify([...pending, ...JSON.parse(storage.readValue(JOURNAL)!)]));
  const recovered = start();
  recovered.events.set('$original', original);
  await recovered.run();
  const later = start();
  later.events.set('$later', { ...done, event_id: '$later' });
  later.raw = { next_batch: 'later', ...timeline([encrypted('$later')]) };
  await later.run();
  assert.equal(read().requests.$original.result.event, '$done');
});

test('an original disproved earlier in the same retry pass cannot acquire a pending completion', async t => {
  const { start, original, read, store } = evidenceFixture(t);
  const first = start();
  first.events.delete('$done');
  first.raw = { next_batch: 'waiting', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  const recovered = start();
  recovered.events.set('$original', { ...original, content: { ...original.content, 'riftjack.dispatch': undefined } });
  await recovered.run();
  assert.deepEqual(JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!), []);
  assert.deepEqual(read().requests, {});
  assert.deepEqual(read().pending, {});
});

test('interrupted live timeline replay preserves ordinary delivery and the first verified completion', async t => {
  const ordinary: string[][] = [];
  for (const enabled of [false, true]) {
    const { start, original, done, store, read } = evidenceFixture(t);
    const batch = { next_batch: 'replayed', ...timeline(['$original', '$done', '$second', '$later'].map(encrypted)) };
    const seen: string[] = [];
    const open = () => {
      const client = start();
      if (!enabled) client.protocol = undefined;
      client.events.set('$second', { ...done, event_id: '$second' });
      client.events.set('$later', message('$later'));
      return client;
    };
    const first = open();
    first.inbox = async (_room, event) => {
      if (event.event_id === '$later') throw Error('Interrupted batch');
      seen.push(event.event_id);
    };
    first.raw = batch;
    await first.run();
    const storage = new SimpleFsStorageProvider(store.filePath);
    assert.equal(storage.getSyncToken(), null);
    assert.deepEqual(JSON.parse(storage.readValue(JOURNAL)!), [reference('$original')]);
    const replay = open();
    replay.events.set('$original', original);
    replay.fetchFailure = Error('Historical fetch unavailable');
    replay.inbox = async (_room, event) => { seen.push(event.event_id); };
    replay.raw = batch;
    await replay.run();
    ordinary.push(seen);
    if (enabled) assert.equal(read().requests.$original.result.event, '$done');
  }
  assert.deepEqual(ordinary[1], ordinary[0]);
});

test('a durable missing-original record admits a matching completion after Matrix storage loss', async t => {
  const { start, original, done, store, read } = evidenceFixture(t);
  const first = start();
  first.events.set('$other', { ...done, event_id: '$other', content: executorCompletion('$other-request', 'build') });
  first.raw = { next_batch: 'candidate-saved', ...timeline([encrypted('$original'), encrypted('$other')]) };
  await first.run();
  assert.ok(Object.keys(read().pending).length);
  renameSync(store.filePath, store.filePath + '.saved');
  const matching = start();
  matching.raw = { next_batch: 'after-loss', ...timeline([encrypted('$done')]) };
  await matching.run();
  const recovered = start();
  recovered.events.set('$original', original);
  recovered.raw = { next_batch: 'restored', ...timeline([encrypted('$original')]) };
  await recovered.run();
  assert.equal(read().requests.$original.result.event, '$done');
  assert.deepEqual(read().pending, {});
});

for (const tag of [undefined, 'a'.repeat(64)]) test('a recovered request with an ineligible dispatch tag releases its pending completion: ' + !!tag, async t => {
  const { start, original, read } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'waiting', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  assert.ok(read().pending.$original);
  const recovered = start(), admitted: string[] = [];
  recovered.events.set('$original', { ...original, content: { ...original.content, 'riftjack.dispatch': tag } });
  recovered.inbox = async (_room, event) => { admitted.push(event.event_id); };
  await recovered.run();
  assert.deepEqual(admitted, ['$original']);
  assert.deepEqual(read().requests, {});
  assert.deepEqual(read().pending, {});
});

test('bounded pending completions leave ordinary missing-key capacity available', async t => {
  const { start, done, store, original, read } = evidenceFixture(t);
  const first = start();
  const ids = Array.from({ length: 10 }, (_, i) => '$completion' + i);
  for (const [index, id] of ids.entries()) first.events.set(id, { ...done, event_id: id, content: {
    ...done.content, 'riftjack.executor_result': { ...done.content['riftjack.executor_result'], jobId: index ? 'build' : 'different' },
  } });
  first.raw = { next_batch: 'bounded', ...timeline(['$original', ...ids, '$other'].map(encrypted)) };
  await first.run();
  const saved = new SimpleFsStorageProvider(store.filePath);
  assert.equal(saved.getSyncToken(), 'bounded');
  assert.deepEqual(JSON.parse(saved.readValue(JOURNAL)!), [reference('$original'), reference('$other')]);
  assert.deepEqual(read().pending, { $original: { event: ids[1], ended: 1100 } });
  const recovered = start();
  recovered.events.set('$original', original);
  await recovered.run();
  assert.equal(read().requests.$original.result.event, ids[1]);
  assert.deepEqual(read().pending, {});
});

test('malformed encrypted requests and completions skip evidence access and checkpoint normally', async t => {
  const { store, ledger, start, original, done, read } = evidenceFixture(t);
  const checked: string[] = [];
  const client = start(async target => { checked.push(target); return true; });
  renameSync(ledger, ledger + '.saved');
  const malformed = [
    ...[{ timeoutSeconds: 0 }, { extra: 'unexpected' }].map(fields => ({
      ...original, content: { ...original.content, body: original.content.body.slice(0, -1) + ',' + JSON.stringify(fields).slice(1) },
    })),
    { ...done, content: { ...done.content, 'riftjack.executor_result': { request: '$original', reason: 'completed' } } },
    { ...done, content: { ...done.content, 'm.relates_to': { rel_type: 'm.reference', event_id: '$original' } } },
  ];
  const ids = malformed.map((_event, index) => '$invalid' + index);
  malformed.forEach((event, index) => client.events.set(ids[index], { ...event, event_id: ids[index] }));
  client.raw = { next_batch: 'after-invalid', ...timeline(['$original', ...ids].map(encrypted)) };
  let failure: unknown;
  client.once('worker.inbox_failure', error => { failure = error; });
  await client.run();
  assert.equal(failure, undefined);
  const saved = new SimpleFsStorageProvider(store.filePath);
  assert.equal(saved.getSyncToken(), 'after-invalid');
  assert.deepEqual(checked, []);
  assert.deepEqual(JSON.parse(saved.readValue(JOURNAL)!), [reference('$original')]);
});

test('restart rechecks a completion from an interrupted paused batch against the resumed dispatch', async t => {
  const { store, state, start, original, read } = evidenceFixture(t);
  const first = start();
  first.events.set('$original', original);
  first.raw = { next_batch: 'request-saved', ...timeline([encrypted('$original')]) };
  await first.run();
  const active = JSON.parse(readFileSync(state, 'utf8'));
  writeFileSync(state, JSON.stringify({ ...active, pause: true }));
  const batch = { next_batch: 'result-saved', ...timeline([encrypted('$done'), encrypted('$later')]) };
  const interrupted = start();
  interrupted.events.set('$later', message('$later'));
  interrupted.inbox = async (_room, event) => { if (event.event_id === '$later') throw Error('Interrupted batch'); };
  let failure: Error | undefined;
  interrupted.once('worker.inbox_failure', error => { failure = error; });
  interrupted.raw = batch;
  await interrupted.run();
  const checkpoint = () => new SimpleFsStorageProvider(store.filePath).getSyncToken();
  const row = () => read().requests.$original;
  assert.equal(failure?.message, 'Interrupted batch');
  assert.equal(checkpoint(), 'request-saved');
  assert.equal(row().result, undefined);
  writeFileSync(state, JSON.stringify(active));
  const resumed = start();
  resumed.events.set('$later', message('$later'));
  resumed.raw = batch;
  await resumed.run();
  assert.equal(checkpoint(), 'result-saved');
  assert.equal(row().result.event, '$done');
});

for (const interrupted of [false, true]) for (const order of ['same timeline', 'missing key', 'later timeline']) {
  test('a completion can precede its selected original, ' + order + ', interrupted=' + interrupted, async t => {
    const requestedRevision = 'a'.repeat(40);
    const { start, original, done, read, ledger, store } = evidenceFixture(t, { argv: ['/opt/build', requestedRevision] }, true, requestedRevision);
    const admitted: string[] = [];
    const open = () => {
      const client = start();
      client.events.set('$done', { ...done, content: executorCompletion('$original', 'build', 'failed') });
      client.inbox = async (_room, event) => { admitted.push(event.event_id); };
      return client;
    };
    const first = open();
    if (order === 'same timeline') first.events.set('$original', original);
    const ids = order === 'later timeline' ? ['$done'] : ['$done', '$original'];
    first.raw = { next_batch: 'before', ...timeline(ids.map(encrypted)) };
    if (interrupted) renameSync(ledger, ledger + '.saved');
    await first.run();
    assert.equal(new MatrixStorage(store.filePath).getSyncToken(), 'before');
    if (interrupted) {
      renameSync(ledger + '.saved', ledger);
      const recovered = open();
      assert.deepEqual(recovered.fetched, []);
    }
    if (order !== 'same timeline') {
      assert.deepEqual(read().pending.$original, { event: '$done', ended: 1100, outcome: 'failed' });
      assert.equal(dispatchOutcome(read(), 'one'), undefined);
      const next = open();
      next.events.set('$original', original);
      if (order === 'later timeline') next.raw = { next_batch: 'later', ...timeline([encrypted('$original')]) };
      await next.run();
    }
    assert.deepEqual(admitted, ['$done', '$original']);
    assert.deepEqual(read().pending, {});
    assert.equal(read().requests.$original.result?.event, '$done');
    assert.deepEqual(dispatchOutcome(read(), 'one'), { dispatch: 'one', requestedRevision, outcome: 'failed' });
    assert.deepEqual(JSON.parse(new MatrixStorage(store.filePath).readValue(JOURNAL) ?? '[]'), []);
  });
}

test('if both evidence writes fail, replay starts at the old checkpoint', async t => {
  const { start, original, read, store, ledger } = evidenceFixture(t);
  const client = start(), heads: unknown[] = [], failed: Error[] = [];
  client.events.set('$original', original);
  client.history = { heads: () => ({}), save: value => heads.push(value), since: 0 };
  client.on('worker.inbox_failure', error => failed.push(error));
  client.raw = { next_batch: 'recovered', ...timeline(['$original', '$done'].map(encrypted)) };
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === ledger || args[1] === ledger + '.pending') throw Error('Storage unavailable');
    rename(...args);
  });
  syncBuiltinESMExports();
  try { await client.run(); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(failed[0]?.message, 'Storage unavailable');
  assert.deepEqual(heads, []);
  assert.equal(new MatrixStorage(store.filePath).getSyncToken(), null);
  const resumed = start();
  resumed.events.set('$original', original);
  resumed.raw = client.raw;
  await resumed.run();
  assert.equal(new MatrixStorage(store.filePath).getSyncToken(), 'recovered');
  assert.equal(read().requests.$original.result.event, '$done');
});

test('plaintext cannot supply the original or the completion', async t => {
  const { start, original, done, read } = evidenceFixture(t);
  const client = start();
  client.raw = { next_batch: 'plaintext', ...timeline([original, done]) };
  await client.run();
  assert.deepEqual(read().requests, {});
  assert.deepEqual(read().pending, {});
});

test('a failed directory flush retains the checkpoint and request for restart', async t => {
  const { start, original, read, store } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'observed', ...timeline([encrypted('$original')]) };
  first.events.set('$original', original);
  const sync = fs.fsyncSync;
  const fault = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('Directory flush failed');
    sync(fd);
  });
  syncBuiltinESMExports();
  let failure: Error | undefined;
  first.once('worker.inbox_failure', error => { failure = error; });
  try {
    await first.run();
    assert.equal(failure?.message, 'Directory flush failed');
    assert.throws(start, /Directory flush failed/);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const checkpoint = () => new SimpleFsStorageProvider(store.filePath).getSyncToken();
  assert.equal(checkpoint(), null);
  const recovered = start();
  recovered.events.set('$original', original);
  recovered.raw = first.raw;
  await recovered.run();
  assert.equal(checkpoint(), 'observed');
  assert.deepEqual(Object.keys(read().requests), ['$original']);
});

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { bindExecutorInbox } from '../src/executor-main.js';
import type { ExecutorRunOptions } from '../src/executor-protocol.js';
import { bindCaseNotices, CASE_HANDOFF, CaseHandoffs } from '../src/case-handoffs.js';
import { ConversationLinks } from '../src/conversation-links.js';
import { linkedRoomMessages } from '../src/room-messages.js';
import { linkedToolsFixture, bot, peer, shared, owner } from './fixtures/linked-tools.js';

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
  nextBatches: Array<() => void> = [];
  remainingReadFailures = 0;
  protected override async requestOnce() {
    if (this.remainingReadFailures > 0) {
      this.remainingReadFailures--;
      throw Object.assign(Error('Synthetic disconnected read'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
    }
    return [];
  }
  protected override async waitForRetry() {}
  raw: any = { next_batch: 'next' };
  rawEvents = new Map<string, any>();
  fetchFailure?: Error;
  constructor(store: SimpleFsStorageProvider) {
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
    try { await super.processSync(raw, emit); } finally {
      const next = this.nextBatches.shift();
      if (next) next(); else this.stop();
    }
  }
  override async getRawEvent(_room: string, id: string): Promise<any> {
    this.fetched.push(id);
    if (this.fetchFailure) throw this.fetchFailure;
    return this.rawEvents.get(id) ?? encrypted(id);
  }
}

for (const linked of [true, false]) test('a decrypted echo after phase removal respects recipient link state: ' + linked, async t => {
  const f = linkedToolsFixture(t), store = storage(t);
  const reviewer = '@reader:example.com', home = '!reader:example.com', session = 'reader-session';
  const config = join(f.dir, 'links.json'), defaults = JSON.parse(readFileSync(config, 'utf8'));
  f.state.update(JSON.stringify([home, owner, null]), { codex: session });
  const accounts = [bot, peer, reviewer].map(userId => ({ userId, kind: 'codex' as const, name: userId, accessToken: 'test' }));
  const links = (enabled: boolean) => {
    const data = structuredClone(defaults);
    if (enabled) {
      data.agents.push({ bot: reviewer, owner, home, session });
      data.rooms.push({ room, owner, bots: [bot, reviewer] });
    }
    writeFileSync(config, JSON.stringify(data));
    return new ConversationLinks(config, join(f.dir, 'room-history.json'), accounts, f.state, owner);
  };
  const state = join(f.dir, 'active.json'), ledger = join(f.dir, 'case-handoff-ledger.json');
  const caseId = 'demo/0001_review', phase = { phase: 'proposal', from: bot, to: reviewer, room };
  const registry = (routes: typeof phase[], conversations: ConversationLinks) => {
    writeFileSync(join(f.dir, 'case-handoffs.json'), JSON.stringify({ state, room: shared, author: bot, coordinator: peer, phases: routes }));
    const handoffs = CaseHandoffs.load(f.dir)!;
    handoffs.validateParticipants((id, target) => !!conversations.agent(id) && !!conversations.room(id, target));
    return handoffs;
  };
  writeFileSync(ledger, '{}');
  writeFileSync(state, JSON.stringify({ active: { case: caseId, dispatch: 'one' } }));
  const body = 'Ready for review', id = '$late';
  const { grant } = registry([phase], links(true)).reserve(bot, room, reviewer,
    { case: caseId, phase: phase.phase, revision: 'a'.repeat(40) }, body);
  const updatedLinks = links(linked), current = registry([], updatedLinks);
  const client = new Client(store);
  let ordinary = 0;
  client.protocol = async () => { ordinary++; };
  bindCaseNotices(client, current, updatedLinks, reviewer, f.background, async () => true);
  client.events.set(id, { ...message(id), sender: bot, room_id: room,
    content: { msgtype: 'm.text', body, 'm.mentions': { user_ids: [reviewer] }, [CASE_HANDOFF]: grant } });
  client.raw = { next_batch: 'after-echo', ...timeline([encrypted(id)]) };
  await client.run();
  assert.equal(store.getSyncToken(), 'after-echo');
  const receipt = JSON.parse(readFileSync(ledger, 'utf8'))[grant.id];
  assert.equal(receipt.event ?? null, linked ? id : null);
  assert.equal(receipt.pending, undefined);
  assert.equal(ordinary, linked ? 0 : 1);
});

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

test('a corrupt decryption journal fails closed instead of silently resetting pending events', async t => {
  const store = storage(t);
  store.storeValue(JOURNAL, JSON.stringify([{ room, event: 'invalid' }]));
  const client = new Client(store);
  await assert.rejects(client.batch({}), /Invalid failed-decryption journal/);
});

function evidenceFixture(t: TestContext, command: ExecutorRunOptions = { argv: ['/bin/true'] }) {
  const store = storage(t), f = linkedToolsFixture(t);
  const state = join(f.dir, 'dispatch.json'), ledger = join(f.dir, 'case-compute-receipts.json');
  const executor = '@runner:example.com', job = 'build';
  const file = join(f.dir, 'links.json'), config = JSON.parse(readFileSync(file, 'utf8'));
  config.rooms.push({ room, owner, bots: [bot, peer], observers: [executor], executors: [executor] });
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(state, JSON.stringify({ active: { case: 'demo/0001_review', dispatch: 'one' } }));
  writeFileSync(join(f.dir, 'case-handoff-ledger.json'), '{}');
  writeFileSync(ledger, '{}');
  const pending = join(f.dir, 'case-compute-pending.json');
  writeFileSync(pending, '{}');
  writeFileSync(join(f.dir, 'case-handoffs.json'), JSON.stringify({ state, room: shared, author: bot, coordinator: peer,
    executorEvidence: { room, executor, requesters: [bot] } }));
  const body = '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: job, ...command });
  const original = { ...message('$original'), sender: bot, content: { msgtype: 'm.text', body,
    'riftjack.case_dispatch': CaseHandoffs.load(f.dir)!.evidenceTag(bot, room, body) } };
  const done = { ...message('$done'), sender: executor, origin_server_ts: 1100, content: { msgtype: 'm.notice', body: 'Done',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$original' }, 'm.mentions': { user_ids: [bot] },
    'riftjack.executor_result': { reason: 'completed', request: '$original', jobId: job } } };
  const start = (allowed = async (target: string) => target === room) => {
    const client = new Client(new SimpleFsStorageProvider(store.filePath));
    client.events.set('$done', done);
    const links = new ConversationLinks(file, join(f.dir, 'history.json'),
      [bot, peer].map(userId => ({ userId, kind: 'codex' as const, name: userId, accessToken: 'test' })), f.state, owner);
    const registry = CaseHandoffs.load(f.dir)!;
    registry.startEvidence();
    registry.validateEvidence(links);
    registry.validateParticipants((id, target) => !!links.agent(id) && !!links.room(id, target));
    registry.bindEvidence(client, bot, owner, allowed);
    bindCaseNotices(client, registry, links, bot, f.background, allowed);
    return client;
  };
  const verifiedFile = join(f.dir, 'case-compute-verified-' + createHash('sha256').update(bot).digest('hex') + '.json');
  return { store, state, ledger, pending, verifiedFile, executor, job, start, original, done, sessions: f.state };
}

for (const command of [{ argv: ['/bin/true'], sudo: true, cwd: 'project', timeoutSeconds: 30, wakeIntervalSeconds: 10 }, { sudoAction: 'inventory' }]) {
  const kind = command.sudoAction ? 'named action' : 'argv';
  test('a decrypted completion binds to its original ' + kind + ' request across restart', async t => {
    const { store, ledger, executor, job, start, original } = evidenceFixture(t, command);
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
    assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
    const recovered = open();
    recovered.events.set('$original', original);
    await recovered.run();
    assert.deepEqual(admitted, ['$done', '$original']);
    assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')).$original, {
      case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor, job, ...command, started: 1000,
      result: { body: 'Done', ended: 1100, event: '$done' },
    });
    assert.deepEqual(saved(), []);
  });
}

test('a late completion key records a candidate while the original is still awaiting decryption', async t => {
  const { start, original, ledger } = evidenceFixture(t);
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
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$original.result.event, '$done');
});

test('an earlier deferred completion keeps priority across a retry batch boundary', async t => {
  const { start, original, done, ledger, store } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'first', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  const storage = new SimpleFsStorageProvider(store.filePath);
  const pending = JSON.parse(storage.readValue(JOURNAL)!);
  storage.storeValue(JOURNAL, JSON.stringify([...Array.from({ length: 49 }, (_, i) => reference('$pending' + i)), ...pending]));
  const recovered = start();
  recovered.events.set('$original', original);
  await recovered.run();
  const row = () => JSON.parse(readFileSync(ledger, 'utf8')).$original;
  assert.ok(row());
  const later = start();
  later.events.set('$later', { ...done, event_id: '$later' });
  later.raw = { next_batch: 'later', ...timeline([encrypted('$later')]) };
  await later.run();
  await start().run();
  assert.equal(row().result.event, '$done');
});

test('interrupted live timeline replay preserves ordinary delivery and the first verified completion', async t => {
  const ordinary: string[][] = [];
  for (const enabled of [false, true]) {
    const { start, original, done, ledger, store } = evidenceFixture(t);
    const batch = { next_batch: 'replayed', ...timeline(['$original', '$done', '$second', '$later'].map(encrypted)) };
    const seen: string[] = [];
    const open = () => {
      const client = start();
      if (!enabled) client.evidence = undefined;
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
    if (enabled) assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$original.result.event, '$done');
  }
  assert.deepEqual(ordinary[1], ordinary[0]);
});

test('a durable missing-original record admits a matching completion after Matrix storage loss', async t => {
  const { start, original, done, ledger, store, pending } = evidenceFixture(t);
  const first = start();
  first.events.set('$earlier', { ...done, event_id: '$earlier', content: { ...done.content,
    'riftjack.executor_result': { ...done.content['riftjack.executor_result'], jobId: 'other' } } });
  first.raw = { next_batch: 'candidate-saved', ...timeline([encrypted('$original'), encrypted('$earlier')]) };
  await first.run();
  assert.ok(Object.keys(JSON.parse(readFileSync(pending, 'utf8'))).length);
  writeFileSync(store.filePath, '');
  const matching = start();
  matching.raw = { next_batch: 'after-loss', ...timeline([encrypted('$done')]) };
  await matching.run();
  const recovered = start();
  recovered.events.set('$original', original);
  recovered.raw = { next_batch: 'restored', ...timeline([encrypted('$original')]) };
  await recovered.run();
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$original.result.event, '$done');
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

for (const tag of [undefined, 'a'.repeat(64)]) test('a recovered request with an ineligible dispatch tag releases its pending completion: ' + !!tag, async t => {
  const { start, original, ledger, pending } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'waiting', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  assert.ok(JSON.parse(readFileSync(pending, 'utf8')).$original);
  const recovered = start(), admitted: string[] = [];
  recovered.events.set('$original', { ...original, content: { ...original.content, 'riftjack.case_dispatch': tag } });
  recovered.inbox = async (_room, event) => { admitted.push(event.event_id); };
  await recovered.run();
  assert.deepEqual(admitted, ['$original']);
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

test('an original already recovered in this retry pass cannot acquire a pending completion', async t => {
  const { start, original, pending, ledger, store } = evidenceFixture(t);
  const first = start();
  first.events.delete('$done');
  first.raw = { next_batch: 'waiting', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  const recovered = start(), admitted: string[] = [];
  recovered.events.set('$original', { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } });
  recovered.inbox = async (_room, event) => { admitted.push(event.event_id); };
  await recovered.run();
  assert.deepEqual(admitted, ['$original', '$done']);
  assert.deepEqual(JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!), []);
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

test('live verification remains known on the next sync despite an unavailable historical fetch', async t => {
  const { start, original, pending, ledger, store } = evidenceFixture(t);
  const client = start();
  client.raw = { next_batch: 'missing', ...timeline([encrypted('$original')]) };
  client.nextBatches.push(() => {
    client.events.set('$original', { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } });
    client.fetchFailure = Error('Historical fetch unavailable');
    client.raw = { next_batch: 'verified', ...timeline([encrypted('$original')]) };
  }, () => {
    assert.deepEqual(JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!), [reference('$original')]);
    client.raw = { next_batch: 'completion', ...timeline([encrypted('$done')]) };
  });
  await client.run();
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'completion');
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

test('a restarted requester retains verified-original status while ordinary recovery remains pending', async t => {
  const { start, original, pending, ledger, store, executor, verifiedFile, done, job } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'missing', ...timeline([encrypted('$original')]) };
  await first.run();
  const live = start();
  live.events.set('$original', { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } });
  live.fetchFailure = Error('Historical fetch unavailable');
  live.raw = { next_batch: 'verified', ...timeline([encrypted('$original')]) };
  await live.run();
  const journal = () => JSON.parse(new SimpleFsStorageProvider(store.filePath).readValue(JOURNAL)!);
  assert.deepEqual(journal(), [reference('$original')]);
  const verified = () => JSON.parse(readFileSync(verifiedFile, 'utf8'));
  assert.deepEqual(verified(), { room, executor, events: ['$original'] });
  // The missing key for a genuine request needs the one remaining slot.
  const entry = { case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor, job,
    result: { event: '$oldResult', body: 'Done', ended: 1050 } };
  writeFileSync(pending, JSON.stringify(Object.fromEntries(Array.from({ length: 999 }, (_, i) => ['$prior' + i, [entry]]))));
  const restarted = start(), admitted: string[] = [];
  restarted.events.set('$validResult', { ...done, event_id: '$validResult', content: { ...done.content,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$valid' },
    'riftjack.executor_result': { ...done.content['riftjack.executor_result'], request: '$valid' } } });
  restarted.fetchFailure = live.fetchFailure;
  restarted.inbox = async (_room, event) => { admitted.push(event.event_id); };
  restarted.raw = { next_batch: 'completion', ...timeline(['$done', '$valid', '$validResult'].map(encrypted)) };
  await restarted.run();
  assert.deepEqual(admitted, ['$done', '$validResult']);
  assert.deepEqual(new Set(journal().map((ref: { event: string }) => ref.event)), new Set(['$original', '$valid']));
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  const buffered = JSON.parse(readFileSync(pending, 'utf8'));
  assert.equal(buffered.$valid?.[0].result.event, '$validResult');
  assert.equal(buffered.$original, undefined);
  const recovered = start();
  recovered.events.set('$original', live.events.get('$original'));
  recovered.events.set('$valid', { ...original, event_id: '$valid' });
  await recovered.run();
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$valid.result.event, '$validResult');
  assert.deepEqual(journal(), []);
  assert.deepEqual(verified(), { room, executor, events: [] });
});

for (const state of ['untagged', 'paused', 'denied', 'ledger-error'] as const) {
  test('interrupted historical admission preserves the evidence disposition: ' + state, async t => {
    const { start, original, ledger, pending, state: stateFile, store } = evidenceFixture(t);
    const first = start();
    first.raw = { next_batch: 'before', ...timeline([encrypted('$original')]) };
    await first.run();
    const dispatch = readFileSync(stateFile, 'utf8');
    if (state === 'paused') writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(dispatch), pause: true }));
    const retry = start(async () => state !== 'denied');
    const recovered = state === 'untagged' ? { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } } : original;
    retry.events.set('$original', recovered);
    if (state === 'ledger-error') renameSync(ledger, ledger + '.saved');
    retry.inbox = async () => { throw Error('Interrupted ordinary admission'); };
    let failed: Error | undefined;
    retry.once('worker.inbox_failure', error => { failed = error; });
    await retry.run();
    assert.ok(failed);
    const previous = new SimpleFsStorageProvider(store.filePath);
    assert.equal(previous.getSyncToken(), 'before');
    assert.deepEqual(JSON.parse(previous.readValue(JOURNAL)!), [reference('$original')]);
    if (state === 'ledger-error') renameSync(ledger + '.saved', ledger);
    writeFileSync(stateFile, dispatch);
    const next = start(), admitted: string[] = [];
    next.inbox = async (_room, event) => { admitted.push(event.event_id); };
    next.fetchFailure = Error('Historical fetch unavailable');
    next.raw = { next_batch: 'after', ...timeline([encrypted('$done')]) };
    await next.run();
    assert.deepEqual(admitted, ['$done']);
    assert.equal(!!JSON.parse(readFileSync(pending, 'utf8')).$original, state !== 'untagged');
    const last = start();
    last.events.set('$original', recovered);
    last.inbox = async (_room, event) => { admitted.push(event.event_id); };
    await last.run();
    assert.deepEqual(admitted, ['$done', '$original']);
    const row = JSON.parse(readFileSync(ledger, 'utf8')).$original;
    assert.equal(row?.result?.event, state === 'untagged' ? undefined : '$done');
    assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
  });
}

for (const refetch of [true, false]) test('an interrupted room access check preserves evidence on in-process replay, refetch=' + refetch, async t => {
  const { start, original, ledger } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'missing', ...timeline([encrypted('$original')]) };
  await first.run();
  const client = start(async target => { await client.getRoomState(target); return true; });
  client.remainingReadFailures = 3;
  client.events.set('$original', original);
  client.nextBatches.push(() => {
    if (!refetch) client.fetchFailure = Error('Historical fetch unavailable');
    client.raw = { next_batch: 'completed', ...timeline([encrypted('$done')]) };
  });
  if (!refetch) client.nextBatches.push(() => {
    client.fetchFailure = undefined;
    client.raw = { next_batch: 'recovered' };
  });
  await client.run();
  assert.equal(client.remainingReadFailures, 0);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$original.result.event, '$done');
});

test('an unreadable JSON hint or a previous executor scope leaves a missing original eligible', async t => {
  for (const saved of ['{', JSON.stringify({ room, executor: '@previous:example.org', events: ['$original'] })]) {
    const { start, verifiedFile, pending } = evidenceFixture(t);
    const first = start();
    first.raw = { next_batch: 'before', ...timeline([encrypted('$original')]) };
    await first.run();
    writeFileSync(verifiedFile, saved);
    const next = start();
    next.raw = { next_batch: 'after', ...timeline([encrypted('$done')]) };
    await next.run();
    assert.equal(JSON.parse(readFileSync(pending, 'utf8')).$original[0].result.event, '$done');
  }
});

test('an interrupted evidence file write preserves the previous cache, Matrix token and retry journal', async t => {
  const { start, original, store, pending, verifiedFile, executor } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'missing', ...timeline([encrypted('$original')]) };
  await first.run();
  const recovered = { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } };
  const failed = start(), admitted: string[] = [];
  failed.events.set('$original', recovered);
  failed.inbox = async (_room, event) => { admitted.push(event.event_id); };
  const cacheBefore = JSON.stringify({ room, executor, events: [] });
  writeFileSync(verifiedFile, cacheBefore);
  const matrixBefore = readFileSync(store.filePath, 'utf8');
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (typeof args[0] === 'number' && typeof args[1] === 'string' && JSON.parse(args[1]).events?.includes('$original')) {
      write(args[0], args[1].slice(0, 10));
      throw Error('Disposition write interrupted');
    }
    write(...args);
  });
  syncBuiltinESMExports();
  let error: Error | undefined;
  failed.once('worker.inbox_failure', cause => { error = cause; });
  try { await failed.run(); } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(error?.message, 'Disposition write interrupted');
  assert.deepEqual(admitted, []);
  assert.equal(readFileSync(verifiedFile, 'utf8'), cacheBefore);
  assert.equal(readFileSync(store.filePath, 'utf8'), matrixBefore);
  const before = new SimpleFsStorageProvider(store.filePath);
  assert.equal(before.getSyncToken(), 'missing');
  assert.deepEqual(JSON.parse(before.readValue(JOURNAL)!), [reference('$original')]);
  const next = start();
  next.events.set('$original', recovered);
  next.inbox = failed.inbox;
  await next.run();
  assert.deepEqual(admitted, ['$original']);
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

test('bounded pending completions leave ordinary missing-key capacity available', async t => {
  const { start, done, pending, store, original, ledger } = evidenceFixture(t);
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
  const entries = JSON.parse(readFileSync(pending, 'utf8')).$original;
  assert.deepEqual(entries.map((entry: { result: { event: string } }) => entry.result.event), ids.slice(0, 8));
  const recovered = start(), writes: string[] = [];
  recovered.events.set('$original', original);
  const rename = fs.renameSync;
  const record = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === ledger || args[1] === pending) writes.push(args[1]);
    rename(...args);
  });
  syncBuiltinESMExports();
  try { await recovered.run(); } finally { record.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(writes, [ledger, pending]);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$original.result.event, ids[1]);
});

test('the instance-wide candidate limit allows existing originals and reclaims superseded dispatches', async t => {
  const { start, pending, state, done, executor, job } = evidenceFixture(t);
  const entry = { case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor, job };
  const full = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['$prior' + i,
    [{ ...entry, result: { event: '$old' + i, body: 'Done', ended: 1050 } }]]));
  writeFileSync(pending, JSON.stringify(full));
  const completion = (id: string, request: string) => ({ ...done, event_id: id, content: { ...done.content,
    'm.relates_to': { rel_type: 'm.thread', event_id: request },
    'riftjack.executor_result': { ...done.content['riftjack.executor_result'], request } } });
  const first = start();
  first.events.set('$forExisting', completion('$forExisting', '$prior0'));
  first.raw = { next_batch: 'full', ...timeline(['$original', '$done', '$forExisting'].map(encrypted)) };
  await first.run();
  const read = () => JSON.parse(readFileSync(pending, 'utf8'));
  const saved = read();
  assert.equal(Object.keys(saved).length, 1000);
  assert.equal(saved.$original, undefined);
  assert.deepEqual(saved.$prior0.map((v: { result: { event: string } }) => v.result.event), ['$old0', '$forExisting']);
  writeFileSync(state, JSON.stringify({ active: { case: entry.case, dispatch: 'two' } }));
  const next = start();
  next.raw = { next_batch: 'rollover', ...timeline([encrypted('$done')]) };
  await next.run();
  assert.deepEqual(Object.keys(read()), ['$original']);
  assert.equal(read().$original[0].dispatch, 'two');
  const restarted = start();
  restarted.events.set('$again', completion('$again', '$original'));
  restarted.raw = { next_batch: 'reopened', ...timeline([encrypted('$again')]) };
  await restarted.run();
  assert.deepEqual(read().$original.map((v: { result: { event: string } }) => v.result.event), ['$done', '$again']);
});

test('pending capacity is available to the current room, executor and all configured requesters', async t => {
  for (const previous of [{ room: '!previous:example.com' }, { executor: '@previous:example.com' }, { sender: '@previous:example.com' }]) {
    const { start, ledger, pending, store, executor, job } = evidenceFixture(t);
    const policyFile = join(dirname(ledger), 'case-handoffs.json'), policy = JSON.parse(readFileSync(policyFile, 'utf8'));
    policy.executorEvidence.requesters.push(peer);
    writeFileSync(policyFile, JSON.stringify(policy));
    const entry = { case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor, job,
      result: { event: '$priorResult', body: 'Done', ended: 1050 } };
    const full = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['$prior' + i, [{ ...entry, ...previous }]]));
    full.$prior0 = [{ ...entry, sender: peer }];
    writeFileSync(pending, JSON.stringify(full));
    const client = start(), admitted: string[] = [];
    client.inbox = async (_room, event) => { admitted.push(event.event_id); };
    client.raw = { next_batch: 'current-route', ...timeline(['$original', '$done'].map(encrypted)) };
    await client.run();
    const saved = JSON.parse(readFileSync(pending, 'utf8'));
    assert.equal(saved.$original?.[0].result.event, '$done');
    assert.deepEqual(saved.$prior0, [{ ...entry, sender: peer }]);
    assert.deepEqual(admitted, ['$done']);
    assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'current-route');
    assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  }
});

test('a current completion can reclaim a full candidate list from a previous executor', async t => {
  const { start, pending, job } = evidenceFixture(t);
  const old = Array.from({ length: 8 }, (_, i) => ({
    case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor: '@previous:example.com', job,
    result: { event: '$old' + i, body: 'Done', ended: 1050 },
  }));
  writeFileSync(pending, JSON.stringify({ $original: old }));
  const current = start();
  current.raw = { next_batch: 'current', ...timeline(['$original', '$done'].map(encrypted)) };
  await current.run();
  const saved = JSON.parse(readFileSync(pending, 'utf8')).$original;
  assert.deepEqual(saved.map((entry: { result: { event: string } }) => entry.result.event), ['$done']);
});

for (const tagged of [false, true]) test('an old executor candidate is checked against its exact original, tagged=' + tagged, async t => {
  const { start, original, ledger, pending, executor } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'candidate', ...timeline(['$original', '$done'].map(encrypted)) };
  await first.run();
  const saved = () => JSON.parse(readFileSync(pending, 'utf8'));
  const prior = saved().$original;
  assert.equal(prior[0].executor, executor);
  const replaceExecutor = (next: string) => {
    const dir = dirname(ledger), policyFile = join(dir, 'case-handoffs.json'), linksFile = join(dir, 'links.json');
    const policy = JSON.parse(readFileSync(policyFile, 'utf8')), links = JSON.parse(readFileSync(linksFile, 'utf8'));
    policy.executorEvidence.executor = next;
    const route = links.rooms.find((value: { room: string }) => value.room === room);
    route.executors = route.observers = [next];
    writeFileSync(policyFile, JSON.stringify(policy));
    writeFileSync(linksFile, JSON.stringify(links));
  };
  replaceExecutor('@next:example.com');
  const recovered = tagged ? original : { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } };
  const denied = start(async () => false);
  denied.events.set('$original', recovered);
  await denied.run();
  assert.deepEqual(saved().$original, prior);
  const next = start(), admitted: string[] = [];
  next.events.set('$original', recovered);
  next.inbox = async (_room, event) => { admitted.push(event.event_id); };
  next.raw = { next_batch: 'seen', ...timeline([encrypted('$original')]) };
  await next.run();
  assert.deepEqual(admitted, ['$original']);
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  assert.deepEqual(saved().$original, tagged ? prior : undefined);
  if (tagged) {
    replaceExecutor(executor);
    const restored = start();
    restored.events.set('$original', recovered);
    restored.raw = { next_batch: 'restored', ...timeline([encrypted('$original')]) };
    await restored.run();
    assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).$original.result.event, '$done');
  }
});

test('a configured linked worker tags and observes executor evidence without a private notification queue', async t => {
  const { sessions, store, ledger, done, executor, original } = evidenceFixture(t);
  const dir = dirname(ledger), worker = '@external:example.com', workerHome = '!external:example.com';
  const file = join(dir, 'links.json'), config = JSON.parse(readFileSync(file, 'utf8'));
  config.agents.push({ bot: worker, owner, home: workerHome, session: 'worker-session' });
  config.rooms.find((entry: { room: string }) => entry.room === room).bots.push(worker);
  writeFileSync(file, JSON.stringify(config));
  sessions.update(JSON.stringify([workerHome, owner, null]), { grok: 'worker-session' });
  const accounts = [bot, peer, worker].map(userId => ({ userId, kind: userId === worker ? 'grok' as const : 'codex' as const,
    name: userId, accessToken: 'test' }));
  const links = new ConversationLinks(file, join(dir, 'history.json'), accounts, sessions, owner);
  const policyFile = join(dir, 'case-handoffs.json'), policy = JSON.parse(readFileSync(policyFile, 'utf8'));
  policy.executorEvidence.requesters = [worker];
  writeFileSync(policyFile, JSON.stringify(policy));
  const registry = CaseHandoffs.load(dir)!;
  const canNotify = (id: string, target: string) => id !== worker && !!links.agent(id) && !!links.room(id, target);
  registry.validateEvidence(links);
  registry.validateParticipants(canNotify);
  const client = new Client(new SimpleFsStorageProvider(store.filePath));
  const allow = async (_target: string, sender: string) => sender === owner;
  const evidenceTag = registry.bindEvidence(client, worker, owner, allow);
  const context = { room: workerHome, event: { ...message('$home'), sender: owner },
    key: JSON.stringify([workerHome, owner, null]) };
  let sent: { body: string; 'riftjack.case_dispatch'?: string } | undefined;
  const action = linkedRoomMessages(links, worker, context, {
    allowed: allow, stopping: () => false, evidenceTag,
    send: async (_room, content) => { sent = content; return '$original'; },
  });
  await action({ action: 'send', room, id: 'run', text: original.content.body }, new AbortController().signal);
  assert.equal(typeof sent?.['riftjack.case_dispatch'], 'string');
  client.events.set('$original', { ...original, sender: worker, content: sent });
  client.events.set('$done', { ...done, content: { ...done.content, 'm.mentions': { user_ids: [worker] } } });
  const admitted: string[] = [];
  client.inbox = async (_room, event) => { admitted.push(event.event_id); };
  client.raw = { next_batch: 'worker', ...timeline(['$original', '$done'].map(encrypted)) };
  await client.run();
  assert.deepEqual(admitted, ['$original', '$done']);
  const receipt = JSON.parse(readFileSync(ledger, 'utf8')).$original;
  assert.equal(receipt.sender, worker);
  assert.equal(receipt.executor, executor);
  assert.equal(receipt.result.event, '$done');
  policy.executorEvidence.requesters = [bot];
  writeFileSync(policyFile, JSON.stringify(policy));
  const excluded = new Client(new SimpleFsStorageProvider(store.filePath));
  const ordinary = linkedRoomMessages(links, worker, context, {
    allowed: allow, stopping: () => false, evidenceTag: CaseHandoffs.load(dir)!.bindEvidence(excluded, worker, owner, allow),
    send: async (_room, content) => { sent = content; return '$ordinary'; },
  });
  await ordinary({ action: 'send', room, id: 'plain', text: original.content.body }, new AbortController().signal);
  assert.equal(sent?.['riftjack.case_dispatch'], undefined);
  assert.equal(excluded.evidence, undefined);
  writeFileSync(policyFile, JSON.stringify({ ...policy, author: worker, room }));
  assert.throws(() => CaseHandoffs.load(dir)!.validateParticipants(canNotify), /private notification support/);
});

test('a replaced pending file releases capacity when a previously unindexed original disproves its candidate', async t => {
  const { start, original, done, pending, ledger, store, executor, job } = evidenceFixture(t);
  const client = start(), admitted: string[] = [];
  const entry = { case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor, job,
    result: { event: '$other', body: 'Done', ended: 1050 } };
  const full = Object.fromEntries(Array.from({ length: 999 }, (_, i) => ['$prior' + i, [entry]]));
  full.$original = [entry];
  writeFileSync(pending + '.replaced', JSON.stringify(full));
  renameSync(pending + '.replaced', pending);
  client.events.set('$original', { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } });
  client.events.set('$done', { ...done, content: { ...done.content,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$new' },
    'riftjack.executor_result': { ...done.content['riftjack.executor_result'], request: '$new' } } });
  client.inbox = async (_room, event) => { admitted.push(event.event_id); };
  client.raw = { next_batch: 'replaced', ...timeline(['$original', '$new', '$done'].map(encrypted)) };
  await client.run();
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'replaced');
  assert.deepEqual(admitted, ['$original', '$done']);
  const saved = JSON.parse(readFileSync(pending, 'utf8'));
  assert.equal(saved.$original, undefined);
  assert.equal(saved.$new[0].result.event, '$done');
  assert.deepEqual(saved.$prior0, [entry]);
  assert.equal(Object.keys(saved).length, 1000);
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
});

test('missing pending storage holds a known original and lets unrelated malformed events through', async t => {
  const { start, original, pending, store } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'candidate', ...timeline(['$original', '$done'].map(encrypted)) };
  await first.run();
  const checked: string[] = [], admitted: string[] = [];
  const client = start(async target => { checked.push(target); return true; });
  renameSync(pending, pending + '.saved');
  client.events.set('$chat', message('$chat'));
  client.events.set('$original', { ...original, content: { ...original.content, 'riftjack.case_dispatch': undefined } });
  client.inbox = async (_room, event) => { admitted.push(event.event_id); };
  client.fetchFailure = Error('Historical fetch unavailable');
  client.raw = { next_batch: 'ordinary', ...timeline([encrypted('$chat')]) };
  client.nextBatches.push(() => { client.raw = { next_batch: 'held', ...timeline([encrypted('$original')]) }; });
  let failure: NodeJS.ErrnoException | undefined;
  client.once('worker.inbox_failure', error => { failure = error; });
  await client.run();
  assert.deepEqual(admitted, ['$chat']);
  assert.deepEqual(checked, [room]);
  assert.equal(failure?.code, 'ENOENT');
  const checkpoint = () => new SimpleFsStorageProvider(store.filePath).getSyncToken();
  assert.equal(checkpoint(), 'ordinary');
  const known = client.events.get('$original');
  renameSync(pending + '.saved', pending);
  const next = start();
  next.events.set('$original', known);
  next.raw = { next_batch: 'restored', ...timeline([encrypted('$original')]) };
  await next.run();
  assert.equal(checkpoint(), 'restored');
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

test('a configured atomic state replacement between open and stat supplies the new dispatch', t => {
  const { original, state, ledger } = evidenceFixture(t);
  const registry = CaseHandoffs.load(dirname(ledger))!;
  const tag = () => registry.evidenceTag(bot, room, original.content.body);
  const before = tag();
  writeFileSync(state + '.new', JSON.stringify({ active: { case: 'demo/0001_review', dispatch: 'replacement' } }));
  const open = fs.openSync;
  let replaced = false;
  const swap = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (!replaced && args[0] === state) { replaced = true; renameSync(state + '.new', state); }
    return fd;
  });
  syncBuiltinESMExports();
  let active;
  try { active = tag(); } finally { swap.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(replaced, true);
  assert.equal(active, tag());
  assert.notEqual(active, before);
});

test('no active state file preserves ordinary delivery and leaves executor evidence inactive', async t => {
  const { start, original, done, state, ledger, store } = evidenceFixture(t);
  renameSync(state, state + '.saved');
  const registry = CaseHandoffs.load(dirname(ledger))!;
  assert.equal(registry.evidenceTag(bot, room, original.content.body), undefined);
  const client = start(), admitted: string[] = [];
  client.events.set('$original', original);
  client.events.set('$done', done);
  client.inbox = async (_room, event) => { admitted.push(event.event_id); };
  client.raw = { next_batch: 'inactive', ...timeline(['$original', '$done'].map(encrypted)) };
  await client.run();
  assert.deepEqual(admitted, ['$original', '$done']);
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'inactive');
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), {});
  writeFileSync(state, '{');
  assert.throws(() => CaseHandoffs.load(dirname(ledger)), SyntaxError);
});

test('completed receipt replay skips an unchanged unrelated pending file and detects its replacement', async t => {
  const { start, original, done, pending, ledger, executor, job } = evidenceFixture(t);
  const first = start();
  first.events.set('$original', original);
  first.raw = { next_batch: 'completed', ...timeline(['$original', '$done'].map(encrypted)) };
  await first.run();
  const receipt = readFileSync(ledger, 'utf8');
  assert.equal(JSON.parse(receipt).$original.result.event, '$done');
  const entry = { case: 'demo/0001_review', dispatch: 'one', room, sender: bot, executor, job,
    result: { event: '$other', body: 'Done', ended: 1050 } };
  const unrelated = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['$other' + i, [entry]]));
  writeFileSync(pending, JSON.stringify(unrelated));
  const registry = CaseHandoffs.load(dirname(ledger))!;
  registry.startEvidence();
  const replay = () => registry.observeEvidence(bot, room, done, async () => true);
  const waiting = { ...done, event_id: '$waitingResult', content: { ...done.content,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$waiting' },
    'riftjack.executor_result': { ...done.content['riftjack.executor_result'], request: '$waiting' } } };
  await registry.observeEvidence(bot, room, waiting, async () => true, () => true);
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).$waiting[0].result.event, '$waitingResult');
  const identity = fs.statSync(pending), read = fs.readFileSync;
  let reads = 0;
  const count = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    if (typeof args[0] === 'number' && fs.fstatSync(args[0]).ino === identity.ino) reads++;
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    await registry.observeEvidence(bot, room, message('$chat'), async () => true);
    for (let i = 0; i < 10; i++) await replay();
    assert.equal(reads, 0);
  } finally { count.mock.restore(); syncBuiltinESMExports(); }
  renameSync(pending, pending + '.saved');
  await assert.rejects(replay(), { code: 'ENOENT' });
  writeFileSync(pending, JSON.stringify({ ...unrelated, $original: [entry] }));
  await replay();
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), unrelated);
  assert.equal(readFileSync(ledger, 'utf8'), receipt);
});

test('restart cleans the pending candidate after committing its receipt', async t => {
  const { start, original, pending, ledger, store } = evidenceFixture(t);
  const first = start();
  first.raw = { next_batch: 'candidate-saved', ...timeline([encrypted('$original'), encrypted('$done')]) };
  await first.run();
  const interrupted = start();
  interrupted.events.set('$original', original);
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === pending) throw Error('Pending cleanup interrupted');
    rename(...args);
  });
  syncBuiltinESMExports();
  try {
    let failure: Error | undefined;
    interrupted.once('worker.inbox_failure', error => { failure = error; });
    await interrupted.run();
    assert.equal(failure?.message, 'Pending cleanup interrupted');
  } finally { fail.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'candidate-saved');
  const receipt = readFileSync(ledger, 'utf8');
  assert.equal(JSON.parse(receipt).$original.result.event, '$done');
  assert.ok(JSON.parse(readFileSync(pending, 'utf8')).$original);
  const recovered = start();
  recovered.events.set('$original', original);
  await recovered.run();
  assert.equal(readFileSync(ledger, 'utf8'), receipt);
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), {});
});

test('malformed encrypted requests and completions skip evidence access and checkpoint normally', async t => {
  const { store, ledger, start, original, done } = evidenceFixture(t);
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
  const { store, state, ledger, start, original } = evidenceFixture(t);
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
  const row = () => JSON.parse(readFileSync(ledger, 'utf8')).$original;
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

test('post-lock recovery reclaims an interrupted evidence write and replays the committed ledger', async t => {
  const { start, original, ledger, store } = evidenceFixture(t);
  const old = JSON.stringify({ $previous: { case: 'demo/0001_review', dispatch: 'past', job: 'previous' } });
  writeFileSync(ledger, old);
  const unrelated = ledger + '.backup';
  writeFileSync(unrelated, old);
  const first = start();
  first.events.set('$original', original);
  first.raw = { next_batch: 'replayed', ...timeline([encrypted('$original')]) };
  let orphan = '', error: Error | undefined;
  first.once('worker.inbox_failure', reason => { error = reason; });
  const rename = fs.renameSync, remove = fs.rmSync;
  const interrupt = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === ledger) { orphan = String(args[0]); throw Error('Interrupted before rename'); }
    rename(...args);
  });
  const leaveTemp = t.mock.method(fs, 'rmSync', (...args: Parameters<typeof remove>) => {
    if (args[0] !== orphan) remove(...args);
  });
  syncBuiltinESMExports();
  try { await first.run(); } finally { interrupt.mock.restore(); leaveTemp.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(error?.message, 'Interrupted before rename');
  assert.equal(readFileSync(ledger, 'utf8'), old);
  assert.ok(JSON.parse(readFileSync(orphan, 'utf8')).$original);
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), null);
  const inspected = CaseHandoffs.load(dirname(ledger))!;
  assert.ok(fs.existsSync(orphan));
  inspected.startEvidence();
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(readFileSync(unrelated, 'utf8'), old);
  assert.equal(readFileSync(ledger, 'utf8'), old);
  const recovered = start();
  recovered.events.set('$original', original);
  recovered.raw = first.raw;
  await recovered.run();
  const saved = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.ok(saved.$original);
  assert.deepEqual(saved.$previous, JSON.parse(old).$previous);
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'replayed');
});

test('a compute ledger directory flush failure holds the sync checkpoint', async t => {
  const { store, ledger, start, original } = evidenceFixture(t);
  const first = start();
  first.events.set('$original', original);
  first.raw = { next_batch: 'request-saved', ...timeline([encrypted('$original')]) };
  // The next process may already have inspected its configuration while the
  // previous process still holds the instance lock and is writing this receipt.
  const standby = CaseHandoffs.load(dirname(ledger))!;
  const fsync = fs.fsyncSync;
  const flush = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('Directory flush failed');
    fsync(fd);
  });
  syncBuiltinESMExports();
  try {
    let failure: Error | undefined;
    first.once('worker.inbox_failure', error => { failure = error; });
    await first.run();
    assert.equal(failure?.message, 'Directory flush failed');
    assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), null);
    assert.throws(() => standby.startEvidence(), /Directory flush failed/);
  } finally { flush.mock.restore(); syncBuiltinESMExports(); }
  const recovered = start();
  recovered.events.set('$original', original);
  recovered.raw = first.raw;
  await recovered.run();
  assert.equal(new SimpleFsStorageProvider(store.filePath).getSyncToken(), 'request-saved');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(ledger, 'utf8'))), ['$original']);
});

for (const missing of ['ledger', 'pending'] as const) test('a missing compute file preserves the checkpoint: ' + missing, async t => {
  const fixture = evidenceFixture(t, { argv: ['/bin/true'], sudo: false });
  const { store, ledger, start, original } = fixture, file = fixture[missing];
  const first = start();
  first.events.set('$original', original);
  first.raw = { next_batch: 'request-saved', ...timeline([encrypted('$original')]) };
  await first.run();
  const checkpoint = () => new SimpleFsStorageProvider(store.filePath).getSyncToken();
  assert.equal(checkpoint(), 'request-saved');
  const row = () => JSON.parse(readFileSync(ledger, 'utf8')).$original;
  assert.ok(row());
  const replay = async (client: Client) => {
    let failure: NodeJS.ErrnoException | undefined;
    client.once('worker.inbox_failure', error => { failure = error; });
    client.raw = { next_batch: 'completion-saved', ...timeline([encrypted('$done')]) };
    await client.run();
    return failure;
  };
  const interrupted = start();
  renameSync(file, file + '.saved');
  assert.throws(() => start(), { code: 'ENOENT' });
  assert.equal((await replay(interrupted))?.code, 'ENOENT');
  assert.equal(checkpoint(), 'request-saved');
  renameSync(file + '.saved', file);
  assert.equal(await replay(start()), undefined);
  assert.equal(checkpoint(), 'completion-saved');
  assert.equal(row().result.event, '$done');
  assert.equal(row().sudo, false);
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

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, symlinkSync, linkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTasks, handoffNotice } from '../src/background-tasks.js';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { CASE_HANDOFF, linkedCaseNotices, isHandoff, CaseHandoffs } from '../src/case-handoffs.js';

const author = '@author:example.com', coordinator = '@coordinator:example.com', room = '!reports:example.com';
const active = { case: 'demo/0001_report', dispatch: 'demo-dispatch' };
const home = { room: '!home:example.com', sender: '@owner:example.com', key: 'demo', session: 'demo-session' };
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'active.json'), ledger = join(dir, 'ledger.json');
  const save = (data: unknown) => writeFileSync(state, JSON.stringify(data));
  save({ active });
  writeFileSync(ledger, '{}', { flag: 'wx' });
  const reload = () => new CaseHandoffs({ state, coordinator, author, room }, ledger);
  return { reload, save, ledger, dir, records: () => JSON.parse(readFileSync(ledger, 'utf8')) };
}
const report = { case: active.case, phase: 'report', revision: A } as const;
const correction = { ...report, phase: 'correction' } as const;
const revised = { ...report, phase: 'revised-report', revision: B } as const;

test('first revision occupies one durable slot for this dispatch', t => {
  const f = fixture(t), h = f.reload();
  for (const request of [report, correction, revised]) {
    const [from, to] = request.phase === 'correction' ? [coordinator, author] : [author, coordinator];
    const entry = h.reserve(from, room, to, request, 'Report note');
    h.confirm(entry.grant.id, '$' + request.phase);
  }
  assert.ok(f.records()['case-e25f8b702a71880ffa2ef3623d697f94a4eb8bbb0272ac36f2b3be39b2c61174']);
  assert.throws(() => f.reload().reserve(author, room, coordinator, { ...revised, revision: C }, 'Another report'), /already reserved/);
  assert.throws(() => h.reserve(author, room, coordinator, revised, 'Changed'), /already reserved/);
  assert.equal(f.reload().reserve(author, room, coordinator, revised, 'Report note').event, '$revised-report');
});

test('handoff metadata and actual event route must match an active reservation', t => {
  const f = fixture(t), h = f.reload();
  for (const bad of [{ ...report, round: 2 },
    { ...revised, extra: true }, { ...revised, revision: 'abc1234' }]) assert.equal(isHandoff(bad), false);
  assert.throws(() => h.reserve(coordinator, room, author, report, 'Initial'));
  assert.throws(() => h.reserve(author, '!wrong:test', coordinator, report, 'Initial'));
  const r = h.reserve(author, room, coordinator, report, 'Initial');
  const content = { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant };
  const event = { room_id: room, type: 'm.room.message', event_id: '$initial', sender: author, content };
  const reject = () => assert.fail('Unexpected authenticated notice');
  for (const c of [{ ...content, 'm.mentions': { user_ids: [coordinator], room: true } }, { ...content, body: 'Changed' }, { ...content, [CASE_HANDOFF]: undefined }, { ...content, body: JSON.stringify(r.grant) },
    ...[[], [author], [coordinator, coordinator]].map(user_ids => ({ ...content, 'm.mentions': { user_ids } }))]) {
    h.receive(room, coordinator, { ...event, content: c }, home);
  }
  h.receive(room, coordinator, { ...event, sender: coordinator }, home);
  h.receive('!wrong:test', coordinator, event, home);
  assert.equal(h.pendingRoom(coordinator), undefined);
  for (const state of [{ active, pause: 'paused' }, { active: { ...active, dispatch: 'replacement' } }]) {
    f.save(state);
    h.receive(room, coordinator, event, home);
    h.deliverPending(coordinator, home, reject);
    assert.throws(() => h.recheck(r));
  }
});

test('a saturated notification queue permits sync checkpointing and admits one notice after restart', async t => {
  const f = fixture(t), h = f.reload();
  const target = { room: '!home:example.com', sender: '@owner:example.com', key: 'demo', session: 'demo-session' };
  const path = join(f.dir, 'background.json');
  const tasks = new BackgroundTasks(path, f.dir);
  const notify = (id: string, text: string) => tasks.notify(id, target, text, { group: id, progress: false });
  for (let i = 0; i < 100; i++) notify('other-' + i, 'Waiting');
  const grant = h.reserve(author, room, coordinator, report, 'Initial').grant;
  const event = { type: 'm.room.message', room_id: room, sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant } };
  const storage = new SimpleFsStorageProvider(join(f.dir, 'sync.json'));
  storage.setSyncToken('previous');
  class Client extends MessageMatrixClient {
    run() { return this.startSyncInternal(); }
    protected override async doSync() { return { next_batch: 'next' }; }
    protected override async processSync(_raw: unknown, emit: any) {
      await emit('room.decrypted_event', room, event);
      await emit('room.message', room, event);
      await emit('room.message', room, { ...event, event_id: '$next', content: { body: 'Later' } });
      this.stop();
    }
  }
  const client = new Client('https://matrix.example.com', 'fixture', storage);
  client.protocol = async () => { h.receive(room, coordinator, event, target); h.deliverPending(coordinator, target, notify); };
  let later = false;
  client.inbox = async (_room, message) => { if (message.event_id === '$next') later = true; };
  await client.run(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.getSyncToken(), 'next');
  assert.equal(later, true);
  assert.equal(f.records()[grant.id].event, '$initial');
  tasks.cancelNotifications('other-0', target);
  const restored = new BackgroundTasks(path, f.dir);
  const admit = (id: string, text: string) => restored.notify(id, target, text, { group: id, progress: false });
  assert.throws(() => f.reload().deliverPending(coordinator, target, (id, text) => {
    admit(id, text);
    throw new Error('Interrupted after background journal write');
  }), /Interrupted/);
  const reopened = new BackgroundTasks(path, f.dir);
  f.reload().deliverPending(coordinator, target, (id, text) => reopened.notify(id, target, text, { group: id, progress: false }));
  f.reload().deliverPending(coordinator, target, admit);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.watches.filter((w: { id: string }) => w.id === grant.id).length, 1);
});

test('operator handoff files stay outside default and newly selected workspaces', t => {
  const f = fixture(t), workspace = join(f.dir, 'workspace');
  mkdirSync(workspace);
  const state = join(f.dir, 'active.json'), ledger = join(f.dir, 'ledger.json');
  const config = join(f.dir, 'case-handoffs.json');
  writeFileSync(config, JSON.stringify({ state, coordinator, author, room }));
  const h = f.reload();
  h.assertOutsideWorkspace(workspace);
  assert.throws(() => h.assertOutsideWorkspace(f.dir), /workspace/);
  const writable = join(workspace, 'approval.json');
  writeFileSync(writable, JSON.stringify({ active }));
  const link = join(f.dir, 'state-link');
  symlinkSync(writable, link);
  const viaLink = new CaseHandoffs({ state: link, coordinator, author, room }, ledger);
  assert.throws(() => viaLink.assertOutsideWorkspace(workspace), /workspace/);
});

test('replacement opens its pending index only when it starts delivering', t => {
  const f = fixture(t), previous = f.reload(), next = f.reload();
  const r = previous.reserve(author, room, coordinator, report, 'Initial');
  previous.receive(room, coordinator, { type: 'm.room.message', sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant } }, home);
  assert.equal(next.pendingRoom(coordinator), room);
});

test('persisted receipt-keyed notifications recheck authority on background delivery', async t => {
  for (const paused of [true, false]) await t.test(paused ? 'paused' : 'active', async t => {
    const f = fixture(t), h = f.reload(), path = join(f.dir, 'background.json');
    const r = h.reserve(author, room, coordinator, report, 'Initial');
    h.confirm(r.grant.id, '$initial');
    new BackgroundTasks(path, f.dir).notify(r.grant.id, home, 'Initial', { group: r.grant.id, progress: false }, 'Report handoff');
    if (paused) f.save({ active, pause: 'paused' });
    let count = 0;
    await new BackgroundTasks(path, f.dir).pump({
      valid: w => !handoffNotice(w) || h.validNotice(coordinator, w.id),
      deliver: async (_w, _e, admitted, ready) => { if (!ready()) return false; admitted(); count++; return true; },
      report: err => { throw err; },
    });
    assert.equal(count, paused ? 0 : 1);
  });
});

test('queue inspection shows handoff status without its authenticated content', t => {
  const f = fixture(t), tasks = new BackgroundTasks(join(f.dir, 'background.json'), f.dir);
  const id = f.reload().reserve(author, room, coordinator, report, 'Initial').grant.id;
  tasks.notify(id, home, 'Authenticated handoff body', { group: id, progress: false }, 'Report handoff');
  const action = (action: string) => JSON.parse(tasks.action({ action }, home, new AbortController().signal));
  const [waiting] = action('list');
  assert.equal(waiting.id, id);
  assert.equal(waiting.message, undefined);
  tasks.cancelNotifications(id, home);
  const [cancelled] = action('history').items;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.message, undefined);
});

test('operator files are read through a single-link regular file descriptor', t => {
  const f = fixture(t), h = f.reload(), workspace = join(f.dir, 'workspace');
  mkdirSync(workspace);
  h.assertOutsideWorkspace(workspace);
  linkSync(join(f.dir, 'active.json'), join(workspace, 'alias'));
  assert.throws(() => h.prepare(author, room, coordinator, report, 'Initial'), /regular file/);
});

test('a failed ledger lookup leaves echo and pending recovery retryable', t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(author, room, coordinator, report, 'Initial');
  const event = { type: 'm.room.message', room_id: room, sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant } };
  h.receive(room, coordinator, event, home);
  const parent = join(f.dir, 'volume');
  writeFileSync(parent, '');
  const restored = new CaseHandoffs({ state: join(f.dir, 'active.json'), coordinator, author, room }, join(parent, 'ledger.json'));
  assert.throws(() => restored.pendingRoom(coordinator), { code: 'ENOTDIR' });
  assert.throws(() => restored.receive(room, coordinator, event, home), { code: 'ENOTDIR' });
  rmSync(parent);
  symlinkSync(f.dir, parent);
  assert.equal(restored.pendingRoom(coordinator), room);
});

test('restoring an established ledger lets a deferred echo checkpoint and deliver exactly once', async t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(author, room, coordinator, report, 'Initial');
  const event = { type: 'm.room.message', room_id: room, sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant } };
  renameSync(f.ledger, f.ledger + '.saved');
  const restored = f.reload();
  assert.throws(() => restored.pendingRoom(coordinator), { code: 'ENOENT' });
  const storage = new SimpleFsStorageProvider(join(f.dir, 'sync.json'));
  storage.setSyncToken('previous');
  class EchoClient extends MessageMatrixClient {
    run() { return this.startSyncInternal(); }
    protected override async doSync() { return { next_batch: 'next' }; }
    protected override async processSync(_raw: unknown, emit: any) {
      await emit('room.decrypted_event', room, event);
      await emit('room.message', room, event);
      this.stop();
    }
  }
  async function replay() {
    const client = new EchoClient('https://matrix.example.com', 'fixture', storage);
    client.protocol = async () => { restored.receive(room, coordinator, event, home); };
    let failure: NodeJS.ErrnoException | undefined;
    client.once('worker.inbox_failure', error => { failure = error; });
    await client.run();
    await new Promise(resolve => setImmediate(resolve));
    return failure;
  }
  assert.equal((await replay())?.code, 'ENOENT');
  assert.equal(storage.getSyncToken(), 'previous');
  assert.throws(() => restored.reserve(author, room, coordinator, report, 'Initial'), { code: 'ENOENT' });
  renameSync(f.ledger + '.saved', f.ledger);
  assert.equal(await replay(), undefined);
  assert.equal(storage.getSyncToken(), 'next');
  const notices: string[] = [];
  for (const recipient of [restored, f.reload()]) {
    recipient.receive(room, coordinator, event, home);
    recipient.deliverPending(coordinator, home, id => notices.push(id));
  }
  assert.deepEqual(notices, [r.grant.id]);
});

test('the final send check requires the reserved slot and its original contents', t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(author, room, coordinator, report, 'Initial');
  writeFileSync(f.ledger, '{}');
  assert.throws(() => h.recheck(r));
  writeFileSync(f.ledger, JSON.stringify({ [r.grant.id]: { ...r, textHash: 'changed' } }));
  assert.throws(() => h.recheck(r));
  writeFileSync(f.ledger, JSON.stringify({ [r.grant.id]: r }));
  h.recheck(r);
});

test('configured startup requires the operator ledger and leaves it intact', t => {
  const f = fixture(t), ledger = join(f.dir, 'case-handoff-ledger.json');
  assert.equal(CaseHandoffs.load(f.dir), undefined);
  writeFileSync(join(f.dir, 'case-handoffs.json'), JSON.stringify({ state: join(f.dir, 'active.json'), coordinator, author, room }));
  assert.throws(() => CaseHandoffs.load(f.dir), { code: 'ENOENT' });
  assert.throws(() => readFileSync(ledger), { code: 'ENOENT' });
  writeFileSync(ledger, '[]');
  assert.throws(() => CaseHandoffs.load(f.dir), /ledger/);
  writeFileSync(ledger, '{}');
  assert.equal(CaseHandoffs.load(f.dir)?.room, room);
  assert.equal(readFileSync(ledger, 'utf8'), '{}');
});

test('the prepared transaction pins the reservation to its dispatch', t => {
  const f = fixture(t), h = f.reload();
  const prepared = h.prepare(author, room, coordinator, report, 'Initial');
  f.save({ active: { ...active, dispatch: 'next-dispatch' } });
  assert.throws(() => h.reserve(author, room, coordinator, report, 'Initial', prepared.grant.id), /dispatch/);
  assert.deepEqual(f.records(), {});
});

test('operator authority rejects intermediate workspace symlinks', t => {
  const f = fixture(t), workspace = join(f.dir, 'workspace');
  mkdirSync(workspace);
  symlinkSync('../active.json', join(workspace, 'approval'));
  const indirect = join(f.dir, 'state-link');
  symlinkSync('workspace/approval', indirect);
  const registry = new CaseHandoffs({ state: indirect, coordinator, author, room }, f.ledger);
  assert.throws(() => registry.assertOutsideWorkspace(workspace), /workspace/);
});

test('a verified echo survives a pause through restart', t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(author, room, coordinator, report, 'Initial');
  f.save({ active, pause: 'paused' });
  h.receive(room, coordinator, { type: 'm.room.message', sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant } }, home);
  assert.equal(f.records()[r.grant.id].event, '$initial');
  const held = f.reload();
  held.deliverPending(coordinator, home, () => assert.fail('Paused notice was delivered'));
  assert.equal(held.pendingRoom(coordinator), room);
  f.save({ active });
  const notices: string[] = [];
  f.reload().deliverPending(coordinator, home, id => notices.push(id));
  assert.deepEqual(notices, [r.grant.id]);
});

test('private-room access gates notification delivery independently of echo admission', async t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(author, room, coordinator, report, 'Initial');
  let accessible = false;
  const calls: string[] = [];
  const connect = () => linkedCaseNotices(f.reload(), coordinator, home,
    async target => target !== home.room || accessible, id => calls.push(id));
  const recipient = connect();
  recipient.receive(room, { type: 'm.room.message', sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant } });
  await recipient.flush();
  assert.equal(f.records()[r.grant.id].event, '$initial');
  assert.equal(calls.length, 0);
  f.save({ active, pause: 'paused' });
  let roomChecks = 0;
  const paused = linkedCaseNotices(f.reload(), coordinator, home, async () => { roomChecks++; return true; }, id => calls.push(id));
  await paused.flush();
  assert.equal(roomChecks, 0);
  assert.deepEqual(calls, []);
  f.save({ active });
  accessible = true;
  await connect().flush();
  await connect().flush();
  assert.deepEqual(calls, [r.grant.id]);
});

test('unreadable authority holds only the affected queued notice', async t => {
  const f = fixture(t), h = f.reload(), path = join(f.dir, 'background.json');
  const r = h.reserve(author, room, coordinator, report, 'Initial');
  h.confirm(r.grant.id, '$initial');
  const tasks = new BackgroundTasks(path, f.dir);
  tasks.notify(r.grant.id, home, 'Initial', { group: r.grant.id, progress: false });
  tasks.notify('other', home, 'Ordinary', { group: 'other', progress: false });
  const calls: string[] = [];
  const pump = () => tasks.pump({
    valid: w => !handoffNotice(w) || h.validNotice(coordinator, w.id),
    deliver: async (w, _e, admitted, ready) => { if (!ready()) return false; admitted(); calls.push(w.id); return true; },
    report: err => { throw err; },
  });
  const original = readFileSync(f.ledger);
  writeFileSync(f.ledger, '{');
  await pump();
  assert.deepEqual(calls, ['other']);
  writeFileSync(f.ledger, original);
  await pump();
  assert.deepEqual(calls, ['other', r.grant.id]);
});

test('all three slots bind an immutable grant, transaction, revision and body', t => {
  const f = fixture(t), confirmed: string[] = [];
  for (const [i, request] of [report, correction, revised].entries()) {
    const [from, to] = request.phase === 'correction' ? [coordinator, author] : [author, coordinator];
    const h = f.reload(), previous = i ? f.records() : {};
    const prepared = h.prepare(from, room, to, request, 'Exact body');
    const entry = h.reserve(from, room, to, request, 'Exact body', prepared.grant.id);
    assert.deepEqual(entry.grant, prepared.grant);
    h.confirm(entry.grant.id, '$slot' + i);
    const reloaded = f.reload();
    assert.equal(reloaded.reserve(from, room, to, request, 'Exact body').event, '$slot' + i);
    assert.throws(() => reloaded.reserve(from, room, to, request, 'Other body'));
    assert.throws(() => reloaded.reserve(from, room, to, { ...request, revision: 'd'.repeat(40) }, 'Exact body'));
    f.save({ active, pause: 'paused' });
    assert.throws(() => reloaded.recheck(entry));
    f.save({ active });
    reloaded.recheck(entry);
    const records = f.records();
    for (const id of confirmed) assert.deepEqual(records[id], previous[id]);
    assert.deepEqual(records[entry.grant.id].grant, entry.grant);
    confirmed.push(entry.grant.id);
  }
  assert.equal(new Set(confirmed).size, 3);
});

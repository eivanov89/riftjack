import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs, { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, symlinkSync, linkSync, renameSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTasks, handoffNotice } from '../src/background-tasks.js';
import { Bridge } from '../src/bridge.js';
import { retryUnsentInput } from '../src/input-delivery.js';
import { isPrivateRoom } from '../src/private-room.js';
import { State } from '../src/state.js';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { LINKED_HANDOFF, linkedNotices, isHandoff, LinkedHandoffs } from '../src/linked-handoffs.js';

import { linkedRoomMessages, roomMessageDelivery } from '../src/room-messages.js';
import { DeliveryReceipts } from '../src/delivery-receipts.js';
import * as linked from './fixtures/linked-tools.js';

const alice = '@alice:example.com', bob = '@bob:example.com', room = '!shared:example.com';
const active = { dispatch: 'demo-dispatch', from: alice };
const handoff = { dispatch: active.dispatch };
const home = { room: '!home:example.com', sender: '@owner:example.com', key: 'demo', session: 'demo-session' };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'active.json'), ledger = join(dir, 'ledger.json');
  const save = (data: unknown) => writeFileSync(state, JSON.stringify(data));
  save({ active });
  writeFileSync(ledger, '{}', { flag: 'wx' });
  const reload = (target: typeof home = home) => {
    const registry = new LinkedHandoffs({ state, participants: [alice, bob], room }, ledger);
    registry.validateParticipants(() => target);
    return registry;
  };
  return { reload, save, ledger, dir, records: () => JSON.parse(readFileSync(ledger, 'utf8')) };
}

test('a dispatch binds one sender, one recipient and one immutable message across restarts', t => {
  const f = fixture(t), h = f.reload();
  for (const bad of [null, {}, { ...handoff, extra: true }, { dispatch: '' }, { dispatch: 'a/b' },
    { dispatch: 1 }, { dispatch: 'a'.repeat(81) }]) assert.equal(isHandoff(bad), false);
  assert.throws(() => h.reserve(alice, room, bob, { dispatch: 'other' }, 'Note'));
  assert.throws(() => h.reserve(alice, room, alice, handoff, 'Note'));
  assert.throws(() => h.reserve(alice, room, '@other:example.com', handoff, 'Note'));
  const r = h.reserve(alice, room, bob, handoff, 'Note');
  h.confirm(r.grant.id, '$sent');
  assert.throws(() => h.reserve(alice, room, bob, handoff, 'Changed'), /already reserved/);
  assert.equal(f.reload().reserve(alice, room, bob, handoff, 'Note').event, '$sent');
  f.save({ active: { ...active, from: bob } });
  assert.throws(() => h.reserve(bob, room, alice, handoff, 'Reply'));
  const reply = { dispatch: 'another' };
  f.save({ active: { ...reply, from: bob } });
  assert.notEqual(h.reserve(bob, room, alice, reply, 'Reply').grant.id, r.grant.id);
});

function submissionFixture(t: TestContext) {
  const { dir, links } = linked.linkedToolsFixture(t);
  const { bot, peer, shared, key, homeTarget } = linked;
  const target = { room: linked.peerHome, sender: linked.owner, key: 'other', session: 'peer-session' };
  const state = join(dir, 'active.json'), ledger = join(dir, 'ledger.json');
  const activate = (dispatch: string | null) =>
    writeFileSync(state, JSON.stringify({ active: dispatch && { from: bot, dispatch } }));
  writeFileSync(ledger, '{}');
  activate(handoff.dispatch);
  const reload = () => {
    const h = new LinkedHandoffs({ participants: [bot, peer], room: shared, state }, ledger);
    h.validateParticipants(id => id === bot ? homeTarget : target);
    return h;
  };
  const sent: string[] = [];
  const submit = (id: string, text: string, dispatch = handoff.dispatch, afterSave?: () => void) => {
    const store = new DeliveryReceipts(join(dir, 'receipts.json')).scoped(homeTarget, 'rooms');
    const send = linkedRoomMessages(links, bot, { key, room: linked.home, event: linked.event('$home-thread') }, {
      handoffs: reload(), allowed: async () => true, stopping: () => false, send: async () => assert.fail(),
      sendHandoff: async (_room, _content, transaction, authorize, pending) => {
        await authorize();
        assert.ok(pending());
        sent.push(transaction);
        return '$event' + sent.length;
      },
    });
    return roomMessageDelivery(send, () => ({ ...store, run: (...args) => {
      const result = store.run(...args);
      afterSave?.();
      return result;
    } }))({
      action: 'send', room: shared, mentions: [peer], text, id, handoff: { dispatch },
    }, linked.signal());
  };
  return { activate, reload, target, sent, submit };
}

test('withdrawal before transport survives restoring the dispatch and reopening both stores', async t => {
  const { activate, sent, submit } = submissionFixture(t);
  const result = await submit('one', 'First', handoff.dispatch, () => activate('replacement'));
  assert.equal(JSON.parse(result).status, 'uncertain');
  activate(handoff.dispatch);
  await assert.rejects(submit('two', 'New submission'), /withdrawn/);
  assert.deepEqual(sent, []);
  activate('next');
  await assert.rejects(submit('one', 'First', 'next'), /different content/);
  assert.equal(JSON.parse(await submit('three', 'Fresh', 'next')).status, 'sent');
});

test('restoring a withdrawn dispatch cannot authorize a new send or revive its private notice', async t => {
  const { bot, peer, shared } = linked;
  const { activate, reload, target, sent, submit } = submissionFixture(t);
  const first = JSON.parse(await submit('one', 'First'));
  const event = { type: 'm.room.message', sender: bot, event_id: first.event_id,
    content: { msgtype: 'm.text', body: 'First', 'm.mentions': { user_ids: [peer] }, [LINKED_HANDOFF]: first.handoff } };
  reload().receive(shared, peer, event, target);
  assert.equal(reload().roomToCheck(peer), shared);
  activate(null);
  const reject = () => assert.fail('Withdrawn notice admitted');
  await linkedNotices(reload(), peer, target, async () => false, reject).flush();
  activate(handoff.dispatch);
  const restored = linkedNotices(reload(), peer, target, async () => true, reject);
  restored.receive(shared, event);
  await restored.flush();
  assert.equal(restored.valid(first.transaction_id), false);
  await assert.rejects(submit('one', 'First'), /withdrawn/);
  await assert.rejects(submit('two', 'New submission'), /withdrawn/);
  await assert.rejects(submit('three', 'First'), /withdrawn/);
  assert.deepEqual(sent, [first.transaction_id]);
  activate('next');
  const fresh = JSON.parse(await submit('four', 'New submission', 'next'));
  assert.notEqual(fresh.transaction_id, first.transaction_id);
  assert.deepEqual(sent, [first.transaction_id, fresh.transaction_id]);
});

test('handoff metadata and actual event route must match an active reservation', t => {
  const f = fixture(t), h = f.reload();
  assert.throws(() => h.reserve(bob, room, alice, handoff, 'Initial'));
  assert.throws(() => h.reserve(alice, '!wrong:test', bob, handoff, 'Initial'));
  const r = h.reserve(alice, room, bob, handoff, 'Initial');
  const content = { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: r.grant };
  const event = { room_id: room, type: 'm.room.message', event_id: '$initial', sender: alice, content };
  const reject = () => assert.fail('Unexpected authenticated notice');
  for (const c of [{ ...content, 'm.mentions': { user_ids: [bob], room: true } }, { ...content, body: 'Changed' }, { ...content, [LINKED_HANDOFF]: undefined }, { ...content, body: JSON.stringify(r.grant) },
    ...[[], [alice], [bob, bob]].map(user_ids => ({ ...content, 'm.mentions': { user_ids } }))]) {
    h.receive(room, bob, { ...event, content: c }, home);
  }
  h.receive(room, bob, { ...event, sender: bob }, home);
  h.receive('!wrong:test', bob, event, home);
  h.receive(room, bob, { ...event, content: { ...content, 'm.relates_to': { rel_type: 'm.replace' } } }, home);
  h.receive(room, bob, { ...event, room_id: '!other:example.com' }, home);
  h.receive(room, bob, { ...event, event_id: 'invalid' }, home);
  assert.equal(h.roomToCheck(bob), undefined);
  h.confirm(r.grant.id, event.event_id);
  h.receive(room, bob, { ...event, event_id: '$wrong' }, home);
  assert.equal(h.roomToCheck(bob), undefined);
  for (const state of [{ active, pause: true }, { active: { ...active, dispatch: 'replacement' } }]) {
    f.save(state);
    h.receive(room, bob, event, home);
    h.deliverPending(bob, home, reject);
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
  const grant = h.reserve(alice, room, bob, handoff, 'Initial').grant;
  const event = { type: 'm.room.message', room_id: room, sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } };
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
  client.protocol = async () => { h.receive(room, bob, event, target); h.deliverPending(bob, target, notify); };
  let later = false;
  client.inbox = async (_room, message) => { if (message.event_id === '$next') later = true; };
  await client.run(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.getSyncToken(), 'next');
  assert.equal(later, true);
  assert.equal(f.records()[grant.id].event, '$initial');
  tasks.cancelNotifications('other-0', target);
  const restored = new BackgroundTasks(path, f.dir);
  const admit = (id: string, text: string) => restored.notify(id, target, text, { group: id, progress: false });
  assert.throws(() => f.reload().deliverPending(bob, target, (id, text) => {
    admit(id, text);
    throw new Error('Interrupted after background journal write');
  }), /Interrupted/);
  const reopened = new BackgroundTasks(path, f.dir);
  f.reload().deliverPending(bob, target, (id, text) => reopened.notify(id, target, text, { group: id, progress: false }));
  f.reload().deliverPending(bob, target, admit);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.watches.filter((w: { id: string }) => w.id === grant.id).length, 1);
});

test('a queued handoff survives a lost ledger acknowledgment and receipt rollover', async t => {
  for (const stage of ['paused before rollover', 'paused after rollover', 'delivered', 'cancelled', 'interrupted']) await t.test(stage, async t => {
    const f = fixture(t), path = join(f.dir, 'background.json');
    const snapshot = () => JSON.parse(readFileSync(path, 'utf8'));
    let h = f.reload(), queue = new BackgroundTasks(path, f.dir);
    const { grant } = h.reserve(alice, room, bob, handoff, 'Initial');
    h.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$initial',
      content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } }, home);
    const notify = (id: string, text: string) => queue.notify(id, home, text, { group: id, progress: false });
    assert.throws(() => h.deliverPending(bob, home, (id, text) => {
      notify(id, text);
      throw new Error('Lost acknowledgment');
    }), /Lost acknowledgment/);

    const attempts: string[] = [];
    const pump = (finish = true) => queue.pump({
      valid: w => w.id === grant.id ? h.validNotice(bob, w.id) : 'hold',
      deliver: async (_target, event, admit, ready) => {
        if (!ready()) return false;
        admit();
        assert.equal(event.event_id, '$timer-' + grant.id);
        attempts.push(event.content!.body!);
        return finish;
      },
      report: error => { throw error; },
    });
    if (stage.startsWith('paused')) f.save({ active, pause: true });
    if (stage === 'cancelled') queue.cancelNotifications(grant.id, home);
    await pump(stage !== 'interrupted');
    assert.equal(snapshot().watches[0].state, stage.startsWith('paused') ? 'waiting' : stage);

    // Seed both bounded histories. One real progress update performs the trimming.
    const retained = stage === 'paused before rollover';
    const progress = (id: string) => queue.notify(id, home, 'Progress', { group: 'other', progress: true });
    progress('progress-0');
    const saved = snapshot(), template = saved.watches.pop();
    const ids = Array.from({ length: retained ? 9998 : 9999 }, (_, i) => 'progress-' + i);
    saved.notified = [grant.id, ...ids];
    saved.watches.push(...ids.slice(-99).map(id => ({ ...template, id, state: 'cancelled' })));
    writeFileSync(path, JSON.stringify(saved));
    queue = new BackgroundTasks(path, f.dir);
    progress('last-progress');
    const copies = () => snapshot().watches.filter((w: { id: string }) => w.id === grant.id).length;
    const remaining = stage === 'delivered' || stage === 'cancelled' ? 0 : 1;
    assert.equal(snapshot().notified.includes(grant.id), retained);
    assert.equal(copies(), remaining);

    f.save({ active });
    h = f.reload();
    queue = new BackgroundTasks(path, f.dir);
    h.deliverPending(bob, home, notify);
    assert.equal(f.reload().pendingRoom(bob), undefined);
    await pump(); await pump();
    assert.equal(copies(), remaining);
    assert.equal(attempts.length, stage === 'cancelled' ? 0 : stage === 'interrupted' ? 2 : 1);
    for (const body of attempts) assert.deepEqual(JSON.parse(body.split('\n').at(-1)!), { from: alice, room, grant, body: 'Initial' });
    if (stage === 'interrupted') assert.ok(attempts[1].endsWith(attempts[0]) && attempts[1] !== attempts[0]);
  });
});

test('a queued handoff keeps its receipt until the handoff ledger records the outcome', async t => {
  for (const outcome of ['notified', 'cancelled']) await t.test(outcome, async t => {
    const f = fixture(t), h = f.reload(), path = join(f.dir, 'background.json');
    let queue = new BackgroundTasks(path, f.dir);
    const pending = () => JSON.parse(readFileSync(path, 'utf8')).unacknowledgedHandoffs;
    const { grant } = h.reserve(alice, room, bob, handoff, 'Initial');
    h.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$initial',
      content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } }, home);
    const notify = (id: string, text: string) => queue.notify(id, home, text, { group: id, progress: false });
    assert.throws(() => h.deliverPending(bob, home, (id, text) => {
      notify(id, text);
      throw new Error('Lost acknowledgment');
    }), /Lost acknowledgment/);
    assert.deepEqual(pending(), [grant.id]);
    queue = new BackgroundTasks(path, f.dir);
    const notices = linkedNotices(f.reload(), bob, home, async () => true, notify);
    renameSync(f.ledger, f.ledger + '.offline');
    await assert.rejects(notices.flush(queue), { code: 'ENOENT' });
    notify('ordinary', 'Other task');
    assert.deepEqual(pending(), [grant.id]);
    renameSync(f.ledger + '.offline', f.ledger);
    if (outcome === 'cancelled') f.save({ active: { ...active, dispatch: 'replacement' } });
    await notices.flush(queue);
    assert.equal(f.records()[grant.id][outcome], true);
    queue = new BackgroundTasks(path, f.dir);
    await linkedNotices(f.reload(), bob, home, async () => true, notify).flush(queue);
    notify('later', 'Another task');
    assert.deepEqual(pending(), []);
  });
});

test('operator handoff files stay outside default and newly selected workspaces', t => {
  const f = fixture(t), workspace = join(f.dir, 'workspace');
  mkdirSync(workspace);
  const state = join(f.dir, 'active.json'), ledger = join(f.dir, 'ledger.json');
  const config = join(f.dir, 'linked-handoffs.json');
  writeFileSync(config, JSON.stringify({ state, participants: [alice, bob], room }));
  const h = f.reload();
  h.assertOutsideWorkspace(workspace);
  assert.throws(() => h.assertOutsideWorkspace(f.dir), /workspace/);
  const writable = join(workspace, 'approval.json');
  writeFileSync(writable, JSON.stringify({ active }));
  const link = join(f.dir, 'state-link');
  symlinkSync(writable, link);
  const viaLink = new LinkedHandoffs({ state: link, participants: [alice, bob], room }, ledger);
  assert.throws(() => viaLink.assertOutsideWorkspace(workspace), /workspace/);
});

test('replacement opens its pending index only when it starts delivering', t => {
  const f = fixture(t), previous = f.reload(), next = f.reload();
  const r = previous.reserve(alice, room, bob, handoff, 'Initial');
  previous.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: r.grant } }, home);
  assert.equal(next.pendingRoom(bob), room);
});

test('persisted receipt-keyed notifications recheck authority on background delivery', async t => {
  for (const paused of [true, false]) await t.test(paused ? 'paused' : 'active', async t => {
    const f = fixture(t), h = f.reload(), path = join(f.dir, 'background.json');
    const r = h.reserve(alice, room, bob, handoff, 'Initial');
    h.confirm(r.grant.id, '$initial');
    new BackgroundTasks(path, f.dir).notify(r.grant.id, home, 'Initial', { group: r.grant.id, progress: false }, 'Linked handoff');
    if (paused) f.save({ active, pause: true });
    let count = 0;
    await new BackgroundTasks(path, f.dir).pump({
      valid: w => !handoffNotice(w) || h.validNotice(bob, w.id),
      deliver: async (_w, _e, admitted, ready) => { if (!ready()) return false; admitted(); count++; return true; },
      report: err => { throw err; },
    });
    assert.equal(count, paused ? 0 : 1);
  });
});

test('queue inspection shows handoff status without its authenticated content', t => {
  const f = fixture(t), tasks = new BackgroundTasks(join(f.dir, 'background.json'), f.dir);
  const id = f.reload().reserve(alice, room, bob, handoff, 'Initial').grant.id;
  tasks.notify(id, home, 'Authenticated handoff body', { group: id, progress: false }, 'Linked handoff');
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
  assert.throws(() => h.reserve(alice, room, bob, handoff, 'Initial'), /regular file/);
});

test('a failed ledger lookup leaves echo and pending recovery retryable', t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(alice, room, bob, handoff, 'Initial');
  const event = { type: 'm.room.message', room_id: room, sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: r.grant } };
  h.receive(room, bob, event, home);
  const parent = join(f.dir, 'volume');
  writeFileSync(parent, '');
  const restored = new LinkedHandoffs({ state: join(f.dir, 'active.json'), participants: [alice, bob], room }, join(parent, 'ledger.json'));
  assert.throws(() => restored.pendingRoom(bob), { code: 'ENOTDIR' });
  assert.throws(() => restored.receive(room, bob, event, home), { code: 'ENOTDIR' });
  rmSync(parent);
  symlinkSync(f.dir, parent);
  assert.equal(restored.pendingRoom(bob), room);
});

test('restoring an established ledger lets a deferred echo checkpoint and deliver exactly once', async t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(alice, room, bob, handoff, 'Initial');
  const event = { type: 'm.room.message', room_id: room, sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: r.grant } };
  renameSync(f.ledger, f.ledger + '.saved');
  const restored = f.reload();
  assert.throws(() => restored.pendingRoom(bob), { code: 'ENOENT' });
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
    client.protocol = async () => { restored.receive(room, bob, event, home); };
    let failure: NodeJS.ErrnoException | undefined;
    client.once('worker.inbox_failure', error => { failure = error; });
    await client.run();
    await new Promise(resolve => setImmediate(resolve));
    return failure;
  }
  assert.equal((await replay())?.code, 'ENOENT');
  assert.equal(storage.getSyncToken(), 'previous');
  assert.throws(() => restored.reserve(alice, room, bob, handoff, 'Initial'), { code: 'ENOENT' });
  renameSync(f.ledger + '.saved', f.ledger);
  assert.equal(await replay(), undefined);
  assert.equal(storage.getSyncToken(), 'next');
  const notices: string[] = [];
  for (const recipient of [restored, f.reload()]) {
    recipient.receive(room, bob, event, home);
    recipient.deliverPending(bob, home, id => notices.push(id));
  }
  assert.deepEqual(notices, [r.grant.id]);
});

test('the final send check requires the reserved slot and its original contents', t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(alice, room, bob, handoff, 'Initial');
  writeFileSync(f.ledger, '{}');
  assert.throws(() => h.recheck(r));
  writeFileSync(f.ledger, JSON.stringify({ [r.grant.id]: { ...r, textHash: 'changed' } }));
  assert.throws(() => h.recheck(r));
  writeFileSync(f.ledger, JSON.stringify({ [r.grant.id]: r }));
  h.recheck(r);
});

test('configured startup requires the operator ledger and leaves it intact', t => {
  const f = fixture(t), ledger = join(f.dir, 'linked-handoff-ledger.json');
  assert.equal(LinkedHandoffs.load(f.dir), undefined);
  writeFileSync(join(f.dir, 'linked-handoffs.json'), JSON.stringify({ state: join(f.dir, 'active.json'), participants: [alice, bob], room }));
  assert.throws(() => LinkedHandoffs.load(f.dir), { code: 'ENOENT' });
  assert.throws(() => readFileSync(ledger), { code: 'ENOENT' });
  writeFileSync(ledger, '[]');
  assert.throws(() => LinkedHandoffs.load(f.dir), /ledger/);
  writeFileSync(ledger, '{}');
  assert.equal(LinkedHandoffs.load(f.dir)?.room, room);
  assert.equal(readFileSync(ledger, 'utf8'), '{}');
});

test('operator authority rejects intermediate workspace symlinks', t => {
  const f = fixture(t), workspace = join(f.dir, 'workspace');
  mkdirSync(workspace);
  symlinkSync('../active.json', join(workspace, 'approval'));
  const indirect = join(f.dir, 'state-link');
  symlinkSync('workspace/approval', indirect);
  const registry = new LinkedHandoffs({ state: indirect, participants: [alice, bob], room }, f.ledger);
  assert.throws(() => registry.assertOutsideWorkspace(workspace), /workspace/);
});

test('a verified echo survives a pause through restart', t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(alice, room, bob, handoff, 'Initial');
  f.save({ active, pause: true });
  h.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: r.grant } }, home);
  assert.equal(f.records()[r.grant.id].event, '$initial');
  const held = f.reload();
  held.deliverPending(bob, home, () => assert.fail('Paused notice was delivered'));
  assert.equal(held.pendingRoom(bob), room);
  f.save({ active });
  const notices: string[] = [];
  f.reload().deliverPending(bob, home, id => notices.push(id));
  assert.deepEqual(notices, [r.grant.id]);
});

test('private-room access gates notification delivery independently of echo admission', async t => {
  const f = fixture(t), h = f.reload(), r = h.reserve(alice, room, bob, handoff, 'Initial');
  let accessible = false;
  const calls: string[] = [];
  const connect = () => linkedNotices(f.reload(), bob, home,
    async target => target !== home.room || accessible, id => calls.push(id));
  const recipient = connect();
  recipient.receive(room, { type: 'm.room.message', sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: r.grant } });
  await recipient.flush();
  assert.equal(f.records()[r.grant.id].event, '$initial');
  assert.equal(calls.length, 0);
  f.save({ active, pause: true });
  let roomChecks = 0;
  const paused = linkedNotices(f.reload(), bob, home, async () => { roomChecks++; return true; }, id => calls.push(id));
  await paused.flush();
  assert.equal(roomChecks, 0);
  assert.deepEqual(calls, []);
  f.save({ active });
  accessible = true;
  await connect().flush();
  await connect().flush();
  assert.deepEqual(calls, [r.grant.id]);
});

test('a concurrent room denial supersedes a handoff check through admission', async t => {
  const other = '!other:example.com';
  for (const [stage, delayedRoom, deniedRoom, observer = bob] of [
    ['enqueue', home.room, room],
    ['enqueue', home.room, room, alice],
    ['late shared response', room, room],
    ['shared denial during home check', home.room, room],
    ['shared denial during home check', home.room, room, alice],
    ['late home response', home.room, home.room],
    ['diagnostic denial', home.room, home.room],
    ['sync timeline ban', home.room, room, alice],
    ['sync state leave', home.room, home.room],
    ['sync room departure', home.room, room],
    ['sync unrelated membership', home.room, other],
    ['m.room.join_rules', home.room, room],
    ['m.room.history_visibility', home.room, home.room],
    ['m.room.encryption', home.room, room],
    ['m.room.join_rules', home.room, other],
    ['history write error', home.room, room],
    ['strict check of shared room', home.room, room],
    ['unrelated room', home.room, other],
  ]) await t.test(stage + ' observed by ' + observer, async t => {
    const f = fixture(t), h = f.reload(), tasks = new BackgroundTasks(join(f.dir, 'background.json'), f.dir);
    const { grant } = h.reserve(alice, room, bob, handoff, 'Initial');
    const state = new State(join(f.dir, 'sessions.json'));
    state.update(home.key, { codex: home.session });
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(r => started = r), gate = new Promise<void>(r => release = r);
    let delay = false, denied = false, turns = 0;
    const check = async (target: string) => {
      const allowed = !denied || target !== deniedRoom;
      if (delay && target === delayedRoom) { delay = false; started(); await gate; }
      return allowed;
    };
    const notices = linkedNotices(h, bob, home, check,
      (id, text) => tasks.notify(id, home, text, { group: id, progress: false }));
    const sender = linkedNotices(h, alice, h.target(alice)!, check, () => assert.fail());
    const bridge = new Bridge({
      botId: bob, kind: 'codex', state, since: 0, timeoutMs: 1000, linkedSession: () => home.key,
      isAuthorized: sender => sender === home.sender, isPrivateRoom: notices.privateRoom,
      run: async (...args) => { args[8]?.submittingInput?.(); turns++; return 'Done'; },
      reply: async () => {}, report: error => { throw error; },
    });
    const pump = () => tasks.pump({
      valid: w => notices.valid(w.id),
      deliver: async (w, event, admitted, ready, completed) => {
        const canAdmit = await notices.guardAdmission(w.id, ready);
        return !!canAdmit && bridge.resumeBackground(w.room, event, w.session, admitted, canAdmit, completed, 'start');
      },
      report: error => { throw error; },
    });
    notices.receive(room, { type: 'm.room.message', sender: alice, event_id: '$initial',
      content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } });
    if (stage !== 'enqueue') await notices.flush();
    delay = true;
    const delivery = stage === 'enqueue' ? notices.flush() : pump();
    await entered;
    // Incoming routing and peer discovery use this same room check.
    denied = true;
    if (stage === 'diagnostic denial' || stage === 'strict check of shared room') {
      const strict = h.observeHome(bob, (id, owner) => isPrivateRoom({
        getRoomAccessState: async () => { throw Object.assign(new Error('Unavailable'), { statusCode: 404 }); },
      }, id, bob, owner, () => true));
      assert.equal(await strict(deniedRoom, home.sender), false);
    } else if (stage.startsWith('sync ') || stage.startsWith('m.room.')) {
      class Client extends MessageMatrixClient {
        override async getUserId() { return observer; }
        sync(rooms: object) { return this.processSync({ rooms }); }
      }
      const client = new Client('https://matrix.example.com', 'fixture', new SimpleFsStorageProvider(join(f.dir, 'sync.json')));
      client.roomAccess = { rooms:[room,home.room], allowed:() => true, invalidate:id => h.invalidateRoom(id, home.sender) };
      const event = stage.startsWith('m.room.') ? {type:stage, state_key:'', sender:alice, content:{}} :
        { type: 'm.room.member', state_key: bob, sender: alice,
        content: { membership: stage === 'sync timeline ban' ? 'ban' : 'leave' } };
      const part = stage === 'sync state leave' ? 'state' : 'timeline';
      await client.sync(stage === 'sync room departure' ? { leave: { [deniedRoom]: {} } } :
        { join: { [deniedRoom]: { [part]: { events: [event] } } } });
      denied = false; // A subsequent rejoin cannot revive the old check.
    } else if (stage === 'history write error') {
      const failed = h.observeAccess(async () => { throw new Error('Failed to save peer history'); });
      await assert.rejects(failed(deniedRoom, home.sender), /peer history/);
    } else {
      assert.equal(await (observer === alice ? sender : notices).privateRoom(deniedRoom, home.sender), false);
    }
    release(); await delivery;
    if (stage === 'enqueue') assert.equal(h.pendingRoom(bob), room);
    assert.equal(turns, deniedRoom === other || stage === 'strict check of shared room' ? 1 : 0);
    denied = false;
    await notices.flush(); await pump(); await pump();
    assert.equal(turns, 1);
  });
});

test('a handoff remains conditional until the model starts', async t => {
  for (const change of ['withdrawal', 'pause', 'room loss', 'session change', 'steering', 'cancel', 'unrelated room',
    'startup withdrawal', 'startup pause', 'startup room loss', 'startup steering', 'cancel after steering', 'startup retry']) await t.test(change, async t => {
    const startup = change.startsWith('startup ');
    const f = fixture(t), path = join(f.dir, 'background.json');
    let h = f.reload(), tasks = new BackgroundTasks(path, f.dir);
    const entry = h.reserve(alice, room, bob, handoff, 'New results');
    h.confirm(entry.grant.id, '$second');
    const state = new State(join(f.dir, 'sessions.json'));
    state.update(home.key, { codex: home.session });
    let entered!: () => void, release!: () => void;
    const preparing = new Promise<void>(r => entered = r), gate = new Promise<void>(r => release = r);
    let checks = 0;
    const connect = () => linkedNotices(h, bob, home, async target => {
      // The first home check after turnStarted reads the input. Delay the final one.
      if (!startup && target === home.room && checks && --checks === 0) { entered(); await gate; }
      return true;
    }, (id, text) => tasks.notify(id, home, text, { group: id, progress: false }));
    let notices = connect();
    notices.receive(room, { type: 'm.room.message', sender: alice, event_id: '$second',
      content: { msgtype: 'm.text', body: 'New results', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: entry.grant } });
    await notices.flush(tasks);
    const prompts: string[] = [];
    let attempts = 0;
    const bridge = new Bridge({
      botId: bob, kind: 'codex', state, since: 0, timeoutMs: 2000, linkedSession: () => home.key,
      isAuthorized: sender => sender === home.sender, isPrivateRoom: (id, sender) => notices.privateRoom(id, sender),
      turnStarted: async () => { checks = 2; }, steer: async () => false,
      run: retryUnsentInput(async (...args) => {
        if (startup) {
          if (++attempts === 1 && change === 'startup retry') throw Object.assign(new Error('Retry'), { code: 'EAGAIN' });
          entered(); await gate;
        }
        args[8]?.submittingInput?.();
        prompts.push(args[1]);
        if (change === 'cancel after steering' && args[1] === 'New input') {
          await bridge.handle(home.room, {
            type: 'm.room.message', sender: home.sender, event_id: '$cancel', origin_server_ts: Date.now(),
            content: { msgtype: 'm.text', body: '!cancel' },
          });
          assert.equal(args[3].aborted, true);
        }
        return 'Done';
      }),
      reply: async () => {},
      report: error => {
        if (change === 'cancel after steering' && error instanceof Error && error.name === 'AbortError') return;
        if (change !== 'cancel') throw error;
      },
    });
    const pump = () => tasks.pump({
      valid: w => notices.valid(w.id),
      deliver: async (w, event, admitted, ready, completed) => {
        const canAdmit = await notices.guardAdmission(w.id, ready);
        return !!canAdmit && bridge.resumeBackground(w.room, event, w.session, admitted, canAdmit, completed, 'start');
      },
      report: error => { throw error; },
    });
    const delivery = pump();
    await preparing;
    if (change.endsWith('withdrawal')) {
      f.save({ active: null });
      assert.throws(() => h.recheck(entry));
      f.save({ active });
    } else if (change.endsWith('pause') || change.endsWith('steering')) f.save({ active, pause: true });
    else if (change === 'session change') state.update(home.key, { codex: 'replacement' });
    else if (change !== 'cancel') await h.observeAccess(async () => false)(change === 'unrelated room' ? '!other:example.com' : room, home.sender);
    const update = change.endsWith('steering') || change === 'cancel' ? bridge.handle(home.room, {
      type: 'm.room.message', sender: home.sender, event_id: '$update', origin_server_ts: Date.now(),
      content: { msgtype: 'm.text', body: change === 'cancel' ? '!cancel' : 'New input' },
    }) : undefined;
    if (update) await new Promise(resolve => setImmediate(resolve));
    release();
    await Promise.all([delivery, update]);
    assert.deepEqual(prompts.map(p => p === 'New input' ? p : 'notice'),
      change === 'unrelated room' ? ['notice'] : change.endsWith('steering') ? ['New input'] : []);
    if (change === 'cancel after steering') {
      const watches = JSON.parse(tasks.action({ action: 'list' }, home, new AbortController().signal));
      assert.ok(watches.some((w: { id: string; state: string }) => w.id === entry.grant.id && w.state === 'waiting'));
    }
    f.save({ active });
    state.update(home.key, { codex: home.session });
    const terminal = change.endsWith('withdrawal') || change === 'cancel';
    if (terminal) { h = f.reload(); tasks = new BackgroundTasks(path, f.dir); notices = connect(); }
    await notices.flush(tasks); await pump(); await pump();
    assert.equal(prompts.filter(p => p.includes('New results')).length, terminal ? 0 : 1);
    const history = JSON.parse(tasks.action({ action: 'history' }, home, new AbortController().signal));
    assert.equal(history.items.find((w: { id: string }) => w.id === entry.grant.id)?.state, terminal ? 'cancelled' : 'delivered');
  });
});

test('unreadable authority holds only the affected queued notice', async t => {
  const f = fixture(t), h = f.reload(), path = join(f.dir, 'background.json');
  const r = h.reserve(alice, room, bob, handoff, 'Initial');
  h.confirm(r.grant.id, '$initial');
  const tasks = new BackgroundTasks(path, f.dir);
  tasks.notify(r.grant.id, home, 'Initial', { group: r.grant.id, progress: false });
  tasks.notify('other', home, 'Ordinary', { group: 'other', progress: false });
  const calls: string[] = [];
  const pump = () => tasks.pump({
    valid: w => !handoffNotice(w) || h.validNotice(bob, w.id),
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

test('withdrawal stays effective across delayed room checks and reinstatement', async t => {
  for (const stage of ['lost response', 'echo', 'flush', 'queue', 'admission']) await t.test(stage, async t => {
    const f = fixture(t), h = f.reload();
    const grant = h.reserve(alice, room, bob, handoff, 'New results').grant;
    if (stage !== 'lost response') h.confirm(grant.id, '$second');
    const event = { type: 'm.room.message', sender: alice, event_id: '$second',
      content: { msgtype: 'm.text', body: 'New results', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } };
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(r => release = r), entered = new Promise<void>(r => started = r);
    const tasks = new BackgroundTasks(join(f.dir, 'background.json'), f.dir);
    let deliveries = 0;
    const notices = linkedNotices(h, bob, home, async () => {
      if (stage === 'flush') { started(); await gate; }
      return true;
    }, (id, text) => tasks.notify(id, home, text, { group: id, progress: false }));
    const pump = () => tasks.pump({
      valid: w => notices.valid(w.id),
      deliver: async (_w, _e, admit, ready) => {
        started(); await gate;
        if (!ready()) return false;
        admit(); deliveries++; return true;
      },
      report: err => { throw err; },
    });
    const lateEcho = stage === 'echo' || stage === 'lost response';
    if (!lateEcho) notices.receive(room, event);
    const first = notices.flush().then(pump);
    if (!lateEcho) await entered;
    f.save({ active: null });
    if (stage !== 'admission') {
      await notices.flush();
      await pump();
    }
    if (stage === 'admission') { release(); await first; }
    f.save({ active });
    release(); await first;
    notices.receive(room, event);
    await notices.flush(); await pump();
    assert.equal(f.records()[grant.id].event, '$second');
    assert.equal(deliveries, 0);
  });
});

for (const stage of ['reserve', 'recheck'] as const) {
  test('sender observes withdrawal at ' + stage + ' while the recipient is offline', t => {
    const f = fixture(t), h = f.reload();
    const entry = h.reserve(alice, room, bob, handoff, 'New results');
    f.save({ active: null });
    assert.throws(() => stage === 'recheck' ? h.recheck(entry) : h[stage](alice, room, bob, handoff, 'New results'));
    f.save({ active });
    const restored = f.reload();
    restored.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$late', content: {
      msgtype: 'm.text', body: 'New results', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: entry.grant,
    } }, home);
    restored.deliverPending(bob, home, () => assert.fail('Retransmitted a withdrawn notice'));
    assert.equal(f.records()[entry.grant.id].event, '$late');
    assert.equal(restored.validNotice(bob, entry.grant.id), false);
  });
}

for (const stage of ['before echo', 'after echo', 'after enqueue']) {
  test('a replacement home session cannot receive an earlier handoff ' + stage, t => {
    const f = fixture(t), h = f.reload();
    const { grant } = h.reserve(alice, room, bob, handoff, 'Initial');
    h.confirm(grant.id, '$initial');
    const event = { type: 'm.room.message', sender: alice, event_id: '$initial', content: {
      msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant,
    } };
    const deliveries: string[] = [];
    if (stage !== 'before echo') h.receive(room, bob, event, home);
    if (stage === 'after enqueue') h.deliverPending(bob, home, id => deliveries.push(id));
    const replacement = { ...home, session: 'replacement' };
    const restored = f.reload(replacement);
    restored.receive(room, bob, event, replacement);
    restored.deliverPending(bob, replacement, id => deliveries.push(id));
    assert.deepEqual(deliveries, stage === 'after enqueue' ? [grant.id] : []);
    assert.equal(restored.validNotice(bob, grant.id), false);
    assert.equal(f.records()[grant.id].event, '$initial');
  });
}

test('busy or quota-blocked recipients defer Matrix access checks', async t => {
  const f = fixture(t), h = f.reload();
  const { grant } = h.reserve(alice, room, bob, handoff, 'Initial');
  let idle = false, checks = 0;
  const notices = linkedNotices(h, bob, home, async () => { checks++; return true; }, () => {}, () => idle);
  assert.equal(await notices.guardAdmission(grant.id), undefined);
  assert.equal(checks, 0);
  idle = true;
  assert.ok(await notices.guardAdmission(grant.id));
  assert.equal(checks, 1);
});

function failLedgerSync(t: TestContext, fail: (stat: fs.Stats) => boolean) {
  const sync = fs.fsyncSync;
  const mock = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fail(fs.fstatSync(fd))) throw new Error('Ledger sync failed');
    sync(fd);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test('a failed ledger file sync leaves the original reservation slot available', t => {
  const f = fixture(t), h = f.reload(), before = fs.readdirSync(f.dir);
  let failing = true;
  failLedgerSync(t, stat => failing && stat.isFile());
  assert.throws(() => h.reserve(alice, room, bob, handoff, 'Initial'), /Ledger sync failed/);
  assert.deepEqual(f.records(), {});
  assert.deepEqual(fs.readdirSync(f.dir), before);
  failing = false;
  const r = h.reserve(alice, room, bob, handoff, 'Updated');
  assert.deepEqual(f.records()[r.grant.id], r);
});

test('a relocated ledger must sync its directory before a reservation can be reused', t => {
  const f = fixture(t), dir = join(f.dir, 'volume'), ledger = join(dir, 'records.json');
  mkdirSync(dir);
  renameSync(f.ledger, ledger);
  symlinkSync(ledger, f.ledger);
  const h = f.reload();
  const reserve = (registry: LinkedHandoffs) => registry.reserve(alice, room, bob, handoff, 'Initial');
  const volume = fs.statSync(dir);
  let failing = true;
  failLedgerSync(t, stat => failing && stat.isDirectory() && stat.ino === volume.ino && Object.keys(f.records()).length > 0);
  assert.throws(() => reserve(h), /Ledger sync failed/);
  assert.ok(fs.lstatSync(f.ledger).isSymbolicLink());
  const [id] = Object.keys(f.records());
  const prepared = f.records()[id];
  assert.equal(prepared.grant.dispatch, handoff.dispatch);
  assert.throws(() => reserve(h), /Ledger sync failed/);
  assert.throws(() => h.recheck(prepared), /Ledger sync failed/);
  assert.throws(() => reserve(f.reload()), /Ledger sync failed/);
  failing = false;
  h.recheck(reserve(h));
});

test('a failed ledger directory sync keeps an echo retryable and invalidates the pending index', t => {
  const f = fixture(t), h = f.reload(), { grant } = h.reserve(alice, room, bob, handoff, 'Initial');
  const echo = () => h.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } }, home);
  assert.equal(h.roomToCheck(bob), undefined);
  let failing = true;
  failLedgerSync(t, stat => failing && stat.isDirectory() && !!f.records()[grant.id].pending);
  assert.throws(echo, /Ledger sync failed/);
  assert.throws(echo, /Ledger sync failed/);
  assert.throws(() => h.pendingRoom(bob), /Ledger sync failed/);
  failing = false;
  echo();
  const notices: string[] = [];
  h.deliverPending(bob, home, id => notices.push(id));
  f.reload().deliverPending(bob, home, id => notices.push(id));
  assert.deepEqual(notices, [grant.id]);
});

test('a failed ledger write cannot revive an observed withdrawal', async t => {
  for (const stage of ['sender', 'echo', 'queue']) await t.test(stage, t => {
    const f = fixture(t), h = f.reload();
    const entry = h.reserve(alice, room, bob, handoff, 'New results');
    const { grant } = entry;
    const echo = () => h.receive(room, bob, { type: 'm.room.message', sender: alice, event_id: '$second',
      content: { msgtype: 'm.text', body: 'New results', 'm.mentions': { user_ids: [bob] }, [LINKED_HANDOFF]: grant } }, home);
    if (stage !== 'sender') echo();
    if (stage === 'queue') h.deliverPending(bob, home, () => {});
    f.save({ active: null });
    let failing = true;
    failLedgerSync(t, stat => failing && stat.isFile());
    if (stage === 'sender') assert.throws(() => h.recheck(entry), /Ledger sync failed/);
    if (stage === 'echo') assert.equal(h.roomToCheck(bob), undefined);
    if (stage === 'queue') assert.equal(h.validNotice(bob, grant.id), 'hold');
    assert.equal(f.records()[grant.id].cancelled, undefined);
    f.save({ active });
    failing = false;
    if (stage === 'sender') echo();
    h.deliverPending(bob, home, () => assert.fail('Revived a withdrawn notice'));
    assert.equal(h.validNotice(bob, grant.id), false);
    assert.equal(f.reload().validNotice(bob, grant.id), false);
    assert.equal(f.records()[grant.id].event, '$second');
  });
});

for (const failed of [false,true]) test('history pages invalidate pending checks before the next page ' +
  (failed ? 'fails' : 'arrives'), async t => {
  const f = fixture(t), h = f.reload(), valid = h.guardRooms(home.sender,room);
  let pages = 0;
  class Client extends MessageMatrixClient {
    override async getUserId() { return bob; }
    override async doRequest() {
      if (++pages === 1) return {chunk:[{type:'m.room.member',state_key:alice,event_id:'$change',
        content:{membership:'leave'}}],end:'more'};
      assert.equal(valid(),false);
      if (failed) throw new Error('Second page unavailable');
      return {chunk:[]};
    }
    sync() { return this.processSync({rooms:{join:{[room]:{timeline:{limited:true,prev_batch:'first',events:[]}}}}}); }
  }
  const client = new Client('https://matrix.example.com','fixture',new SimpleFsStorageProvider(join(f.dir,'sync.json')));
  client.history = {since:0, heads:() => ({}), save:() => {}};
  client.roomAccess = {rooms:[room],allowed:() => true,invalidate:id => h.invalidateRoom(id,home.sender)};
  if (failed) await assert.rejects(client.sync(),/Second page unavailable/);
  else await client.sync();
  assert.equal(pages,2);
  assert.equal(valid(),false);
});

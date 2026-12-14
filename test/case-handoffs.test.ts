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
  const reload = (target: typeof home = home, reportRoom = room) => {
    const registry = new CaseHandoffs({ state, coordinator, author, room: reportRoom }, ledger);
    registry.validateParticipants(() => target);
    return registry;
  };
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

function confirmFirstExchange(h: CaseHandoffs) {
  for (const request of [report, correction, revised]) {
    const [from, to] = request.phase === 'correction' ? [coordinator, author] : [author, coordinator];
    h.confirm(h.reserve(from, room, to, request, 'Note').grant.id, '$' + request.phase);
  }
}

const follow = { ...correction, revision: B, round: 2 } as const;
const final = { ...revised, revision: C, round: 2 } as const;
for (const change of ['room only', 'session', 'dispatch', 'withdrawal']) test('follow-up reservation across report room change: ' + change, t => {
  const f = fixture(t), h = f.reload();
  confirmFirstExchange(h);
  const approved = { ...active, followup: B };
  f.save({ active: approved });
  const entry = h.reserve(coordinator, room, author, follow, 'Review');
  if (change === 'withdrawal') f.save({ active });
  if (change === 'dispatch') f.save({ active: { ...approved, dispatch: 'another' } });
  const changed = f.reload(change === 'session' ? { ...home, session: 'new' } : home, '!other:example.com');
  assert.deepEqual(changed.pendingRooms(author), []);
  assert.throws(() => changed.recheck(entry));
  f.save({ active: approved });
  if (change === 'room only') assert.equal(f.reload().recheck(entry), undefined);
  else assert.throws(() => f.reload().recheck(entry), /changed/);
});

test('round two reconciles one accepted Matrix transaction after restart', async t => {
  for (const recovery of ['echo', 'retry']) for (const withdrawn of [false, true]) {
    await t.test(recovery + (withdrawn ? ' after withdrawal' : ''), async t => {
      const f = fixture(t);
      let h = f.reload();
      confirmFirstExchange(h);
      const originals = f.records();
      const reserve = () => h.reserve(coordinator, room, author, follow, 'Please revise.');
      const submit = () => h.reserve(author, room, coordinator, final, 'Final');
      assert.throws(reserve);
      f.save({ active: { ...active, followup: A } });
      assert.throws(reserve);
      f.save({ active: { ...active, followup: B } });
      assert.throws(submit);
      const accepted = new Map<string, string>();
      function send(loseResponse: boolean) {
        const receipt = reserve(), id = receipt.grant.id;
        if (!accepted.has(id)) accepted.set(id, '$event' + accepted.size);
        if (loseResponse) throw new Error('Lost Matrix response');
        h.confirm(id, accepted.get(id)!);
      }
      const grant = reserve().grant;
      assert.throws(() => send(true), /Lost Matrix response/);
      assert.throws(submit);
      if (withdrawn) f.save({ active });
      h = f.reload();
      const content = { msgtype: 'm.text', body: 'Please revise.', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: grant };
      const event = { type: 'm.room.message', room_id: room, sender: coordinator, event_id: '$event0', content };
      const notices: string[] = [];
      const echo = () => {
        h.receive(room, author, event, home);
        h.deliverPending(author, home, (id, msg) => { assert.equal(id, grant.id); notices.push(msg); });
      };
      if (recovery === 'echo') {
        echo();
        if (!withdrawn) assert.equal(reserve().event, '$event0');
      }
      if (withdrawn) assert.throws(() => send(false));
      else send(false);
      echo(); h = f.reload(); echo();
      assert.equal(notices.length, withdrawn ? 0 : 1);
      assert.deepEqual([...accepted], [[grant.id, '$event0']]);
      if (withdrawn) assert.throws(submit);
      else {
        for (const revision of [A, B]) assert.throws(() => h.reserve(author, room, coordinator, { ...final, revision }, 'Final'));
        assert.equal(reserve().event, '$event0');
        const result = submit();
        h.confirm(result.grant.id, '$final');
        assert.equal(f.reload().reserve(author, room, coordinator, final, 'Final').event, '$final');
        assert.throws(() => h.reserve(author, room, coordinator, final, 'Changed'));
        f.save({ active }); assert.throws(submit);
      }
      assert.equal(h.validNotice(author, grant.id), false);
      for (const [id, r] of Object.entries(originals)) assert.deepEqual(f.records()[id], r);
    });
  }
});

test('handoff metadata and actual event route must match an active reservation', t => {
  const f = fixture(t), h = f.reload();
  for (const bad of [{ ...report, round: 2 }, { ...final, round: 1 }, { ...final, round: '2' },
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

test('legacy first-round records authorize follow-up, an unconfirmed second correction cannot authorize C', t => {
  const f = fixture(t), h = f.reload();
  for (const request of [report, correction, revised]) {
    const [from, to] = request.phase === 'correction' ? [coordinator, author] : [author, coordinator];
    const entry = h.reserve(from, room, to, request, 'Note');
    const records = f.records();
    delete records[entry.grant.id].event;
    delete records[entry.grant.id].target;
    writeFileSync(f.ledger, JSON.stringify(records));
  }
  f.save({ active: { ...active, followup: B } });
  const second = f.reload().reserve(coordinator, room, author, follow, 'More work');
  const records = f.records();
  delete records[second.grant.id].event;
  writeFileSync(f.ledger, JSON.stringify(records));
  assert.throws(() => f.reload().reserve(author, room, coordinator, final, 'Final'));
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

test('a queued handoff survives a lost ledger acknowledgment and receipt rollover', async t => {
  for (const stage of ['paused before rollover', 'paused after rollover', 'delivered', 'cancelled', 'interrupted']) await t.test(stage, async t => {
    const f = fixture(t), path = join(f.dir, 'background.json');
    const snapshot = () => JSON.parse(readFileSync(path, 'utf8'));
    let h = f.reload(), queue = new BackgroundTasks(path, f.dir);
    const { grant } = h.reserve(author, room, coordinator, report, 'Initial');
    h.receive(room, coordinator, { type: 'm.room.message', sender: author, event_id: '$initial',
      content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant } }, home);
    const notify = (id: string, text: string) => queue.notify(id, home, text, { group: id, progress: false });
    assert.throws(() => h.deliverPending(coordinator, home, (id, text) => {
      notify(id, text);
      throw new Error('Lost acknowledgment');
    }), /Lost acknowledgment/);

    const attempts: string[] = [];
    const pump = (finish = true) => queue.pump({
      valid: w => w.id === grant.id ? h.validNotice(coordinator, w.id) : 'hold',
      deliver: async (_target, event, admit, ready) => {
        if (!ready()) return false;
        admit();
        assert.equal(event.event_id, '$timer-' + grant.id);
        attempts.push(event.content!.body!);
        return finish;
      },
      report: error => { throw error; },
    });
    if (stage.startsWith('paused')) f.save({ active, pause: 'paused' });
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
    h.deliverPending(coordinator, home, notify);
    assert.equal(f.reload().pendingRoom(coordinator), undefined);
    await pump(); await pump();
    assert.equal(copies(), remaining);
    assert.equal(attempts.length, stage === 'cancelled' ? 0 : stage === 'interrupted' ? 2 : 1);
    for (const body of attempts) assert.deepEqual(JSON.parse(body.split('\n').at(-1)!), { from: author, room, grant, body: 'Initial' });
    if (stage === 'interrupted') assert.ok(attempts[1].endsWith(attempts[0]) && attempts[1] !== attempts[0]);
  });
});

test('a queued handoff keeps its receipt until the case ledger records the outcome', async t => {
  for (const outcome of ['notified', 'cancelled']) await t.test(outcome, async t => {
    const f = fixture(t), h = f.reload(), path = join(f.dir, 'background.json');
    let queue = new BackgroundTasks(path, f.dir);
    const pending = () => JSON.parse(readFileSync(path, 'utf8')).unacknowledgedHandoffs;
    const { grant } = h.reserve(author, room, coordinator, report, 'Initial');
    h.receive(room, coordinator, { type: 'm.room.message', sender: author, event_id: '$initial',
      content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant } }, home);
    const notify = (id: string, text: string) => queue.notify(id, home, text, { group: id, progress: false });
    assert.throws(() => h.deliverPending(coordinator, home, (id, text) => {
      notify(id, text);
      throw new Error('Lost acknowledgment');
    }), /Lost acknowledgment/);
    assert.deepEqual(pending(), [grant.id]);
    queue = new BackgroundTasks(path, f.dir);
    const notices = linkedCaseNotices(f.reload(), coordinator, home, async () => true, notify);
    renameSync(f.ledger, f.ledger + '.offline');
    await assert.rejects(notices.flush(queue), { code: 'ENOENT' });
    notify('ordinary', 'Other task');
    assert.deepEqual(pending(), [grant.id]);
    renameSync(f.ledger + '.offline', f.ledger);
    if (outcome === 'cancelled') f.save({ active: { ...active, dispatch: 'replacement' } });
    await notices.flush(queue);
    assert.equal(f.records()[grant.id][outcome], true);
    queue = new BackgroundTasks(path, f.dir);
    await linkedCaseNotices(f.reload(), coordinator, home, async () => true, notify).flush(queue);
    notify('later', 'Another task');
    assert.deepEqual(pending(), []);
  });
});

test('withdrawal cancels a deferred correction even without room access and survives echo replay', async t => {
  const f = fixture(t), h = f.reload();
  confirmFirstExchange(h);
  f.save({ active: { ...active, followup: B } });
  const grant = h.reserve(coordinator, room, author, follow, 'Review again').grant;
  const event = { type: 'm.room.message', sender: coordinator, event_id: '$second',
    content: { msgtype: 'm.text', body: 'Review again', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: grant } };
  h.receive(room, author, event, home);
  assert.equal(h.pendingRoom(author), room);
  f.save({ active });
  const reject = () => assert.fail('Withdrawn notice admitted');
  await linkedCaseNotices(f.reload(), author, home, async () => false, reject).flush();
  assert.equal(f.reload().pendingRoom(author), undefined);
  assert.throws(() => h.reserve(author, room, coordinator, final, 'C'));
  f.save({ active: { ...active, followup: B } });
  const restored = linkedCaseNotices(f.reload(), author, home, async () => true, reject);
  restored.receive(room, event);
  await restored.flush();
  assert.equal(f.records()[grant.id].event, '$second');
});

test('a final notice waits through pause and respects withdrawal after Matrix confirmation', t => {
  for (const withdraw of [false, true]) {
    const f = fixture(t), h = f.reload(), approved = { ...active, followup: B };
    f.save({ active: approved });
    for (const request of [report, correction, revised, follow]) {
      const [from, to] = request.phase === 'correction' ? [coordinator, author] : [author, coordinator];
      h.confirm(h.reserve(from, room, to, request, 'Note').grant.id, '$' + request.phase + (request === follow ? '2' : ''));
    }
    const r = h.reserve(author, room, coordinator, final, 'Final');
    h.confirm(r.grant.id, '$final');
    const event = { type: 'm.room.message', room_id: room, sender: author, event_id: '$final',
      content: { msgtype: 'm.text', body: 'Final', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: r.grant } };
    f.save({ active: approved, pause: 'paused' });
    h.receive(room, coordinator, event, home);
    const notices: string[] = [];
    const deliver = () => f.reload().deliverPending(coordinator, home, id => notices.push(id));
    deliver();
    assert.equal(notices.length, 0);
    f.save({ active: withdraw ? active : approved });
    deliver(); deliver();
    assert.deepEqual(notices, withdraw ? [] : [r.grant.id]);
    assert.equal(f.records()[r.grant.id].event, '$final');
  }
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

test('a concurrent room denial supersedes a handoff check through admission', async t => {
  const other = '!other:example.com';
  for (const [stage, delayedRoom, deniedRoom, observer = coordinator] of [
    ['enqueue', home.room, room],
    ['enqueue', home.room, room, author],
    ['late shared response', room, room],
    ['shared denial during home check', home.room, room],
    ['shared denial during home check', home.room, room, author],
    ['late home response', home.room, home.room],
    ['diagnostic denial', home.room, home.room],
    ['sync timeline ban', home.room, room, author],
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
    const { grant } = h.reserve(author, room, coordinator, report, 'Initial');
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
    const notices = linkedCaseNotices(h, coordinator, home, check,
      (id, text) => tasks.notify(id, home, text, { group: id, progress: false }));
    const sender = linkedCaseNotices(h, author, h.target(author)!, check, () => assert.fail());
    const bridge = new Bridge({
      botId: coordinator, kind: 'codex', state, since: 0, timeoutMs: 1000, linkedSession: () => home.key,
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
    notices.receive(room, { type: 'm.room.message', sender: author, event_id: '$initial',
      content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant } });
    if (stage !== 'enqueue') await notices.flush();
    delay = true;
    const delivery = stage === 'enqueue' ? notices.flush() : pump();
    await entered;
    // Incoming routing and peer discovery use this same room check.
    denied = true;
    if (stage === 'diagnostic denial' || stage === 'strict check of shared room') {
      const strict = h.observeHome(coordinator, (id, owner) => isPrivateRoom({
        getRoomState: async () => { throw Object.assign(new Error('Unavailable'), { statusCode: 404 }); },
      }, id, coordinator, owner, () => true));
      assert.equal(await strict(deniedRoom, home.sender), false);
    } else if (stage.startsWith('sync ') || stage.startsWith('m.room.')) {
      class Client extends MessageMatrixClient {
        override async getUserId() { return observer; }
        sync(rooms: object) { return this.processSync({ rooms }); }
      }
      const client = new Client('https://matrix.example.com', 'fixture', new SimpleFsStorageProvider(join(f.dir, 'sync.json')));
      client.roomAccess = { rooms:[room,home.room], allowed:() => true, invalidate:id => h.invalidateRoom(id, home.sender) };
      const event = stage.startsWith('m.room.') ? {type:stage, state_key:'', sender:author, content:{}} :
        { type: 'm.room.member', state_key: coordinator, sender: author,
        content: { membership: stage === 'sync timeline ban' ? 'ban' : 'leave' } };
      const part = stage === 'sync state leave' ? 'state' : 'timeline';
      await client.sync(stage === 'sync room departure' ? { leave: { [deniedRoom]: {} } } :
        { join: { [deniedRoom]: { [part]: { events: [event] } } } });
      denied = false; // A subsequent rejoin cannot revive the old check.
    } else if (stage === 'history write error') {
      const failed = h.observeAccess(async () => { throw new Error('Failed to save peer history'); });
      await assert.rejects(failed(deniedRoom, home.sender), /peer history/);
    } else {
      assert.equal(await (observer === author ? sender : notices).privateRoom(deniedRoom, home.sender), false);
    }
    release(); await delivery;
    if (stage === 'enqueue') assert.equal(h.pendingRoom(coordinator), room);
    assert.equal(turns, deniedRoom === other || stage === 'strict check of shared room' ? 1 : 0);
    denied = false;
    await notices.flush(); await pump(); await pump();
    assert.equal(turns, 1);
  });
});

test('a handoff remains conditional until the model starts', async t => {
  for (const change of ['withdrawal', 'pause', 'room loss', 'session change', 'steering', 'cancel', 'unrelated room',
    'startup withdrawal', 'startup pause', 'startup room loss', 'startup steering', 'startup retry']) await t.test(change, async t => {
    const startup = change.startsWith('startup ');
    const f = fixture(t), approved = { ...active, followup: B }, path = join(f.dir, 'background.json');
    let h = f.reload(), tasks = new BackgroundTasks(path, f.dir);
    f.save({ active: approved });
    confirmFirstExchange(h);
    const entry = h.reserve(coordinator, room, author, follow, 'Review again');
    h.confirm(entry.grant.id, '$second');
    const state = new State(join(f.dir, 'sessions.json'));
    state.update(home.key, { codex: home.session });
    let entered!: () => void, release!: () => void;
    const preparing = new Promise<void>(r => entered = r), gate = new Promise<void>(r => release = r);
    let checks = 0;
    const connect = () => linkedCaseNotices(h, author, home, async target => {
      // The first home check after turnStarted reads the input. Delay the final one.
      if (!startup && target === home.room && checks && --checks === 0) { entered(); await gate; }
      return true;
    }, (id, text) => tasks.notify(id, home, text, { group: id, progress: false }));
    let notices = connect();
    notices.receive(room, { type: 'm.room.message', sender: coordinator, event_id: '$second',
      content: { msgtype: 'm.text', body: 'Review again', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: entry.grant } });
    await notices.flush(tasks);
    const prompts: string[] = [];
    let attempts = 0;
    const bridge = new Bridge({
      botId: author, kind: 'codex', state, since: 0, timeoutMs: 2000, linkedSession: () => home.key,
      isAuthorized: sender => sender === home.sender, isPrivateRoom: (id, sender) => notices.privateRoom(id, sender),
      turnStarted: async () => { checks = 2; }, steer: async () => false,
      run: retryUnsentInput(async (...args) => {
        if (startup) {
          if (++attempts === 1 && change === 'startup retry') throw Object.assign(new Error('Retry'), { code: 'EAGAIN' });
          entered(); await gate;
        }
        args[8]?.submittingInput?.();
        prompts.push(args[1]);
        return 'Done';
      }),
      reply: async () => {},
      report: error => { if (change !== 'cancel') throw error; },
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
      f.save({ active });
      assert.throws(() => h.recheck(entry));
      f.save({ active: approved });
    } else if (change.endsWith('pause') || change.endsWith('steering')) f.save({ active: approved, pause: 'paused' });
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
    f.save({ active: approved });
    state.update(home.key, { codex: home.session });
    const terminal = change.endsWith('withdrawal') || change === 'cancel';
    if (terminal) { h = f.reload(); tasks = new BackgroundTasks(path, f.dir); notices = connect(); }
    await notices.flush(tasks); await pump(); await pump();
    assert.equal(prompts.filter(p => p.includes('Review again')).length, terminal ? 0 : 1);
  });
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

test('all five slots bind an immutable grant, transaction, revision and body', t => {
  const f = fixture(t), confirmed: string[] = [];
  for (const [i, request] of [report, correction, revised, follow, final].entries()) {
    if (i === 3) f.save({ active: { ...active, followup: B } });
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
    f.save({ active: { ...active, followup: B }, pause: 'paused' });
    assert.throws(() => reloaded.recheck(entry));
    f.save({ active: { ...active, followup: B } });
    reloaded.recheck(entry);
    const records = f.records();
    for (const id of confirmed) assert.deepEqual(records[id], previous[id]);
    assert.deepEqual(records[entry.grant.id].grant, entry.grant);
    confirmed.push(entry.grant.id);
  }
  assert.equal(new Set(confirmed).size, 5);
});

test('withdrawal stays effective across delayed room checks and reinstatement', async t => {
  for (const stage of ['lost response', 'echo', 'flush', 'queue', 'admission']) await t.test(stage, async t => {
    const f = fixture(t), h = f.reload(), approved = { ...active, followup: B };
    f.save({ active: approved });
    confirmFirstExchange(h);
    const grant = h.reserve(coordinator, room, author, follow, 'Review again').grant;
    if (stage !== 'lost response') h.confirm(grant.id, '$second');
    const event = { type: 'm.room.message', sender: coordinator, event_id: '$second',
      content: { msgtype: 'm.text', body: 'Review again', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: grant } };
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(r => release = r), entered = new Promise<void>(r => started = r);
    const tasks = new BackgroundTasks(join(f.dir, 'background.json'), f.dir);
    let deliveries = 0;
    const notices = linkedCaseNotices(h, author, home, async () => {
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
    f.save({ active });
    if (stage !== 'admission') {
      await notices.flush();
      await pump();
    }
    if (stage === 'admission') { release(); await first; }
    f.save({ active: approved });
    release(); await first;
    notices.receive(room, event);
    await notices.flush(); await pump();
    assert.equal(f.records()[grant.id].event, '$second');
    assert.equal(deliveries, 0);
  });
});

for (const stage of ['prepare', 'reserve', 'recheck'] as const) {
  test('sender observes withdrawal at ' + stage + ' while the recipient is offline', t => {
    const f = fixture(t), h = f.reload(), approved = { ...active, followup: B };
    f.save({ active: approved });
    confirmFirstExchange(h);
    const entry = h.reserve(coordinator, room, author, follow, 'Review again');
    f.save({ active });
    assert.throws(() => stage === 'recheck' ? h.recheck(entry) : h[stage](coordinator, room, author, follow, 'Review again'));
    f.save({ active: approved });
    const restored = f.reload();
    restored.receive(room, author, { type: 'm.room.message', sender: coordinator, event_id: '$late', content: {
      msgtype: 'm.text', body: 'Review again', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: entry.grant,
    } }, home);
    restored.deliverPending(author, home, () => assert.fail('Retransmitted a withdrawn notice'));
    assert.equal(f.records()[entry.grant.id].event, '$late');
    assert.equal(restored.validNotice(author, entry.grant.id), false);
  });
}

for (const stage of ['before echo', 'after echo', 'after enqueue']) {
  test('a replacement home session cannot receive an earlier report ' + stage, t => {
    const f = fixture(t), h = f.reload();
    const { grant } = h.reserve(author, room, coordinator, report, 'Initial');
    h.confirm(grant.id, '$initial');
    const event = { type: 'm.room.message', sender: author, event_id: '$initial', content: {
      msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant,
    } };
    const deliveries: string[] = [];
    if (stage !== 'before echo') h.receive(room, coordinator, event, home);
    if (stage === 'after enqueue') h.deliverPending(coordinator, home, id => deliveries.push(id));
    const replacement = { ...home, session: 'replacement' };
    const restored = f.reload(replacement);
    restored.receive(room, coordinator, event, replacement);
    restored.deliverPending(coordinator, replacement, id => deliveries.push(id));
    assert.deepEqual(deliveries, stage === 'after enqueue' ? [grant.id] : []);
    assert.equal(restored.validNotice(coordinator, grant.id), false);
    assert.equal(f.records()[grant.id].event, '$initial');
  });
}

test('busy or quota-blocked recipients defer Matrix access checks', async t => {
  const f = fixture(t), h = f.reload();
  const { grant } = h.reserve(author, room, coordinator, report, 'Initial');
  let idle = false, checks = 0;
  const notices = linkedCaseNotices(h, coordinator, home, async () => { checks++; return true; }, () => {}, () => idle);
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
  assert.throws(() => h.reserve(author, room, coordinator, report, 'Initial'), /Ledger sync failed/);
  assert.deepEqual(f.records(), {});
  assert.deepEqual(fs.readdirSync(f.dir), before);
  failing = false;
  const r = h.reserve(author, room, coordinator, report, 'Updated');
  assert.deepEqual(f.records()[r.grant.id], r);
});

test('a relocated ledger must sync its directory before a reservation can be reused', t => {
  const f = fixture(t), dir = join(f.dir, 'volume'), ledger = join(dir, 'records.json');
  mkdirSync(dir);
  renameSync(f.ledger, ledger);
  symlinkSync(ledger, f.ledger);
  const h = f.reload(), prepared = h.prepare(author, room, coordinator, report, 'Initial');
  const reserve = (registry: CaseHandoffs) => registry.reserve(author, room, coordinator, report, 'Initial');
  const volume = fs.statSync(dir);
  let failing = true;
  failLedgerSync(t, stat => failing && stat.isDirectory() && stat.ino === volume.ino && !!f.records()[prepared.grant.id]);
  assert.throws(() => reserve(h), /Ledger sync failed/);
  assert.ok(fs.lstatSync(f.ledger).isSymbolicLink());
  assert.deepEqual(f.records()[prepared.grant.id], prepared);
  assert.throws(() => reserve(h), /Ledger sync failed/);
  assert.throws(() => h.recheck(prepared), /Ledger sync failed/);
  assert.throws(() => reserve(f.reload()), /Ledger sync failed/);
  failing = false;
  h.recheck(reserve(h));
});

test('a failed ledger directory sync keeps an echo retryable and invalidates the pending index', t => {
  const f = fixture(t), h = f.reload(), { grant } = h.reserve(author, room, coordinator, report, 'Initial');
  const echo = () => h.receive(room, coordinator, { type: 'm.room.message', sender: author, event_id: '$initial',
    content: { msgtype: 'm.text', body: 'Initial', 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant } }, home);
  assert.equal(h.pendingRoom(coordinator), undefined);
  let failing = true;
  failLedgerSync(t, stat => failing && stat.isDirectory() && !!f.records()[grant.id].pending);
  assert.throws(echo, /Ledger sync failed/);
  assert.throws(echo, /Ledger sync failed/);
  assert.throws(() => h.pendingRoom(coordinator), /Ledger sync failed/);
  failing = false;
  echo();
  const notices: string[] = [];
  h.deliverPending(coordinator, home, id => notices.push(id));
  f.reload().deliverPending(coordinator, home, id => notices.push(id));
  assert.deepEqual(notices, [grant.id]);
});

test('a failed ledger write cannot revive an observed withdrawal', async t => {
  for (const stage of ['sender', 'echo', 'queue']) await t.test(stage, t => {
    const f = fixture(t), h = f.reload(), approved = { ...active, followup: B };
    f.save({ active: approved });
    confirmFirstExchange(h);
    const entry = h.reserve(coordinator, room, author, follow, 'Review again');
    const { grant } = entry;
    const echo = () => h.receive(room, author, { type: 'm.room.message', sender: coordinator, event_id: '$second',
      content: { msgtype: 'm.text', body: 'Review again', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: grant } }, home);
    if (stage !== 'sender') echo();
    if (stage === 'queue') h.deliverPending(author, home, () => {});
    f.save({ active });
    let failing = true;
    failLedgerSync(t, stat => failing && stat.isFile());
    if (stage === 'sender') assert.throws(() => h.recheck(entry), /Ledger sync failed/);
    if (stage === 'echo') assert.equal(h.pendingRooms(author).length, 0);
    if (stage === 'queue') assert.equal(h.validNotice(author, grant.id), 'hold');
    assert.equal(f.records()[grant.id].cancelled, undefined);
    f.save({ active: approved });
    failing = false;
    if (stage === 'sender') echo();
    h.deliverPending(author, home, () => assert.fail('Revived a withdrawn notice'));
    assert.equal(h.validNotice(author, grant.id), false);
    assert.equal(f.reload().validNotice(author, grant.id), false);
    assert.equal(f.records()[grant.id].event, '$second');
  });
});

for (const failed of [false,true]) test('history pages invalidate pending checks before the next page ' +
  (failed ? 'fails' : 'arrives'), async t => {
  const f = fixture(t), h = f.reload(), valid = h.guardRooms(home.sender,room);
  let pages = 0;
  class Client extends MessageMatrixClient {
    override async getUserId() { return coordinator; }
    override async doRequest() {
      if (++pages === 1) return {chunk:[{type:'m.room.member',state_key:author,event_id:'$change',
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

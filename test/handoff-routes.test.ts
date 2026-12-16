import assert from 'node:assert/strict';
import fs, { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BackgroundTasks } from '../src/background-tasks.js';
import { Bridge } from '../src/bridge.js';
import { ConversationLinks } from '../src/conversation-links.js';
import { LINKED_HANDOFF, LinkedHandoffs, linkedNotices } from '../src/linked-handoffs.js';
import { linkedRoomMessages, roomMessageDelivery } from '../src/room-messages.js';
import { bot, event, home, homeTarget, key, linkedToolsFixture, owner, peer, shared, signal } from './fixtures/linked-tools.js';

const other = '!build:example.com', third = '@carol:example.com', thirdHome = '!carol:example.com';
const phase = { name: 'build', from: third, to: bot, room: other };
const handoff = { dispatch: 'demo-1' }, active = { ...handoff, phase: phase.name };
const text = 'Tests passed.';
const echo = (grant: { id: string; dispatch: string }, sender = third) => ({
  type: 'm.room.message', event_id: '$result', sender,
  content: { msgtype: 'm.text', body: text, 'm.mentions': { user_ids: [bot] }, [LINKED_HANDOFF]: grant },
});

function fixture(t: TestContext) {
  const f = linkedToolsFixture(t), config = join(f.dir, 'links.json');
  const agents = JSON.parse(readFileSync(config, 'utf8'));
  const accounts = [bot, peer, third].map(userId => ({ userId, kind: 'codex' as const, name: userId, accessToken: 'test' }));
  f.state.update(JSON.stringify([thirdHome, owner, null]), { codex: 'carol-session' });
  agents.agents.push({ bot: third, owner, home: thirdHome, session: 'carol-session' });
  agents.rooms.push({ room: other, owner, bots: [third, bot] });
  writeFileSync(config, JSON.stringify(agents));
  const links = new ConversationLinks(config, join(f.dir, 'history.json'), accounts, f.state, owner);
  const state = join(f.dir, 'active.json'), ledger = join(f.dir, 'linked-handoff-ledger.json');
  const save = (active: unknown) => writeFileSync(state, JSON.stringify({ active }));
  save(active);
  writeFileSync(ledger, '{}');
  const policy = { participants: [bot, peer], room: shared, state };
  const reload = (phases = [phase]) => {
    writeFileSync(join(f.dir, 'linked-handoffs.json'), JSON.stringify({ ...policy, phases }));
    const h = LinkedHandoffs.load(f.dir)!;
    h.validateLinks(links, accounts, f.state);
    return h;
  };
  return { ...f, links, policy, reload, ledger, save, records: () => JSON.parse(readFileSync(ledger, 'utf8')) };
}

test('named routes require unique names and local participants linked to each configured room', t => {
  const f = fixture(t);
  for (const phases of [null, {}, [null], [phase, phase], [{ ...phase, name: '' }], [{ ...phase, name: 'bad route' }],
    [{ ...phase, from: bot }], [{ ...phase, to: 'invalid' }], [{ ...phase, room: 'invalid' }], [{ ...phase, extra: true }]]) {
    assert.throws(() => new LinkedHandoffs({ ...f.policy, phases: phases as typeof phase[] }, f.ledger));
  }
  for (const route of [{ ...phase, room: shared }, { ...phase, from: peer }, { ...phase, to: peer }]) {
    assert.throws(() => f.reload([route]), /linked/);
  }
  const h = f.reload();
  for (const value of [{ ...active, from: peer }, { ...active, phase: 'missing' }, { ...handoff, from: third }]) {
    f.save(value);
    assert.throws(() => h.reserve(third, other, bot, handoff, text));
    assert.throws(() => h.reserve(peer, shared, bot, handoff, text));
  }
  assert.deepEqual(f.records(), {});
});

test('one dispatch selects one exact route and message, with no phase on the wire', async t => {
  const f = fixture(t), h = f.reload();
  assert.throws(() => h.reserve(peer, shared, bot, handoff, text));
  assert.throws(() => h.reserve(third, shared, bot, handoff, text));
  assert.throws(() => h.reserve(third, other, peer, handoff, text));
  const sent: object[] = [];
  const send = roomMessageDelivery(linkedRoomMessages(f.links, third, { room: thirdHome, event: event(null),
    key: f.links.key(third, thirdHome, { sender: owner }) }, {
    handoffs: h, stopping: () => false, allowed: async () => true, send: async () => assert.fail(),
    sendHandoff: async (room, content, id, authorize, pending) => {
      await authorize();
      assert.equal(pending(), true);
      sent.push({ room, content, id });
      return '$result';
    },
  }));
  const request = { action: 'send', room: other, mentions: [bot], id: 'one', text, handoff };
  await assert.rejects(send({ ...request, handoff: active }, signal()));
  const { transaction_id: id } = JSON.parse(await send(request, signal()));
  const r = f.reload().reserve(third, other, bot, handoff, text);
  assert.deepEqual(r.grant, { dispatch: handoff.dispatch, id });
  assert.deepEqual(sent, [{ room: other, content: echo(r.grant).content, id }]);
  assert.equal(r.event, '$result');
  assert.throws(() => h.reserve(third, other, bot, handoff, 'Changed'));
  f.save({ ...handoff, from: peer });
  assert.throws(() => h.reserve(peer, shared, bot, handoff, text));
  f.save({ dispatch: 'demo-2', from: peer });
  assert.notEqual(h.reserve(peer, shared, bot, { dispatch: 'demo-2' }, text).grant.id, id);
});

for (const change of ['removed', 'rerouted', 'renamed', 'session']) {
  test('withdrawal before transport retires the dispatch permanently on ' + change, t => {
    const f = fixture(t), h = f.reload(), r = h.reserve(third, other, bot, handoff, text);
    if (change === 'session') {
      f.state.update(key, { codex: 'replacement' });
      assert.throws(() => h.recheck(r));
      f.state.update(key, { codex: homeTarget.session });
    } else if (change === 'renamed') {
      const alias = { ...phase, name: 'publish' };
      f.save({ ...handoff, phase: alias.name });
      f.reload([phase, alias]);
    } else {
      writeFileSync(f.policy.state, '{');
      f.reload(change === 'removed' ? [] : [{ ...phase, room: shared, from: peer }]);
    }
    f.save(active);
    const restored = f.reload();
    assert.throws(() => restored.recheck(r));
    assert.throws(() => restored.reserve(third, other, bot, handoff, text));
    assert.equal(f.records()[r.grant.id].cancelled, true);
  });
}

test('a failed startup withdrawal write cannot silently skip a removed route', t => {
  const f = fixture(t), h = f.reload(), entry = h.reserve(third, other, bot, handoff, text);
  const original = fs.fsyncSync;
  const mock = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isFile()) throw new Error('Ledger write failed');
    original(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.reload([]), /Ledger write failed/);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  f.reload([]);
  assert.throws(() => f.reload().recheck(entry));
});

for (const stage of ['waiting for access', 'queued']) {
  test('removing and restoring a route permanently withdraws a notice ' + stage, async t => {
    const f = fixture(t), h = f.reload(), { grant } = h.reserve(third, other, bot, handoff, text);
    const notices = linkedNotices(h, bot, homeTarget, async () => stage === 'queued',
      (id, message) => f.background.notify(id, homeTarget, message, { group: id, progress: false }));
    notices.receive(other, echo(grant));
    await notices.flush();
    assert.equal(!!f.records()[grant.id].notified, stage === 'queued');
    f.reload([]);
    const restored = linkedNotices(f.reload(), bot, homeTarget, async () => true, () => assert.fail());
    restored.receive(other, echo(grant));
    await restored.flush(f.background);
    assert.equal(restored.valid(grant.id), false);
    assert.equal(f.records()[grant.id].pending, undefined);
    await f.background.pump({
      valid: w => restored.valid(w.id),
      deliver: async () => assert.fail(),
      report: error => { throw error; },
    });
  });
}

test('a late room check cannot admit a replacement dispatch in another room', async t => {
  const f = fixture(t), h = f.reload(), first = h.reserve(third, other, bot, handoff, text);
  const ids: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => release = resolve);
  let allowPair = false;
  const notices = linkedNotices(h, bot, homeTarget, async room => {
    if (room === other) await wait;
    return room !== shared || allowPair;
  }, id => ids.push(id));
  notices.receive(shared, echo(first.grant));
  assert.equal(f.records()[first.grant.id].event, null);
  notices.receive(other, echo(first.grant));
  const old = notices.flush();
  f.save({ dispatch: 'demo-2', from: peer });
  const second = h.reserve(peer, shared, bot, { dispatch: 'demo-2' }, text);
  notices.receive(shared, echo(second.grant, peer));
  release();
  await old;
  await notices.flush();
  assert.deepEqual(ids, []);
  allowPair = true;
  await notices.flush();
  assert.deepEqual(ids, [second.grant.id]);
});

test('enqueue and backend submission both require the pinned route and home after a restart', async t => {
  const f = fixture(t), h = f.reload(), { grant } = h.reserve(third, other, bot, handoff, text);
  const checks: string[] = [], prompts: string[] = [];
  let deny = other;
  const connect = (registry: LinkedHandoffs) => linkedNotices(registry, bot, homeTarget, async room => {
    checks.push(room);
    return room !== deny;
  }, (id, message) => f.background.notify(id, homeTarget, message, { group: id, progress: false }));
  const receiving = connect(h);
  receiving.receive(other, echo(grant));
  await receiving.flush();
  assert.deepEqual(checks, [other]);
  deny = home;
  await receiving.flush();
  assert.equal(f.records()[grant.id].notified, undefined);
  deny = '';
  await receiving.flush();
  assert.equal(f.records()[grant.id].notified, true);
  const restored = f.reload(), notices = connect(restored), queue = new BackgroundTasks(f.queueFile, f.dir);
  const bridge = new Bridge({
    botId: bot, kind: 'codex', state: f.state, since: 0, timeoutMs: 2000, linkedSession: () => key,
    isAuthorized: sender => sender === owner, isPrivateRoom: notices.privateRoom,
    run: async (...args) => { args[8]?.submittingInput?.(); prompts.push(args[1]); return 'NO_REPLY'; },
    reply: async () => {}, report: error => { throw error; },
  });
  const pump = () => queue.pump({
    valid: w => notices.valid(w.id),
    deliver: async (w, event, admit, ready, complete) => {
      const current = await notices.guardAdmission(w.id, ready);
      return !!current && bridge.resumeBackground(w.room, event, w.session, admit, current, complete, 'start');
    },
    report: error => { throw error; },
  });
  checks.length = 0;
  deny = other;
  await pump();
  assert.deepEqual(checks, [other]);
  assert.equal(prompts.length, 0);
  deny = shared;
  await pump(); await pump();
  assert.ok(checks.includes(home));
  assert.equal(prompts.length, 1);
  assert.deepEqual(JSON.parse(prompts[0].split('\n').at(-1)!), { from: third, room: other, grant, body: text });
});

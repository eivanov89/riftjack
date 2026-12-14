import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { linkedRoomMessages } from '../src/room-messages.js';
import type { MatrixEvent } from '../src/bridge.js';
import { bot, peer, home, shared, key, homeTarget, event, linkedToolsFixture } from './fixtures/linked-tools.js';
import { CASE_HANDOFF, CaseHandoffs, linkedCaseNotices } from '../src/case-handoffs.js';
import { failJournalSave } from './fixtures/journal-failure.js';

function loaded(dir: string, target: typeof homeTarget) {
  const registry = CaseHandoffs.load(dir)!;
  registry.validateParticipants(() => target);
  return registry;
}

function roomEcho(receipt: ReturnType<CaseHandoffs['reserve']>, event_id: string, body: string): MatrixEvent {
  return { type: 'm.room.message', room_id: receipt.room, sender: receipt.from, event_id,
    content: { msgtype: 'm.text', body, 'm.mentions': { user_ids: [receipt.to] }, [CASE_HANDOFF]: receipt.grant } };
}

function workflowFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const author = '@author:example.com', reviewer = '@reviewer:example.com', coordinator = '@editor:example.com';
  const room = '!reports:example.com', reviewRoom = '!review:example.com', state = join(dir, 'active.json');
  const policy = { author, coordinator, room, state, reportRequires: 'assessment', phases: [
    { phase: 'proposal', from: author, to: reviewer, room: reviewRoom, dispatchRevision: 'master' },
    { phase: 'assessment', from: reviewer, to: author, room: reviewRoom, sameRevisionAs: 'proposal' },
  ] };
  const id = 'demo/0001_work', revision = 'a'.repeat(40);
  const input = (phase: string, rev = revision) => ({ case: id, phase, revision: rev });
  const activate = (dispatch: string) => writeFileSync(state, JSON.stringify({ active: { case: id, dispatch, master: revision } }));
  writeFileSync(join(dir, 'case-handoff-ledger.json'), '{}');
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify(policy));
  activate('one');
  const target = { room: '!home:example.com', sender: '@alice:example.com', session: 'native', key: 'key' };
  return { dir, author, reviewer, coordinator, room, reviewRoom, policy, input, activate, target };
}

test('phase definitions must be distinct and refer only to earlier phases', t => {
  const { dir, policy } = workflowFixture(t);
  const [first, second] = policy.phases;
  for (const phases of [null, [first, first], [{ ...first, phase: 'report' }], [second, first],
    [{ ...first, requires: 'proposal' }], [{ ...first, require: 'unknown' }], [{ ...first, dispatchRevision: 'a.b' }]]) {
    writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify({ ...policy, reportRequires: undefined, phases }));
    assert.throws(() => CaseHandoffs.load(dir), /phase/);
  }
});

test('changing a dispatch pin holds the notice but preserves the confirmed receipt', t => {
  const { dir, author, reviewer, reviewRoom, policy, activate, input, target } = workflowFixture(t);
  const registry = loaded(dir, target);
  const entry = registry.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal');
  registry.receive(reviewRoom, reviewer, roomEcho(entry, '$proposal', 'Proposal'), target);
  writeFileSync(policy.state, JSON.stringify({ active: { case: entry.grant.case, dispatch: 'one', master: 'b'.repeat(40) } }));
  assert.deepEqual(registry.pendingRooms(reviewer), []);
  assert.throws(() => registry.reserve(author, reviewRoom, reviewer, input('proposal', 'b'.repeat(40)), 'Replacement'));
  registry.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment');
  activate('one');
  assert.deepEqual(registry.pendingRooms(reviewer), [reviewRoom]);
});

test('a report depends on confirmed handoffs in the configured rooms and dispatch', t => {
  const { dir, author, reviewer, coordinator, room, reviewRoom, policy, input, activate, target } = workflowFixture(t);
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify({ ...policy, reportRequire: 'assessment' }));
  assert.throws(() => CaseHandoffs.load(dir), /configuration/);
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify(policy));
  let registry = loaded(dir, target);
  const report = () => registry.reserve(author, room, coordinator, input('report', 'c'.repeat(40)), 'Report');
  assert.throws(report);
  assert.throws(() => registry.reserve(author, reviewRoom, reviewer, input('proposal', 'b'.repeat(40)), 'Proposal'));
  const proposal = registry.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal');
  const assess = () => registry.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment');
  assert.throws(assess);
  registry.confirm(proposal.grant.id, '$proposal');
  assert.throws(() => registry.reserve(reviewer, room, author, input('assessment'), 'Assessment'));
  assert.throws(() => registry.reserve(reviewer, reviewRoom, author, input('assessment', 'b'.repeat(40)), 'Assessment'));
  const assessment = assess();
  assert.throws(report);
  registry.confirm(assessment.grant.id, '$assessment');
  const file = join(dir, 'case-handoffs.json');
  writeFileSync(file, JSON.stringify({ ...policy, phases: policy.phases.map(rule =>
    rule.phase === 'assessment' ? { ...rule, from: coordinator } : rule) }));
  registry = loaded(dir, target);
  assert.throws(report);
  writeFileSync(file, JSON.stringify(policy));
  registry = loaded(dir, target);
  assert.equal(report().grant.phase, 'report');
  activate('two');
  assert.throws(report);
});

for (const phase of ['assessment', 'report']) for (const echo of ['none', 'before', 'during']) {
  test(`${phase} waits for a restored predecessor route with echo ${echo}`, t => {
    const { dir, author, reviewer, coordinator, reviewRoom, room, policy, input, target } = workflowFixture(t);
    const registry = loaded(dir, target);
    registry.confirm(registry.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal').grant.id, '$proposal');
    const report = phase === 'report';
    if (report) registry.confirm(registry.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment').grant.id, '$assessment');
    const from = report ? author : reviewer, to = report ? coordinator : author, destination = report ? room : reviewRoom;
    const reserve = (h: CaseHandoffs) => h.reserve(from, destination, to, input(phase), 'Update');
    const entry = reserve(registry);
    const receive = (h: CaseHandoffs) => h.receive(destination, to, { type: 'm.room.message', sender: from, event_id: '$update',
      content: { msgtype: 'm.text', body: 'Update', 'm.mentions': { user_ids: [to] }, [CASE_HANDOFF]: entry.grant } }, target);
    if (echo === 'before') receive(registry);
    const config = join(dir, 'case-handoffs.json');
    const predecessor = report ? 'assessment' : 'proposal';
    writeFileSync(config, JSON.stringify({ ...policy, phases: policy.phases.map(rule =>
      rule.phase === predecessor ? { ...rule, room: '!moved:example.com' } : rule) }));
    const changed = loaded(dir, target);
    assert.throws(() => reserve(changed));
    assert.throws(() => changed.recheck(entry));
    if (echo === 'during') receive(changed);
    assert.deepEqual(changed.pendingRooms(to), []);
    const delivered: string[] = [];
    const deliver = (h: CaseHandoffs) => h.deliverPending(to, target, id => delivered.push(id), destination);
    deliver(changed);
    assert.deepEqual(delivered, []);
    assert.equal(changed.validNotice(to, entry.grant.id), 'hold');
    writeFileSync(config, JSON.stringify(policy));
    const restored = loaded(dir, target);
    const retry = reserve(restored);
    assert.equal(retry.grant.id, entry.grant.id);
    assert.equal(restored.recheck(retry), echo === 'none' ? undefined : '$update');
    if (echo === 'none') receive(restored);
    deliver(restored);
    deliver(restored);
    assert.deepEqual(delivered, [entry.grant.id]);
  });
}

test('a private notification requires access to the receipt room and the home room', async t => {
  const { dir, author, reviewer, reviewRoom, input, target } = workflowFixture(t);
  const registry = loaded(dir, target);
  const proposal = registry.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal');
  registry.confirm(proposal.grant.id, '$proposal');
  const assessment = registry.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment');
  const readable = new Set([target.room]);
  const notified: string[] = [];
  const notices = linkedCaseNotices(registry, author, target, async candidate => readable.has(candidate),
    receipt => notified.push(receipt));
  notices.receive(reviewRoom, roomEcho(assessment, '$assessment', 'Assessment'));
  await notices.flush();
  assert.equal(notified.length, 0);
  assert.equal(await notices.guardAdmission(assessment.grant.id), undefined);
  readable.delete(target.room);
  readable.add(reviewRoom);
  await notices.flush();
  assert.equal(notified.length, 0);
  readable.add(target.room);
  await notices.flush();
  assert.equal((await notices.guardAdmission(assessment.grant.id))?.(), true);
  assert.deepEqual(notified, [assessment.grant.id]);
});

function twoRoomFixture(t: TestContext) {
  const { dir, author, reviewer, coordinator, reviewRoom, input, policy, target } = workflowFixture(t);
  const thirdRoom = '!third:example.com';
  const nextPolicy = { ...policy, phases: [...policy.phases, { phase: 'notes', from: reviewer, to: author, room: thirdRoom, requires: 'proposal' }] };
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify(nextPolicy));
  const registry = loaded(dir, target);
  const first = registry.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal');
  assert.throws(() => registry.reserve(reviewer, thirdRoom, author, input('notes'), 'Notes'));
  registry.confirm(first.grant.id, '$parallel');
  const queued = registry.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment');
  const notes = registry.reserve(reviewer, thirdRoom, author, input('notes'), 'Notes');
  return { dir, author, reviewer, coordinator, reviewRoom, policy, target, thirdRoom, registry, first, queued, notes };
}

test('a later notice in another room can be queued while a room check is still pending', async t => {
  const { author, reviewRoom, target, thirdRoom, registry, queued, notes } = twoRoomFixture(t);
  const notified: string[] = [];
  let release!: () => void, checks = 0;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const notices = linkedCaseNotices(registry, author, target, async candidate => {
    if (candidate === reviewRoom) {
      checks++;
      await waiting;
    }
    return true;
  }, receipt => notified.push(receipt));
  notices.receive(reviewRoom, roomEcho(queued, '$assessment', 'Assessment'));
  const pending = notices.flush();
  try {
    notices.receive(thirdRoom, roomEcho(notes, '$notes', 'Notes'));
    await notices.flush();
    assert.deepEqual(notified, [notes.grant.id]);
    assert.equal(checks, 1);
  } finally {
    release();
    await pending;
  }
  assert.deepEqual(notified, [notes.grant.id, queued.grant.id]);
});

test('a failed room check leaves other notices deliverable and revoked routes relinquish pending text', async t => {
  const { dir, author, reviewer, coordinator, reviewRoom, policy, target, thirdRoom, registry, first, queued, notes } = twoRoomFixture(t);
  const notified: string[] = [];
  const retry = linkedCaseNotices(registry, author, target, async candidate => {
    if (candidate === reviewRoom) throw Error('room unavailable');
    return true;
  }, receipt => notified.push(receipt));
  for (const [source, body, slot] of [[reviewRoom, 'Assessment', queued], [thirdRoom, 'Notes', notes]] as const) {
    retry.receive(source, roomEcho(slot, '$' + body, body));
  }
  await assert.rejects(retry.flush(), /room unavailable/);
  assert.deepEqual(notified, [notes.grant.id]);
  assert.equal(registry.pendingRoom(author, reviewRoom), reviewRoom);
  const ledger = join(dir, 'case-handoff-ledger.json');
  renameSync(ledger, ledger + '.held');
  try {
    const idle = linkedCaseNotices(registry, coordinator, target, async () => assert.fail('Unexpected room check'), () => assert.fail());
    await idle.flush();
  } finally { renameSync(ledger + '.held', ledger); }
  registry.receive(reviewRoom, reviewer, roomEcho(first, '$parallel', 'Proposal'), target);
  assert.equal(registry.pendingRoom(reviewer, reviewRoom), reviewRoom);
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify({ ...policy, reportRequires: undefined, phases: [] }));
  const changed = loaded(dir, target);
  await linkedCaseNotices(changed, coordinator, target, async candidate => {
    assert.notEqual(candidate, reviewRoom);
    return true;
  }, () => assert.fail('Revoked notice was delivered')).flush();
  assert.equal(changed.pendingRoom(author, reviewRoom), undefined);
  const reconciled = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.equal(reconciled[first.grant.id].event, '$parallel');
  assert.equal(reconciled[first.grant.id].pending, undefined);
  const old = reconciled[queued.grant.id];
  assert.equal(old.event, '$Assessment');
  assert.equal(old.pending, undefined);
  changed.receive(reviewRoom, author, roomEcho(queued, '$Assessment', 'Assessment'), target);
  assert.equal(changed.pendingRoom(author, reviewRoom), undefined);
});

for (const mode of ['start', 'bootstrap', 'restore', 'replace']) test(`pending handoff survives configuration inspection during ${mode}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data'), workspace = join(dir, 'workspace');
  mkdirSync(data); mkdirSync(workspace);
  const room = '!reports:example.com', author = '@author:example.com', coordinator = '@editor:example.com';
  const policyFile = join(data, 'case-handoffs.json'), ledger = join(data, 'case-handoff-ledger.json');
  const state = join(data, 'state.json'), policy = { author, coordinator, room, state };
  const target = { room: '!home:example.com', sender: '@alice:example.com', session: 'native', key: 'key' };
  const caseId = 'demo/0001_work';
  const activate = (dispatch: string) => writeFileSync(state, JSON.stringify({ active: { case: caseId, dispatch } }));
  activate('one');
  writeFileSync(ledger, '{}'); writeFileSync(policyFile, JSON.stringify(policy));
  const registry = loaded(data, target);
  const body = 'Ready';
  const { grant } = registry.reserve(author, room, coordinator, { case: caseId, phase: 'report', revision: 'a'.repeat(40) }, body);
  registry.receive(room, coordinator, { type: 'm.room.message', sender: author, event_id: '$report',
    content: { msgtype: 'm.text', body, 'm.mentions': { user_ids: [coordinator] }, [CASE_HANDOFF]: grant } }, target);
  const before = readFileSync(ledger, 'utf8');
  if (mode === 'start' || mode === 'bootstrap') {
    writeFileSync(policyFile, JSON.stringify({ ...policy, room: '!unlinked:example.com' }));
    writeFileSync(join(data, 'accounts.json'), JSON.stringify(['manager', 'codex'].map(kind => ({
      userId: '@' + kind + ':example.com', kind, name: kind, roomId: target.room, accessToken: 'test-token',
    }))));
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/main.ts', import.meta.url)),
      ...(mode === 'bootstrap' ? ['--bootstrap-codex'] : [])], { cwd: dir, encoding: 'utf8', timeout: 8000, env: {
        PATH: process.env.PATH, HOME: dir, MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: target.sender,
        DATA_DIR: data, RIFTJACK_WORKSPACE: workspace,
      } });
    assert.equal(result.error, undefined);
    if (mode === 'bootstrap') assert.equal(result.status, 0, result.stderr);
    else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Both handoff participants must be local linked agents/);
    }
  } else {
    rmSync(policyFile);
    assert.equal(CaseHandoffs.load(data), undefined);
    if (mode === 'replace') activate('two');
  }
  assert.equal(readFileSync(ledger, 'utf8'), before);
  writeFileSync(policyFile, JSON.stringify(policy));
  const delivered: string[] = [];
  const restored = linkedCaseNotices(loaded(data, target), coordinator, target, async () => true, id => delivered.push(id));
  await restored.flush(); await restored.flush();
  assert.deepEqual(delivered, mode === 'replace' ? [] : [grant.id]);
  const row = JSON.parse(readFileSync(ledger, 'utf8'))[grant.id];
  assert.equal(row.event, '$report'); assert.equal(row.pending, undefined);
});

test('a paused dispatch without pending work keeps its idle index', t => {
  const { dir, author, target, policy } = workflowFixture(t);
  const registry = loaded(dir, target);
  writeFileSync(policy.state, JSON.stringify({ pause: true }));
  assert.deepEqual(registry.pendingRooms(author), []);
  const ledger = join(dir, 'case-handoff-ledger.json');
  renameSync(ledger, ledger + '.held');
  assert.deepEqual(registry.pendingRooms(author), []);
});

for (const unavailable of [false, true]) test('a late echo cannot strand text for a removed recipient, unavailable state=' + unavailable, async t => {
  const { dir, author, reviewer, coordinator, reviewRoom, input, policy, target } = workflowFixture(t);
  const original = loaded(dir, target);
  const { grant } = original.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal');
  original.receive(reviewRoom, reviewer, { type: 'm.room.message', sender: author, event_id: '$proposal',
    content: { msgtype: 'm.text', body: 'Proposal', 'm.mentions': { user_ids: [reviewer] }, [CASE_HANDOFF]: grant } }, target);
  const assessment = original.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment');
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify({ ...policy, reportRequires: undefined, phases: [] }));
  const changed = loaded(dir, target);
  changed.receive(reviewRoom, author, { type: 'm.room.message', sender: reviewer, event_id: '$assessment',
    content: { msgtype: 'm.text', body: 'Assessment', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: assessment.grant } }, target);
  if (unavailable) renameSync(policy.state, policy.state + '.held');
  await linkedCaseNotices(changed, coordinator, target, async () => true, () => assert.fail()).flush();
  const records = JSON.parse(readFileSync(join(dir, 'case-handoff-ledger.json'), 'utf8'));
  assert.equal(records[grant.id].event, '$proposal');
  assert.equal(records[assessment.grant.id].event, '$assessment');
  assert.equal(records[grant.id].pending, undefined);
  if (unavailable) renameSync(policy.state + '.held', policy.state);
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify(policy));
  const delivered: string[] = [];
  await linkedCaseNotices(loaded(dir, target), reviewer, target, async () => true, id => delivered.push(id)).flush();
  assert.deepEqual(delivered, []);
});

for (const name of ['proposal', 'report']) test('a late echo confirms an accepted transaction after changing the route for ' + name, async t => {
  const f = linkedToolsFixture(t), state = join(f.dir, 'dispatch.json'), config = join(f.dir, 'case-handoffs.json');
  const phase = { phase: 'proposal', from: bot, to: peer, room: shared };
  const policy = { author: bot, coordinator: peer, room: shared, state };
  const request = { action: 'send' as const, id: 'proposal', room: shared, mentions: [peer], text: 'Ready to review',
    handoff: { case: 'demo/0001_work', phase: name, revision: 'a'.repeat(40) } };
  const configure = (removed = false) => {
    const phases = removed ? [] : [phase];
    const room = removed && name === 'report' ? '!other:example.com' : shared;
    writeFileSync(config, JSON.stringify({ ...policy, room, phases }));
    return loaded(f.dir, homeTarget);
  };
  writeFileSync(state, JSON.stringify({ active: { case: request.handoff.case, dispatch: 'one' } }));
  writeFileSync(join(f.dir, 'case-handoff-ledger.json'), '{}');
  let registry = configure(), calls = 0, transaction = '', echo!: MatrixEvent;
  const send = () => linkedRoomMessages(f.links, bot, { room: home, event: event('$home-thread'), key }, {
    allowed: async () => true, stopping: () => false, handoffs: registry, send: async () => assert.fail(),
    sendHandoff: async (room, content, txn, authorize, current) => {
      await authorize(); assert.ok(current()); calls++; transaction = txn;
      echo = { type: 'm.room.message', room_id: room, sender: bot, event_id: '$accepted', content };
      throw Error('Response lost');
    },
  })(request, new AbortController().signal);
  await assert.rejects(send(), /Response lost/);
  registry = configure(true);
  const notices = linkedCaseNotices(registry, peer, homeTarget, async () => true, () => assert.fail('Revoked notice'));
  await notices.flush();
  notices.receive(shared, echo);
  await notices.flush();
  assert.equal(await notices.guardAdmission(transaction), undefined);
  const row = JSON.parse(readFileSync(join(f.dir, 'case-handoff-ledger.json'), 'utf8'))[transaction];
  assert.equal(row.event, '$accepted'); assert.equal(row.pending, undefined);
  const restore = failJournalSave(realpathSync(join(f.dir, 'case-handoff-ledger.json')), t);
  try { notices.receive(shared, echo); } finally { restore(); }
  registry = configure();
  assert.equal(JSON.parse(await send()).event_id, '$accepted');
  assert.equal(calls, 1);
  const delivered: string[] = [];
  const restored = linkedCaseNotices(registry, peer, homeTarget, async () => true, id => delivered.push(id));
  await restored.flush();
  assert.deepEqual(delivered, []);
  for (let replay = 0; replay < 2; replay++) {
    restored.receive(shared, echo);
    await restored.flush();
    assert.deepEqual(delivered, [transaction]);
  }
});

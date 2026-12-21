import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LinkedHandoffs, LINKED_HANDOFF } from '../src/linked-handoffs.js';
import { DispatchEvidence, dispatchOutcome } from '../src/dispatch-evidence.js';
import { executorPolicy, parseExecutorRequest } from '../src/executor-protocol.js';
import { ConversationLinks } from '../src/conversation-links.js';
import { State } from '../src/state.js';
import { configureHostDiagnostics, configureOwnerDiagnostics } from '../src/diagnostics.js';
import { BackgroundTasks } from '../src/background-tasks.js';
import type { MatrixEvent } from '../src/bridge.js';
import { linkedRoomMessages, roomMessageDelivery } from '../src/room-messages.js';
import { executorCompletion, evidenceSetup, bot, peer, owner, shared, home, key, event, signal } from './fixtures/linked-tools.js';

const executor = '@runner:example.com', alternate = '@backup:example.com', room = '!jobs:example.com', worker = '@external:example.com';
const wire = (fields: object) => '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: 'check', ...fields });
const body = wire({ argv: ['/bin/true'] });
const active = { dispatch: '_' + 'x'.repeat(79), from: peer };
const permit = async () => true;
const empty = { requests: {}, pending: {}, retired: [] };

const selected = { sender: bot, room, id: 'original', text: body };

function fixture(t: TestContext, executorRequest: typeof selected & { requestedRevision?: string } = selected, issue = true) {
  const f = evidenceSetup(t, room, executor, { worker, alternate });
  const select = (value: object | null, pause = false) => writeFileSync(f.stateFile, JSON.stringify({ active: value, pause, executorRequest }));
  select(active);
  const registry = f.start(), evidence = registry.evidence!;
  const { sender, text, id } = executorRequest;
  const original: MatrixEvent = { type: 'm.room.message', room_id: room, event_id: '$request', sender, origin_server_ts: 10,
    content: { msgtype: 'm.text', body: text, 'riftjack.dispatch': issue ? evidence.tag(sender, room, text, id) : undefined } };
  const result: MatrixEvent = { type: 'm.room.message', room_id: room, event_id: '$done', sender: executor, origin_server_ts: 12,
    content: executorCompletion('$request', 'check') };
  return { ...f, select, registry, evidence, original, result };
}

test('the requester, delivery ID, job, revision and options must all match the selected request', t => {
  const argv = ['/usr/bin/git', 'show', 'a'.repeat(40)], text = wire({ argv });
  const expected = { sender: bot, room, id: 'check-1', text };
  const { evidence, start } = fixture(t, expected, false);
  assert.equal(evidence.tag(worker, room, text, expected.id), undefined);
  assert.equal(evidence.tag(bot, room, text, 'different-id'), undefined);
  for (const changed of [wire({ argv, id: 'other' }), wire({ argv, cwd: 'project' }), wire({ argv, sudo: true }),
    wire({ argv: [...argv.slice(0, 2), 'b'.repeat(40)] })]) {
    assert.equal(evidence.tag(bot, room, changed, expected.id), undefined);
  }
  assert.ok(evidence.tag(bot, room, text, expected.id));
  assert.equal(start().evidence!.tag(bot, room, text, expected.id), undefined);
});

function completion(result: MatrixEvent, state?: string) {
  return { ...result, content: { ...executorCompletion('$request', 'check', state), msgtype: 'm.file', body: 'succeeded, private-log' } };
}

test('the operator projection exposes only a selected full revision and a terminal executor state', async t => {
  const requestedRevision = 'a'.repeat(64), text = wire({ argv: ['/opt/build', requestedRevision, 'private-argument'] });
  const { start, read, evidence, original, result, select, stateFile } = fixture(t, { ...selected, text, requestedRevision });
  await evidence.observe(bot, room, original, permit);
  assert.equal(dispatchOutcome(read(), active.dispatch), undefined);
  await start().evidence!.observe(bot, room, completion(result, 'failed'), permit);
  const expected = { dispatch: active.dispatch, requestedRevision, outcome: 'failed' };
  const saved = read();
  assert.deepEqual(dispatchOutcome(saved, active.dispatch), expected);
  assert.deepEqual(read(), saved);
  assert.equal(dispatchOutcome(saved, 'other'), undefined);
  select(null);
  await start().evidence!.observe(bot, room, completion(result, 'succeeded'), permit);
  assert.deepEqual(dispatchOutcome(read(), active.dispatch), expected);
  const next = { ...selected, id: 'retry', requestedRevision, text: text.replace('"check"', '"retry"') };
  writeFileSync(stateFile, JSON.stringify({ active: { ...active, dispatch: 'two' }, executorRequest: next }));
  const second = start().evidence!, tag = second.tag(bot, room, next.text, next.id);
  await second.observe(bot, room, { ...original, event_id: '$retry', content: { ...original.content, body: next.text, 'riftjack.dispatch': tag } }, permit);
  await second.observe(bot, room, { ...result, event_id: '$success', content: executorCompletion('$retry', 'retry', 'succeeded') }, permit);
  start();
  const history = read(), success = { dispatch: 'two', requestedRevision, outcome: 'succeeded' };
  for (const pair of [[expected, success], [success, expected]]) {
    assert.deepEqual(pair.map(item => dispatchOutcome(history, item.dispatch)), pair);
  }
  for (const reused of ['$done', '$request']) {
    const invalid = structuredClone(history);
    invalid.requests.$retry.result.event = reused;
    assert.throws(() => dispatchOutcome(invalid, 'two'));
  }
  const edited = (fields: object) => ({ ...saved, requests: { $request: { ...saved.requests.$request, ...fields } } });
  for (const fields of [{ requestedRevision: 'b'.repeat(64) }, { result: { event: '$done', ended: 12, outcome: 'unknown' } },
    { result: { event: '$done', ended: 12, outcome: 'failed', body: 'private-log' } }]) {
    assert.throws(() => dispatchOutcome(edited(fields), active.dispatch));
  }
});

test('missing, unknown and nonterminal states cannot turn completion text into success', async t => {
  const requestedRevision = 'c'.repeat(40), text = wire({ argv: ['/opt/build', requestedRevision] });
  for (const state of [undefined, 'unknown', 'running', 'rejected']) {
    const { read, evidence, original, result, start } = fixture(t, { ...selected, text, requestedRevision });
    await evidence.observe(bot, room, original, permit);
    await evidence.observe(bot, room, completion(result, state), permit);
    await start().evidence!.observe(bot, room, completion(result, 'succeeded'), permit);
    assert.deepEqual(read().requests.$request?.result, { event: '$done', ended: 12 });
    assert.deepEqual(dispatchOutcome(read(), active.dispatch), { dispatch: active.dispatch, requestedRevision, outcome: 'unknown' });
  }
  const { read, evidence, original, result } = fixture(t, { ...selected, text });
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, completion(result, 'succeeded'), permit);
  assert.equal(read().requests.$request.result.outcome, 'succeeded');
  assert.equal(dispatchOutcome(read(), active.dispatch), undefined);
});

test('an uncertain wake leaves the same row open until a completion after restart', async t => {
  const requestedRevision = 'e'.repeat(40), text = wire({ argv: ['/opt/build', requestedRevision] });
  const { start, read, evidence, original, result } = fixture(t, { ...selected, text, requestedRevision });
  await evidence.observe(bot, room, original, permit);
  const uncertain = { ...result, event_id: '$uncertain', content: { ...result.content,
    'riftjack.executor_result': { ...result.content!['riftjack.executor_result'], reason: 'uncertain' } } };
  await evidence.observe(bot, room, uncertain, permit);
  const resumed = start().evidence!;
  assert.equal(read().requests.$request.result, undefined);
  assert.equal(dispatchOutcome(read(), active.dispatch), undefined);
  const failed = completion(result, 'failed');
  await resumed.observe(bot, room, failed, permit);
  const replay = start().evidence!;
  for (const event of [original, uncertain, failed]) await replay.observe(bot, room, event, permit);
  assert.deepEqual(Object.keys(read().requests), ['$request']);
  assert.equal(read().requests.$request.result.event, '$done');
  assert.deepEqual(dispatchOutcome(read(), active.dispatch), { dispatch: active.dispatch, requestedRevision, outcome: 'failed' });
});

test('a completed cancellation needs neither an exit code nor a success caption', async t => {
  const requestedRevision = 'd'.repeat(40), text = wire({ argv: ['/opt/build', requestedRevision] });
  const { start, read, evidence, original, result } = fixture(t, { ...selected, text, requestedRevision });
  await evidence.observe(bot, room, original, permit);
  const cancelled = { ...result, content: executorCompletion('$request', 'check', 'cancelled') };
  await evidence.observe(bot, room, cancelled, permit);
  await start().evidence!.observe(bot, room, cancelled, permit);
  assert.deepEqual(dispatchOutcome(read(), active.dispatch), { dispatch: active.dispatch, requestedRevision, outcome: 'cancelled' });
});

test('revision selection requires an exact argument and changing it retires the binding across restart', async t => {
  const first = 'a'.repeat(40), second = 'b'.repeat(40);
  const text = wire({ argv: ['/opt/build', first, second] });
  const { stateFile, start, original, result, evidence, read } = fixture(t, { ...selected, text, requestedRevision: first });
  assert.ok(original.content!['riftjack.dispatch']);
  await evidence.observe(bot, room, original, permit);
  writeFileSync(stateFile, JSON.stringify({ active, executorRequest: { ...selected, text, requestedRevision: second } }));
  await start().evidence!.observe(bot, room, result, permit);
  assert.deepEqual(read().retired, [active.dispatch]);
  assert.equal(read().requests.$request.requestedRevision, first);
  assert.equal(read().requests.$request.result, undefined);
  for (const [i, command] of [wire({ argv: ['/opt/build', '--rev=' + first] }), wire({ argv: ['/opt/build', second] }),
    wire({ sudoAction: 'inventory' }), wire({ argv: ['/opt/build', 'abcd'] })].entries()) {
    writeFileSync(stateFile, JSON.stringify({ active: { ...active, dispatch: 'other-' + i },
      executorRequest: { ...selected, text: command, requestedRevision: i === 3 ? 'abcd' : first } }));
    assert.equal(start().evidence!.tag(bot, room, command, selected.id), undefined);
  }
});

test('an active handoff without an explicit request never tags an executor send', t => {
  const { stateFile, evidence } = fixture(t, selected, false);
  writeFileSync(stateFile, JSON.stringify({ active: { ...active, dispatch: 'ordinary' } }));
  assert.equal(evidence.tag(bot, room, body, 'original'), undefined);
});

test('only rendered run requests to the configured executor get a dispatch tag', async t => {
  const f = fixture(t, selected, false), { evidence } = f;
  let n = 0;
  const tag = (text: string) => {
    writeFileSync(f.stateFile, JSON.stringify({ active: { ...active, dispatch: 'job-' + n++ }, executorRequest: { ...selected, text } }));
    return evidence.tag(bot, room, text, selected.id);
  };
  const policy = executorPolicy({ workspace: f.dir, rooms: [room], senders: [bot], mode: 'full', sudoActions: { inventory: ['/bin/true'] } });
  const argv = ['/bin/true'];
  for (const fields of [{ argv }, { argv, cwd: '.', timeoutSeconds: 30, wakeIntervalSeconds: 10, sudo: false },
    { argv, sudo: true }, { sudoAction: 'inventory' }]) {
    assert.ok(tag(wire(fields)));
    assert.equal(parseExecutorRequest(wire(fields), executor, policy)?.action, 'run');
  }
  for (const fields of [{ argv, timeoutSeconds: 0 }, { argv, wakeIntervalSeconds: 5 }, { argv, cwd: 42 }, { argv, extra: true },
    { argv, id: active.dispatch }, { argv: ['true'] }, { argv, sudoAction: 'inventory' }, { argv: [...argv, 'x'.repeat(16000)] }]) {
    assert.equal(tag(wire(fields)), undefined);
  }
  for (const control of ['status', 'cancel', 'log']) for (const action of [control, [control]]) {
    assert.equal(tag(wire({ action })), undefined);
  }
  const hostDenied = wire({ sudoAction: 'unknown' });
  assert.ok(tag(hostDenied));
  assert.throws(() => parseExecutorRequest(hostDenied, executor, policy));
  assert.equal(evidence.tag(peer, room, body, selected.id), undefined);
  assert.equal(evidence.tag(bot, shared, body, selected.id), undefined);
  assert.equal(tag(body.replace(executor, peer)), undefined);
  f.select({ phase: 'build', dispatch: 'next' });
  let outgoing: MatrixEvent['content'];
  const action = roomMessageDelivery(linkedRoomMessages(f.links, bot, { room: home, event: event('$home-thread'), key }, {
    allowed: permit, stopping: () => false, evidenceTag: (room, text, id) => evidence.tag(bot, room, text, id),
    send: async (_room, content) => { outgoing = content; return '$sent'; },
  }));
  const request = { action: 'send', room, id: 'original', text: body };
  await assert.rejects(action({ ...request, 'riftjack.dispatch': 'model-supplied' }, signal()));
  await action(request, signal());
  assert.ok(outgoing?.['riftjack.dispatch']);
  const previous = { ...f.original, content: outgoing };
  writeFileSync(f.stateFile, JSON.stringify({ active: { phase: 'build', dispatch: 'another' }, executorRequest: { ...selected, id: 'mentioned' } }));
  f.links.credit(bot);
  await action({ ...request, id: 'mentioned', mentions: [peer] }, signal());
  assert.notEqual(outgoing?.body, body);
  assert.equal(outgoing?.['riftjack.dispatch'], undefined);
  await evidence.observe(bot, room, previous, permit);
  assert.deepEqual(f.read().requests, {});
});

for (const first of ['request', 'completion']) for (const fallback of [false, true]) {
  test('clock skew preserves the first verified completion, ' + first + ' first, fallback=' + fallback, async t => {
    const requestedRevision = 'a'.repeat(40), text = wire({ argv: ['/usr/bin/git', 'show', requestedRevision] });
    const { start, original, result, read, evidence, ledger } = fixture(t, { ...selected, text, requestedRevision });
    const skewed = { ...completion(result, 'failed'), origin_server_ts: 9 };
    const later = { ...completion(result, 'succeeded'), event_id: '$other' };
    await evidence.observe(bot, room, first === 'request' ? original : skewed, permit);
    const reopened = start().evidence!;
    if (fallback) renameSync(ledger, ledger + '.saved');
    if (first === 'request') await reopened.observe(bot, room, skewed, permit);
    await reopened.observe(bot, room, later, permit);
    if (first === 'completion') await reopened.observe(bot, room, original, permit);
    if (fallback) renameSync(ledger + '.saved', ledger);
    const replay = start().evidence!;
    await replay.observe(bot, room, later, permit);
    assert.deepEqual(read().requests.$request.result, { event: '$done', ended: 9, outcome: 'failed' });
    assert.deepEqual(dispatchOutcome(read(), active.dispatch), { dispatch: active.dispatch, requestedRevision, outcome: 'failed' });
  });
}

test('a verified request and threaded completion match their exact route and event once across restart', async t => {
  const { start, read, original, result, ledger, select } = fixture(t);
  const observe = (event: MatrixEvent, source = room) => start().evidence!.observe(bot, source, event, permit);
  await observe(result);
  assert.deepEqual(read().pending.$request, { event: '$done', ended: 12 });
  for (const event of [{ ...original, sender: peer }, { ...original, room_id: shared }, { ...original, origin_server_ts: 0 },
    { ...original, content: { ...original.content, body: wire({ argv: ['/bin/false'] }) } },
    { ...original, content: { ...original.content, 'm.mentions': { user_ids: [peer] } } },
    { ...original, content: { ...original.content, 'm.relates_to': { rel_type: 'm.replace' } } }]) await observe(event);
  assert.deepEqual(read().pending, {});
  await start().evidence!.observe(bot, room, original, async () => false);
  assert.deepEqual(read().requests, {});
  await observe(original);
  const request = { dispatch: active.dispatch, room, executor, sender: bot, message: selected.id, job: 'check', argv: ['/bin/true'], started: 10 };
  assert.deepEqual(read().requests.$request, request);
  const completion = result.content!['riftjack.executor_result'];
  for (const invalid of [{ ...result, sender: peer }, { ...result, sender: bot },
    { ...result, room_id: shared }, { ...result, origin_server_ts: 0 }, { ...result, origin_server_ts: 0.5 }, ...[
      { 'm.mentions': { user_ids: [executor] } }, { 'm.relates_to': { rel_type: 'm.thread', event_id: '$other' } },
      { 'riftjack.executor_result': { ...completion, request: '$unknown' } },
      { 'riftjack.executor_result': { ...completion, jobId: 'other' } },
      { 'riftjack.executor_result': { ...completion, reason: 'progress', state: 'succeeded' } },
    ].map(fields => ({ ...result, content: { ...result.content, ...fields } }))]) await observe(invalid);
  await observe(result, shared);
  select(active, true);
  assert.equal(start().evidence!.tag(bot, room, body, selected.id), undefined);
  await observe(result);
  assert.deepEqual(read().requests.$request, request);
  select(active);
  await observe({ ...result, content: { ...result.content, msgtype: 'm.notice', body: 'x'.repeat(4200) } });
  const saved = fs.statSync(ledger).ino;
  await observe(original);
  await observe({ ...result, event_id: '$duplicate' });
  assert.equal(fs.statSync(ledger).ino, saved);
  assert.deepEqual(read().requests, { $request: { ...request, result: { ended: 12, event: '$done' } } });
});

for (const replacement of [null, { ...active, from: bot }, { dispatch: active.dispatch, phase: 'build' },
  { ...active, dispatch: 'two' }, { ...active, phase: 'build' }]) {
  test('an observed withdrawal cannot be undone by restoring ' + JSON.stringify(replacement), async t => {
    const { select, evidence, original, result, read, start } = fixture(t);
    await evidence.observe(bot, room, original, permit);
    await evidence.observe(bot, room, result, async () => { select(replacement); return true; });
    select(active);
    const restarted = start().evidence!;
    assert.equal(restarted.tag(bot, room, body, selected.id), undefined);
    await restarted.observe(bot, room, result, permit);
    assert.equal(read().requests.$request.result, undefined);
    assert.ok(read().retired.includes(active.dispatch));
  });
}

test('a historical request cannot receive a provisional result on a later dispatch', async t => {
  const { select, evidence, read, result, original, start } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  select({ ...active, dispatch: 'next' });
  const next = start().evidence!;
  assert.ok(next.tag(bot, room, body, selected.id));
  await next.observe(bot, room, result, async () => assert.fail('Historical receipt is already known'));
  assert.deepEqual(read().pending, {});
  assert.equal(read().requests.$request.result, undefined);
});

for (const mode of ['primary', 'confirmed', 'provisional']) for (const reused of ['$done', '$request']) {
  test('a restored ' + mode + ' completion cannot reuse a historical event ' + reused, async t => {
    const { select, evidence, read, result, original, start, inspect, ledger } = fixture(t);
    await evidence.observe(bot, room, original, permit);
    await evidence.observe(bot, room, result, permit);
    select({ ...active, dispatch: 'next' });
    const reopened = start().evidence!, tag = reopened.tag(bot, room, body, selected.id);
    const before = read(), reply = { event: reused, ended: 12 };
    const file = mode === 'primary' ? ledger : ledger + '.pending';
    const invalid = mode === 'primary' ? { ...before, pending: { $next: reply } }
      : mode === 'confirmed' ? { tag, event: '$next', started: 10, result: reply, pending: {} }
      : { tag, pending: { $next: reply } };
    const opened = inspect();
    writeFileSync(file, JSON.stringify(invalid));
    assert.throws(inspect);
    assert.throws(() => start(opened));
    assert.deepEqual(read(), mode === 'primary' ? invalid : before);
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify(invalid));
  });
}

test('provisional threads cannot share or repurpose an event across recovery copies', async t => {
  const { evidence, read, result, inspect, ledger } = fixture(t);
  await evidence.observe(bot, room, result, permit);
  const primary = read(), tag = primary.active.tag, pending = { $other: primary.pending.$request };
  for (const invalid of [pending, { $done: { event: '$other', ended: 12 } }, { $other: { event: '$request', ended: 12 } }]) {
    assert.throws(() => dispatchOutcome({ ...primary, pending: { ...primary.pending, ...invalid } }, active.dispatch));
    writeFileSync(ledger + '.pending', JSON.stringify({ tag, pending: invalid }));
    assert.throws(inspect);
  }
  writeFileSync(ledger + '.pending', JSON.stringify({ tag, pending: {}, event: '$done', started: 10 }));
  assert.throws(inspect);
});

for (const fallback of [false, true]) test('live event reuse cannot corrupt a later dispatch, fallback=' + fallback, async t => {
  const { select, evidence, read, result, original, start, ledger } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, result, permit);
  select({ ...active, dispatch: 'next' });
  const next = start().evidence!, tag = next.tag(bot, room, body, selected.id);
  const request = { ...original, event_id: '$next', content: { ...original.content, 'riftjack.dispatch': tag } };
  const reply = { ...result, event_id: '$next-done', content: executorCompletion('$next', 'check') };
  if (fallback) renameSync(ledger, ledger + '.saved');
  await next.observe(bot, room, { ...request, event_id: '$done' }, permit);
  await next.observe(bot, room, { ...reply, event_id: '$done' }, permit);
  await next.observe(bot, room, { ...reply, event_id: '$request' }, permit);
  await next.observe(bot, room, request, permit);
  await next.observe(bot, room, { ...reply, event_id: '$done' }, permit);
  await next.observe(bot, room, reply, permit);
  if (fallback) renameSync(ledger + '.saved', ledger);
  start();
  assert.equal(read().requests.$request.result.event, '$done');
  assert.equal(read().requests.$next.result.event, '$next-done');
});

test('a completion waiting on room access cannot seed another selection for the same job', async t => {
  const { select, evidence, read, result } = fixture(t);
  await evidence.observe(bot, room, result, async () => {
    select({ ...active, dispatch: 'next' });
    assert.ok(evidence.tag(bot, room, body, selected.id));
    return true;
  });
  assert.deepEqual(read().pending, {});
  assert.deepEqual(read().requests, {});
});

for (const failed of ['ledger', 'handoffs'] as const) {
  test('a matching replacement retries a failed ' + failed + ' write only on another send', t => {
    const { registry, evidence, select, read, start, [failed]: path } = fixture(t);
    const entry = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
    select({ ...active, dispatch: 'next' });
    const send = () => evidence.tag(bot, room, body, selected.id);
    const warnings: string[] = [], rename = fs.renameSync;
    t.mock.method(console, 'error', (line: string) => warnings.push(line));
    let writes = 0;
    const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
      if (args[1] === path && ++writes === 1) throw Object.assign(Error('Write unavailable'), { code: 'EIO' });
      rename(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(send, { code: 'EIO' });
      assert.equal(writes, 1);
      assert.deepEqual(warnings, []);
      assert.deepEqual(read().retired, failed === 'handoffs' ? [active.dispatch] : []);
      const tag = send();
      assert.ok(tag);
      assert.equal(read().active.tag, tag);
      assert.deepEqual(read().retired, [active.dispatch]);
      const reopened = start();
      assert.equal(reopened.validNotice(bot, entry.grant.id), false);
      assert.equal(reopened.evidence!.tag(bot, room, body, selected.id), undefined);
      assert.equal(read().active.tag, tag);
      assert.deepEqual(warnings, []);
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('an unrelated send observes withdrawal and a newly selected send still requires storage', t => {
  const { stateFile, evidence, read, ledger } = fixture(t);
  const next = { ...selected, id: 'next', text: wire({ id: 'next', argv: ['/bin/false'] }) };
  writeFileSync(stateFile, JSON.stringify({ active: { ...active, dispatch: 'next' }, executorRequest: next }));
  assert.equal(evidence.tag(bot, room, body, 'other'), undefined);
  assert.deepEqual(read().retired, [active.dispatch]);
  renameSync(ledger, ledger + '.saved');
  assert.throws(() => evidence.tag(bot, room, next.text, next.id), { code: 'ENOENT' });
  renameSync(ledger + '.saved', ledger);
  assert.ok(evidence.tag(bot, room, next.text, next.id));
});

for (const queued of [false, true]) for (const change of ['withdraw', 'unavailable ledger', 'home session', 'suspended home', 'selector only']) {
  test('an unrelated send observes the handoff change across restart, queued=' + queued + ', ' + change, async t => {
    const { registry, start, state, stateFile, select, read, handoffs, background, queueFile, dir } = fixture(t);
    const target = registry.target(bot)!;
    const { grant } = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
    registry.receive(shared, bot, { type: 'm.room.message', sender: peer, event_id: '$echo',
      content: { msgtype: 'm.text', body: 'Ready', 'm.mentions': { user_ids: [bot] }, [LINKED_HANDOFF]: grant } }, target);
    const notify = (id: string, text: string) => background.notify(id, target, text, { group: id, progress: false });
    if (queued) registry.deliverPending(bot, target, notify);
    const observer = queued ? start() : registry;
    const retained = change === 'selector only';
    if (retained) writeFileSync(stateFile, JSON.stringify({ active }));
    else if (change === 'home session' || change === 'suspended home') {
      state.update(key, { codex: 'new-session' });
      if (change === 'suspended home') fs.unlinkSync(stateFile);
    } else select(null);
    if (change === 'unavailable ledger') renameSync(handoffs, handoffs + '.saved');
    assert.equal(observer.evidence!.tag(bot, room, body, 'other'), undefined);
    assert.deepEqual(read().retired, [active.dispatch]);
    select(active);
    if (change === 'home session' || change === 'suspended home') state.update(key, { codex: target.session });
    if (change === 'unavailable ledger') {
      renameSync(handoffs + '.saved', handoffs);
      assert.equal(observer.validNotice(bot, grant.id), false);
    }
    const reopened = start(), delivered: string[] = [];
    reopened.deliverPending(bot, target, notify);
    assert.equal(reopened.validNotice(bot, grant.id), retained);
    await new BackgroundTasks(queueFile, dir).pump({
      valid: watch => reopened.validNotice(bot, watch.id),
      deliver: async (watch, _event, admit, ready) => {
        if (!ready()) return false;
        admit(); delivered.push(watch.id); return true;
      },
      report: error => { throw error; },
    });
    assert.deepEqual(delivered, retained ? [grant.id] : []);
  });
}

for (const transient of [false, true]) test('withdrawal during a failed room check is permanent, transient=' + transient, async t => {
  const { start, select, read, evidence, original, result } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  const check = evidence.observe(bot, room, result, async () => {
    select(null);
    if (transient) throw Object.assign(Error('Room unavailable'), { status: 503 });
    return false;
  });
  if (transient) await assert.rejects(check, { status: 503 });
  else await check;
  assert.deepEqual(read().retired, [active.dispatch]);
  select(active);
  await start().evidence!.observe(bot, room, result, permit);
  assert.equal(read().requests.$request.result, undefined);
});

test('malformed live dispatch suspends evidence without blocking startup or retiring the tag', async t => {
  const { start, inspect, stateFile, select, read, original, result } = fixture(t);
  const before = read();
  writeFileSync(stateFile, '{');
  assert.ok(inspect());
  const registry = start();
  assert.equal(registry.target(bot)?.key, key);
  assert.deepEqual(read(), before);
  select(active);
  await registry.evidence!.observe(bot, room, original, permit);
  await registry.evidence!.observe(bot, room, result, permit);
  assert.equal(read().requests.$request.result.event, '$done');
});

for (const startup of [false, true]) test('a selector is editable before the first matching send, startup=' + startup, t => {
  const { registry, start, read, stateFile, select } = fixture(t, selected, false);
  const route = startup ? active : { ...active, dispatch: 'later' };
  select(route);
  const entry = registry.reserve(peer, shared, bot, { dispatch: route.dispatch }, 'Ready');
  const update = (executorRequest?: typeof selected) => {
    writeFileSync(stateFile, JSON.stringify({ active: route, executorRequest }));
    registry.recheck(entry);
    assert.equal(read().retired.includes(route.dispatch), false);
    assert.notEqual(read().active?.dispatch, route.dispatch);
  };
  update({ ...selected, id: 'temporary' });
  update();
  update(selected);
  const reopened = start();
  assert.equal(reopened.evidence!.tag(bot, room, body, 'other'), undefined);
  assert.notEqual(read().active?.dispatch, route.dispatch);
  const tag = reopened.evidence!.tag(bot, room, body, selected.id);
  assert.ok(tag);
  assert.equal(read().active.tag, tag);
  assert.equal(read().active.request.message, selected.id);
  assert.equal(start().evidence!.tag(bot, room, body, selected.id), undefined);
  reopened.recheck(entry);
});

for (const paused of [true, false]) test('an ineligible selector needs no evidence ledger, paused=' + paused, t => {
  const { registry, evidence, read, select, ledger } = fixture(t, selected, false);
  if (paused) select(active, true);
  else {
    const entry = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
    select(null);
    assert.throws(() => registry.recheck(entry));
    select(active);
  }
  renameSync(ledger, ledger + '.saved');
  assert.equal(evidence.tag(bot, room, body, selected.id), undefined);
  renameSync(ledger + '.saved', ledger);
  assert.deepEqual(read(), empty);
  select(active);
  assert.equal(!!evidence.tag(bot, room, body, selected.id), paused);
});

test('a concurrent room denial supersedes an earlier access check before evidence admission', async t => {
  const { registry, evidence, original, read } = fixture(t);
  let checks = 0;
  const client = evidence.bind(bot, owner, async (room, owner) => {
    if (++checks > 1) return false;
    queueMicrotask(() => registry.invalidateRoom(room, owner));
    return true;
  });
  await client!.observe(room, original);
  assert.deepEqual(read().requests, {});
  assert.equal(checks, 2);
  await evidence.bind(bot, owner, permit)!.observe(room, original);
  assert.ok(read().requests.$request);
});

test('recording a verified result never reserves a handoff, queues a notice or advances the dispatch', async t => {
  const { registry, evidence, original, result, stateFile, handoffs, read } = fixture(t);
  const before = readFileSync(stateFile, 'utf8');
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, result, permit);
  assert.ok(read().requests.$request.result);
  assert.equal(readFileSync(stateFile, 'utf8'), before);
  assert.deepEqual(JSON.parse(readFileSync(handoffs, 'utf8')), {});
  assert.equal(registry.pendingRoom(bot), undefined);
  const reservation = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
  assert.equal(reservation.event, null);
});

for (const state of ['missing', 'malformed']) for (const replaced of [false, true]) {
  test('recipient home replacement during ' + state + ' dispatch, replaced=' + replaced, async t => {
    const f = fixture(t, { ...selected, sender: worker });
    const { dir, accounts, registry, stateFile, handoffs, read, select, original } = f;
    const entry = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
    const result = { ...f.result, content: { ...f.result.content, 'm.mentions': { user_ids: [worker] } } };
    await f.evidence.observe(worker, room, result, permit);
    const before = read();
    assert.equal(before.pending.$request.event, '$done');
    if (state === 'missing') fs.unlinkSync(stateFile);
    else writeFileSync(stateFile, '{');
    const reopen = (session: string) => {
      const pin = join(dir, 'links.json'), config = JSON.parse(readFileSync(pin, 'utf8'));
      config.agents.find((a: { bot: string }) => a.bot === bot).session = session;
      writeFileSync(pin, JSON.stringify(config));
      const state = new State(join(dir, 'state.json'));
      state.update(key, { codex: session });
      const links = new ConversationLinks(pin, join(dir, 'history.json'), accounts, state, owner);
      const next = f.inspect();
      next.validateLinks(links, accounts, state);
      assert.equal(next.target(bot)!.session, session);
      return next;
    };
    reopen(replaced ? 'new-session' : entry.target.session);
    assert.equal(!!JSON.parse(readFileSync(handoffs, 'utf8'))[entry.grant.id].cancelled, replaced);
    assert.deepEqual(read(), replaced ? { ...empty, retired: [active.dispatch] } : before);
    select(active);
    const resumed = reopen(entry.target.session);
    for (const event of [original, result, original]) await resumed.evidence!.observe(worker, room, event, permit);
    assert.equal(read().requests.$request?.result.event, replaced ? undefined : '$done');
    assert.equal(resumed.validNotice(bot, entry.grant.id), !replaced);
  });
}

test('an unrelated send retries retirement after a cancelled echo and evidence outage', async t => {
  const { registry, evidence, original, result, read, stateFile, ledger } = fixture(t);
  const { grant, target } = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, result, permit);
  const history = read().requests;
  writeFileSync(stateFile, '{');
  renameSync(ledger, ledger + '.saved');
  registry.receive(shared, bot, { type: 'm.room.message', sender: peer, event_id: '$echo',
    content: { msgtype: 'm.text', body: 'Ready', 'm.mentions': { user_ids: [bot] }, [LINKED_HANDOFF]: grant } },
    { ...target, session: 'new-session' });
  assert.equal(registry.validNotice(bot, grant.id), false);
  assert.equal(evidence.tag(bot, room, body, 'other'), undefined);
  renameSync(ledger + '.saved', ledger);
  assert.equal(evidence.tag(bot, room, body, 'other'), undefined);
  assert.deepEqual(read(), { ...empty, requests: history, retired: [active.dispatch] });
});

for (const suspended of [false, true]) test('cancellation retires an interrupted tag without restart, suspended=' + suspended, t => {
  const { registry, evidence, read, select, state, stateFile, handoffs } = fixture(t, selected, false);
  const entry = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
  const sync = fs.fsyncSync;
  const fault = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory() && read().active) throw Error('Interrupted tag');
    sync(fd);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => evidence.tag(bot, room, body, selected.id), /Interrupted tag/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(read().active.dispatch, active.dispatch);
  if (suspended) {
    fs.unlinkSync(stateFile);
    state.update(key, { codex: 'new-session' });
  } else select(null);
  assert.throws(() => registry.recheck(entry));
  assert.equal(JSON.parse(readFileSync(handoffs, 'utf8'))[entry.grant.id].cancelled, true);
  assert.deepEqual(read(), { ...empty, retired: [active.dispatch] });
});

test('a different cancelled reservation cannot retire a suspended binding', t => {
  const { registry, select, evidence, start, read, stateFile } = fixture(t, selected, false);
  select({ ...active, dispatch: 'other' });
  const entry = registry.reserve(peer, shared, bot, { dispatch: 'other' }, 'Ready');
  select(active);
  assert.ok(evidence.tag(bot, room, body, selected.id));
  const before = read();
  fs.unlinkSync(stateFile);
  assert.equal(start().validNotice(bot, entry.grant.id), false);
  assert.deepEqual(read(), before);
});

for (const enabled of [true, false]) for (const failure of ['rename', 'flush', 'cleanup', 'cleanup flush']) {
  test('startup finishes a suspended retirement after interrupted ' + failure + ', enabled=' + enabled, async t => {
    const { dir, registry, evidence, ledger, handoffs, stateFile, original, result, read, start, policyFile, policy } = fixture(t);
    const { grant } = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
    await evidence.observe(bot, room, original, permit);
    const history = read().requests, held = ledger + '.pending';
    renameSync(ledger, ledger + '.saved');
    await evidence.observe(bot, room, result, permit);
    renameSync(ledger + '.saved', ledger);
    assert.equal(JSON.parse(readFileSync(held, 'utf8')).result.event, '$done');
    const records = JSON.parse(readFileSync(handoffs, 'utf8'));
    records[grant.id].cancelled = true;
    writeFileSync(handoffs, JSON.stringify(records));
    fs.unlinkSync(stateFile);
    if (!enabled) writeFileSync(policyFile, JSON.stringify({ ...policy, executorEvidence: undefined }));
    // After unlink, only the fallback directory still needs confirmation.
    if (failure === 'cleanup flush') {
      mkdirSync(join(dir, 'ledgers'));
      for (const file of [ledger, handoffs]) {
        const path = join(dir, 'ledgers', file === ledger ? 'evidence' : 'receipts');
        renameSync(file, path);
        fs.symlinkSync(path, file);
      }
    }
    const root = fs.statSync(dir), sync = fs.fsyncSync, unlink = fs.unlinkSync, rename = fs.renameSync;
    const fault = failure === 'rename' ? t.mock.method(fs, 'renameSync', (...args: Parameters<typeof renameSync>) => {
      if (args[1] === ledger) throw Error('Interrupted retirement');
      rename(...args);
    }) : failure !== 'cleanup' ? t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fs.fstatSync(fd).ino === root.ino && !read().active && fs.existsSync(held) === (failure === 'flush')) {
        throw Error('Interrupted retirement');
      }
      sync(fd);
    }) : t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
      if (path === held) throw Error('Interrupted retirement');
      unlink(path);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(start, /Interrupted retirement/);
      assert.equal(!!read().active, failure === 'rename');
      assert.equal(fs.existsSync(held), failure !== 'cleanup flush');
      const committed = fs.statSync(ledger);
      assert.throws(start, /Interrupted retirement/);
      if (failure === 'cleanup') assert.equal(fs.statSync(ledger).ino, committed.ino);
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
    start();
    start();
    assert.deepEqual(read(), { ...empty, requests: history, retired: [active.dispatch] });
    assert.equal(fs.existsSync(held), false);
  });
}

test('a cancelled handoff blocks evidence even after the operator restores the old state', async t => {
  const { registry, select, evidence, read, original, result, start } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  const entry = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
  select(null);
  assert.throws(() => registry.recheck(entry));
  select(active);
  await start().evidence!.observe(bot, room, result, permit);
  assert.equal(read().requests.$request.result, undefined);
});

test('linked workers can submit evidence independently of the private notice route', async t => {
  const { policyFile, policy, start, read, original, result, evidence } = fixture(t, { ...selected, sender: worker }, false);
  const tag = evidence.tag(worker, room, body, selected.id);
  assert.ok(tag);
  await evidence.observe(worker, room, { ...original, sender: worker, content: { ...original.content, 'riftjack.dispatch': tag } }, permit);
  await evidence.observe(bot, room, result, permit);
  assert.equal(read().requests.$request.result, undefined);
  await evidence.observe(worker, room, { ...result, content: { ...result.content, 'm.mentions': { user_ids: [worker] } } }, permit);
  assert.equal(read().requests.$request.result.event, '$done');
  writeFileSync(policyFile, JSON.stringify({ ...policy, room, participants: [bot, worker] }));
  assert.throws(start, /private notification support/);
});

for (const change of ['none', 'phase', 'executor', 'requester', 'disabled']) {
  test('missing live state suspends only a still valid evidence route, change=' + change, async t => {
    const { policy, policyFile, stateFile, start, read, select, evidence, result, original } = fixture(t, selected, false);
    select({ phase: 'build', dispatch: 'named' });
    const tag = evidence.tag(bot, room, body, selected.id);
    await evidence.observe(bot, room, { ...original, content: { ...original.content, 'riftjack.dispatch': tag } }, permit);
    renameSync(stateFile, stateFile + '.saved');
    const changed = structuredClone(policy);
    if (change === 'phase') changed.phases = [];
    if (change === 'executor') changed.executorEvidence.executor = alternate;
    if (change === 'requester') changed.executorEvidence.requesters = [worker];
    if (change === 'disabled') Object.assign(changed, { phases: [], executorEvidence: undefined });
    writeFileSync(policyFile, JSON.stringify(changed));
    start();
    writeFileSync(policyFile, JSON.stringify(policy));
    renameSync(stateFile + '.saved', stateFile);
    await start().evidence!.observe(bot, room, result, permit);
    assert.equal(read().requests.$request.result?.event, change === 'none' ? '$done' : undefined);
    assert.equal(read().retired.includes('named'), change !== 'none');
  });
}

for (const bound of [false, true]) test('ordinary handoff survives evidence storage failure, bound=' + bound, t => {
  const { start, stateFile, ledger, handoffs } = fixture(t);
  if (!bound) writeFileSync(stateFile, JSON.stringify({ active }));
  const registry = start(), target = registry.target(bot)!;
  renameSync(ledger, ledger + '.saved');
  const { grant } = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
  registry.receive(shared, bot, { type: 'm.room.message', sender: peer, event_id: '$echo',
    content: { msgtype: 'm.text', body: 'Ready', 'm.mentions': { user_ids: [bot] }, [LINKED_HANDOFF]: grant } }, target);
  const delivered: string[] = [];
  registry.deliverPending(bot, target, id => delivered.push(id));
  assert.deepEqual(delivered, [grant.id]);
  assert.equal(registry.validNotice(bot, grant.id), true);
  renameSync(handoffs, handoffs + '.saved');
  assert.throws(() => registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready'), { code: 'ENOENT' });
});

test('disabling evidence retires a binding after lock acquisition without altering completed results', async t => {
  const { start, inspect, read, policy, policyFile, evidence, result, original } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, result, permit);
  const before = read();
  writeFileSync(policyFile, JSON.stringify({ ...policy, executorEvidence: undefined }));
  inspect();
  assert.deepEqual(read(), before);
  start();
  assert.deepEqual(read().retired, [active.dispatch]);
  assert.equal(read().active, undefined);
  assert.deepEqual(read().requests, before.requests);
});

for (const remove of ['field', 'config']) for (const stage of ['preflight', 'startup']) for (const invalid of ['JSON', 'conflict']) {
  test('removing ' + remove + ' checks retained facts before writes, ' + stage + ', ' + invalid, async t => {
    const { dir, ledger, policyFile, policy, start, read, evidence, original } = fixture(t);
    await evidence.observe(bot, room, original, permit);
    const before = read(), held = ledger + '.pending';
    if (remove === 'field') writeFileSync(policyFile, JSON.stringify({ ...policy, executorEvidence: undefined }));
    else renameSync(policyFile, policyFile + '.saved');
    const registry = LinkedHandoffs.load(dir);
    const inspect = () => LinkedHandoffs.workspaceGuard(dir, LinkedHandoffs.load(dir));
    const startup = () => registry ? start(registry) : DispatchEvidence.retireDisabled(dir);
    const bad = invalid === 'JSON' ? '{' : JSON.stringify({ tag: before.active.tag, pending: {}, event: '$request', started: 11 });
    writeFileSync(held, bad);
    assert.throws(stage === 'startup' ? startup : inspect, invalid === 'JSON' ? SyntaxError : /Conflicting dispatch/);
    assert.deepEqual(read(), before);
    assert.equal(readFileSync(held, 'utf8'), bad);
  });
}

for (const mode of ['enabled', 'retained', 'EIO', 'repeated']) {
  test('reading recovery facts during cleanup, ' + mode, t => {
    const { ledger, read, inspect, policy, policyFile } = fixture(t);
    if (mode === 'retained') writeFileSync(policyFile, JSON.stringify({ ...policy, executorEvidence: undefined }));
    const saved = read(), held = ledger + '.pending', pending = { $request: { event: '$done', ended: 12 } };
    writeFileSync(held, JSON.stringify({ tag: saved.active.tag, pending }));
    writeFileSync(ledger + '.new', JSON.stringify({ ...saved, pending }));
    const open = fs.openSync;
    let attempts = 0, primaries = 0;
    const fault = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
      if (args[0] === ledger) primaries++;
      if (args[0] === held) {
        attempts++;
        if (mode === 'EIO' || mode === 'repeated') throw Object.assign(Error('Read failed'), { code: mode === 'EIO' ? 'EIO' : 'ENOENT' });
        renameSync(ledger + '.new', ledger);
        fs.unlinkSync(held);
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      if (mode === 'EIO') assert.throws(inspect, { code: 'EIO' });
      else if (mode === 'repeated') assert.throws(inspect, { code: 'ENOENT' });
      else assert.ok(inspect());
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(attempts, mode === 'repeated' ? 3 : 1);
    assert.equal(primaries, mode === 'EIO' ? 1 : mode === 'repeated' ? 3 : 2);
    assert.deepEqual(read().pending, mode === 'enabled' || mode === 'retained' ? pending : {});
  });
}

test('removing handoffs retires pending evidence outside workspaces and retries directory sync', async t => {
  const { dir, policyFile, read, evidence, result, ledger } = fixture(t);
  await evidence.observe(bot, room, result, permit);
  const held = ledger + '.pending';
  writeFileSync(held, JSON.stringify({ tag: read().active.tag, pending: read().pending }));
  renameSync(policyFile, policyFile + '.saved');
  assert.equal(LinkedHandoffs.load(dir), undefined);
  assert.throws(() => DispatchEvidence.retireDisabled(dir, [dir]), /workspace/);
  assert.ok(read().pending.$request);
  const sync = fs.fsyncSync, fail = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('Interrupted directory sync');
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => DispatchEvidence.retireDisabled(dir), /Interrupted directory sync/);
    assert.deepEqual(read().retired, [active.dispatch]);
    assert.deepEqual(read().pending, {});
    assert.ok(fs.existsSync(held));
    assert.throws(() => DispatchEvidence.retireDisabled(dir), /Interrupted directory sync/);
  } finally { fail.mock.restore(); syncBuiltinESMExports(); }
  DispatchEvidence.retireDisabled(dir);
  assert.equal(fs.existsSync(held), false);
  assert.deepEqual(read().retired, [active.dispatch]);
});

test('retained evidence history stays protected after disabling and removing handoffs', async t => {
  const { dir, policyFile, policy, evidence, original, ledger, start } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  writeFileSync(policyFile, JSON.stringify({ ...policy, executorEvidence: undefined }));
  const disabled = start();
  renameSync(ledger, join(workspace, 'private.json'));
  fs.symlinkSync(join(workspace, 'private.json'), ledger);
  assert.throws(() => disabled.assertOutsideWorkspace(workspace), /workspace/);
  renameSync(policyFile, policyFile + '.saved');
  assert.throws(() => DispatchEvidence.retireDisabled(dir, [workspace]), /workspace/);
  const checkWorkspace = LinkedHandoffs.workspaceGuard(dir, LinkedHandoffs.load(dir));
  assert.throws(() => checkWorkspace?.(workspace), /workspace/);
});

test('unconfigured evidence needs no ledger and leaves unrelated data alone', t => {
  const { start, policy, policyFile, ledger } = fixture(t);
  writeFileSync(policyFile, JSON.stringify({ ...policy, executorEvidence: undefined }));
  renameSync(ledger, ledger + '.saved');
  writeFileSync(ledger + '.pending', 'unrelated');
  start();
  assert.equal(fs.existsSync(ledger), false);
  for (const data of ['unrelated', '{"active":{"dispatch":"demo"},"records":{}}']) {
    writeFileSync(ledger, data);
    start();
    assert.equal(readFileSync(ledger, 'utf8'), data);
    assert.equal(readFileSync(ledger + '.pending', 'utf8'), 'unrelated');
  }
});

test('unreadable live state suspends evidence while mandatory ledgers remain strict', async t => {
  const { evidence, stateFile, original, handoffs, read, ledger, inspect } = fixture(t);
  renameSync(stateFile, stateFile + '.saved');
  assert.equal(evidence.tag(bot, room, body, selected.id), undefined);
  await evidence.observe(bot, room, original, permit);
  assert.deepEqual(read().requests, {});
  writeFileSync(stateFile, '{');
  await evidence.observe(bot, room, original, permit);
  assert.deepEqual(read().requests, {});
  assert.equal(fs.existsSync(ledger + '.pending'), false);
  renameSync(stateFile + '.saved', stateFile);
  renameSync(handoffs, handoffs + '.saved');
  await assert.rejects(evidence.observe(bot, room, original, permit), { code: 'ENOENT' });
  renameSync(handoffs + '.saved', handoffs);
  writeFileSync(ledger, '{"requests":{},"pending":{"$event":{}},"retired":[]}');
  assert.throws(inspect);
  await evidence.observe(bot, room, original, permit);
  assert.equal(JSON.parse(readFileSync(ledger + '.pending', 'utf8')).event, '$request');
  assert.throws(inspect);
});

test('an atomic state replacement between open and stat supplies the new dispatch', t => {
  const { evidence, stateFile: state } = fixture(t);
  const tag = () => evidence.tag(bot, room, body, selected.id);
  writeFileSync(state + '.new', JSON.stringify({ active: { from: peer, dispatch: 'replacement' }, executorRequest: selected }));
  const open = fs.openSync;
  let replaced = false;
  const swap = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (!replaced && args[0] === state) { replaced = true; renameSync(state + '.new', state); }
    return fd;
  });
  syncBuiltinESMExports();
  let current;
  try { current = tag(); } finally { swap.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(replaced, true);
  assert.ok(current);
  assert.equal(tag(), undefined);
});

test('offline configuration checks the evidence route before replacing a running connector', t => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-preflight-')), workspace = join(dir, 'workspace');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(workspace);
  const owner = '@owner:example.com', requester = '@requester:example.com', executor = '@executor:example.com';
  const home = '!home:example.com', room = '!compute:example.com', state = join(dir, 'active.json');
  const first = '@first:example.com', second = '@editor:example.com', shared = '!shared:example.com';
  const agents = [requester, first, second].map((bot, i) => ({ bot, owner,
    home: i ? '!home' + i + ':example.com' : home, session: 'session' + i }));
  const accounts = agents.map(({ bot }) => ({ userId: bot,
    kind: bot === requester ? 'grok' as const : 'codex' as const, name: bot, accessToken: 'test' }));
  accounts.push({ userId: '@standalone:example.com', kind: 'codex', name: 'Dedicated', accessToken: 'test' });
  writeFileSync(join(dir, 'accounts.json'), JSON.stringify(accounts));
  const sessions = new State(join(dir, 'sessions.json'));
  for (const [i, agent] of agents.entries()) sessions.update(JSON.stringify([agent.home, owner, null]), { [accounts[i].kind]: agent.session });
  const links = { version: 1, agents, rooms: [
    { room, owner, bots: [requester, first, second], observers: [executor], executors: [executor] },
    { room: shared, owner, bots: [first, second], observers: [], executors: [] },
  ] };
  const linksFile = join(dir, 'conversation-links.json');
  writeFileSync(linksFile, JSON.stringify(links));
  for (const name of ['linked-handoff-ledger.json', 'dispatch-evidence.json']) {
    writeFileSync(join(dir, name), JSON.stringify(name === 'dispatch-evidence.json' ? empty : {}));
  }
  const policyFile = join(dir, 'linked-handoffs.json'), policy = { state, room: shared,
    participants: [first, second], executorEvidence: { room, executor, requesters: [requester] } };
  writeFileSync(policyFile, JSON.stringify(policy));
  const check = (workerPort = '8801', dedicated?: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], {
    encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com',
      MATRIX_OWNER_ID: owner, DATA_DIR: dir, RIFTJACK_WORKSPACE: workspace, WORKER_PORT: workerPort,
      ...(dedicated && { EXECUTOR_CLIENTS_FILE: dedicated }) },
  });
  writeFileSync(state, JSON.stringify({ active: { dispatch: 'demo', from: first } }));
  const valid = check();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'dispatch-evidence.json'), 'utf8')), empty);
  assert.equal(valid.status, 0, valid.stderr);
  for (const suffix of ['.pending', '']) {
    const file = join(dir, 'dispatch-evidence.json' + suffix);
    writeFileSync(file, 'MARKER42');
    const invalid = check();
    assert.equal(invalid.status, 78);
    assert.doesNotMatch(invalid.stderr + invalid.stdout, /MARKER42/);
    assert.match(invalid.stderr, /dispatch evidence/i);
    if (suffix) fs.unlinkSync(file);
    else writeFileSync(file, JSON.stringify(empty));
  }
  const dedicated = join(dir, 'executor-clients.json');
  const route = (bot: string, target: string) => writeFileSync(dedicated, JSON.stringify({ executors: { build: executor },
    bots: { [bot]: { grants: { build: target } } } }));
  route('@standalone:example.com', room);
  const conflict = check('8801', dedicated);
  assert.equal(conflict.status, 78, conflict.stderr);
  assert.match(conflict.stderr, /dedicated/);
  route('@standalone:example.com', '!other:example.com');
  const separate = check('8801', dedicated);
  assert.equal(separate.status, 0, separate.stderr);
  route(first, room);
  const dormant = check('8801', dedicated);
  assert.equal(dormant.status, 0, dormant.stderr);
  writeFileSync(policyFile, JSON.stringify({ ...policy, room, participants: [requester, second] }));
  const invalidPair = check();
  assert.equal(invalidPair.status, 78, invalidPair.stderr);
  assert.match(invalidPair.stderr, /private notification support/);
  writeFileSync(policyFile, JSON.stringify(policy));
  const disabled = check('0');
  assert.equal(disabled.status, 78, disabled.stderr);
  assert.match(disabled.stderr, /WORKER_PORT/);
  links.rooms[0].executors = [];
  writeFileSync(linksFile, JSON.stringify(links));
  const invalid = check();
  assert.equal(invalid.status, 78, invalid.stderr);
  assert.match(invalid.stderr, /configured executor/);
  links.rooms[0].executors = [executor];
  writeFileSync(linksFile, JSON.stringify(links));
  policy.executorEvidence.requesters = [first];
  writeFileSync(policyFile, JSON.stringify(policy));
  const ordinaryWorker = check('0');
  assert.equal(ordinaryWorker.status, 0, ordinaryWorker.stderr);
});
test('pending evidence accepts only the selected requester and job and discards other threads on confirmation', async t => {
  const { start, read, result, select, original } = fixture(t);
  const evidence = start().evidence!;
  const observe = (request: string, jobId = 'check', sender = bot) => evidence.observe(sender, room, {
    ...result, event_id: request + '-done', content: { ...result.content, 'm.mentions': { user_ids: [sender] },
      'm.relates_to': { rel_type: 'm.thread', event_id: request },
      'riftjack.executor_result': { reason: 'completed', jobId, request } },
  }, permit);
  await observe('$wrong', 'other');
  await observe('$worker', 'check', worker);
  assert.deepEqual(read().pending, {});
  await observe('$other');
  await observe('$request');
  await observe('$request');
  assert.deepEqual(read().pending.$request, { event: '$request-done', ended: 12 });
  select(active, true);
  await evidence.observe(bot, room, original, permit);
  assert.equal(read().pending.$request.event, '$request-done');
  select(active);
  await evidence.observe(bot, room, original, permit);
  assert.equal(read().requests.$request.result.event, '$request-done');
  await observe('$unrelated');
  assert.deepEqual(read().pending, {});
});

test('a disproved pending original frees capacity during a pause', async t => {
  const { read, select, result, original, evidence, ledger } = fixture(t);
  const full = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['$prior' + i, { event: '$old' + i, ended: 12 }]));
  writeFileSync(ledger + '.new', JSON.stringify({ ...read(), pending: full }));
  renameSync(ledger + '.new', ledger);
  await evidence.observe(bot, room, result, permit);
  assert.equal(read().pending.$request, undefined);
  select(active, true);
  await evidence.observe(bot, room, { ...original, event_id: '$prior0', content: { msgtype: 'm.text', body } }, permit);
  assert.equal(read().pending.$prior0, undefined);
  select(active);
  await evidence.observe(bot, room, result, permit);
  assert.equal(read().pending.$request.event, '$done');
  assert.equal(Object.keys(read().pending).length, 1000);
  select(null);
  await evidence.observe(bot, room, original, permit);
  assert.deepEqual(read().pending, {});
});

test('changing or removing the expected request permanently retires the binding without cancelling the handoff', async t => {
  for (const replacement of [undefined, { ...selected, id: 'other' }, { ...selected, sender: worker },
    { ...selected, room: shared }, { ...selected, text: wire({ argv: ['/bin/false'] }) }]) {
    const { stateFile, evidence, result, original, read, select, start, registry } = fixture(t);
    await evidence.observe(bot, room, original, permit);
    const handoff = registry.reserve(peer, shared, bot, { dispatch: active.dispatch }, 'Ready');
    writeFileSync(stateFile, JSON.stringify({ active, executorRequest: replacement }));
    registry.recheck(handoff);
    select(active);
    await start().evidence!.observe(bot, room, result, permit);
    assert.deepEqual(read().retired, [active.dispatch]);
    assert.equal(read().requests.$request.result, undefined);
  }
});

test('a new dispatch cannot overwrite an existing receipt with a reused event ID', async t => {
  const { evidence, read, select, original, result, start } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, result, permit);
  const previous = read().requests;
  select({ ...active, dispatch: 'another' });
  const tag = evidence.tag(bot, room, body, selected.id);
  assert.ok(tag);
  await start().evidence!.observe(bot, room, { ...original, content: { ...original.content, 'riftjack.dispatch': tag } }, permit);
  assert.deepEqual(read().requests, previous);
});

test('a second original cannot replace the event bound to this dispatch', async t => {
  const { start, read, original } = fixture(t);
  await start().evidence!.observe(bot, room, original, permit);
  await start().evidence!.observe(bot, room, { ...original, event_id: '$copy' }, permit);
  assert.deepEqual(Object.keys(read().requests), ['$request']);
});

for (const options of [
  { argv: ['/bin/true'] }, { sudoAction: 'inventory' },
  { argv: ['/bin/true'], cwd: '.', sudo: false, wakeIntervalSeconds: null, timeoutSeconds: null },
  { argv: ['/bin/true'], sudo: true, wakeIntervalSeconds: 10, timeoutSeconds: 1 },
  { sudoAction: 'inventory', cwd: 'project', wakeIntervalSeconds: 86400, timeoutSeconds: 86400 },
  { argv: ['/bin/true'], wakeIntervalSeconds: 0 }, { sudoAction: 'inventory', wakeIntervalSeconds: -0 },
]) {
  const text = Object.is(options.wakeIntervalSeconds, -0) ? wire(options).replace('Seconds":0', 'Seconds":-0') : wire(options);
  test('request identity survives every ledger transition for ' + text, async t => {
    const { original, result, start, read, select } = fixture(t, { ...selected, text });
    const reopen = () => start().evidence!;
    const tagged = reopen();
    assert.equal(tagged.tag(bot, room, text, selected.id), undefined);
    await tagged.observe(bot, room, original, permit);
    const admitted = reopen();
    const request = { dispatch: active.dispatch, room, sender: bot, executor, message: selected.id, job: 'check',
      ...JSON.parse(JSON.stringify(options)), started: 10 };
    assert.deepEqual(read().requests, { $request: request });
    await admitted.observe(bot, room, result, permit);
    const completed = { $request: { ...request, result: { ended: 12, event: '$done' } } };
    for (const state of [active, null, active]) {
      select(state);
      const replay = reopen();
      await replay.observe(bot, room, original, permit);
      await replay.observe(bot, room, { ...result, event_id: '$later' }, permit);
      assert.deepEqual(read().requests, completed);
    }
    assert.deepEqual(read().retired, [active.dispatch]);
    assert.equal(read().active, undefined);
  });
}

test('a restored ledger rejects an event attached to another dispatch or command', async t => {
  const { evidence, original, inspect, read, ledger } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  const saved = read();
  for (const change of [{ dispatch: 'other' }, { argv: ['/bin/false'] }, { sudo: true }, { cwd: 'project' }]) {
    const row = { ...saved.requests.$request, ...change };
    writeFileSync(ledger, JSON.stringify({ ...saved, requests: { $request: row } }));
    assert.throws(inspect);
  }
});

for (const missing of ['ledger', 'handoffs'] as const) test('a failed read cannot revive a withdrawal, missing=' + missing, async t => {
  const { select, evidence, original, result, read, [missing]: ledger } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  select(null);
  renameSync(ledger, ledger + '.saved');
  const observation = evidence.observe(bot, room, result, permit);
  if (missing === 'handoffs') await assert.rejects(observation, { code: 'ENOENT' });
  else await observation;
  assert.equal(fs.existsSync(ledger + '.pending'), false);
  select(active);
  renameSync(ledger + '.saved', ledger);
  await evidence.observe(bot, room, result, permit);
  assert.equal(read().requests.$request.result, undefined);
  assert.ok(read().retired.includes(active.dispatch));
});

test('preflight cannot change pending evidence when dispatch state is absent', async t => {
  const { inspect, stateFile, evidence, result, original, ledger } = fixture(t);
  await evidence.observe(bot, room, result, permit);
  renameSync(stateFile, stateFile + '.saved');
  const before = readFileSync(ledger, 'utf8');
  const standby = inspect().evidence!;
  const untagged = { ...original, content: { ...original.content, 'riftjack.dispatch': undefined } };
  await assert.rejects(standby.observe(bot, room, untagged, permit));
  assert.equal(readFileSync(ledger, 'utf8'), before);
});

for (const state of ['active', 'paused', 'replaced']) test('reopen verified facts after a ledger outage, ' + state, async t => {
  const { evidence, original, result, ledger, read, start, select } = fixture(t);
  const held = ledger + '.pending';
  renameSync(ledger, ledger + '.saved');
  await evidence.observe(bot, room, completion(result, 'failed'), permit);
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, { ...completion(result, 'succeeded'), event_id: '$other' }, permit);
  const snapshot = readFileSync(held, 'utf8');
  assert.equal(fs.statSync(held).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(snapshot), { tag: original.content!['riftjack.dispatch'], event: '$request', started: 10,
    result: { ended: 12, event: '$done', outcome: 'failed' }, pending: {} });
  renameSync(ledger + '.saved', ledger);
  if (state === 'paused') select(active, true);
  if (state === 'replaced') select({ ...active, dispatch: 'next' });
  start();
  if (state === 'paused') {
    assert.equal(readFileSync(held, 'utf8'), snapshot);
    assert.deepEqual(read().requests, {});
    select(active);
    start();
  }
  assert.equal(fs.existsSync(held), false);
  assert.equal(read().requests.$request?.result.event, state === 'replaced' ? undefined : '$done');
  // A crash between publishing the primary ledger and removing the local copy.
  writeFileSync(held, snapshot);
  const previous = read();
  start();
  assert.deepEqual(read(), previous);
  assert.equal(fs.existsSync(held), false);
});

for (const skipped of ['replayed completion', 'conflicting event', 'paused cleanup']) {
  test('a skipped observation preserves the next retirement warning, ' + skipped, async t => {
    const { ledger, select, evidence, original, result, read } = fixture(t);
    const warnings: string[] = [];
    t.mock.method(console, 'error', (line: string) => warnings.push(JSON.parse(line).publicMessage));
    if (skipped === 'replayed completion') await evidence.observe(bot, room, original, permit);
    await evidence.observe(bot, room, result, permit);
    const before = read(), rename = fs.renameSync;
    let unavailable = skipped === 'paused cleanup';
    const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
      if (unavailable && args[1] === ledger) throw Object.assign(Error('Write unavailable'), { code: 'EIO' });
      rename(...args);
    });
    syncBuiltinESMExports();
    try {
      if (skipped === 'paused cleanup') {
        select(active, true);
        await evidence.observe(bot, room, { ...original, content: { msgtype: 'm.text', body } }, permit);
      } else {
        rename(ledger, ledger + '.saved');
        await evidence.observe(bot, room, skipped === 'replayed completion' ? result : { ...original, event_id: '$done' }, permit);
        rename(ledger + '.saved', ledger);
      }
      unavailable = false;
      select(active);
      await evidence.observe(bot, room, result, permit);
      assert.deepEqual(read(), before);
      assert.equal(fs.existsSync(ledger + '.pending'), false);
      assert.deepEqual(warnings, []);
      unavailable = true;
      select(null);
      evidence.tag(bot, room, body, 'other');
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /retir/i);
      assert.match(warnings[0], /EIO/);
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('replaying a saved fact after restart warns when the primary is still unavailable', async t => {
  const { ledger, select, evidence, original, start, read } = fixture(t);
  const warnings: string[] = [];
  t.mock.method(console, 'error', (line: string) => warnings.push(JSON.parse(line).publicMessage));
  renameSync(ledger, ledger + '.saved');
  await evidence.observe(bot, room, original, permit);
  renameSync(ledger + '.saved', ledger);
  select(active, true);
  const resumed = start().evidence!;
  assert.equal(warnings.length, 1);
  select(active);
  renameSync(ledger, ledger + '.saved');
  await resumed.observe(bot, room, original, permit);
  await resumed.observe(bot, room, original, permit);
  assert.equal(warnings.length, 2);
  renameSync(ledger + '.saved', ledger);
  await resumed.observe(bot, room, original, permit);
  assert.ok(read().requests.$request);
  assert.equal(fs.existsSync(ledger + '.pending'), false);
});

for (const failure of ['read', 'write', 'retirement']) test('one private storage diagnostic per outage, ' + failure, async t => {
  const { dir, ledger, select, evidence, original, result, read } = fixture(t);
  const logs = join(dir, 'diagnostics'), journal = join(logs, 'errors.jsonl'), marker = 'private-ledger-content';
  const output: string[] = [], ownerReports: unknown[] = [];
  t.mock.method(console, 'error', (line: string) => output.push(line));
  configureHostDiagnostics(logs);
  configureOwnerDiagnostics(error => ownerReports.push(error));
  t.after(() => { configureHostDiagnostics(undefined); configureOwnerDiagnostics(undefined); });
  let unavailable = false;
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (unavailable && args[1] === ledger) throw Object.assign(Error(marker), { code: 'EIO' });
    rename(...args);
  });
  syncBuiltinESMExports();
  try {
    for (const [i, event] of [original, result].entries()) {
      const before = readFileSync(ledger, 'utf8');
      if (failure === 'read') writeFileSync(ledger, marker);
      else unavailable = true;
      if (failure === 'retirement') select(null);
      const observe = () => failure === 'retirement' ? evidence.tag(bot, room, body, 'other') : evidence.observe(bot, room, event, permit);
      for (let attempt = 0; attempt < 3; attempt++) await observe();
      assert.equal(output.length, i + 1);
      const contents = readFileSync(journal, 'utf8');
      const records = contents.trim().split('\n').map(line => JSON.parse(line));
      assert.equal(records.length, i + 1);
      assert.equal(records[i].operation, 'dispatch.evidence');
      assert.match(records[i].publicMessage, failure === 'read' ? /SyntaxError/ : /EIO/);
      assert.match(records[i].publicMessage, failure === 'retirement' ? /retir/i : /ledger/i);
      assert.doesNotMatch(contents + output.join(''), /private-ledger-content|\$request|\$done|!exec/);
      assert.deepEqual(ownerReports, []);
      if (failure === 'read') writeFileSync(ledger, before);
      unavailable = false;
      await observe();
      if (failure === 'retirement') {
        assert.equal(read().retired.length, i + 1);
        select({ ...active, dispatch: 'next-' + i });
        assert.ok(evidence.tag(bot, room, body, selected.id));
      } else {
        assert.equal(fs.existsSync(ledger + '.pending'), false);
        assert.equal(read().requests.$request.result?.event, i ? '$done' : undefined);
      }
    }
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
});

test('a failed primary write keeps only the verified facts until the next eligible observation', async t => {
  const { evidence, original, result, ledger, read } = fixture(t);
  await evidence.observe(bot, room, result, permit);
  const before = readFileSync(ledger, 'utf8'), rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === ledger) throw Error('Interrupted evidence commit');
    rename(...args);
  });
  syncBuiltinESMExports();
  try { await evidence.observe(bot, room, original, permit); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(ledger, 'utf8'), before);
  assert.ok(fs.existsSync(ledger + '.pending'));
  await evidence.observe(bot, room, original, permit);
  assert.deepEqual(read().pending, {});
  assert.equal(read().requests.$request.result.event, '$done');
  assert.equal(fs.existsSync(ledger + '.pending'), false);
});

for (const reason of ['pause', 'malformed', 'denied', 'replacement']) test('no fallback without live eligibility, ' + reason, async t => {
  const { evidence, original, result, ledger, stateFile, select, read } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  if (reason === 'pause') select(active, true);
  if (reason === 'malformed') writeFileSync(stateFile, '{');
  if (reason === 'replacement') select({ ...active, dispatch: 'next' });
  renameSync(ledger, ledger + '.saved');
  await evidence.observe(bot, room, result, async () => reason !== 'denied');
  assert.equal(fs.existsSync(ledger + '.pending'), false);
  renameSync(ledger + '.saved', ledger);
  assert.equal(read().requests.$request.result, undefined);
});

test('startup retains verified facts if only the primary write is still unavailable', async t => {
  const { start, evidence, original, ledger, read } = fixture(t);
  renameSync(ledger, ledger + '.saved');
  await evidence.observe(bot, room, original, permit);
  renameSync(ledger + '.saved', ledger);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] === ledger) throw Error('Storage still unavailable');
    rename(...args);
  });
  syncBuiltinESMExports();
  try { start(); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(fs.existsSync(ledger + '.pending'));
  start();
  assert.equal(read().requests.$request.dispatch, active.dispatch);
});

const confirmed = { ended: 12, event: '$done', outcome: 'failed' };
for (const [field, conflict] of Object.entries({
  started: { started: 11 },
  event: { result: { ...confirmed, event: '$other' } },
  ended: { result: { ...confirmed, ended: 13 } },
  outcome: { result: { ...confirmed, outcome: 'succeeded' } },
  missing: { result: { ended: 12, event: '$done' } },
  added: { result: confirmed },
})) for (const stage of ['preflight', 'active', 'paused', 'missing']) {
  test('reject a conflicting recovery pair at ' + stage + ', field=' + field, async t => {
    const { original, result, evidence, start, inspect, select, stateFile, read, ledger } = fixture(t);
    await evidence.observe(bot, room, original, permit);
    await evidence.observe(bot, room, field === 'added' ? result : completion(result, 'failed'), permit);
    if (stage === 'paused') select(active, true);
    if (stage === 'missing') renameSync(stateFile, stateFile + '.saved');
    const before = read(), held = ledger + '.pending';
    const facts = { tag: before.active.tag, pending: {}, event: '$request', started: 10, result: confirmed, ...conflict };
    // A previous connector can change the pair before lock acquisition.
    const unrelated = JSON.stringify({ ...facts, tag: 'a'.repeat(64) });
    writeFileSync(held, unrelated);
    const registry = inspect();
    assert.equal(readFileSync(held, 'utf8'), unrelated);
    writeFileSync(held, JSON.stringify(facts));
    assert.throws(stage === 'preflight' ? inspect : () => start(registry), /Conflicting dispatch/);
    assert.deepEqual(read(), before);
    assert.equal(readFileSync(held, 'utf8'), JSON.stringify(facts));
  });
}

for (const primary of ['pending', 'confirmed']) for (const fallback of ['pending', 'confirmed']) {
  test('recovery compares the same thread across ' + primary + ' and ' + fallback + ' copies', async t => {
    const { original, result, evidence, start, read, inspect, ledger } = fixture(t);
    if (primary === 'confirmed') await evidence.observe(bot, room, original, permit);
    await evidence.observe(bot, room, completion(result, 'failed'), permit);
    const before = read(), held = ledger + '.pending', tag = before.active.tag;
    const save = (result: typeof confirmed) => writeFileSync(held, JSON.stringify(fallback === 'pending'
      ? { tag, pending: { $request: result } } : { tag, pending: {}, event: '$request', started: 10, result }));
    const opened = inspect();
    save({ ...confirmed, outcome: 'succeeded' });
    assert.throws(inspect, /Conflicting dispatch/);
    assert.throws(() => start(opened), /Conflicting dispatch/);
    assert.deepEqual(read(), before);
    save(confirmed);
    await start().evidence!.observe(bot, room, original, permit);
    assert.deepEqual(read().requests.$request.result, confirmed);
  });
}

test('recovery accepts a matching original with the completion on either side', async t => {
  const { original, evidence, start, read, ledger } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  const facts = { tag: read().active.tag, pending: {}, event: '$request', started: 10 };
  for (const result of [confirmed, undefined]) {
    writeFileSync(ledger + '.pending', JSON.stringify({ ...facts, result }));
    start();
    assert.deepEqual(read().requests.$request.result, confirmed);
    assert.equal(fs.existsSync(ledger + '.pending'), false);
  }
});

test('a visible fallback survives an interrupted directory flush before a competing completion', async t => {
  const { evidence, original, result, read, ledger } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  renameSync(ledger, ledger + '.saved');
  const sync = fs.fsyncSync;
  const fault = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('Interrupted flush');
    sync(fd);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(evidence.observe(bot, room, result, permit), /Interrupted flush/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(JSON.parse(readFileSync(ledger + '.pending', 'utf8')).result.event, '$done');
  renameSync(ledger + '.saved', ledger);
  await evidence.observe(bot, room, { ...result, event_id: '$other' }, permit);
  assert.equal(read().requests.$request.result.event, '$done');
  assert.equal(fs.existsSync(ledger + '.pending'), false);
});

test('reopening an interrupted fold preserves pending order before the next verified observation', async t => {
  const { evidence, original, result, read, start, ledger } = fixture(t);
  renameSync(ledger, ledger + '.saved');
  await evidence.observe(bot, room, { ...result, event_id: '$skewed', origin_server_ts: 9 }, permit);
  renameSync(ledger + '.saved', ledger);
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (path === ledger + '.pending') throw Error('Interrupted cleanup');
    unlink(path);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(evidence.observe(bot, room, result, permit), /Interrupted cleanup/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const visible = read();
  const recovered = start().evidence!;
  assert.deepEqual(read(), visible);
  await recovered.observe(bot, room, result, permit);
  await recovered.observe(bot, room, { ...result, event_id: '$later' }, permit);
  await recovered.observe(bot, room, original, permit);
  assert.equal(read().requests.$request.result.event, '$skewed');
});

test('replaying an unchanged receipt does not reparse the evidence ledger', async t => {
  const { evidence, original, result, ledger } = fixture(t);
  await evidence.observe(bot, room, original, permit);
  await evidence.observe(bot, room, result, permit);
  await evidence.observe(bot, room, result, permit);
  const identity = fs.statSync(ledger), read = fs.readFileSync;
  let reads = 0;
  const count = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    if (typeof args[0] === 'number' && fs.fstatSync(args[0]).ino === identity.ino) reads++;
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 10; i++) await evidence.observe(bot, room, result, permit);
    assert.equal(reads, 0);
  } finally { count.mock.restore(); syncBuiltinESMExports(); }
});

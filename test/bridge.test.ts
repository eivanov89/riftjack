import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_TRIGGER, Bridge, messageParts, sessionKey, type Backend, type MatrixEvent, type Mode } from '../src/bridge.js';
import { isPrivateRoom } from '../src/private-room.js';
import { State } from '../src/state.js';
import { RunJournal } from '../src/run-journal.js';
import { RestartController, RESTART_EXIT_CODE } from '../src/restart.js';
import { Accounts, provision } from '../src/accounts.js';
import { parseProfileRequest, resolveProfileTarget } from '../src/bot-profile.js';
import { loadConfig } from '../src/config.js';
import { errorMessage, OwnerDiagnosticError, ProviderNotice, PublicError, UsageLimitError } from '../src/errors.js';

function event(body = 'hello', id = '$1'): MatrixEvent {
  return { event_id: id, sender: '@owner:test', type: 'm.room.message', origin_server_ts: 2000, content: { body, msgtype: 'm.text' } };
}

function reaction(target: string, key = '✅', id = '$reaction'): MatrixEvent {
  return { type: 'm.reaction', event_id: id, sender: '@owner:test', origin_server_ts: 2000,
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: target, key } } };
}

test('typing covers backend work and final delivery, but not local commands or denied messages', async t => {
  const calls: boolean[] = [], ready = gate(), finish = gate();
  const f = fixture(t, 'codex', async () => { ready.release(); await finish.promise; return 'done'; }, true, {
    typing: async (_room, typing) => { calls.push(typing); },
    reply: async (_room, _event, text) => { if (text === 'done') assert.equal(calls.at(-1), false); },
  });
  await f.bridge.handle('!dm:test', event('!status', '$status'));
  await f.bridge.handle('!dm:test', { ...event('hello', '$denied'), sender: '@other:test' });
  assert.deepEqual(calls, []);
  const task = f.bridge.handle('!dm:test', event()); await ready.promise;
  assert.deepEqual(calls, [true]);
  finish.release(); await task;
  assert.equal(calls.at(-1), false);
  // Final delivery may already clear the indicator before task cleanup does.
  assert.equal(calls.filter(typing => typing).length, 1);
});

for (const end of ['failure', 'cancel', 'stop'] as const) test(`typing clears after task ${end}`, async t => {
  const calls: boolean[] = [], ready = gate();
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    ready.release();
    if (end === 'failure') throw new Error('failed');
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted(); return 'done';
  }, true, { typing: async (_room, typing) => { calls.push(typing); } });
  const task = f.bridge.handle('!dm:test', event()); await ready.promise;
  if (end === 'cancel') await f.bridge.handle('!dm:test', event('!cancel', '$cancel'));
  if (end === 'stop') f.bridge.stop();
  await task;
  assert.equal(calls[0], true);
  assert.equal(calls.at(-1), false);
  assert.equal(calls.filter(typing => typing).length, 1);
});

test('manager accepts avatar names and reports target errors before downloading images', async t => {
  let accounts!: Accounts, downloads = 0;
  const f = fixture(t, 'manager', undefined, true, {
    resolveManagerAvatar: (prompt, sender) => {
      const request = parseProfileRequest(prompt);
      return request?.action === 'avatar' && 'set avatar ' + resolveProfileTarget(accounts, request.userId, sender, '@owner:test').userId;
    },
    receive: async () => { downloads++; return { path: '/avatar.png', name: 'avatar.png', mimetype: 'image/png', image: true, size: 1 }; },
  });
  accounts = new Accounts(f.file + '.accounts');
  accounts.add({ userId: '@bot_codex_codex_123456abcdef:test', accessToken: 'test', kind: 'codex', name: 'Riftjack Codex' });
  const avatarEvent = (body: string, id: string) => ({ ...event(body, id), content: { msgtype: 'm.image', body } });
  await f.bridge.handle('!dm:test', avatarEvent('set avatar Riftjack Codex', '$avatar-name'));
  await f.bridge.handle('!dm:test', avatarEvent('set avatar bot_codex_codex', '$avatar-alias'));
  assert.equal(downloads, 2);
  await f.bridge.handle('!dm:test', avatarEvent('set avatar Missing', '$avatar-missing'));
  assert.match(f.replies.at(-1)!, /No bot found/);
  accounts.add({ ...accounts.list()[0], userId: '@other:test' });
  await f.bridge.handle('!dm:test', avatarEvent('set avatar Riftjack Codex', '$avatar-ambiguous'));
  assert.match(f.replies.at(-1)!, /Several bots.*full Matrix ID/);
  assert.equal(downloads, 2);
  assert.equal(f.calls.length, 2);
});

test('reaction approvals scope to the sender, room and bound threaded request, once only', async t => {
  const ready = gate();
  const results: object[] = [], replies: MatrixEvent[] = [];
  let count = 0;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _attachments, interact) => {
    await Promise.all([1, 2].map(async n => {
      results.push(await interact!({ text: 'Request ' + n, approve: { n, ok: true }, deny: { n, ok: false } }, signal));
    }));
    return 'done';
  }, true, {
    isAuthorized: user => ['@owner:test', '@other:test', '@bot:test'].includes(user),
    confirmation: async (_room, _event, _text, controls) => { controls.bind('$confirmation' + ++count); if (count === 2) ready.release(); },
    reply: async (_room, original) => { replies.push(original); },
  });
  const original = { ...event(), content: { body: 'Run', msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } };
  const task = f.bridge.handle('!dm:test', original);
  await ready.promise;
  const bad = [
    { ...reaction('$confirmation1'), sender: '@other:test' },
    { ...reaction('$confirmation1'), sender: '@bot:test' },
    { ...reaction('$confirmation1'), origin_server_ts: 999 },
    { ...reaction('$confirmation1'), origin_server_ts: undefined },
    { ...reaction('$confirmation1'), event_id: undefined },
    { ...reaction('$confirmation1'), type: 'm.room.redaction' },
    reaction('$thread'), reaction('$confirmation1', '👍'),
    { ...reaction('$confirmation1'), content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$confirmation1', key: '✅' } } },
  ];
  for (const e of bad) await f.bridge.handle('!dm:test', e);
  await f.bridge.handle('!elsewhere:test', reaction('$confirmation1'));
  assert.deepEqual(results, []);
  await f.bridge.handle('!dm:test', reaction('$confirmation2', '❌', '$deny'));
  assert.deepEqual(results, [{ n: 2, ok: false }]);
  await f.bridge.handle('!dm:test', reaction('$confirmation1', '✅', '$approve'));
  await task;
  await f.bridge.handle('!dm:test', reaction('$confirmation1', '❌', '$replay'));
  assert.deepEqual(results, [{ n: 2, ok: false }, { n: 1, ok: true }]);
  assert.ok(replies.every(e => e === original));
  assert.deepEqual(f.errors, []);
});

test('reaction approval rechecks room privacy and revoked access before resolving', async t => {
  for (const reason of ['room', 'access', 'cancel']) {
    const ready = gate();
    let allowed = true, privateRoom = true, decided = false;
    const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _attachments, interact) => {
      await interact!({ text: 'Run?', approve: {}, deny: {} }, signal); decided = true; return 'done';
    }, true, {
      isAuthorized: () => allowed,
      isPrivateRoom: async () => privateRoom,
      confirmation: async (_room, _event, _text, controls) => { controls.bind('$confirmation'); ready.release(); },
    });
    const task = f.bridge.handle('!dm:test', event()); await ready.promise;
    if (reason === 'room') privateRoom = false;
    if (reason === 'access') allowed = false;
    if (reason === 'cancel') f.bridge.stop();
    if (reason === 'room') await assert.rejects(f.bridge.handle('!dm:test', reaction('$confirmation')), /membership changed/);
    else await f.bridge.handle('!dm:test', reaction('$confirmation'));
    assert.equal(decided, false);
    f.bridge.stop(); await task;
  }
});
function fixture(t: { after(fn: () => void): void }, kind: Mode = 'codex', runner?: Backend, privateRoom = true,
  options: Partial<ConstructorParameters<typeof Bridge>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-bridge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const state = new State(file);
  const calls: string[] = [], replies: string[] = [], errors: unknown[] = [];
  const bridge = new Bridge({
    botId: '@bot:test', owner: '@owner:test', isAuthorized: user => user === '@owner:test', kind, since: 1000, timeoutMs: 1000, state,
    isPrivateRoom: async () => privateRoom,
    run: runner || (async (mode, prompt, key) => { calls.push(mode + ':' + prompt); state.update(key, { codex: 'thread_1' }); return 'answer'; }),
    reply: async (_room, _event, text) => { replies.push(text); }, report: error => errors.push(error), ...options,
  });
  return { bridge, calls, replies, errors, state, file };
}

test('run journal records model and delivery stages without retaining message contents', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs');
  const key = sessionKey('!dm:test', event());
  const f = fixture(t, 'codex', async () => {
    assert.match(journal.summary(key), /active; last stage: running/);
    return 'private answer';
  }, true, { journal, status: () => 'status', reply: async (_room, _event, text) => {
    if (text === 'private answer') assert.match(journal.summary(key), /active; last stage: delivering/);
  } });
  await f.bridge.handle('!dm:test', event('private prompt'));
  assert.match(journal.summary(key), /completed; last stage: delivering/);
  assert.doesNotMatch(journal.summary(key), /private prompt|private answer/);
  assert.doesNotMatch(readFileSync(base.file + '.runs', 'utf8'), /private prompt|private answer/);
  await f.bridge.handle('!dm:test', event('!status', '$status'));
  await f.bridge.handle('!dm:test', event('!help', '$help'));
  assert.equal((journal.summary(key).match(/last stage:/g) ?? []).length, 1);
  assert.deepEqual(f.errors, []);
});

test('a failed completion reaction keeps the journal and recoverable message completed', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs');
  const cosmeticError = new Error('Reaction failed');
  let reactions = 0;
  const f = fixture(t, 'codex', async () => 'Finished', true, {
    journal, recoverMessages: true,
    reply: async (_room, _event, _text, _markdown, _type, _mentions, sent) => { sent?.('$answer'); },
    turnCompleted: async () => { reactions++; throw cosmeticError; },
  });
  await f.bridge.handle('!dm:test', event());
  assert.equal(reactions, 1);
  assert.match(journal.summary(sessionKey('!dm:test', event())), /completed; last stage: delivering/);
  assert.deepEqual(f.state.recoverable('@bot:test'), []);
  assert.deepEqual(f.errors, [cosmeticError]);
});

test('failed final delivery is journaled as uncertain and never reruns the backend', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs');
  let runs = 0;
  const f = fixture(t, 'codex', async () => { runs++; return 'result'; }, true, {
    journal, reply: async (_room, _event, text) => { if (text === 'result') throw new Error('Unknown delivery'); },
  });
  await f.bridge.handle('!dm:test', event());
  await f.bridge.handle('!dm:test', event());
  assert.equal(runs, 1);
  const restored = new RunJournal(base.file + '.runs');
  assert.match(restored.summary(sessionKey('!dm:test', event())), /failed; last stage: delivering/);
});

test('journal summaries stay in the exact room, sender and thread even for linked agents', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs');
  const f = fixture(t, 'codex', undefined, true, { journal, linkedSession: () => 'linked', status: () => 'status', isAuthorized: () => true });
  await f.bridge.handle('!dm:test', event());
  await f.bridge.handle('!dm:test', event('!status', '$status1'));
  assert.match(f.replies.at(-1)!, /Recent connector runs/);
  const [run] = JSON.parse(readFileSync(base.file + '.runs', 'utf8')).entries;
  assert.ok(!f.replies.at(-1)!.includes(run.id));
  for (const [room, e] of [
    ['!other:test', event('!status', '$status2')],
    ['!dm:test', { ...event('!status', '$status3'), sender: '@other:test' }],
    ['!dm:test', { ...event('!status', '$status4'), content: { ...event('!status').content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } }],
  ] as [string, MatrixEvent][]) {
    await f.bridge.handle(room, e);
    assert.doesNotMatch(f.replies.at(-1)!, /Recent connector runs/);
  }
});

test('journal records cancellation without treating it as a rollback', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs'), started = gate();
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    started.release();
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return 'unreachable';
  }, true, { journal });
  const task = f.bridge.handle('!dm:test', event());
  await started.promise;
  await f.bridge.handle('!dm:test', event('!cancel', '$cancel'));
  await task;
  const text = journal.summary(sessionKey('!dm:test', event()));
  assert.match(text, /cancelled; last stage: running/);
  assert.match(text, /may have made changes/);
});

test('separately executed follow-ups get their own journal entries', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs'), started = gate(), finish = gate();
  let runs = 0;
  const f = fixture(t, 'codex', async () => {
    if (++runs === 1) { started.release(); await finish.promise; }
    return 'result';
  }, true, { journal, steer: async () => { finish.release(); return false; } });
  const task = f.bridge.handle('!dm:test', event());
  await started.promise;
  await f.bridge.handle('!dm:test', event('second', '$second'));
  await task;
  const entries = JSON.parse(readFileSync(base.file + '.runs', 'utf8')).entries;
  assert.equal(runs, 2);
  assert.deepEqual(entries.map((e: any) => [e.event, e.outcome]), [['$1', 'completed'], ['$second', 'completed']]);
});

test('journal write failure prevents invoking the backend', async t => {
  const base = fixture(t), journal = new RunJournal(base.file + '.runs');
  mkdirSync(base.file + '.runs.tmp');
  const f = fixture(t, 'codex', undefined, true, { journal });
  await f.bridge.handle('!dm:test', event());
  assert.equal(f.calls.length, 0);
  assert.equal(f.errors.length, 1);
  assert.equal(journal.summary(sessionKey('!dm:test', event())), '');
});

for (const error of [new UsageLimitError('Claude has reached its weekly limit.'), new ProviderNotice('The PDF is password-protected.')]) {
  test('one recoverable chat notice for ' + error.message, async t => {
    let reports = 0;
    const f = fixture(t, 'claude', async () => { throw error; }, true, { recoverMessages: true,
      ownerDiagnostic: async () => { reports++; return true; } });
    await f.bridge.handle('!dm:test', event());
    assert.equal(reports, 0);
    assert.equal(f.replies.length, 1);
    assert.ok(f.replies[0].startsWith(error.message));
    assert.match(f.replies[0], /!recover/);
    assert.deepEqual(f.errors, [error]);
    assert.equal(f.state.recoverable('@bot:test')[0].event.event_id, '$1');
  });
}

for (const probe of ['human', 'service'] as const) test(`a successful ${probe} turn resumes only quota-held inputs in their original rooms`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let exhausted = true;
  const turns: string[] = [], deliveries: string[] = [];
  const f = fixture(t, 'claude', async (_mode, prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    if (prompt === '!local') return 'Local result';
    hooks?.submittingInput?.();
    turns.push(prompt);
    if (prompt === 'Uncertain') throw new Error('Transport failed');
    if (exhausted) throw new UsageLimitError('Quota exhausted');
    return 'Delivered';
  }, true, { recoverMessages: true, linkedSession: () => 'linked', reply: async (room, event, text) => {
    if (text === 'Delivered') deliveries.push(room + '/' + event.event_id);
  } });
  f.state.update('linked', { claude: 'session-1' });
  const bot = '@bot:test';
  const peer = (id: string) => ({ ...event('Peer question', id), content: { msgtype: 'm.text', body: 'Peer question',
    [AGENT_TRIGGER]: { agent: '@peer:test', event: '$source' } } });
  await f.bridge.handle('!home:test', event('Uncertain', '$unknown'));
  await f.bridge.handle('!home:test', event('Human question', '$human'));
  await f.bridge.handleAgentMention('!team:test', peer('$peer'));
  await f.bridge.handle('!home:test', event('!local', '$local'));
  await f.bridge.drainQueued();
  assert.equal(new State(f.file).quotaExhausted(bot), true);
  assert.equal(f.state.quotaExhausted('@another:test'), false);
  assert.equal(turns.length, 2);
  exhausted = false;
  if (probe === 'service') t.mock.timers.tick(15 * 60_000);
  else await f.bridge.handle('!home:test', event('Ready?', '$probe'));
  await new Promise(resolve => setImmediate(resolve));
  await f.bridge.drainQueued();
  assert.deepEqual(deliveries, ['!home:test/$human', '!team:test/$peer', ...(probe === 'human' ? ['!home:test/$probe'] : [])]);
  assert.equal(new State(f.file).quotaExhausted(bot), false);
  assert.deepEqual(f.state.recoverable(bot).map(m => m.event.event_id), ['$unknown']);
  assert.match(turns[2], /service notice/);
  assert.doesNotMatch(turns[2], /Human question|Peer question|Ready\?/);
  assert.match(turns[3], /Quota recovery.*Human question/s);
  assert.match(turns[4], /Peer question/);
});

test('one saved message can establish quota recovery at the reported reset time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const retryAt = Date.now() + 3600_000;
  let calls = 0;
  const f = fixture(t, 'claude', async (_m, _prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    hooks?.submittingInput?.();
    if (++calls === 1) throw new UsageLimitError('Weekly limit', retryAt);
    return 'Done';
  }, true, { recoverMessages: true });
  await f.bridge.handle('!home:test', event());
  t.mock.timers.tick(3600_000 - 1);
  await f.bridge.drainQueued();
  assert.equal(calls, 1);
  assert.equal(f.state.quotaExhausted('@bot:test'), true);
  t.mock.timers.tick(1);
  await f.bridge.drainQueued();
  assert.equal(calls, 3);
  assert.equal(f.state.quotaExhausted('@bot:test'), false);
  await f.bridge.drainQueued();
  assert.equal(calls, 3);
});

test('a later refusal without metadata preserves the known reset time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T23:00:00Z') });
  let inputs = 0;
  const deadline = Date.parse('2026-12-06T06:00:00Z'), bot = '@bot:test';
  const f = fixture(t, 'claude', async () => {
    throw new UsageLimitError('Quota exhausted', ++inputs === 1 ? deadline : undefined);
  }, true, { recoverMessages: true });
  await f.bridge.handle('!home:test', event('First', '$first'));
  t.mock.timers.tick(61 * 60_000);
  await f.bridge.handle('!home:test', event('Second', '$second'));
  assert.ok(f.replies.at(-1)?.includes('Next scheduled check: 2026-12-06 06:00 UTC (in 0 days 05 hours 59 minutes)'));
  const restored = new State(f.file);
  assert.equal(restored.quotaRetryReady(bot, deadline - 1), false);
  assert.equal(restored.quotaRetryReady(bot, deadline), true);
  assert.equal(restored.recoverable(bot).length, 2);
});

test('when no reset is known, the owner sees the scheduled fallback check', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T23:55:00Z') });
  const f = fixture(t, 'claude', async () => { throw new UsageLimitError('Quota exhausted'); }, true, { recoverMessages: true });
  await f.bridge.handle('!home:test', event('First', '$first'));
  await f.bridge.handle('!home:test', event('Second', '$second'));
  assert.ok(f.replies.at(-1)?.includes('Next scheduled check: 2026-12-06 00:10 UTC (in 0 days 00 hours 15 minutes)'));
});

test('new human messages share one early quota check and receive the result in their own conversations', async t => {
  const bot = '@bot:test', started = gate(), finish = gate();
  const calls: string[] = [], replies: { id?: string; room: string; text: string }[] = [];
  let exhausted = true;
  const f = fixture(t, 'claude', async (_m, prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    hooks?.submittingInput?.();
    calls.push(prompt);
    if (!hooks?.quotaCheck) return 'Answer to ' + prompt;
    if (exhausted) {
      started.release();
      await finish.promise;
      throw new UsageLimitError('Private provider detail');
    }
    return 'OK';
  }, true, { recoverMessages: true, reply: async (room, e, text) => { replies.push({ room, id: e.event_id, text }); } });
  const deadline = Date.now() + 3600_000;
  f.state.postponeQuotaCheck(bot, deadline);
  const first = event('First question', '$first');
  const pending = f.bridge.handle('!home:test', first);
  await started.promise;
  assert.deepEqual(new State(f.file).recoverable(bot).map(m => [m.event.event_id, m.attempted]), [['$first', false]]);
  await f.bridge.handle('!home:test', first);
  await f.bridge.handle('!team:test', event('Second question', '$second'));
  assert.equal(calls.length, 1);
  assert.equal(replies.length, 0);
  finish.release();
  await pending;
  await f.bridge.drainQueued();
  assert.deepEqual(replies.map(r => [r.room, r.id]), [['!home:test', '$first'], ['!team:test', '$second']]);
  assert.ok(replies.every(r => /quota.*exhausted.*queued.*retry automatically/i.test(r.text)));
  assert.ok(replies.every(r => !r.text.includes('Private provider detail')));
  assert.equal(f.state.quotaRetryReady(bot, deadline - 1), false);
  exhausted = false;
  await f.bridge.handle('!home:test', event('Third question', '$third'));
  assert.equal(calls.length, 5);
  assert.ok(calls.slice(0, 2).every(call => /service notice/.test(call) && !call.includes('question')));
  assert.deepEqual(replies.slice(2).map(r => [r.id, r.text]), [
    ['$first', 'Answer to First question'], ['$second', 'Answer to Second question'], ['$third', 'Answer to Third question'],
  ]);
  assert.deepEqual(f.state.recoverable(bot), []);
});

test('a human check requested while the previous turn is finishing runs as soon as the bot is free', async t => {
  const replying = gate(), finish = gate(), answered = gate();
  const turns: string[] = [];
  const bot = '@bot:test', room = '!home:test';
  const f = fixture(t, 'claude', async (_m, prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    hooks?.submittingInput?.();
    turns.push(hooks?.quotaCheck ? 'check' : prompt);
    if (turns.length === 1) throw new UsageLimitError('Quota exhausted', Date.now() + 3600_000);
    return 'Answer';
  }, true, { recoverMessages: true, reply: async (_room, e, text) => {
    if (e.event_id === '$first' && text.includes('saved')) { replying.release(); await finish.promise; }
    if (e.event_id === '$second' && text === 'Answer') answered.release();
  } });
  const first = f.bridge.handle(room, event('First', '$first'));
  await replying.promise;
  await f.bridge.handle(room, event('Second', '$second'));
  assert.deepEqual(turns, ['First']);
  assert.equal(new State(f.file).nextQuotaMessage(bot)?.event.event_id, '$second');
  finish.release();
  await first;
  await answered.promise;
  assert.equal(turns[1], 'check');
  assert.match(turns[2], /Quota recovery.*First/s);
  assert.equal(turns[3], 'Second');
});

test('quota recovery honors a replaced session and a cancelled message', async t => {
  let exhausted = true;
  const turns: string[] = [];
  const f = fixture(t, 'codex', async (_m, prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    hooks?.submittingInput?.(); turns.push(prompt);
    if (exhausted) throw new UsageLimitError('Quota exhausted');
    return 'Done';
  }, true, { recoverMessages: true });
  const key = sessionKey('!first:test', event());
  f.state.update(key, { codex: 'old' });
  await f.bridge.handle('!first:test', event('Original', '$original'));
  await f.bridge.handle('!other:test', event('Cancelled', '$cancelled'));
  await f.bridge.handle('!other:test', event('!cancel', '$cancel'));
  f.state.update(key, { codex: 'replacement' });
  exhausted = false;
  await f.bridge.handle('!other:test', event('Ready?', '$probe'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(turns.map(text => text.includes('service notice') ? 'check' : text), ['Original', 'check', 'check', 'Ready?']);
  assert.deepEqual(f.state.recoverable('@bot:test'), []);
});

test('task diagnostics use a separate owner route and never replace the public failure', async t => {
  const error = new OwnerDiagnosticError('Public failure', 'owner-only details');
  const deliveries: unknown[] = [];
  const f = fixture(t, 'codex', async () => { throw error; }, true, {
    isAuthorized: () => true,
    ownerDiagnostic: async (e, context) => { deliveries.push({ e, context }); throw new Error('delivery failed'); },
  });
  await f.bridge.handle('!shared:test', event());
  assert.deepEqual(deliveries, [{ e: error, context: { room: '!shared:test', sender: '@owner:test', summary: 'Public failure' } }]);
  assert.equal(f.replies.at(-1), 'Public failure');
  assert.ok(f.replies.every(text => !text.includes('owner-only')));
  await f.bridge.handle('!guest:test', { ...event('hello', '$2'), sender: '@guest:test' });
  assert.equal(deliveries.length, 1);
});

for (const kind of ['codex', 'claude', 'manager'] as const) test(kind + ' DMs work without mentions or commands', async t => {
  const f = fixture(t, kind);
  await f.bridge.handle('!dm:test', event('Hello there'));
  assert.deepEqual(f.calls, [kind + ':Hello there']);
  assert.equal(f.replies.at(-1), 'answer');
});

for (const kind of ['codex', 'claude', 'manager'] as const) test(kind + ' formats task replies and all help responses', async t => {
  const replies: { text: string; markdown: boolean; msgtype: string }[] = [];
  const f = fixture(t, kind, undefined, true, {
    reply: async (_room, _event, text, markdown = false, msgtype = 'm.notice') => { replies.push({ text, markdown, msgtype }); },
  });
  await f.bridge.handle('!dm:test', event('Hello'));
  assert.equal(replies.at(-1)!.markdown, true);
  assert.equal(replies.at(-1)!.msgtype, 'm.text');
  assert.ok(replies.slice(0, -1).every(reply => reply.msgtype === 'm.notice'));
  assert.ok(replies.slice(0, -1).every(reply => !reply.markdown));
  await f.bridge.handle('!dm:test', event('!help', '$help-format'));
  assert.equal(replies.at(-1)!.markdown, true);
  assert.equal(replies.at(-1)!.msgtype, 'm.notice');
  await f.bridge.handle('!dm:test', event('x'.repeat(16_001), '$long-help-format'));
  assert.equal(replies.at(-1)!.markdown, true);
  assert.match(replies.at(-1)!.text, /Help/);
  assert.equal(replies.at(-1)!.msgtype, 'm.notice');
});

for (const kind of ['codex', 'claude', 'manager'] as const) test(kind + ' rejects unknown or malformed bang commands locally', async t => {
  const f = fixture(t, kind);
  const commands = ['!', '!!help', '!aprove 090554f4ea24', '!unknown', '!help extra', '!reset extra', '!cancel extra', '!restart extra', '!approve-extra', '  !unknown\nplease run this'];
  for (const [i, command] of commands.entries()) {
    const incoming = event(command, '$unknown-' + i);
    await f.bridge.handle('!dm:test', incoming);
    await f.bridge.handle('!dm:test', incoming);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.replies.length, commands.length);
  assert.ok(f.replies.every(reply => /Unknown command.*!help/.test(reply)));
  assert.deepEqual(f.state.session(sessionKey('!dm:test', event())), {});
});

test('unknown commands in Matrix replies are rejected after removing the quote', async t => {
  const f = fixture(t);
  await f.bridge.handle('!dm:test', { ...event(), content: {
    msgtype: 'm.text', body: '> <@bot:test> Use !approve\n\n!aprove',
    'm.relates_to': { 'm.in_reply_to': { event_id: '$bot-message' } },
  } });
  assert.deepEqual(f.calls, []);
  assert.match(f.replies[0], /Unknown command/);
});

test('unknown commands never steer or enqueue follow-ups during an active task', async t => {
  const started = gate(), finish = gate();
  let runs = 0, steers = 0;
  const f = fixture(t, 'codex', async () => {
    runs++; started.release(); await finish.promise; return 'done';
  }, true, { steer: async () => { steers++; return false; } });
  const task = f.bridge.handle('!dm:test', event('Build it'));
  await started.promise;
  await f.bridge.handle('!dm:test', event('!aprove', '$typo'));
  await f.bridge.handle('!dm:test', event('!cancel extra', '$malformed'));
  assert.match(f.replies.at(-1)!, /Unknown command/);
  finish.release(); await task;
  assert.equal(runs, 1); assert.equal(steers, 0);
  assert.equal(f.replies.at(-1), 'done');
});

test('manager provisioning diagnostics reach both chat and logging with the same safe detail', async t => {
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.example', MATRIX_OWNER_ID: '@owner:test',
    RIFTJACK_WORKSPACE: process.cwd(), SYNAPSE_ADMIN_TOKEN: 'private-admin-token', SYNAPSE_ADMIN_URL: 'http://127.0.0.1:18008' });
  const fake = (async (url) => {
    if (String(url).endsWith('/whoami')) return Response.json({ user_id: '@admin:test' });
    throw new TypeError('private-admin-token', { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const f = fixture(t, 'manager', async (_mode, _prompt, _key, signal) => {
    await provision(config, 'codex', 'Builder', signal, fake);
    return 'created';
  });
  await f.bridge.handle('!dm:test', event('create a Codex bot called Builder'));
  assert.equal(f.errors.length, 1);
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0], errorMessage(f.errors[0]));
  assert.match(f.replies[0], /check account availability.*ECONNREFUSED.*SSH tunnel/);
  assert.doesNotMatch(f.replies[0], /private-admin-token|terminal/);
});

test('unexpected task failures include safe nested diagnostics in chat', async t => {
  const f = fixture(t, 'codex', async () => { throw new TypeError('secret-token', { cause: { code: 'ECONNRESET' } }); });
  await f.bridge.handle('!dm:test', event());
  assert.match(f.replies.at(-1)!, /Task failed: TypeError, ECONNRESET/);
  assert.doesNotMatch(f.replies.at(-1)!, /secret-token/);
});

test('unauthorized, old, edited, notice and bot messages do not run', async t => {
  const f = fixture(t);
  const events = [
    { ...event(), sender: '@stranger:test' }, { ...event(), sender: '@bot:test' },
    { ...event(), origin_server_ts: 999 }, { ...event(), origin_server_ts: undefined },
    { ...event(), content: { body: 'hello', msgtype: 'm.notice' } },
    { ...event(), content: { body: 'edited', msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.replace' } } },
  ];
  for (const e of events) await f.bridge.handle('!dm:test', e);
  assert.equal(f.calls.length, 0); assert.equal(f.replies.length, 0);
});

test('group or unencrypted rooms cannot run a task', async t => {
  const f = fixture(t, 'codex', undefined, false);
  await f.bridge.handle('!group:test', event());
  assert.equal(f.calls.length, 0);
});

test('duplicate deliveries only run once and survive restart', async t => {
  const f = fixture(t);
  await Promise.all([f.bridge.handle('!dm:test', event()), f.bridge.handle('!dm:test', event())]);
  assert.equal(f.calls.length, 1);
  assert.equal(new State(f.file).claim(JSON.stringify(['@bot:test', '$1'])), false);
});

test('separate DMs and threads have separate conversations; reset persists', async t => {
  const f = fixture(t);
  const a = event();
  const b = { ...event(), content: { body: 'hello', msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } } };
  const key = sessionKey('!dm:test', a);
  assert.notEqual(key, sessionKey('!other:test', a));
  assert.notEqual(key, sessionKey('!dm:test', b));
  await f.bridge.handle('!dm:test', a);
  assert.equal(new State(f.file).session(key).codex, 'thread_1');
  await f.bridge.handle('!dm:test', event('!reset', '$2'));
  assert.deepEqual(new State(f.file).session(key), {});
});

test('busy messages do not overlap tasks; cancel aborts the active task', async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    started();
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    return '';
  });
  const first = f.bridge.handle('!dm:test', event());
  await ready;
  await f.bridge.handle('!dm:test', event('second task', '$2'));
  assert.match(f.replies.at(-1)!, /task is running/);
  await f.bridge.handle('!dm:test', event('!cancel', '$3'));
  await first;
  assert.ok(f.replies.some(r => r.includes('Task cancelled')));
});

test('long Unicode responses preserve text and stay within event size', () => {
  const text = '😀hello'.repeat(5000);
  const parts = messageParts(text);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(p => Buffer.byteLength(JSON.stringify(p)) < 60_000));
});

for (const msgtype of ['m.image', 'm.file', 'm.audio']) test(msgtype + ' reaches the backend with its attachment and cannot act as !reset', async t => {
  const attachment = { path: '/workspace/incoming/file', name: '!reset', mimetype: 'application/octet-stream', size: 4, image: false };
  let downloads = 0, runs = 0;
  const f = fixture(t, 'codex', async (mode, prompt, _key, _signal, _sender, attachments) => {
    assert.equal(mode, 'codex'); assert.equal(prompt, '!reset'); assert.deepEqual(attachments, [attachment]);
    runs++; return 'received';
  }, true, { receive: async () => { downloads++; return attachment; } });
  const incoming = { ...event(), content: { msgtype, body: '!reset' } };
  await f.bridge.handle('!dm:test', incoming);
  await f.bridge.handle('!dm:test', incoming);
  assert.equal(downloads, 1); assert.equal(runs, 1); assert.equal(f.replies.at(-1), 'received');
});

for (const kind of ['codex', 'claude'] as const) test(`${kind} receives automatic transcript with its original audio`, async t => {
  const file = { path: '/audio.ogg', name: 'audio.ogg', size: 10, image: false, mimetype: 'audio/ogg' };
  const transcription = { status: 'complete' as const, text: '!reset is spoken data', automatic: true as const };
  let calls = 0;
  const f = fixture(t, kind, async (_mode, _prompt, _key, _signal, _sender, files) => {
    calls++; assert.deepEqual(files, [{ ...file, transcription }]); return 'received';
  }, true, { receive: async () => file, transcribe: async attachment => ({ ...attachment, transcription }) });
  await f.bridge.handle('!dm:test', { ...event(), content: { msgtype: 'm.audio', body: 'voice.ogg' } });
  assert.equal(calls, 1);
});

test('revocation during transcription prevents delivery to the backend', async t => {
  let allowed = true;
  const f = fixture(t, 'codex', undefined, true, {
    isAuthorized: () => allowed,
    receive: async () => ({ path: '/audio', name: 'audio', size: 1, image: false, mimetype: 'audio/ogg' }),
    transcribe: async file => { allowed = false; return file; },
  });
  await f.bridge.handle('!dm:test', { ...event(), content: { msgtype: 'm.audio', body: 'voice.ogg' } });
  assert.equal(f.calls.length, 0);
});

test('unauthorized media and manager attachments never download or execute commands', async t => {
  let downloads = 0;
  const options = { receive: async () => { downloads++; throw new Error('Unexpected download'); } };
  const incoming = { ...event(), content: { msgtype: 'm.file', body: 'create a Codex bot called Surprise' } };
  const codex = fixture(t, 'codex', undefined, true, options);
  await codex.bridge.handle('!dm:test', { ...incoming, sender: '@stranger:test' });
  const group = fixture(t, 'codex', undefined, false, options);
  await group.bridge.handle('!group:test', incoming);
  const manager = fixture(t, 'manager', undefined, true, options);
  await manager.bridge.handle('!dm:test', incoming);
  assert.equal(downloads, 0); assert.equal(manager.calls.length, 0);
  assert.match(manager.replies.at(-1)!, /set avatar/);
});

test('manager downloads only explicitly accepted avatar images and rejects other attachment commands', async t => {
  let downloads = 0, runs = 0;
  const f = fixture(t, 'manager', async (mode, prompt, _key, _signal, _sender, attachments) => {
    runs++;
    assert.equal(mode, 'manager'); assert.equal(prompt, 'set avatar @target:test');
    assert.equal(attachments?.length, 1);
    return 'avatar updated';
  }, true, {
    resolveManagerAvatar: (prompt, sender) => prompt === 'set avatar @target:test' && sender === '@owner:test' && prompt,
    receive: async () => { downloads++; return { path: '/avatar.png', name: 'avatar.png', image: true, size: 10, mimetype: 'image/png' }; },
  });
  for (const [index, body] of ['create a Codex bot called Surprise', 'rename bot @target:test to Surprise', '!restart', 'set avatar @other:test'].entries()) {
    await f.bridge.handle('!dm:test', { ...event(body, '$reject' + index), content: { msgtype: 'm.image', body } });
  }
  await f.bridge.handle('!dm:test', { ...event('ignored', '$audio'), content: { msgtype: 'm.audio', body: 'set avatar @target:test' } });
  assert.equal(downloads, 0); assert.equal(runs, 0);
  const incoming = { ...event('ignored', '$avatar'), content: { msgtype: 'm.image', body: 'set avatar @target:test' } };
  await f.bridge.handle('!dm:test', incoming);
  await f.bridge.handle('!dm:test', incoming);
  assert.equal(downloads, 1); assert.equal(runs, 1);
  assert.equal(f.replies.at(-1), 'avatar updated');
});

test('manager accepts a separate avatar upload once, pinned to the selected account', async t => {
  let target = '@original:test';
  const f = fixture(t, 'manager', undefined, true, {
    resolveManagerAvatar: prompt => prompt === 'set avatar Example' ? 'set avatar ' + target
      : prompt === 'set avatar @original:test' ? prompt : false,
    receive: async () => ({ path: '/avatar.png', name: 'avatar.png', image: true, size: 1, mimetype: 'image/png' }),
  });
  await f.bridge.handle('!dm:test', event('set avatar Example', '$select'));
  assert.equal(f.calls.length, 0);
  assert.match(f.replies.at(-1)!, /No caption is needed/);
  target = '@replacement:test'; // A rename must not redirect the selected upload.
  const image = { ...event('', '$image'), content: { msgtype: 'm.image', body: 'photo.png' } };
  await f.bridge.handle('!dm:test', image);
  assert.deepEqual(f.calls, ['manager:set avatar @original:test']);
  await f.bridge.handle('!dm:test', image);
  await f.bridge.handle('!dm:test', { ...image, event_id: '$another' });
  assert.equal(f.calls.length, 1);
});

test('pending avatar uploads are scoped to sender, room and thread', async t => {
  let downloads = 0;
  const f = fixture(t, 'manager', undefined, true, {
    isAuthorized: () => true,
    resolveManagerAvatar: prompt => prompt === 'set avatar @target:test' && prompt,
    receive: async () => { downloads++; return { path: '/avatar.png', name: 'avatar.png', image: true, size: 1, mimetype: 'image/png' }; },
  });
  await f.bridge.handle('!dm:test', event('set avatar @target:test', '$select'));
  const image = { ...event('', '$image'), content: { msgtype: 'm.image', body: 'photo.png' } };
  await f.bridge.handle('!other:test', { ...image, event_id: '$room' });
  await f.bridge.handle('!dm:test', { ...image, event_id: '$sender', sender: '@other:test' });
  await f.bridge.handle('!dm:test', { ...image, event_id: '$thread', content: { ...image.content,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } } });
  assert.equal(downloads, 0);
  await f.bridge.handle('!dm:test', image);
  assert.equal(downloads, 1);
});

for (const end of ['cancel', 'text', '!task profiles', '!task unknown', '!pending', 'audio', 'expired', 'revoked', 'permission'] as const) {
  test(`manager does not use a pending avatar after ${end}`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
    let allowed = true, downloads = 0;
    const f = fixture(t, 'manager', undefined, true, {
      resolveManagerAvatar: prompt => allowed && prompt === 'set avatar @target:test' && prompt,
      receive: async () => { downloads++; return { path: '/avatar.png', name: 'avatar.png', image: true, size: 1, mimetype: 'image/png' }; },
    });
    await f.bridge.handle('!dm:test', event('set avatar @target:test', '$select'));
    if (end.startsWith('!')) await f.bridge.handle('!dm:test', event(end, '$interrupt'));
    if (end === 'cancel' || end === 'text') await f.bridge.handle('!dm:test', event(end === 'cancel' ? '!cancel' : 'list bots', '$interrupt'));
    if (end === 'audio') await f.bridge.handle('!dm:test', { ...event('', '$audio'), content: { msgtype: 'm.audio', body: 'voice.ogg' } });
    if (end === 'expired') t.mock.timers.tick(5 * 60_000);
    if (end === 'revoked') f.bridge.revoke('@owner:test');
    if (end === 'permission') allowed = false;
    await f.bridge.handle('!dm:test', { ...event('', '$image'), content: { msgtype: 'm.image', body: 'photo.png' } });
    assert.equal(downloads, 0);
  });
}

test('cancellation during attachment download does not invoke Codex', async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const f = fixture(t, 'codex', undefined, true, { receive: async (_event, _key, signal) => {
    started();
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    throw new Error('Unexpected completion');
  } });
  const pending = f.bridge.handle('!dm:test', { ...event(), content: { msgtype: 'm.audio', body: 'Voice message' } });
  await ready;
  await f.bridge.handle('!dm:test', event('!cancel', '$cancel'));
  await pending;
  assert.equal(f.calls.length, 0); assert.match(f.replies.at(-1)!, /Task cancelled/);
});

test('attachment replies go through the media sender with the original event', async t => {
  const files = [{ root: '/workspace/outbox', path: '/workspace/outbox/picture.png' }];
  const incoming = event();
  let sends = 0;
  const f = fixture(t, 'codex', async () => ({ text: '', attachments: files }), true, {
    sendAttachments: async (room, original, attachments, signal) => {
      assert.equal(room, '!dm:test'); assert.equal(original, incoming); assert.deepEqual(attachments, files);
      assert.equal(signal.aborted, false); sends++;
    },
  });
  await f.bridge.handle('!dm:test', incoming);
  assert.equal(sends, 1); assert.deepEqual(f.replies, []);
});

for (const kind of ['codex', 'claude', 'manager'] as const) test(kind + ' handles owner !restart locally and ignores replay', async t => {
  let restarts = 0;
  const f = fixture(t, kind, undefined, true, { restart: async reply => { await reply('Restarting'); restarts++; } });
  const incoming = event('!restart');
  await f.bridge.handle('!dm:test', incoming);
  await f.bridge.handle('!dm:test', incoming);
  assert.equal(restarts, 1); assert.deepEqual(f.calls, []); assert.deepEqual(f.replies, ['Restarting']);
});

for (const command of ['!restart', '!restart supervisor', '!restart force']) for (const reverse of [false, true])
test(`${command} is claimed across bots before acknowledgement, stopping replies and process replacement (reverse=${reverse})`, async t => {
  const base = fixture(t), ready = gate(), release = gate();
  const replies: string[] = [], exits: number[] = [];
  const restart = new RestartController({ supported: true, supervisorSupported: true, busy: () => false,
    shutdown: code => exits.push(code) });
  const bots = ['@first:test', '@second:test'].map(botId => fixture(t, 'codex', undefined, true, {
    botId, state: base.state, isStopping: () => restart.pending,
    restart: (reply, target, scope) => restart.request(reply, target, scope),
    reply: async (_room, _event, text) => {
      replies.push(text);
      if (replies.length === 1) { ready.release(); await release.promise; }
    },
  }));
  if (reverse) bots.reverse();
  const incoming = event(command, '$shared-restart');
  const first = bots[0].bridge.handle('!shared:test', incoming);
  await ready.promise;
  await bots[1].bridge.handle('!shared:test', incoming);
  assert.equal(replies.length, 1);
  assert.deepEqual(exits, []);
  release.release(); await first;
  assert.equal(exits.length, 1);
  bots[1].bridge.stop();
  await bots[1].bridge.handle('!shared:test', incoming);
  assert.equal(replies.length, 1);
  // Use a third bot so this exercises the global persisted claim, not its own
  // per-bot duplicate filter or the startup timestamp cutoff.
  const replacement = fixture(t, 'codex', undefined, true, {
    botId: '@third:test', state: new State(base.file),
    restart: async () => assert.fail('replayed restart'),
  });
  await replacement.bridge.handle('!shared:test', incoming);
  assert.deepEqual(replacement.replies, []);
  assert.deepEqual(bots.flatMap(bot => bot.errors), []);
});

test('shared restart refusal is delivered once and a new command can retry', async t => {
  const base = fixture(t);
  let busy = true;
  const exits: number[] = [];
  const restart = new RestartController({ supported: true, busy: () => busy, shutdown: code => exits.push(code) });
  const bots = ['@first:test', '@second:test'].map(botId => fixture(t, 'codex', undefined, true, {
    botId, state: base.state, isStopping: () => restart.pending,
    restart: (reply, target, scope) => restart.request(reply, target, scope),
  }));
  await Promise.all(bots.map(bot => bot.bridge.handle('!shared:test', event('!restart', '$busy'))));
  assert.equal(bots.flatMap(bot => bot.replies).length, 1);
  assert.match(bots.flatMap(bot => bot.replies)[0], /busy/);
  assert.deepEqual(exits, []);
  busy = false;
  await Promise.all(bots.map(bot => bot.bridge.handle('!shared:test', event('!restart', '$retry'))));
  assert.deepEqual(exits, [RESTART_EXIT_CODE]);
  assert.equal(bots.flatMap(bot => bot.replies).length, 2);
});

test('another bot does not retry a shared restart after uncertain acknowledgement delivery', async t => {
  const base = fixture(t);
  const exits: number[] = [];
  let sends = 0;
  const restart = new RestartController({ supported: true, busy: () => false, shutdown: code => exits.push(code) });
  const bots = ['@first:test', '@second:test'].map(botId => fixture(t, 'codex', undefined, true, {
    botId, state: base.state,
    restart: (reply, target, scope) => restart.request(reply, target, scope),
    reply: async () => { if (++sends === 1) throw new Error('uncertain send'); },
  }));
  await bots[0].bridge.handle('!shared:test', event('!restart', '$uncertain'));
  await bots[1].bridge.handle('!shared:test', event('!restart', '$uncertain'));
  assert.equal(sends, 1); assert.deepEqual(exits, []);
  await bots[1].bridge.handle('!shared:test', event('!restart', '$explicit-retry'));
  assert.equal(sends, 2); assert.deepEqual(exits, [RESTART_EXIT_CODE]);
});

test('restart forwards the exact requesting bot, room, event, owner and thread', async t => {
  const f = fixture(t, 'codex', undefined, true, { restart: async (reply, target) => {
    assert.deepEqual(target, { botId: '@bot:test', roomId: '!another:test', sender: '@owner:test', eventId: '$restart', threadId: '$root' });
    await reply('Restarting');
  } });
  await f.bridge.handle('!another:test', { ...event('!restart', '$restart'), content: {
    body: '!restart', msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  } });
  assert.deepEqual(f.replies, ['Restarting']);
});

for (const kind of ['codex', 'claude', 'pi', 'manager'] as const) for (const mode of ['supervisor', 'force'] as const)
test(kind + ' routes !restart ' + mode + ' locally, owner-only and once', async t => {
  let restarts = 0;
  const f = fixture(t, kind, undefined, true, { isAuthorized: () => true, restart: async (reply, target, scope) => {
    assert.equal(scope, mode); assert.equal(target.sender, '@owner:test');
    restarts++; await reply('Restarting');
  } });
  await f.bridge.handle('!dm:test', { ...event('!restart ' + mode, '$guest'), sender: '@guest:test' });
  assert.equal(restarts, 0);
  const trigger = event('!restart ' + mode, '$peer');
  trigger.content![AGENT_TRIGGER] = { agent: '@peer:test', event: '$mention' };
  await f.bridge.handle('!dm:test', trigger);
  assert.equal(restarts, 0);
  const incoming = event('!restart ' + mode, '$owner');
  await f.bridge.handle('!dm:test', incoming);
  await f.bridge.handle('!dm:test', incoming);
  assert.equal(restarts, 1); assert.deepEqual(f.calls, []);
});

test('allowed non-owners cannot restart, nor can old, edited, notice, or group events', async t => {
  let restarts = 0;
  const options = { restart: async () => { restarts++; }, isAuthorized: () => true };
  const f = fixture(t, 'codex', undefined, true, options);
  await f.bridge.handle('!dm:test', { ...event('!restart'), sender: '@guest:test' });
  assert.match(f.replies.at(-1)!, /Only the initial owner/);
  await f.bridge.handle('!dm:test', { ...event('!restart', '$old'), origin_server_ts: 500 });
  await f.bridge.handle('!dm:test', { ...event('!restart', '$edit'), content: { msgtype: 'm.text', body: '!restart', 'm.relates_to': { rel_type: 'm.replace' } } });
  await f.bridge.handle('!dm:test', { ...event('!restart', '$notice'), content: { msgtype: 'm.notice', body: '!restart' } });
  const group = fixture(t, 'codex', undefined, false, options);
  await group.bridge.handle('!group:test', event('!restart'));
  assert.equal(restarts, 0); assert.equal(f.calls.length, 0);
});

test('restart text in an attachment caption does not restart the connector', async t => {
  let restarts = 0;
  const f = fixture(t, 'codex', undefined, true, {
    restart: async () => { restarts++; },
    receive: async () => ({ path: '/file', name: '!restart', size: 0, image: false, mimetype: 'text/plain' }),
  });
  await f.bridge.handle('!dm:test', { ...event(), content: { msgtype: 'm.file', body: '!restart' } });
  assert.equal(restarts, 0); assert.deepEqual(f.calls, ['codex:!restart']);
});

test('pending restart or shutdown prevents starting new tasks', async t => {
  for (const shutdown of [false, true]) {
    const f = fixture(t, 'codex', undefined, true, { isStopping: () => !shutdown });
    if (shutdown) f.bridge.stop();
    await f.bridge.handle('!dm:test', event());
    assert.equal(f.calls.length, 0); assert.match(f.replies.at(-1)!, /restarting or stopping/);
  }
});

test('owner restart refuses an active task and succeeds after it finishes without resetting its session', async t => {
  let started!: () => void, finish!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const done = new Promise<void>(resolve => { finish = resolve; });
  const exits: number[] = [];
  const restart = new RestartController({ supported: true, busy: () => f.bridge.busy, shutdown: code => exits.push(code) });
  const f = fixture(t, 'codex', async (_mode, _prompt, key) => {
    started(); await done; f.state.update(key, { codex: 'preserved-thread' }); return 'done';
  }, true, { restart: reply => restart.request(reply) });
  const task = f.bridge.handle('!dm:test', event());
  await ready;
  await f.bridge.handle('!dm:test', event('!restart', '$restart-busy'));
  assert.match(f.replies.at(-1)!, /busy/); assert.deepEqual(exits, []);
  finish(); await task;
  await f.bridge.handle('!dm:test', event('!restart', '$restart-idle'));
  assert.deepEqual(exits, [RESTART_EXIT_CODE]);
  assert.equal(f.state.session(sessionKey('!dm:test', event())).codex, 'preserved-thread');
});

test('force restart interrupts an active turn only after acknowledgement and preserves the original input', async t => {
  const started = gate(), acknowledging = gate(), release = gate();
  let taskSignal!: AbortSignal;
  const exits: number[] = [];
  const restart = new RestartController({ supported: true, busy: () => f.bridge.busy,
    shutdown: (code, interruptTurns) => { assert.equal(interruptTurns, true); exits.push(code); f.bridge.stop(); } });
  const f = fixture(t, 'claude', async (_mode, _prompt, _key, signal) => {
    taskSignal = signal;
    started.release();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted();
    return 'done';
  }, true, { recoverMessages: true, isStopping: () => restart.pending,
    restart: (reply, target, mode) => restart.request(reply, target, mode),
    reply: async (_room, request, text) => {
      if (request.event_id !== '$restart') return;
      assert.match(text, /interrupt/i);
      acknowledging.release(); await release.promise;
    } });
  const input = event('Build it', '$build');
  f.bridge.capture('!dm:test', input);
  const task = f.bridge.handle('!dm:test', input);
  await started.promise;
  const command = f.bridge.handle('!dm:test', event('!restart force', '$restart'));
  await acknowledging.promise;
  assert.equal(taskSignal.aborted, false);
  release.release();
  await Promise.all([command, task]);
  assert.equal(taskSignal.aborted, true);
  assert.deepEqual(exits, [RESTART_EXIT_CODE]);
  const saved = new State(f.file).recoverable('@bot:test');
  assert.deepEqual(saved.map(item => [item.event.event_id, item.attempted]), [['$build', true]]);
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test('same-conversation messages steer in order, once, without cancelling or running another task', async t => {
  const started = gate(), finish = gate();
  const updates: string[] = [];
  let runs = 0;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    runs++; started.release(); await finish.promise; assert.equal(signal.aborted, false); return 'updated answer';
  }, true, { steer: async prompt => { updates.push(prompt); return true; } });
  const task = f.bridge.handle('!dm:test', event('Build it'));
  await started.promise;
  await f.bridge.handle('!dm:test', event('Make it blue', '$2'));
  await f.bridge.handle('!dm:test', event('Make it blue', '$2'));
  await f.bridge.handle('!dm:test', event('Use larger text', '$3'));
  finish.release(); await task;
  assert.deepEqual(updates, ['Make it blue', 'Use larger text']); assert.equal(runs, 1);
  assert.equal(f.replies.filter(r => r.includes('Added your message')).length, 2);
  assert.equal(f.replies.at(-1), 'updated answer');
});

test('steering received before the initial backend starts waits for readiness', async t => {
  const preparing = gate(), prepared = gate(), finish = gate();
  let running = false, steered = false;
  const f = fixture(t, 'codex', async () => { running = true; await finish.promise; return 'done'; }, true, {
    receive: async () => { preparing.release(); await prepared.promise; return { path: '/note.txt', name: 'note.txt', mimetype: 'text/plain', size: 1, image: false }; },
    steer: async () => { assert.equal(running, true); steered = true; return true; },
  });
  const task = f.bridge.handle('!dm:test', { ...event(), content: { msgtype: 'm.file', body: 'hello' } });
  await preparing.promise;
  const update = f.bridge.handle('!dm:test', event('clarification', '$2'));
  prepared.release(); await update;
  assert.equal(steered, true); finish.release(); await task;
});

test('a just-completed turn processes unsteered messages next and preserves their attachments', async t => {
  const started = gate(), finish = gate();
  const prompts: string[] = [], replyIds: string[] = [];
  const image = { path: '/picture.png', name: 'picture.png', image: true, mimetype: 'image/png', size: 3 };
  const f = fixture(t, 'codex', async (_mode, prompt, _key, _signal, _sender, attachments) => {
    prompts.push(prompt);
    if (prompts.length === 1) { started.release(); await finish.promise; }
    else assert.deepEqual(attachments, [image]);
    return 'answer';
  }, true, {
    receive: async () => image,
    steer: async () => { finish.release(); return false; },
    reply: async (_room, original, text) => { if (text === 'answer') replyIds.push(original.event_id!); },
  });
  const task = f.bridge.handle('!dm:test', event('first'));
  await started.promise;
  await f.bridge.handle('!dm:test', { ...event('use this', '$2'), content: { msgtype: 'm.image', body: 'use this' } });
  await task;
  assert.deepEqual(prompts, ['first', 'use this']); assert.deepEqual(replyIds, ['$1', '$2']);
});

test('another room, thread or sender cannot inject steering into the active conversation', async t => {
  const started = gate(), finish = gate();
  let steers = 0;
  const f = fixture(t, 'codex', async () => { started.release(); await finish.promise; return 'done'; }, true, {
    isAuthorized: () => true, steer: async () => { steers++; return true; },
  });
  const task = f.bridge.handle('!dm:test', event()); await started.promise;
  await f.bridge.handle('!other:test', event('other room', '$2'));
  await f.bridge.handle('!dm:test', { ...event('other sender', '$3'), sender: '@guest:test' });
  await f.bridge.handle('!dm:test', { ...event('other thread', '$4'), content: { msgtype: 'm.text', body: 'hello', 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } } });
  await f.bridge.handle('!dm:test', event('!reset', '$5'));
  assert.equal(steers, 0); finish.release(); await task;
});

test('cancelling discards queued follow-ups and does not call a second backend turn', async t => {
  const started = gate(); let runs = 0;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    runs++; started.release();
    await new Promise<void>((_yes, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));
    return '';
  }, true, { steer: async () => false });
  const task = f.bridge.handle('!dm:test', event()); await started.promise;
  await f.bridge.handle('!dm:test', event('follow up', '$2'));
  await f.bridge.handle('!dm:test', event('!cancel', '$3'));
  await task;
  assert.equal(runs, 1); assert.match(f.replies.at(-1)!, /Pending follow-ups were discarded/);
});

test('revocation during a steering attachment download prevents delivery to Codex', async t => {
  const started = gate(), downloading = gate(), downloaded = gate(), finish = gate();
  let allowed = true, steers = 0;
  const f = fixture(t, 'codex', async () => { started.release(); await finish.promise; return 'done'; }, true, {
    isAuthorized: () => allowed,
    receive: async () => { downloading.release(); await downloaded.promise; return { path: '/file', name: 'file', image: false, mimetype: 'text/plain', size: 1 }; },
    steer: async () => { steers++; return true; },
  });
  const task = f.bridge.handle('!dm:test', event()); await started.promise;
  const update = f.bridge.handle('!dm:test', { ...event('file', '$2'), content: { msgtype: 'm.file', body: 'file' } });
  await downloading.promise; allowed = false; f.bridge.revoke('@owner:test'); downloaded.release();
  await update; finish.release(); await task;
  assert.equal(steers, 0);
});

test('failed steering is reported without silently repeating it as another task', async t => {
  const started = gate(), finish = gate(); let runs = 0;
  const f = fixture(t, 'codex', async () => { runs++; started.release(); await finish.promise; return 'original answer'; }, true, {
    steer: async () => { throw new Error('Unknown delivery status'); },
  });
  const task = f.bridge.handle('!dm:test', event()); await started.promise;
  await f.bridge.handle('!dm:test', event('update', '$2'));
  assert.match(f.replies.at(-1)!, /Could not confirm delivery/);
  finish.release(); await task; assert.equal(runs, 1);
});

test('too-long steering and more than ten pending messages are rejected before backend delivery', async t => {
  const started = gate(); let steers = 0;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    started.release();
    await new Promise<void>((_yes, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }));
    return '';
  }, true, { steer: async () => { steers++; return false; } });
  const task = f.bridge.handle('!dm:test', event()); await started.promise;
  await f.bridge.handle('!dm:test', event('a'.repeat(16001), '$long'));
  for (let i = 0; i < 11; i++) await f.bridge.handle('!dm:test', event('update', '$update' + i));
  assert.equal(steers, 10); assert.match(f.replies.at(-1)!, /Too many pending/);
  await f.bridge.handle('!dm:test', event('!cancel', '$cancel')); await task;
});


test('the real room guard blocks processing and confirmation after a third-party invitation', async t => {
  const roomState = [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
    { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
    ...['@bot:test', '@owner:test'].map(state_key => ({ type: 'm.room.member', state_key, content: { membership: 'join' } })),
  ];
  let invited = true, decided = false;
  const ready = gate();
  const client = { getRoomState: async () => [...roomState,
    ...(invited ? [{ type: 'm.room.member', state_key: '@third:test', content: { membership: 'invite' } }] : [])] };
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _attachments, interact) => {
    await interact!({ text: 'Run?', approve: {}, deny: {} }, signal);
    decided = true; return 'done';
  }, true, {
    isPrivateRoom: (room, sender) => isPrivateRoom(client, room, '@bot:test', sender, () => true),
    confirmation: async (_room, _event, _text, controls) => { controls.bind('$confirmation'); ready.release(); },
  });
  await f.bridge.handle('!dm:test', event());
  assert.equal(f.bridge.busy, false); assert.deepEqual(f.replies, []);
  invited = false;
  const task = f.bridge.handle('!dm:test', event('Run', '$safe')); await ready.promise;
  invited = true;
  await f.bridge.handle('!dm:test', event('!approve', '$command'));
  await assert.rejects(f.bridge.handle('!dm:test', reaction('$confirmation')), /membership changed/);
  assert.equal(decided, false);
  f.bridge.stop(); await task;
});


test('task timeout withdraws a pending confirmation and reports timeout instead of cancellation', async t => {
  let approved = false;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _attachments, interact) => {
    await interact!({ text: 'Run?', approve: {}, deny: {} }, signal);
    approved = true; return 'done';
  }, true, { timeoutMs: 20 });
  await f.bridge.handle('!dm:test', event());
  assert.equal(approved, false);
  assert.equal(f.bridge.busy, false);
  assert.match(f.replies.at(-1)!, /^Task timed out\./);
  await f.bridge.handle('!dm:test', event('!approve', '$late'));
  assert.match(f.replies.at(-1)!, /No pending confirmation/);
});

for (const kind of ['codex', 'claude'] as const) test(`!status (${kind}) is local, scoped and available during a task`, async t => {
  const started = gate(), finish = gate();
  const keys: string[] = [];
  let runs = 0, steers = 0;
  const f = fixture(t, kind, async () => { runs++; started.release(); await finish.promise; return 'done'; }, true, {
    status: key => { keys.push(key); return '**Status details**'; },
    steer: async () => { steers++; return true; },
  });
  await f.bridge.handle('!dm:test', event('!status', '$idle'));
  assert.match(f.replies.at(-1)!, /Task:.*Idle/);
  assert.equal(runs, 0);
  const task = f.bridge.handle('!dm:test', event('work', '$work'));
  await started.promise;
  try {
    await f.bridge.handle('!dm:test', event('!status', '$running'));
    assert.match(f.replies.at(-1)!, /Task:.*Running/);
    await f.bridge.handle('!elsewhere:test', event('!status', '$elsewhere'));
    assert.match(f.replies.at(-1)!, /Busy in another conversation/);
    const threaded = { ...event('!status', '$thread-status'), content: { body: '!status', msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } };
    await f.bridge.handle('!dm:test', threaded);
    assert.equal(keys.at(-1), sessionKey('!dm:test', threaded));
    assert.match(f.replies.at(-1)!, /Busy in another conversation/);
    const count = keys.length;
    await f.bridge.handle('!dm:test', { ...event('!status', '$unauthorized'), sender: '@stranger:test' });
    await f.bridge.handle('!dm:test', event('!status extra', '$bad-syntax'));
    await f.bridge.handle('!dm:test', event('!status', '$running')); // replay
    assert.equal(keys.length, count);
    assert.equal(runs, 1);
    assert.equal(steers, 0);
  } finally { finish.release(); await task; }
  await f.bridge.handle('!dm:test', event('!status', '$finished'));
  assert.match(f.replies.at(-1)!, /Task:.*Idle/);
});

for (const kind of ['codex', 'claude'] as const) test(`!tasks (${kind}) is local, scoped and available during a task`, async t => {
  const started = gate(), finish = gate(), scopes: unknown[] = [];
  let runs = 0, steers = 0;
  const f = fixture(t, kind, async () => { runs++; started.release(); await finish.promise; return 'done'; }, true, {
    tasks: (room, event, key) => { scopes.push([room, event.sender, key]); return 'Local task overview'; },
    steer: async () => { steers++; return true; },
  });
  await f.bridge.handle('!dm:test', event('!tasks', '$idle-tasks'));
  assert.equal(runs, 0); assert.equal(f.replies.at(-1), 'Local task overview');
  const task = f.bridge.handle('!dm:test', event('Work', '$work-tasks')); await started.promise;
  try {
    const threaded = { ...event('!tasks', '$thread-tasks'), content: { msgtype: 'm.text', body: '!tasks',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } };
    await f.bridge.handle('!dm:test', threaded);
    assert.deepEqual(scopes.at(-1), ['!dm:test', threaded.sender, sessionKey('!dm:test', threaded)]);
    const count = scopes.length;
    await f.bridge.handle('!dm:test', threaded);
    await f.bridge.handle('!dm:test', event('!tasks extra', '$invalid-tasks'));
    await f.bridge.handle('!dm:test', { ...event('!tasks', '$foreign-tasks'), sender: '@stranger:test' });
    assert.equal(scopes.length, count); assert.equal(runs, 1); assert.equal(steers, 0);
  } finally { finish.release(); await task; }
});

for (const kind of ['codex', 'claude'] as const) test(`!tasks history (${kind}) pages locally without a model turn`, async t => {
  const received: unknown[] = [];
  const f = fixture(t, kind, async () => { throw new Error('Unexpected model turn'); }, true, {
    tasks: (room, event, key, options) => { received.push({ room, key, options }); return 'Page'; },
  });
  for (const [command, history, page] of [['!tasks', false, 1], ['!tasks 2', false, 2], ['!tasks history', true, 1], ['!tasks history 2', true, 2]] as const) {
    await f.bridge.handle('!dm:test', event(command, '$page-' + command));
    assert.deepEqual(received.at(-1), { room: '!dm:test', key: sessionKey('!dm:test', event(command)), options: { history, page } });
  }
  for (const command of ['!tasks history 0', '!tasks 11', '!tasks history -1', '!tasks history 1.5', '!tasks history extra']) {
    await f.bridge.handle('!dm:test', event(command, '$invalid-' + command));
    assert.match(f.replies.at(-1)!, /Use !tasks/);
  }
  assert.equal(received.length, 4);
});

test('!tasks respects room privacy and unsupported bots', async t => {
  let reads = 0;
  const f = fixture(t, 'codex', undefined, false, { tasks: () => { reads++; return 'private'; } });
  await f.bridge.handle('!dm:test', event('!tasks'));
  assert.equal(reads, 0); assert.deepEqual(f.replies, []);
  const manager = fixture(t, 'manager'); await manager.bridge.handle('!dm:test', event('!tasks'));
  assert.match(manager.replies.at(-1)!, /not available/); assert.deepEqual(manager.calls, []);
});

test('!status respects room privacy and unsupported bots', async t => {
  let reads = 0;
  const f = fixture(t, 'codex', undefined, false, { status: () => { reads++; return 'private'; } });
  await f.bridge.handle('!dm:test', event('!status'));
  assert.equal(reads, 0);
  assert.deepEqual(f.replies, []);
  const manager = fixture(t, 'manager');
  await manager.bridge.handle('!dm:test', event('!status'));
  assert.match(manager.replies.at(-1)!, /not available/);
  assert.deepEqual(manager.calls, []);
});

for (const kind of ['codex', 'claude'] as const) for (const sender of ['@owner:test', '@guest:test']) test(`reviewed publication (${kind}, ${sender}) delivers HTML before enabling approval and never calls a model`, async t => {
  const uploadStarted = gate(), uploadFinish = gate(), confirmationStarted = gate();
  let published = false, calls = 0, steers = 0;
  const f = fixture(t, kind, async () => assert.fail('No model request'), true, {
    timeoutMs: 5000,
    isAuthorized: user => ['@owner:test', '@guest:test'].includes(user),
    publish: async (input, signal, interact, authorize) => {
      calls++;
      assert.deepEqual(input, { repository: '.', remote: 'origin', branch: 'main' });
      const answer = await interact({ text: 'Publish review?', attachments: [{ root: '/review', path: '/review/report.html' }], approve: { yes: true }, deny: { yes: false } }, signal);
      await authorize(); published = 'yes' in answer && answer.yes === true; return published ? 'Published.' : 'Declined.';
    },
    sendAttachments: async () => { uploadStarted.release(); await uploadFinish.promise; },
    confirmation: async (_room, _event, _text, controls) => { controls.bind('$publish-confirmation'); confirmationStarted.release(); },
    steer: async () => { steers++; return true; },
  });
  const incoming = (body: string, id: string) => ({ ...event(body, id), sender });
  const task = f.bridge.handle('!dm:test', incoming('!publish {"repository":".","remote":"origin","branch":"main"}', '$publish'));
  await uploadStarted.promise;
  try {
    await f.bridge.handle('!dm:test', incoming('!approve', '$early'));
    assert.match(f.replies.at(-1)!, /still being delivered/); assert.equal(published, false);
    await f.bridge.handle('!dm:test', incoming('change the request', '$steer'));
    assert.equal(steers, 0);
    uploadFinish.release(); await confirmationStarted.promise;
    await f.bridge.handle('!elsewhere:test', incoming('!approve', '$wrong-room'));
    assert.equal(published, false);
    const other = sender === '@owner:test' ? '@guest:test' : '@owner:test';
    await f.bridge.handle('!dm:test', { ...event('!approve', '$wrong-user'), sender: other });
    await f.bridge.handle('!dm:test', { ...reaction('$publish-confirmation', '✅', '$wrong-reaction'), sender: other });
    await f.bridge.handle('!dm:test', { ...incoming('!approve', '$wrong-thread'), content: { msgtype: 'm.text', body: '!approve', 'm.relates_to': { rel_type: 'm.thread', event_id: '$different' } } });
    assert.equal(published, false);
    await f.bridge.handle('!dm:test', incoming('!approve', '$approved'));
    await task;
    assert.equal(published, true); assert.equal(calls, 1);
    await f.bridge.handle('!dm:test', incoming('!approve', '$replay'));
    assert.equal(calls, 1);
  } finally { uploadFinish.release(); f.bridge.stop(); await task; }
});

for (const route of ['command', 'agent'] as const) for (const outcome of ['deny', 'revoke', 'privacy'] as const)
test(`guest publication via ${route} never pushes after ${outcome}`, async t => {
  const confirmation = gate(), decision = gate(), finish = gate();
  let allowed = true, privateRoom = true, pushed = false;
  const f = fixture(t, 'codex', async (_kind, _prompt, _key, signal, _sender, _files, _interact, publish) => {
    assert.ok(publish);
    return publish({ repository: '.', remote: 'origin', branch: 'main' }, signal);
  }, true, {
    timeoutMs: 5000,
    isAuthorized: user => user === '@guest:test' && allowed,
    isPrivateRoom: async () => privateRoom,
    confirmation: async () => { confirmation.release(); },
    publish: async (_input, signal, interact, authorize) => {
      const answer = await interact({ text: 'Publish?', approve: { approved: true }, deny: { approved: false } }, signal);
      decision.release();
      if (!('approved' in answer) || answer.approved !== true) return 'Declined.';
      await finish.promise;
      await authorize();
      pushed = true;
      return 'Published.';
    },
  });
  const incoming = (body: string, id: string) => ({ ...event(body, id), sender: '@guest:test' });
  const task = f.bridge.handle('!dm:test', incoming(route === 'command' ? '!publish {}' : 'Publish the project', '$start'));
  try {
    await confirmation.promise;
    await f.bridge.handle('!dm:test', incoming(outcome === 'deny' ? '!deny' : '!approve', '$answer'));
    await decision.promise;
    if (outcome === 'revoke') { allowed = false; f.bridge.revoke('@guest:test'); }
    if (outcome === 'privacy') privateRoom = false;
    finish.release();
    await task;
    assert.equal(pushed, false);
    if (outcome === 'deny') assert.equal(f.replies.at(-1), 'Declined.');
    else assert.equal(f.errors.length, 1);
  } finally { finish.release(); f.bridge.stop(); await task; }
});

test('reviewed publication rejects unauthorized callers, malformed requests, and failed report delivery', async t => {
  let calls = 0, confirmed = false;
  const f = fixture(t, 'codex', async () => assert.fail('No model'), true, {
    isAuthorized: user => user === '@owner:test',
    publish: async (_input, signal, interact) => {
      calls++; const answer = await interact({ text: 'Publish?', attachments: [{ root: '/review', path: '/review/report.html' }], approve: { yes: true }, deny: { yes: false } }, signal);
      confirmed = 'yes' in answer && answer.yes === true; return 'unexpected';
    },
    sendAttachments: async () => { throw new Error('Upload failed'); },
  });
  await f.bridge.handle('!dm:test', { ...event('!publish {}', '$guest'), sender: '@guest:test' });
  await f.bridge.handle('!dm:test', event('!publish invalid', '$invalid'));
  assert.equal(calls, 0);
  await f.bridge.handle('!dm:test', event('!publish {}', '$upload'));
  assert.equal(confirmed, false); assert.equal(calls, 1);
  await f.bridge.handle('!dm:test', event('!approve', '$late'));
  assert.match(f.replies.at(-1)!, /No pending confirmation/);
  assert.equal(confirmed, false);
});

test('compaction service hook uses the human identity, and delivery failure does not stop the task', async t => {
  const notices: unknown[] = [];
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    await hooks!.compaction!('started');
    await hooks!.compaction!('completed');
    return 'answer';
  }, true, { compaction: async (phase, context) => {
    notices.push({ phase, context });
    if (phase === 'started') throw new Error('Delivery failed');
  } });
  await f.bridge.handle('!dm:test', event());
  assert.deepEqual(notices, ['started', 'completed'].map(phase => ({ phase, context: { room: '!dm:test', sender: '@owner:test' } })));
  assert.equal(f.errors.length, 1);
  assert.equal(f.replies.at(-1), 'answer');
});


for (const delivery of ['progress', 'attachment', 'compaction'] as const) test(`typing clears before ${delivery} delivery and resumes after a delay while the task is active`, async t => {
  const ready = gate(), finish = gate();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let visible = false, serverTyping = false;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    if (delivery === 'compaction') await hooks!.compaction!('completed');
    else if (delivery === 'progress') await hooks!.progress!('Still working');
    else await hooks!.sendAttachments!([{ root: '/outbox', path: '/outbox/file.txt' }], new AbortController().signal);
    ready.release(); await finish.promise;
    return 'done';
  }, true, {
    typing: async (_room, typing) => {
      // Synapse renews the TTL without emitting m.typing if the value is unchanged.
      if (serverTyping !== typing) visible = typing;
      serverTyping = typing;
    },
    reply: async () => { assert.equal(serverTyping, false); visible = false; },
    sendAttachments: async () => { assert.equal(serverTyping, false); visible = false; },
    compaction: async () => { visible = false; },
  });
  const task = f.bridge.handle('!dm:test', event());
  try {
    await ready.promise;
    assert.equal(visible, false);
    t.mock.timers.tick(249); await new Promise(resolve => setImmediate(resolve));
    assert.equal(visible, false);
    t.mock.timers.tick(1); await new Promise(resolve => setImmediate(resolve));
    assert.equal(visible, true);
  } finally { finish.release(); await task; }
  assert.equal(visible, false);
});


test('a compaction notice sent home does not disturb typing in the active shared room', async t => {
  const ready = gate(), finish = gate(), notices: string[] = [], updates: [string, boolean][] = [];
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    await hooks!.compaction!('started');
    ready.release(); await finish.promise;
    return 'done';
  }, true, {
    compactionRoom: '!home:test',
    compaction: async (_phase, { room }) => { notices.push(room); },
    typing: async (room, value) => { updates.push([room, value]); },
  });
  const task = f.bridge.handle('!shared:test', event());
  try {
    await ready.promise;
    assert.deepEqual(notices, ['!home:test']);
    assert.deepEqual(updates, [['!shared:test', true]]);
  } finally { finish.release(); await task; }
  assert.equal(updates.at(-1)![1], false);
});

test('an interrupted compaction notice is delivered after cancellation without restoring typing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const ready = gate(), notices: string[] = [], updates: boolean[] = [];
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _files, _interact, _publish, hooks) => {
    ready.release();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    await hooks!.compaction!('unconfirmed');
    signal.throwIfAborted(); return 'done';
  }, true, {
    compaction: async phase => { notices.push(phase); },
    typing: async (_room, value) => { updates.push(value); },
  });
  const task = f.bridge.handle('!dm:test', event()); await ready.promise;
  f.bridge.stop(); await task;
  t.mock.timers.tick(30_000); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, ['unconfirmed']);
  assert.equal(updates.filter(Boolean).length, 1);
  assert.equal(updates.at(-1), false);
});

for (const kind of ['codex', 'claude', 'manager'] as const) test(`${kind} marks the last delivered part only after its turn completes`, async t => {
  const ready = gate(), finish = gate(), delivery = gate(), delivered = gate();
  const marked: unknown[] = [];
  const f = fixture(t, kind, async (_mode, _prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    await hooks!.progress!('working'); ready.release(); await finish.promise; return 'done';
  }, true, {
    reply: async (_room, _event, text, _markdown, _msgtype, _mentions, sent) => {
      sent?.('$' + text + '-1');
      if (text === 'done') { delivery.release(); await delivered.promise; }
      sent?.('$' + text + '-2');
    },
    turnCompleted: async (...args) => { marked.push(args); },
  });
  await f.bridge.handle('!dm:test', event('!help', '$help'));
  assert.deepEqual(marked, []);
  const task = f.bridge.handle('!dm:test', event()); await ready.promise;
  assert.deepEqual(marked, []);
  finish.release(); await delivery.promise; assert.deepEqual(marked, []);
  delivered.release(); await task;
  assert.deepEqual(marked, [['!dm:test', '$done-2', '@owner:test']]);
});

test('quiet turns track tool deliveries, ignore duplicate receipts and never mark a previous turn', async t => {
  let turns = 0;
  const marked: unknown[] = [];
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _files, _interact, _publish, hooks) => {
    if (++turns === 1) {
      const request = { action: 'send', id: 'one', room: '!other:test', text: 'tool reply' };
      await hooks!.roomMessages!(request, signal);
      await hooks!.progress!('later progress');
      await hooks!.roomMessages!(request, signal); // Cached receipt, no new message.
      await hooks!.compaction!('started'); // A service notice, not agent output.
    }
    return 'NO_REPLY';
  }, true, {
    shared: () => true,
    roomMessages: async (_request, context) => { context.sent('!other:test', '$tool'); return 'sent'; },
    reply: async (_room, _event, _text, _markdown, _msgtype, _mentions, sent) => { sent?.('$progress'); },
    compaction: async () => {},
    turnCompleted: async (...args) => { marked.push(args); },
  });
  await f.bridge.handle('!dm:test', event());
  await f.bridge.handle('!dm:test', event('next', '$2'));
  assert.deepEqual(marked, [['!dm:test', '$progress', '@owner:test']]);
});

test('a quiet turn can mark its last message in another linked room', async t => {
  const marked: unknown[] = [];
  const f = fixture(t, 'claude', async (_mode, _prompt, _key, signal, _sender, _files, _interact, _publish, hooks) => {
    await hooks!.roomMessages!({ action: 'send', id: 'one', room: '!other:test', text: 'reply' }, signal);
    return 'NO_REPLY';
  }, true, {
    shared: () => true,
    roomMessages: async (_request, context) => { context.sent('!other:test', '$tool'); return 'sent'; },
    turnCompleted: async (...args) => { marked.push(args); },
  });
  await f.bridge.handle('!dm:test', event());
  assert.deepEqual(marked, [['!other:test', '$tool', '@owner:test']]);
});

for (const mention of [false, true]) test(`completion follows actual text/attachment order (mention=${mention})`, async t => {
  const marked: string[] = [];
  const f = fixture(t, 'codex', async () => ({ text: 'done', attachments: [{ root: '/outbox', path: '/outbox/result.png' }] }), true, {
    mentions: mention ? () => ({ text: 'done', mentions: ['@peer:test'], error: 'Service notice' }) : undefined,
    reply: async (_room, _event, _text, _markdown, _msgtype, _mentions, sent) => { sent?.('$text'); },
    sendAttachments: async (_room, _event, _files, _signal, sent) => { sent?.('$file'); },
    turnCompleted: async (_room, id) => { marked.push(id); },
  });
  await f.bridge.handle('!dm:test', event());
  assert.deepEqual(marked, [mention ? '$text' : '$file']);
});

for (const end of ['failure', 'cancel', 'stop', 'revocation', 'delivery failure'] as const) test(`no completion marker after ${end}`, async t => {
  const ready = gate(), finish = gate(); let allowed = true;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _files, _interact, _publish, hooks) => {
    await hooks!.progress!('working'); ready.release(); await finish.promise;
    if (end === 'failure') throw new Error('backend failed');
    signal.throwIfAborted(); return 'done';
  }, true, {
    isAuthorized: () => allowed,
    reply: async (_room, _event, text, _markdown, _msgtype, _mentions, sent) => {
      if (text === 'done' && end === 'delivery failure') throw new Error('send failed');
      sent?.('$message');
    },
    turnCompleted: async () => { assert.fail('Must not mark an unfinished turn'); },
  });
  const task = f.bridge.handle('!dm:test', event()); await ready.promise;
  if (end === 'cancel') await f.bridge.handle('!dm:test', event('!cancel', '$cancel'));
  if (end === 'stop') f.bridge.stop();
  if (end === 'revocation') allowed = false;
  finish.release(); await task;
});

test('a failed completion reaction does not replay a completed recoverable turn', async t => {
  let runs = 0;
  const failure = new Error('reaction unavailable');
  const f = fixture(t, 'codex', async () => { runs++; return 'done'; }, true, {
    recoverMessages: true,
    reply: async (_room, _event, _text, _markdown, _msgtype, _mentions, sent) => { sent?.('$done'); },
    turnCompleted: async () => { throw failure; },
  });
  await f.bridge.handle('!dm:test', event());
  assert.deepEqual(f.errors, [failure]);
  assert.deepEqual(f.state.recoverable('@bot:test'), []);
  await f.bridge.handle('!dm:test', event());
  assert.equal(runs, 1);
});

test('queued follow-up turns only mark the final idle response', async t => {
  const started = gate(), finish = gate(), marked: string[] = [];
  let count = 0;
  const f = fixture(t, 'claude', async () => {
    if (++count === 1) { started.release(); await finish.promise; }
    else assert.deepEqual(marked, []);
    return 'reply' + count;
  }, true, {
    steer: async () => false,
    reply: async (_room, _event, text, _markdown, _msgtype, _mentions, sent) => { sent?.('$' + text); },
    turnCompleted: async (_room, id) => { marked.push(id); },
  });
  const task = f.bridge.handle('!dm:test', event()); await started.promise;
  await f.bridge.handle('!dm:test', event('follow-up', '$2'));
  finish.release(); await task;
  assert.deepEqual(marked, ['$reply2']);
});

test('a follow-up arriving during marker delivery clears it before the next turn', async t => {
  const sending = gate(), finish = gate();
  let turns = 0, marker = false, starts = 0;
  const f = fixture(t, 'claude', async () => {
    assert.equal(marker, false);
    return 'reply' + ++turns;
  }, true, {
    steer: async () => false,
    turnStarted: async () => { starts++; marker = false; },
    reply: async (_room, _event, text, _markdown, _msgtype, _mentions, sent) => { sent?.('$' + text); },
    turnCompleted: async () => {
      if (turns === 1) { sending.release(); await finish.promise; }
      marker = true;
    },
  });
  const task = f.bridge.handle('!dm:test', event()); await sending.promise;
  await f.bridge.handle('!dm:test', event('follow-up', '$2'));
  assert.equal(f.bridge.pendingTurns, true);
  finish.release(); await task;
  assert.equal(turns, 2); assert.equal(starts, 2);
  assert.equal(marker, true); assert.equal(f.bridge.pendingTurns, false);
});

for (const failure of [false, true]) test(`task start clears the previous marker before backend work (failure=${failure})`, async t => {
  let starts = 0;
  const f = fixture(t, 'codex', async () => {
    assert.equal(starts, 1); return 'NO_REPLY';
  }, true, {
    shared: () => true,
    turnStarted: async () => { starts++; if (failure) throw new Error('remove failed'); },
  });
  await f.bridge.handle('!dm:test', event('!status', '$command'));
  assert.equal(starts, 0);
  await f.bridge.handle('!dm:test', event());
  assert.equal(starts, 1);
  assert.equal(f.errors.length, failure ? 1 : 0);
});

test('a tool-only attachment turn marks its last delivered attachment', async t => {
  const marked: string[] = [];
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal, _sender, _files, _interact, _publish, hooks) => {
    await hooks!.sendAttachments!([{ path: '/outbox/result.png', root: '/outbox' }], signal);
    return 'NO_REPLY';
  }, true, {
    shared: () => true,
    sendAttachments: async (_room, _event, _files, _signal, sent) => { sent?.('$image'); },
    turnCompleted: async (_room, id) => { marked.push(id); },
  });
  await f.bridge.handle('!dm:test', event());
  assert.deepEqual(marked, ['$image']);
});

test('failed cancellation persistence releases the active turn for the next message', async t => {
  const ready = gate(), finish = gate();
  let runs = 0;
  const f = fixture(t, 'codex', async () => {
    if (++runs === 1) { ready.release(); await finish.promise; }
    return 'done';
  }, true, { recoverMessages: true });
  const task = f.bridge.handle('!dm:test', event());
  await ready.promise;
  await f.bridge.handle('!dm:test', event('!cancel', '$cancel'));
  const failure = Object.assign(new Error('state storage unavailable'), { code: 'ENOSPC' });
  const complete = f.state.completeMessages.bind(f.state);
  f.state.completeMessages = () => { throw failure; };
  const rejected = assert.rejects(task, error => error === failure);
  finish.release(); await rejected;
  f.state.completeMessages = complete;
  assert.equal(f.bridge.busy, false);
  await f.bridge.handle('!dm:test', event('Continue', '$next'));
  assert.equal(runs, 2);
});

test('owner cancellation does not send an additional error diagnostic', async t => {
  const ready = gate(); let diagnostics = 0;
  const f = fixture(t, 'codex', async (_mode, _prompt, _key, signal) => {
    ready.release();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted(); return 'done';
  }, true, { ownerDiagnostic: async () => { diagnostics++; } });
  const task = f.bridge.handle('!dm:test', event()); await ready.promise;
  await f.bridge.handle('!dm:test', event('!cancel', '$cancel')); await task;
  assert.equal(diagnostics, 0);
});


test('delivered owner report replaces the duplicate failure reply', async t => {
  const summaries: string[] = [];
  const f = fixture(t, 'claude', async () => { throw new PublicError('Failed. ' + 'detail '.repeat(200)); }, true, {
    ownerDiagnostic: async (_error, context) => { summaries.push(context.summary); return true; },
  });
  await f.bridge.handle('!dm:test', event());
  assert.equal(summaries.length, 1); assert.match(summaries[0], /^Failed\./); assert.ok(summaries[0].length <= 350);
  assert.equal(f.replies.length, 0);
});

test('task controls require connector-verified decryption and finish before inbox acknowledgment', async t => {
  const verified = new WeakSet<object>(), commands: string[] = [];
  const privacy = gate();
  const f = fixture(t, 'codex', undefined, true, {
    controlDecryption: e => verified.has(e) ? 'timeline' : undefined,
    isPrivateRoom: async () => { await privacy.promise; return true; },
    continuation: {command(prompt) { commands.push(prompt); return 'done'; }, revoke:() => false},
  });
  const control = event('!task pause', '$pause');
  f.state.update(sessionKey('!dm:test', control), {codex:'native'});
  verified.add(control);
  let acknowledged = false;
  const delivery = f.bridge.handleInbox('!dm:test', control).then(() => { acknowledged = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(acknowledged, false);
  privacy.release();
  await delivery;
  await f.bridge.handleInbox('!dm:test', event('!task profiles', '$unverified'));
  assert.deepEqual(commands, ['!task pause']);
});

test('a task journal failure leaves the control available for sync replay', async t => {
  let available = false, calls = 0;
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => 'timeline',
    continuation:{command() { if (!available) throw Error('journal unavailable'); calls++; return 'done'; }, revoke:() => false},
  });
  const control = event('!task close', '$close');
  f.state.update(sessionKey('!dm:test', control), {codex:'native'});
  await assert.rejects(f.bridge.handleInbox('!dm:test', control), /journal unavailable/);
  available = true;
  await f.bridge.handleInbox('!dm:test', control);
  await f.bridge.handleInbox('!dm:test', control);
  assert.equal(calls, 1);
});

test('unverified owner controls leave a task and its bound session active', async t => {
  let revocations = 0;
  const f = fixture(t, 'codex', undefined, true, {controlDecryption:() => undefined,
    continuation:{command:() => 'unused', revoke() { revocations++; return true; }}});
  const key = sessionKey('!dm:test', event());
  f.state.update(key, {codex:'native'});
  for (const command of ['!cancel','!reset']) await f.bridge.handleInbox('!dm:test', event(command, '$' + command.slice(1)));
  assert.equal(revocations, 0);
  assert.equal(f.state.session(key).codex, 'native');
});

test('a failed task acknowledgment does not replay a completed local action', async t => {
  let calls = 0, replies = 0;
  const f = fixture(t, 'codex', undefined, true, {recoverMessages:true, controlDecryption:() => 'timeline',
    continuation:{command() { calls++; return 'done'; }, revoke:() => false},
    reply:async () => { replies++; throw Error('reply unavailable'); }});
  const control = event('!task close', '$close');
  f.state.update(sessionKey('!dm:test', control), {codex:'native'});
  await f.bridge.handleInbox('!dm:test', control);
  await f.bridge.handleInbox('!dm:test', control);
  assert.equal(calls, 1);
  assert.equal(replies, 1);
  assert.equal(f.errors.length, 1);
});

for (const command of ['!cancel', '!reset']) test(`an allowed member's ${command} reply failure does not interrupt the inbox`, async t => {
  const followup = gate(), reported = gate();
  const failedReply = Error('delivery unavailable');
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages: true, isAuthorized: () => true, controlDecryption: () => 'timeline',
    continuation: {command: () => assert.fail('unexpected task command'), revoke: () => false},
    report(error) { assert.equal(error, failedReply); reported.release(); },
    async reply(_room, input) {
      if (input.event_id === '$control') throw failedReply;
      followup.release();
    },
  });
  const control = {...event(command, '$control'), sender: '@member:test'};
  await f.bridge.handleInbox('!dm:test', control);
  await f.bridge.handleInbox('!dm:test', event('!help', '$next'));
  await Promise.all([followup.promise, reported.promise]);
});

test('help advertises task profiles on a bot with a workflow handler', async t => {
  for (const [kind, available] of [['pi', false], ['codex', false], ['claude', true]] as const) {
    const continuation = available ? {command: () => '', revoke: () => false} : undefined;
    const f = fixture(t, kind, undefined, true, {continuation});
    await f.bridge.handle('!dm:test', event('!help'));
    assert.equal(f.replies.join('\n').includes('!task profiles'), available, kind);
  }
});

test('workflow-enabled inbox ignores a non-string text body and reports non-owner room lookup failures', async t => {
  const reported = gate();
  const lookup = Error('room lookup failed');
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages: true, isAuthorized: () => true, controlDecryption: () => 'timeline',
    continuation: {command: () => assert.fail('unexpected task command'), revoke: () => false},
    isPrivateRoom: async () => { throw lookup; },
    report(error) { assert.equal(error, lookup); reported.release(); },
  });
  const invalid = {...event(), content: {msgtype: 'm.text', body: 42 as unknown as string}};
  assert.doesNotThrow(() => f.bridge.capture('!dm:test', invalid));
  await f.bridge.handleInbox('!dm:test', {...event('!cancel', '$member'), sender: '@member:test'});
  await reported.promise;
});

test('a member gets the owner-only task response and help for their own access', async t => {
  const f = fixture(t, 'codex', undefined, true, {
    isAuthorized: () => true, controlDecryption: () => 'timeline',
    continuation: {command: () => assert.fail('unexpected task command'), revoke: () => false},
  });
  const member = (text: string, id: string) => ({...event(text, id), sender: '@member:test'});
  await f.bridge.handle('!dm:test', member('!help', '$help'));
  assert.ok(!f.replies.at(-1)?.includes('!task profiles'));
  await f.bridge.handle('!dm:test', member('!task profiles', '$list'));
  assert.match(f.replies.at(-1)!, /only.*owner/i);
});

test('owner cancellation reports both revoked dispatch and removed messages', async t => {
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages: true, controlDecryption: () => 'timeline',
    continuation: {command: () => '', revoke: () => true},
  });
  const room = '!dm:test', control = event('!cancel', '$cancel');
  f.state.update(sessionKey(room, control), {codex:'native'});
  f.state.rememberMessage('@bot:test', {room, event:event('pending', '$queued'), feedback:false});
  await f.bridge.handleInbox(room, control);
  assert.match(f.replies.at(-1)!, /revoked/i);
  assert.match(f.replies.at(-1)!, /1 unfinished message/);
});

test('a busy owner reset revokes dispatch once and never resets the session on redelivery', async t => {
  const started = gate(), finish = gate();
  let revocations = 0;
  const f = fixture(t, 'codex', async () => { started.release(); await finish.promise; return 'done'; }, true, {
    recoverMessages: true, controlDecryption: () => 'timeline',
    continuation: {command: () => '', revoke: () => { revocations++; return true; }},
  });
  const room = '!dm:test', reset = event('!reset', '$reset');
  const key = sessionKey(room, reset);
  f.state.update(key, {codex:'native'});
  const active = f.bridge.handle(room, event('work', '$active'));
  await started.promise;
  try {
    await f.bridge.handleInbox(room, reset);
    assert.equal(revocations, 1);
    assert.match(f.replies.at(-1)!, /revoked/i);
    assert.match(f.replies.at(-1)!, /wait before resetting/);
  } finally { finish.release(); await active; }
  await f.bridge.handleInbox(room, reset);
  assert.equal(f.state.session(key).codex, 'native');
  assert.equal(revocations, 1);
});

test('previously unreadable owner controls without a task boundary require a fresh command', async t => {
  const commands: string[] = [], room = '!dm:test';
  let recovered = true;
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => recovered ? {} : 'timeline',
    continuation:{command(prompt) { commands.push(prompt); return 'done'; }, revoke:() => assert.fail('unexpected revocation')},
  });
  const control = event('!task start check feature/demo ' + 'a'.repeat(40), '$late');
  const key = sessionKey(room, control);
  f.state.update(key, {codex:'replacement'});
  const delayed = ['!task close', '!cancel', '!reset'].map((prompt, i) => event(prompt, '$old-' + i));
  for (const old of delayed) {
    await f.bridge.handleInbox(room, old);
    assert.match(f.replies.at(-1)!, /send.*again/i);
  }
  await f.bridge.handleInbox(room, control);
  assert.deepEqual(commands, []);
  assert.match(f.replies.at(-1)!, /send.*again/i);
  recovered = false;
  for (const old of delayed) await f.bridge.handleInbox(room, old);
  await f.bridge.handleInbox(room, control);
  assert.deepEqual(commands, []);
  await f.bridge.handleInbox(room, {...control, event_id:'$fresh'});
  assert.equal(commands.length, 1);
  assert.equal(f.state.session(key).codex, 'replacement');
});

for (const prompt of ['!task close', '!task pause', '!cancel', '!reset']) test('owner revocation survives a pending restart: ' + prompt, async t => {
  const room = '!dm:test', control = event(prompt, '$during-restart');
  let writable = false, revoked = 0;
  const f = fixture(t, 'codex', undefined, true, {recoverMessages:true, isStopping:() => true, controlDecryption:() => 'timeline',
    continuation:{command:() => assert.fail('unexpected new command'), revoke(target) {
      assert.equal(target.session, 'native');
      if (!writable) throw Error('journal unavailable');
      ++revoked;
      return true;
    }}});
  f.state.update(sessionKey(room,control), {codex:'native'});
  await assert.rejects(f.bridge.handleInbox(room, control), /journal unavailable/);
  writable = true;
  await f.bridge.handleInbox(room, control);
  await f.bridge.handleInbox(room, control);
  assert.equal(revoked, 1);
  assert.match(f.replies.at(-1)!, /revoked/i);
});

test('owner cancellation waits for room-state recovery and is applied once on replay', async t => {
  const room = '!dm:test', cancel = event('!cancel', '$retry-cancel');
  let available = false, revoked = 0;
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => 'timeline',
    isPrivateRoom:async () => {
      if (!available) throw Object.assign(new Error('Bad Gateway'), {statusCode:502});
      return true;
    },
    continuation:{command:() => '', revoke:() => { revoked++; return true; }},
  });
  f.state.update(sessionKey(room,cancel), {codex:'native'});
  await assert.rejects(f.bridge.handleInbox(room, cancel), /Bad Gateway/);
  assert.equal(revoked, 0);
  available = true;
  await f.bridge.handleInbox(room, cancel);
  await f.bridge.handleInbox(room, cancel);
  assert.equal(revoked, 1);
});

for (const prompt of ['!task close', '!task pause', '!cancel', '!reset']) test('owner revokes in the original conversation after it loses privacy: ' + prompt, async t => {
  const room = '!dm:test', control = event(prompt, '$held');
  let writable = false, revoked = 0;
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => 'timeline', isPrivateRoom:async () => false,
    continuation:{command:() => assert.fail('unexpected new command'), revoke(target) {
      assert.equal(target.room, room);
      assert.equal(target.session, 'native');
      if (!writable) throw Error('journal unavailable');
      revoked++;
      return true;
    }},
  });
  const key = sessionKey(room,control);
  f.state.update(key, {codex:'native'});
  await assert.rejects(f.bridge.handleInbox(room, control), /journal unavailable/);
  writable = true;
  await f.bridge.handleInbox(room, control);
  await f.bridge.handleInbox(room, control);
  assert.equal(revoked, 1);
  assert.deepEqual(f.replies, []);
  assert.equal(f.state.session(key).codex, 'native');
});

test('replaying a completed owner control does not read an inaccessible room', async t => {
  const room = '!dm:test', cancel = event('!cancel', '$completed');
  let accessible = true, checks = 0, revoked = 0;
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => 'timeline',
    isPrivateRoom:async () => {
      checks++;
      if (!accessible) throw Error('room is no longer available');
      return true;
    },
    continuation:{command:() => '', revoke:() => { revoked++; return true; }},
  });
  f.state.update(sessionKey(room,cancel), {codex:'native'});
  await f.bridge.handleInbox(room, cancel);
  accessible = false;
  const before = checks;
  await f.bridge.handleInbox(room, cancel);
  assert.equal(checks, before);
  assert.equal(revoked, 1);
  await assert.rejects(f.bridge.handleInbox(room, {...cancel,event_id:'$fresh'}), /no longer available/);
});

test('owner control dispositions survive shared cache eviction until the sync checkpoint', async t => {
  const room = '!dm:test', close = event('!task close', '$close'), start = event('!task start check feature/test ' + 'a'.repeat(40), '$start');
  const rejected = {...start, event_id:'$no-session'};
  let active = true;
  const actions: string[] = [];
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => 'timeline',
    continuation:{command(prompt) { actions.push(prompt); active = prompt !== '!task close'; return 'done'; }, revoke:() => false},
  });
  await f.bridge.handleInbox(room, rejected);
  f.state.update(sessionKey(room, close), {codex:'native'});
  await f.bridge.handleInbox(room, close);
  await f.bridge.handleInbox(room, start);
  f.state.completeMessages('@other:test', Array.from({length:10_001}, (_, i) => '$event-' + i));
  assert.equal(new State(f.file).seenMessage('@bot:test', '$no-session'), true);
  await f.bridge.handleInbox(room, close);
  await f.bridge.handleInbox(room, rejected);
  assert.deepEqual(actions, [close.content!.body, start.content!.body]);
  assert.equal(active, true);
  // A checkpoint for a different bot cannot retire these receipts.
  f.state.finishControlBatch('@other:test');
  assert.equal(f.state.seenMessage('@bot:test', '$no-session'), true);
  f.state.finishControlBatch('@bot:test');
  assert.equal(new State(f.file).seenMessage('@bot:test', '$no-session'), false);
});

test('a linked task stop uses the original conversation even if a different native session is pinned', async t => {
  const room = '!dm:test', control = event('!cancel'), key = sessionKey(room, control);
  const seen: string[] = [];
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => 'timeline', linkedSession:() => 'pinned',
    continuation:{command:() => assert.fail(), revoke(target) { seen.push(target.key, target.session); return true; }},
  });
  f.state.update(key, {codex:'original'});
  f.state.update('pinned', {codex:'other'});
  await f.bridge.handleInbox(room, control);
  assert.deepEqual(seen, [key, 'original']);
});

test('a recovered stop can revoke in a room that is no longer private without replying there', async t => {
  const room = '!dm:test', control = event('!task close'), throughTask = 'a'.repeat(64);
  const seen: (string | undefined)[] = [];
  const f = fixture(t, 'codex', undefined, false, {
    recoverMessages:true, controlDecryption:() => ({throughTask}),
    linkedSession:() => assert.fail('the earlier room is outside the current link'),
    continuation:{command:() => assert.fail(), revoke(_target, boundary) { seen.push(boundary); return true; }},
  });
  f.state.update(sessionKey(room, control), {codex:'native'});
  await f.bridge.handleInbox(room, control);
  assert.deepEqual(seen, [throughTask]);
  assert.deepEqual(f.replies, []);
});

for (const prompt of ['!task close', '!task pause', '!cancel', '!reset']) test('recovered stop limits revocation to earlier grants: ' + prompt, async t => {
  const room = '!dm:test', control = event(prompt, '$delayed'), key = sessionKey(room, control);
  const throughTask = 'a'.repeat(64);
  let writable = false, writes = 0;
  const f = fixture(t, 'codex', undefined, true, {
    recoverMessages:true, controlDecryption:() => ({throughTask}),
    continuation:{command:() => assert.fail('must not execute the command'), revoke(target, boundary) {
      assert.equal(target.session, 'native');
      assert.equal(boundary, throughTask);
      if (!writable) throw Error('journal unavailable');
      ++writes;
      return true;
    }},
  });
  f.state.update(key, {codex:'native'});
  await assert.rejects(f.bridge.handleInbox(room, control), /journal unavailable/);
  assert.deepEqual(f.replies, []);
  writable = true;
  await f.bridge.handleInbox(room, control);
  await f.bridge.handleInbox(room, control);
  assert.equal(writes, 1);
  assert.equal(f.state.session(key).codex, 'native');
  assert.equal(f.replies.length, 1);
  assert.match(f.replies[0], /revoked/i);
  assert.deepEqual(f.calls, []);
});

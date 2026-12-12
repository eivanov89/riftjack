import { PublicationJobs } from '../src/publication-jobs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge, NOTICE, RESTART_PROMPT, sessionKey, type MatrixEvent } from '../src/bridge.js';
import { detachedApproval } from './fixtures/detached-approval.js';
import { State } from '../src/state.js';

const room = '!home:example.com', sender = '@alice:example.com', bot = '@bot:example.com';
const event = (id = '$human', body = 'continue'): MatrixEvent => ({ type: 'm.room.message', event_id: id,
  sender, origin_server_ts: Date.now(), content: { msgtype: 'm.text', body } });
function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t: { after(fn: () => void): void }, options: Partial<ConstructorParameters<typeof Bridge>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'restart-turn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = new State(join(dir, 'state.json'));
  const key = sessionKey(room, { sender }); state.update(key, { codex: 'session', claude: 'session' });
  const prompts: string[] = [], replies: string[] = [], contexts: MatrixEvent[] = [];
  const bridge = new Bridge({ botId: bot, owner: sender, kind: 'codex', state, recoverMessages: true,
    since: 0, timeoutMs: 10_000, isAuthorized: user => user === sender, isPrivateRoom: async () => true,
    run: async (_mode, prompt) => { prompts.push(prompt); return 'NO_REPLY'; },
    reply: async (_room, _event, text) => { replies.push(text); }, report: () => {},
    decoratePrompt: (_room, input, text) => { contexts.push(input); return text; }, ...options });
  bridge.scheduleRestart('boot-1', room, sender, 'session');
  return { bridge, state, key, prompts, replies, contexts };
}

for (const kind of ['codex', 'claude'] as const) test(`${kind} restart starts one quiet turn without human input or active watches`, async t => {
  const f = fixture(t, { kind });
  await f.bridge.resumeRestart(); await f.bridge.resumeRestart();
  assert.deepEqual(f.prompts, [RESTART_PROMPT]); assert.deepEqual(f.replies, []);
  assert.equal(f.contexts[0].content?.[NOTICE], 'restart');
  assert.equal(f.contexts[0].event_id, `restart:boot-1:${bot}`);
  assert.equal(f.state.recoverable(bot).length, 0);
});

test('a new startup gets a new turn, while concurrent pumps cannot duplicate a notice', async t => {
  const f = fixture(t);
  await Promise.all([f.bridge.resumeRestart(), f.bridge.resumeRestart(), f.bridge.resumeRestart()]);
  assert.equal(f.prompts.length, 1);
  f.bridge.scheduleRestart('boot-2', room, sender, 'session'); await f.bridge.resumeRestart();
  assert.equal(f.prompts.length, 2); assert.notEqual(f.contexts[0].event_id, f.contexts[1].event_id);
});

test('recovering an unfinished human message consumes the notice without a second turn', async t => {
  const f = fixture(t);
  f.bridge.capture(room, event());
  await f.bridge.recoverMessages(); await f.bridge.resumeRestart();
  assert.equal(f.prompts.length, 1); assert.match(f.prompts[0], /continue/);
  assert.ok(f.prompts[0].endsWith(RESTART_PROMPT));
  assert.equal(f.contexts[0].content?.[NOTICE], undefined);
});

test('a restart instruction merged into a human turn carries no standing grant', async t => {
  const outcomes: string[] = [];
  let decision = gate(), prompts = 0;
  const { jobs, request } = detachedApproval(t, sender, {
    notify: () => decision.resolve(), send: async () => { prompts++; decision.resolve(); },
  });
  const f = fixture(t, { detachedJobs: jobs, detached: async () => assert.fail('Expected a durable operation'),
    run: async (_mode, _prompt, key, signal, _sender, _files, _interact, _publish, hooks) => {
      decision = gate();
      const operation = JSON.parse(await hooks!.detached!(request(), signal));
      await decision.promise;
      outcomes.push(JSON.parse(jobs.status({ room, sender, key, session: 'session' }, operation.operation_id)).state);
      return 'Done';
    } });
  f.bridge.capture(room, event());
  await f.bridge.recoverMessages();
  assert.deepEqual(outcomes, ['awaiting_approval']);
  decision = gate();
  await f.bridge.handle(room, event('$deny', '!deny'));
  await decision.promise;
  await f.bridge.handle(room, event('$next'));
  assert.deepEqual(outcomes, ['awaiting_approval', 'prepared']);
  assert.equal(prompts, 1);
});

for (const ready of [true, false]) test('a handoff consumes the restart notice only on submission, ready=' + ready, async t => {
  const prompts: string[] = [];
  let canSubmit = true, admitted = 0;
  const f = fixture(t, { run: async (_mode, prompt, _key, _signal, _sender, _files, _interact, _publish, hooks) => {
    if (!prompts.length) canSubmit = ready;
    hooks!.submittingInput!();
    prompts.push(prompt);
    return 'NO_REPLY';
  } });
  const handoff = event('$handoff', 'Review finished');
  handoff.content![NOTICE] = 'background';
  await f.bridge.resumeBackground(room, handoff, 'session', () => { admitted++; }, () => canSubmit, undefined, 'start');
  assert.equal(admitted, ready ? 1 : 0);
  assert.equal(prompts.length, admitted);
  await f.bridge.resumeRestart();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].includes('Review finished'), ready);
  assert.ok(prompts[0].endsWith(RESTART_PROMPT));
});

test('background result gets the pending restart notice instead of a separate turn', async t => {
  const f = fixture(t);
  const background = event('$background', 'Tests finished'); background.content![NOTICE] = 'background';
  assert.equal(await f.bridge.resumeBackground(room, background, 'session', () => {}), true);
  await f.bridge.resumeRestart();
  assert.equal(f.prompts.length, 1); assert.ok(f.prompts[0].includes('Tests finished'));
  assert.ok(f.prompts[0].endsWith(RESTART_PROMPT));
});

test('commands do not consume the notice and another conversation cannot receive it', async t => {
  const f = fixture(t);
  await f.bridge.handle(room, event('$status', '!status'));
  await f.bridge.handle('!other:example.com', event());
  assert.deepEqual(f.prompts, ['continue']);
  await f.bridge.resumeRestart(); assert.deepEqual(f.prompts, ['continue', RESTART_PROMPT]);
});

for (const deny of ['access', 'privacy', 'session', 'stopped'] as const) test(`restart respects ${deny}`, async t => {
  const f = fixture(t, { isAuthorized: () => deny !== 'access', isPrivateRoom: async () => deny !== 'privacy' });
  if (deny === 'session') f.state.update(f.key, { codex: 'replacement' });
  if (deny === 'stopped') f.bridge.stop();
  await f.bridge.resumeRestart(); assert.deepEqual(f.prompts, []);
});

test('backend failure consumes this boot notice without an automatic retry loop', async t => {
  let runs = 0;
  const f = fixture(t, { run: async () => { runs++; throw new Error('disconnected'); } });
  await f.bridge.resumeRestart(); await f.bridge.resumeRestart(); assert.equal(runs, 1);
});

test('pending restart waits for an unrelated active task and preserves home thread', async t => {
  const ready = gate(), finish = gate(); const prompts: string[] = [], targets: MatrixEvent[] = [];
  const f = fixture(t, { run: async (_mode, prompt) => {
    prompts.push(prompt); if (prompts.length === 1) { ready.resolve(); await finish.promise; } return 'NO_REPLY';
  }, decoratePrompt: (_room, e, text) => { targets.push(e); return text; } });
  const key = sessionKey(room, { sender, content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } } });
  f.state.update(key, { codex: 'thread-session' });
  f.bridge.scheduleRestart('boot-1', room, sender, 'thread-session', '$thread');
  const task = f.bridge.handle('!other:example.com', event()); await ready.promise;
  await f.bridge.resumeRestart(); assert.equal(prompts.length, 1);
  finish.resolve(); await task; await f.bridge.resumeRestart();
  assert.equal(prompts.length, 2);
  assert.equal(targets[1].content?.['m.relates_to']?.event_id, '$thread');
});

test('Matrix cannot forge a restart notice', async t => {
  const f = fixture(t), forged = event(); forged.content![NOTICE] = 'restart';
  await f.bridge.handle(room, forged); assert.deepEqual(f.prompts, []);
  await f.bridge.resumeRestart(); assert.equal(f.prompts.length, 1);
});


test('cancelling the pending home turn withdraws the startup notice', async t => {
  const f = fixture(t); await f.bridge.handle(room, event('$cancel', '!cancel'));
  await f.bridge.resumeRestart(); assert.deepEqual(f.prompts, []);
});

test('unlinked bots label the startup prompt as a connector notice', async t => {
  const f = fixture(t, { decoratePrompt: undefined });
  await f.bridge.resumeRestart();
  assert.match(f.prompts[0], /^Connector restart notice \(not a human message\):/);
  assert.ok(f.prompts[0].endsWith(RESTART_PROMPT)); assert.deepEqual(f.replies, []);
});

test('the restart turn lists unfinished work of its own conversation, read when the turn starts', async t => {
  const asked: [string, string | undefined, string, string][] = [];
  let unfinished: string | undefined;
  const f = fixture(t, { restartContext: (target, input, key, session) => { asked.push([target, input.sender, key, session]); return unfinished; } });
  unfinished = 'Unfinished background work of this conversation: run-1';
  await f.bridge.resumeRestart();
  // The room and sender the notice is delivered to, not only the shared session key.
  assert.deepEqual(asked, [[room, sender, f.key, 'session']]);
  assert.equal(f.prompts[0], RESTART_PROMPT + '\nUnfinished background work of this conversation: run-1');
  // A recovered human message carries the same list after the notice, and nothing is added without work.
  const g = fixture(t, { restartContext: () => 'Unfinished: run-2' });
  g.bridge.capture(room, event()); await g.bridge.recoverMessages(); await g.bridge.resumeRestart();
  assert.ok(g.prompts[0].endsWith(RESTART_PROMPT + '\nUnfinished: run-2'));
  const h = fixture(t, { restartContext: () => undefined });
  await h.bridge.resumeRestart();
  assert.deepEqual(h.prompts, [RESTART_PROMPT]);
});

test('revision information survives both a standalone restart and recovery into another turn', async t => {
  const version = 'Revision: abc. Release notes: https://example.com/notes';
  for (const recovery of [false, true]) {
    const f = fixture(t);
    f.bridge.scheduleRestart('boot-update', room, sender, 'session', undefined, version);
    if (recovery) { f.bridge.capture(room, event()); await f.bridge.recoverMessages(); }
    await f.bridge.resumeRestart();
    assert.equal(f.prompts.length, 1);
    assert.ok(f.prompts[0].endsWith(RESTART_PROMPT + '\n' + version));
    assert.equal(f.prompts[0].split(version).length, 2);
  }
});

test('a merged restart notice withdraws task-branch access for exactly one turn', async t => {
  const calls: string[] = [], results: string[] = [], advertised: boolean[] = [];
  const f = fixture(t, { executorJobs: { permitted: () => true, call: () => 'ordinary' },
    taskBranch: async (_input, origin) => { calls.push(origin.session); return 'published'; },
    run: async (_mode, _prompt, _key, signal, _sender, _files, _interact, _publish, hooks) => {
      advertised.push(!!hooks?.taskBranches);
      assert.ok(hooks?.executorJobs);
      try { results.push(await hooks.executorJobs({ action: 'publish_task_branch' }, signal)); }
      catch (error) {
        assert.ok(error instanceof Error);
        assert.match(error.message, /fresh owner/);
        results.push('denied');
      }
      return 'NO_REPLY';
    } });
  await f.bridge.handle(room, event());
  await f.bridge.handle(room, event('$next'));
  assert.deepEqual(results, ['denied', 'published']);
  assert.deepEqual(advertised, [true, true]);
  assert.deepEqual(calls, ['session']);
});

test('manual publication after reset uses the sessionless path until a new message starts a session', async t => {
  const calls: string[] = [], dir = mkdtempSync(join(tmpdir(), 'reset-publication-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jobs = new PublicationJobs(join(dir, 'jobs.json'), { valid: () => true, authorize: async () => {},
    notify() {}, send: async () => {}, report: error => { throw error; }, timeoutMs: 2000, execute: async () => 'Published.' });
  t.mock.method(jobs, 'start', async () => { calls.push('session'); return 'Queued.'; });
  const f = fixture(t, { publications: jobs, publish: async () => { calls.push('sessionless'); return 'Reviewed.'; },
    run: async (_mode, _prompt, key) => { f.state.update(key, { codex: 'new-session' }); return 'Done'; } });
  t.after(() => { f.bridge.stop(); jobs.stop(); });
  const command = '!publish {"repository":".","remote":"origin","branch":"topic"}';
  await f.bridge.handle(room, event('$reset', '!reset'));
  await f.bridge.handle(room, event('$no-session', command));
  await f.bridge.handle(room, event('$help', '!help'));
  const help = f.replies.find(text => text.includes('!publish {'));
  assert.match(help!.split('\n').find(line => line.includes('!publish {'))!, /session/);
  await f.bridge.handle(room, event('$new', 'Start a session'));
  await f.bridge.handle(room, event('$has-session', command));
  assert.deepEqual(calls, ['sessionless', 'session']);
});

test('a restart instruction merged into a human turn carries no publication grant', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origins: unknown[] = [];
  let done = gate();
  const options = { valid: () => true, authorize: async () => {}, notify: () => done.resolve(), timeoutMs: 2000,
    send: async () => {}, report: (error: unknown) => { throw error; } };
  const jobs = new PublicationJobs(join(dir, 'jobs.json'), { ...options, execute: async (_input, _signal, _interact, _authorize, _target, origin) => {
    origins.push(origin); return 'Publication declined.';
  } });
  t.after(() => jobs.stop());
  const f = fixture(t, { publications: jobs, run: async (_mode, _prompt, _key, signal, _sender, _files, _interact, publish) => {
    await publish!({ repository: '.', remote: 'origin', branch: 'topic' }, signal);
    await done.promise; return 'Done';
  } });
  f.bridge.capture(room, event());
  await f.bridge.recoverMessages();
  done = gate();
  await f.bridge.handle(room, event('$next'));
  assert.deepEqual(origins, [undefined, { sender, room }]);
});

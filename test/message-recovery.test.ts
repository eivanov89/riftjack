import { createHash } from 'node:crypto';
import { retryUnsentInput } from '../src/input-delivery.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detachedApproval } from './fixtures/detached-approval.js';
import { Bridge, SERVICE, sessionKey, type MatrixEvent } from '../src/bridge.js';
import { State } from '../src/state.js';
import { MessageMatrixClient, fillTimeline } from '../src/message-matrix-client.js';

const bot = '@bot:example.com', owner = '@alice:example.com', room = '!dm:example.com';
const event = (id: string, body = id): MatrixEvent => ({ type: 'm.room.message', event_id: id, sender: owner,
  origin_server_ts: 2000, content: { msgtype: 'm.text', body } });
function retry(id: string, commandId = '$retry') {
  const code = createHash('sha256').update(JSON.stringify([bot, id])).digest('hex').slice(0, 12);
  return event(commandId, '!recover ' + code);
}
function cleanupCommand(text: string): string {
  const command = text.split('\n').at(-1)!;
  assert.match(command, /^!recover cleanup [1-9][0-9]* [0-9a-f]{12}$/);
  return command;
}
function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'message-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const create = (options: Partial<ConstructorParameters<typeof Bridge>[0]> = {}) => {
    const state = new State(file), prompts: string[] = [], replies: string[] = [];
    const bridge = new Bridge({ botId: bot, owner, kind: 'codex', state, recoverMessages: true,
      since: state.messageSince(bot, 1000), timeoutMs: 10_000, isAuthorized: sender => sender === owner,
      isPrivateRoom: async () => true, report: () => {},
      run: async (_mode, prompt) => { prompts.push(prompt); return 'done'; },
      reply: async (_room, _event, text) => { replies.push(text); }, ...options });
    return { bridge, state, prompts, replies };
  };
  return { create, file };
}

for (const replay of ['explicit', 'quota', 'startup', 'saved queue', 'saved quota', 'live quota']) test(
  replay + ' owner input uses the expected launch policy', async t => {
  const { create } = fixture(t), original = event('$launch', 'Check the runtime');
  const input = { room, event: original, feedback: false }, key = sessionKey(room, original);
  if (replay === 'startup') create().bridge.capture(room, original);
  if (replay === 'saved queue') assert.ok(create().state.enqueue(bot, input));
  if (replay === 'saved quota') create().state.queueForQuota(bot, { key }, [input]);

  let disposition: string | undefined;
  const { jobs, launchState } = detachedApproval(t, owner);
  const f = create({ liveInput: () => true, detachedJobs: jobs, detached: async () => assert.fail('Expected durable preparation'),
    run: async (_mode, _prompt, key, signal, _sender, _files, _interact, _publish, hooks) => {
      f.state.update(key, { codex: 'session' });
      disposition = await launchState(room, key, signal, hooks);
      return 'Done';
    } });
  if (replay === 'startup') await f.bridge.recoverMessages();
  else if (replay === 'explicit') {
    f.bridge.capture(room, original); f.state.setAttempted(bot, [original.event_id!], true);
    await f.bridge.handle(room, retry(original.event_id!));
  } else {
    if (replay === 'quota') {
      f.state.holdForQuota(bot, { key }, [original.event_id!], input);
      f.state.clearQuota(bot);
    }
    if (replay === 'live quota') f.state.queueForQuota(bot, { key }, [input]);
    await f.bridge.drainQueued();
  }
  assert.equal(disposition, replay === 'live quota' ? 'prepared' : 'awaiting_approval');
});

test('queued owner messages share a launch grant while a following service message stays separate', async t => {
  const outcomes: string[] = [], prompts: string[] = [];
  const { jobs, launchState } = detachedApproval(t, owner);
  const f = fixture(t).create({ liveInput: () => true, detachedJobs: jobs, detached: async () => assert.fail('Expected durable preparation'),
    run: async (_mode, prompt, key, signal, _sender, _files, _interact, _publish, hooks) => {
      prompts.push(prompt);
      f.state.update(key, { codex: 'session' });
      outcomes.push(await launchState(room, key, signal, hooks));
      return 'Done';
    } });
  const service = event('$service', 'Status update');
  service.content![SERVICE] = true;
  for (const input of [event('$one', 'First request'), event('$two', 'Second request'), service]) {
    assert.ok(f.state.enqueue(bot, { room, event: input, feedback: false }));
  }
  await f.bridge.drainQueued();
  assert.deepEqual(outcomes, ['prepared', 'awaiting_approval']);
  assert.match(prompts[0], /First request.*Second request/s);
  assert.ok(!prompts[0].includes('Status update'));
  assert.match(prompts[1], /Status update/);
});

test('failed turn survives a fresh State and Bridge, waits for explicit retry in the original thread', async t => {
  const { create } = fixture(t);
  const first = create({ run: async () => { throw new Error('backend disconnected'); } });
  const original = event('$1', 'Continue the change');
  original.content!['m.relates_to'] = { rel_type: 'm.thread', event_id: '$thread' };
  await first.bridge.handle(room, original);
  assert.equal(first.state.recoverable(bot).length, 1);
  assert.equal(first.state.recoverable(bot)[0].attempted, true);
  await first.bridge.drainQueued();
  const second = create();
  await second.bridge.recoverMessages();
  assert.deepEqual(second.prompts, [] as string[]);
  assert.match(second.replies[0], /!recover [a-f0-9]{12}.*Continue the change/);
  cleanupCommand(second.replies[0]);
  await second.bridge.handle(room, original); // A Matrix redelivery must leave the choice intact.
  await second.bridge.handle(room, retry('$1', '$wrongThread'));
  assert.equal(second.prompts.length, 0);
  const choice = retry('$1');
  choice.content!['m.relates_to'] = original.content!['m.relates_to'];
  await Promise.all([second.bridge.handle(room, choice), second.bridge.handle(room, choice)]);
  assert.match(second.prompts[0], /previous turn.*did not finish/);
  assert.match(second.prompts[0], /Continue the change/);
  assert.equal(second.state.recoverable(bot).length, 0);
  await second.bridge.handle(room, original);
  const third = create(); await third.bridge.recoverMessages();
  assert.equal(second.prompts.length, 1); assert.equal(third.prompts.length, 0);
});

test('captured but not admitted messages recover in order without partial-work warning', async t => {
  const { create } = fixture(t), first = create();
  first.bridge.capture(room, event('$1')); first.bridge.capture(room, event('$2'));
  first.bridge.capture(room, event('$1'));
  const second = create(); await second.bridge.recoverMessages();
  assert.deepEqual(second.prompts, ['$1', '$2']);
});

test('shutdown recovers active input and accepted steering; explicit cancellation does not', async t => {
  for (const cancel of [false, true]) {
    const { create } = fixture(t), ready = gate();
    const first = create({ steer: async () => true, run: async (_mode, _prompt, _key, signal) => {
      ready.resolve(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted(); return '';
    } });
    const run = first.bridge.handle(room, event('$1')); await ready.promise;
    await first.bridge.handle(room, event('$2'));
    if (cancel) await first.bridge.handle(room, event('$cancel', '!cancel')); else first.bridge.stop();
    await run;
    const second = create(); await second.bridge.recoverMessages();
    assert.equal(second.prompts.length, 0);
    assert.equal(second.state.recoverable(bot).length, cancel ? 0 : 2);
  }
});

test('queued other-room input survives dequeue followed by backend failure', async t => {
  const { create } = fixture(t), ready = gate(), finish = gate(); let runs = 0;
  const first = create({ run: async () => { if (++runs === 1) { ready.resolve(); await finish.promise; return 'done'; } throw new Error('failed'); } });
  const task = first.bridge.handle(room, event('$1')); await ready.promise;
  await first.bridge.handle('!other:example.com', event('$2')); finish.resolve(); await task;
  while (first.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  const second = create(); await second.bridge.recoverMessages();
  assert.equal(second.prompts.length, 0); assert.match(second.replies[0], /\$2/);
});

test('success, NO_REPLY, and cancellation of failed input are terminal', async t => {
  const { create } = fixture(t);
  const first = create({ shared: () => true, run: async () => 'NO_REPLY' });
  await first.bridge.handle(room, event('$quiet'));
  const failed = create({ run: async () => { throw new Error('failed'); } });
  await failed.bridge.handle(room, event('$failure'));
  await failed.bridge.handle(room, event('$cancel', '!cancel'));
  const second = create(); await second.bridge.recoverMessages(); assert.deepEqual(second.prompts, []);
});

test('recovery rechecks authorization, room privacy and routing; commands are never journaled', async t => {
  for (const denial of ['access', 'privacy', 'route']) {
    const { create } = fixture(t), first = create(); first.bridge.capture(room, event('$1'));
    first.bridge.capture(room, event('$command', '!restart'));
    first.bridge.capture(room, event('$quoted', '> quoted\n\n!approve 123'));
    assert.equal(first.state.recoverable(bot).length, 1);
    const second = create({ isAuthorized: () => denial !== 'access', isPrivateRoom: async () => denial !== 'privacy' });
    await second.bridge.recoverMessages(async () => denial !== 'route');
    assert.equal(second.prompts.length, 0); assert.equal(second.state.recoverable(bot).length, 0);
  }
});

test('failed final delivery retains input; failed steering remains recoverable even if original succeeds', async t => {
  const { create } = fixture(t);
  const first = create({ reply: async () => { throw new Error('network'); } });
  await assert.rejects(first.bridge.handle(room, event('$delivery')));
  assert.equal(first.state.recoverable(bot).length, 1);
  const ready = gate(), finish = gate();
  const running = create({ steer: async () => { throw new Error('uncertain'); },
    run: async () => { ready.resolve(); await finish.promise; return 'done'; } });
  const task = running.bridge.handle(room, event('$original')); await ready.promise;
  await running.bridge.handle(room, event('$update')); finish.resolve(); await task;
  const second = create(); await second.bridge.recoverMessages();
  assert.equal(second.prompts.length, 0);
  assert.match(second.replies[0], /\$delivery/);
  assert.match(second.replies[0], /\$update/);
  await second.bridge.handle(room, retry('$update'));
  assert.equal(second.prompts.length, 1);
  assert.match(second.prompts[0], /\$update/);
  assert.equal(second.state.recoverable(bot)[0].event.event_id, '$delivery');
});

test('saved startup boundary accepts offline input but ignores pre-install history', async t => {
  const { create, file } = fixture(t); create();
  const state = new State(file); assert.equal(state.messageSince(bot, 5000), 1000);
  const next = create();
  await next.bridge.handle(room, { ...event('$old'), origin_server_ts: 500 });
  await next.bridge.handle(room, event('$offline'));
  assert.deepEqual(next.prompts, ['$offline']);
});

test('limited timeline is backfilled in order to saved room head, without duplicates', async () => {
  const pages: string[] = [];
  const result = await fillTimeline({ events: [event('$5')], prev_batch: 'a' }, '$1', 0, async from => {
    pages.push(from); return from === 'a' ? { chunk: [event('$4'), event('$3')], end: 'b' }
      : { chunk: [event('$3'), event('$2'), event('$1'), event('$old')], end: 'c' };
  });
  assert.deepEqual(result.map(e => e.event_id), ['$2', '$3', '$4', '$5']);
  assert.deepEqual(pages, ['a', 'b']);
});

test('history pagination failure stops before checkpoint; recovery events use SDK processing', async () => {
  class Client extends MessageMatrixClient { process(raw: any) { return this.processSync(raw, async (type, ...args) => {
    if (type === 'room.message') await this.inbox?.(args[0], args[1]);
  }); } }
  const client = new Client('https://matrix.example.com', 'test');
  const heads: Record<string, string> = { [room]: '$1' }, delivered: string[] = [];
  client.history = { since: 0, heads: () => ({ ...heads }), save: value => Object.assign(heads, value) };
  client.inbox = async (_room, e) => { delivered.push(e.event_id); };
  client.doRequest = async () => { throw new Error('offline'); };
  const raw = () => ({ rooms: { join: { [room]: { timeline: { limited: true, prev_batch: 'a', events: [event('$3')] } } } } });
  await assert.rejects(client.process(raw()), /offline/); assert.equal(heads[room], '$1');
  client.doRequest = (async () => ({ chunk: [event('$2'), event('$1')] })) as typeof client.doRequest;
  await client.process(raw());
  assert.deepEqual(delivered, ['$2', '$3']); assert.equal(heads[room], '$3');
});

test('a Matrix redelivery during recovery cannot steer the same input twice', async t => {
  const { create } = fixture(t), first = create(); first.bridge.capture(room, event('$1'));
  const ready = gate(), finish = gate(); let steers = 0, runs = 0;
  const second = create({ steer: async () => { steers++; return true; }, run: async () => {
    runs++; ready.resolve(); await finish.promise; return 'done';
  } });
  const recovering = second.bridge.recoverMessages(); await ready.promise;
  await second.bridge.handle(room, event('$1'));
  finish.resolve(); await recovering;
  assert.equal(runs, 1); assert.equal(steers, 0);
  assert.equal(second.state.recoverable(bot).length, 0);
});

test('new input waits behind restart recovery without overlapping model calls', async t => {
  const { create } = fixture(t), first = create(); first.bridge.capture(room, event('$1'));
  const ready = gate(), finish = gate(); const order: string[] = [];
  const second = create({ run: async (_mode, prompt) => {
    order.push(prompt); if (order.length === 1) { ready.resolve(); await finish.promise; } return 'done';
  } });
  const recovering = second.bridge.recoverMessages(); await ready.promise;
  await second.bridge.handle('!other:example.com', event('$2'));
  assert.deepEqual(order, ['$1']); finish.resolve(); await recovering;
  while (second.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['$1', '$2']);
});

test('real SDK sync saves message before checkpoint, and disk failure keeps the previous token', async t => {
  const { SimpleFsStorageProvider } = await import('@vector-im/matrix-bot-sdk');
  for (const fail of [false, true]) {
    const { create, file } = fixture(t), f = create();
    const storage = new SimpleFsStorageProvider(file + '.matrix'); storage.setSyncToken('previous');
    class Client extends MessageMatrixClient {
      run() { return this.startSyncInternal(); }
      protected override async doSync() { return { next_batch: 'next', rooms: { join: {
        [room]: { timeline: { events: [event('$sync')] } },
      } } }; }
    }
    const client = new Client('https://matrix.example.com', 'test', storage);
    const failure = new Error('disk unavailable'), fatal: unknown[] = [];
    client.on('worker.inbox_failure', error => { fatal.push(error); });
    client.inbox = async (target, input) => {
      assert.equal(storage.getSyncToken(), 'previous');
      if (fail) throw failure;
      f.bridge.capture(target, input); client.stop();
    };
    await client.run(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fatal, fail ? [failure] : []); assert.equal(storage.getSyncToken(), fail ? 'previous' : 'next');
    const restarted = create(); await restarted.bridge.recoverMessages();
    assert.deepEqual(restarted.prompts, fail ? [] : ['$sync']);
  }
});

test('abrupt process exit during model work leaves a recoverable original message', async t => {
  const { spawnSync } = await import('node:child_process');
  const { create, file } = fixture(t);
  const source = `
    import { State } from ${JSON.stringify(new URL('../src/state.ts', import.meta.url).href)};
    import { Bridge } from ${JSON.stringify(new URL('../src/bridge.ts', import.meta.url).href)};
    const state = new State(${JSON.stringify(file)});
    const bridge = new Bridge({ botId: ${JSON.stringify(bot)}, kind: 'codex', state, recoverMessages: true,
      since: state.messageSince(${JSON.stringify(bot)}, 1000), timeoutMs: 10000,
      isAuthorized: () => true, isPrivateRoom: async () => true, report: () => {}, reply: async () => {},
      run: async () => { process.exit(23); } });
    await bridge.handle(${JSON.stringify(room)}, ${JSON.stringify(event('$crash'))});`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { encoding: 'utf8' });
  assert.equal(child.status, 23, child.stderr);
  const restarted = create(); await restarted.bridge.recoverMessages();
  assert.equal(restarted.prompts.length, 0);
  await restarted.bridge.handle(room, retry('$crash'));
  assert.equal(restarted.prompts.length, 1); assert.match(restarted.prompts[0], /\$crash/);
  assert.match(restarted.prompts[0], /Inspect the existing results/);
});

test('temporary startup failure gets one immediate retry only before submission', async () => {
  for (const scenario of ['success', 'twice', 'submitted', 'cancel', 'revoked', 'permanent']) {
    const controller = new AbortController();
    let attempts = 0, rechecks = 0;
    const run = retryUnsentInput(async (...args) => {
      attempts++;
      if (scenario === 'submitted') args[8]?.submittingInput?.();
      if (scenario === 'cancel') controller.abort();
      if (attempts === 1 || scenario === 'twice') {
        throw Object.assign(new Error('temporary startup failure'), { code: scenario === 'permanent' ? 'EACCES' : 'EAGAIN' });
      }
      return 'delivered';
    });
    const result = run('claude', 'input', 'key', controller.signal, owner, [], undefined, undefined,
      { beforeInputRetry: async () => { rechecks++; if (scenario === 'revoked') throw Error('revoked'); } });
    if (scenario === 'success') assert.equal(await result, 'delivered');
    else await assert.rejects(result);
    assert.equal(attempts, ['success', 'twice'].includes(scenario) ? 2 : 1);
    assert.equal(rechecks, ['success', 'twice', 'revoked'].includes(scenario) ? 1 : 0);
  }
});

test('mixed restart lists held work, consumes offline input and leaves the choice with the sender', async t => {
  const { create } = fixture(t), first = create({ run: async () => { throw Error('lost acknowledgement'); } });
  await first.bridge.handle(room, event('$held'));
  first.bridge.capture(room, event('$offline'));
  const second = create({ isAuthorized: () => true });
  await second.bridge.recoverMessages();
  assert.deepEqual(second.prompts, ['$offline']);
  assert.match(second.replies[0], /!recover [0-9a-f]{12}.*\$held/);
  await second.bridge.handle(room, { ...retry('$held', '$foreign'), sender: '@another:example.com' });
  assert.deepEqual(second.prompts, ['$offline']);
  await second.bridge.handle(room, retry('$held'));
  assert.equal(second.prompts.length, 2); assert.match(second.prompts[1], /\$held/);
  assert.equal(second.state.recoverable(bot).length, 0);
});

test('recovery is available immediately after failure without a restart; cancellation also works', async t => {
  let calls = 0;
  const f = fixture(t).create({ run: async () => { calls++; throw Error('lost reply'); } });
  await f.bridge.handle(room, event('$held'));
  await f.bridge.handle(room, event('$list', '!recover'));
  assert.match(f.replies.at(-1)!, /!recover [0-9a-f]{12}.*\$held/);
  await f.bridge.handle(room, retry('$held'));
  assert.equal(calls, 2);
  await f.bridge.handle(room, event('$stop', '!cancel'));
  await f.bridge.handle(room, retry('$held', '$stale'));
  assert.equal(calls, 2); assert.equal(f.state.recoverable(bot).length, 0);
});

test('a delayed recovery response does not block cancellation', async t => {
  for (const action of ['list', 'confirmed cleanup']) {
    await t.test(action, async t => {
      const ready = gate(), responding = gate(), releaseReply = gate();
      let active: AbortSignal | undefined, list = '';
      const f = fixture(t).create({
        run: async (_mode, _prompt, _key, signal) => {
          active = signal;
          ready.resolve();
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          return 'done';
        },
        reply: async (_room, input, text) => {
          if (input.event_id === '$list') list = text;
          if (input.event_id === '$blockedReply') {
            responding.resolve();
            await releaseReply.promise;
          }
        },
      });
      f.bridge.capture(room, event('$held'));
      f.state.setAttempted(bot, ['$held'], true);
      await f.bridge.handle(room, event('$list', '!recover'));
      const command = action === 'list' ? '!recover' : cleanupCommand(list);
      const running = f.bridge.handle(room, event('$active'));
      await ready.promise;
      const recovering = f.bridge.handle(room, event('$blockedReply', command));
      await responding.promise;
      const cancelling = f.bridge.handle(room, event('$cancel', '!cancel'));
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(active?.aborted, true);
      } finally {
        releaseReply.resolve();
        await Promise.all([recovering, cancelling, running]);
      }
    });
  }
});

test('cleanup dismisses only listed messages and preserves active and offline inputs across restart', async t => {
  const { create } = fixture(t);
  const first = create({ isAuthorized: () => true, run: async () => { throw Error('interrupted'); } });
  const thread = event('$threadInput');
  thread.content!['m.relates_to'] = { rel_type: 'm.thread', event_id: '$thread' };
  await first.bridge.handle(room, thread);
  await first.bridge.handle(room, { ...event('$otherSender'), sender: '@bob:example.com' });
  await first.bridge.handle('!other:example.com', event('$otherRoom'));
  await first.bridge.handle(room, event('$held1'));
  await first.bridge.handle(room, event('$held2'));

  const ready = gate(), finish = gate();
  const runs: string[] = [];
  const current = create({ steer: async () => false, run: async (_mode, prompt, _key, signal) => {
    runs.push(prompt); ready.resolve(); await finish.promise; signal.throwIfAborted(); return 'done';
  } });
  const running = current.bridge.handle(room, event('$active'));
  await ready.promise;
  await current.bridge.handle(room, event('$queued'));
  current.bridge.capture(room, event('$offline'));
  await current.bridge.handle(room, event('$list', '!recover'));
  const cleanup = cleanupCommand(current.replies.at(-1)!);
  await current.bridge.handle(room, event('$cleanup', cleanup));
  assert.match(current.replies.at(-1)!, /Dismissed 2/);
  assert.ok(current.bridge.busy);
  assert.deepEqual(current.state.recoverable(bot).map(m => m.event.event_id).sort(),
    ['$active', '$offline', '$otherRoom', '$otherSender', '$queued', '$threadInput']);
  await current.bridge.handle(room, event('$empty', '!recover'));
  assert.doesNotMatch(current.replies.at(-1)!, /!recover cleanup/);
  finish.resolve(); await running;
  assert.deepEqual(runs, ['$active', '$queued']);

  const restarted = create({ isAuthorized: () => true });
  await restarted.bridge.recoverMessages();
  assert.deepEqual(restarted.prompts, ['$offline']);
  assert.deepEqual(restarted.state.recoverable(bot).map(m => m.event.event_id).sort(),
    ['$otherRoom', '$otherSender', '$threadInput']);
  await restarted.bridge.handle(room, retry('$held1'));
  assert.match(restarted.replies.at(-1)!, /No matching unfinished message/);
});

test('a detached conversation does not prevent other rooms from recovering', async t => {
  const { create } = fixture(t), offline = '!offline:example.com', removed = '!removed:example.com';
  const first = create({ run: async () => { throw Error('interrupted'); } });
  await first.bridge.handle(removed, event('$removed'));
  await first.bridge.handle(room, event('$held'));
  first.bridge.capture(offline, event('$offline'));
  const reports: unknown[] = [];
  const second = create({
    linkedSession: candidate => {
      if (candidate === removed) throw Error('This conversation is not linked');
      return candidate;
    },
    report: error => reports.push(error),
  });
  await second.bridge.recoverMessages();
  assert.equal(reports.length, 1);
  assert.deepEqual(second.prompts, ['$offline']);
  assert.match(second.replies[0], /\$held/);
  assert.doesNotMatch(second.replies.join(''), /\$removed/);
  assert.deepEqual(second.state.recoverable(bot).map(m => m.event.event_id), ['$removed', '$held']);
});

test('an offline routing lookup failure keeps the input and allows later rooms to recover', async t => {
  const { create } = fixture(t), offlineRoom = '!offline:example.com';
  const first = create();
  const original = event('$lookup');
  first.bridge.capture(offlineRoom, original);
  first.bridge.capture(room, event('$next'));
  const reports: unknown[] = [];
  const second = create({ report: error => reports.push(error) });
  const failure = Error('room state temporarily unavailable');
  let routing = 'unavailable';

  await second.bridge.recoverMessages(async (candidate, input) => {
    if (candidate !== offlineRoom) return true;
    assert.deepEqual(input, original);
    if (routing === 'unavailable') throw failure;
    return routing === 'allowed';
  });

  assert.deepEqual(reports, [failure]);
  assert.deepEqual(second.prompts, ['$next']);
  assert.deepEqual(second.state.recoverable(bot).map(message => message.event.event_id), ['$lookup']);

  await second.bridge.handle(offlineRoom, event('$list', '!recover'));
  assert.match(second.replies.at(-1)!, /!recover [0-9a-f]{12} .*\$lookup/);
  await second.bridge.handle(room, retry('$lookup', '$wrongRoom'));
  assert.match(second.replies.at(-1)!, /No matching unfinished message/);
  routing = 'denied';
  await second.bridge.handle(offlineRoom, retry('$lookup', '$denied'));
  assert.deepEqual(second.prompts, ['$next']);
  assert.equal(second.state.recoverable(bot)[0].attempted, false);

  routing = 'allowed';
  await Promise.all([
    second.bridge.handle(offlineRoom, retry('$lookup', '$retryOnce')),
    second.bridge.handle(offlineRoom, retry('$lookup', '$retryAgain')),
  ]);
  await second.bridge.handle(offlineRoom, original);
  assert.deepEqual(second.prompts, ['$next', '$lookup']);
  assert.equal(second.state.recoverable(bot).length, 0);
});

test('a private room lookup failure can be recovered without restarting', async t => {
  const { create } = fixture(t), offlineRoom = '!offline:example.com';
  const first = create(), original = event('$lookup');
  first.bridge.capture(offlineRoom, original);
  first.bridge.capture(room, event('$next'));
  const reports: unknown[] = [], failure = Error('room state temporarily unavailable');
  let available = false;
  const second = create({
    report: error => reports.push(error),
    isPrivateRoom: async candidate => {
      if (candidate === offlineRoom && !available) throw failure;
      return true;
    },
  });

  await second.bridge.recoverMessages();
  assert.deepEqual(reports, [failure]);
  assert.deepEqual(second.prompts, ['$next']);
  assert.equal(second.state.recoverable(bot)[0].attempted, false);

  available = true;
  await second.bridge.handle(offlineRoom, event('$list', '!recover'));
  assert.match(second.replies.at(-1)!, /!recover [0-9a-f]{12} .*\$lookup/);
  await second.bridge.handle(offlineRoom, retry('$lookup'));
  await second.bridge.handle(offlineRoom, original);
  assert.deepEqual(second.prompts, ['$next', '$lookup']);
  assert.equal(second.state.recoverable(bot).length, 0);
});

test('a stale cleanup command preserves inputs that failed after the list was shown', async t => {
  const { create } = fixture(t);
  const first = create({ run: async () => { throw Error('interrupted'); } });
  await first.bridge.handle(room, event('$first'));
  const current = create({ run: async () => { throw Error('interrupted'); } });
  await current.bridge.handle(room, event('$list', '!recover'));
  const original = cleanupCommand(current.replies.at(-1)!);
  await current.bridge.handle(room, event('$later'));
  await current.bridge.handle(room, event('$staleCleanup', original));
  const latest = cleanupCommand(current.replies.at(-1)!);
  assert.notEqual(latest, original);
  assert.deepEqual(current.state.recoverable(bot).map(m => m.event.event_id), ['$first', '$later']);
  await current.bridge.handle(room, event('$confirmedCleanup', latest));
  assert.match(current.replies.at(-1)!, /Dismissed 2/);
  assert.equal(current.state.recoverable(bot).length, 0);
});

test('a redelivered claimed follow-up stays available during recovery notices', async t => {
  const { create } = fixture(t), first = create();
  first.bridge.capture(room, event('$held'));
  first.state.setAttempted(bot, ['$held'], true);
  const queued = event('$queued');
  first.bridge.capture(room, queued);
  assert.ok(first.state.claim(JSON.stringify([bot, '$queued'])));
  const awaitingNotice = gate(), noticeSent = gate();
  const second = create({ reply: async (_room, _event, text) => {
    if (/^These messages/.test(text)) {
      awaitingNotice.resolve();
      await noticeSent.promise;
    }
  } });
  const recovering = second.bridge.recoverMessages();
  await awaitingNotice.promise;
  await second.bridge.handle(room, queued);
  assert.ok(second.state.recoverable(bot).some(m => m.event.event_id === '$queued'));
  noticeSent.resolve();
  await recovering;
  assert.deepEqual(second.prompts, ['$queued']);
});

test('a timed out turn keeps its declined updates for manual recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { create } = fixture(t), ready = gate();
  const calls: string[] = [];
  const f = create({ timeoutMs: 1000, steer: async () => false, run: async (_kind, prompt, _key, signal) => {
    calls.push(prompt);
    ready.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    signal.throwIfAborted();
    return '';
  } });
  const running = f.bridge.handle(room, event('$original'));
  await ready.promise;
  await f.bridge.handle(room, event('$deferred'));
  t.mock.timers.tick(1000);
  await running;
  assert.deepEqual(calls, ['$original']);
  assert.deepEqual(f.state.recoverable(bot).map(m => [m.event.event_id, m.attempted]),
    [['$original', true], ['$deferred', true]]);
  assert.equal(f.state.queued(bot), 0);
});

test('paged recovery keeps its cleanup command below the response limit and dismisses only that page', async t => {
  const { create, file } = fixture(t);
  create();
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.messages = { [bot]: Array.from({ length: 675 }, (_, i) => ({
    room, event: event('$saved' + i, 'x'.repeat(100)), attempted: true, feedback: false,
  })) };
  writeFileSync(file, JSON.stringify(state));
  const f = create();
  await f.bridge.handle(room, event('$list', '!recover'));
  assert.match(f.replies.at(-1)!, /Page 1 of 27/);
  assert.ok(f.replies.at(-1)!.length < 10_000);
  assert.match(f.replies.at(-1)!, /!recover page 2/);
  await f.bridge.handle(room, event('$list2', '!recover page 2'));
  assert.match(f.replies.at(-1)!, /Page 2 of 27/);
  await f.bridge.handle(room, event('$cleanup2', cleanupCommand(f.replies.at(-1)!)));
  assert.match(f.replies.at(-1)!, /Dismissed 25/);
  const remaining = f.state.recoverable(bot);
  assert.equal(remaining.length, 650);
  assert.equal(remaining[25].event.event_id, '$saved50');
});

test('a pending restart notice cannot start the agent on its paused conversation', async t => {
  const { create } = fixture(t), first = create({ run: async () => { throw Error('interrupted'); } });
  await first.bridge.handle(room, event('$held'));
  first.state.update(JSON.stringify([room, owner, null]), { codex: 'session' });
  const second = create();
  second.bridge.scheduleRestart('boot', room, owner, 'session');
  await second.bridge.recoverMessages(); await second.bridge.resumeRestart();
  assert.deepEqual(second.prompts, []); assert.equal(second.replies.length, 1);
});

test('live overflow starts bounded turns automatically, even when steering has room again', async t => {
  const { create, file } = fixture(t), ready = gate(), finish = gate(), release = gate();
  const prompts: string[] = [], steered: string[] = [];
  const f = create({
    status: () => 'online',
    steer: async text => { steered.push(text); await release.promise; return true; },
    run: async (_mode, prompt) => {
      prompts.push(prompt);
      if (prompt === 'first') { ready.resolve(); await finish.promise; }
      return 'done';
    },
  });
  const task = f.bridge.handle(room, event('$first', 'first'));
  await ready.promise;
  const ids = Array.from({ length: 32 }, (_, i) => '$update' + i);
  const updates = ids.slice(0, 10).map(id => f.bridge.handle(room, event(id)));
  for (const id of ids.slice(10, 31)) await f.bridge.handle(room, event(id));
  release.resolve();
  await Promise.all(updates);
  await f.bridge.handle(room, event(ids[31]));
  await f.bridge.handle(room, event(ids[10])); // Matrix redelivery
  await f.bridge.handle(room, event('$status', '!status'));
  const saved = new State(file);
  finish.resolve(); await task;
  while (f.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steered, ids.slice(0, 10));
  assert.equal(saved.queued(bot), 22);
  assert.deepEqual(saved.recoverable(bot).filter(m => !m.attempted).map(m => m.event.event_id), ids.slice(10));
  assert.ok(f.replies.some(text => /queued.*22/i.test(text)));
  assert.ok(!f.replies.some(text => /restart|resend/i.test(text)));
  const batches = prompts.slice(1).map(prompt => JSON.parse(prompt.slice(prompt.indexOf('['))) as { id: string }[]);
  assert.deepEqual(batches.map(batch => batch.length), [20, 2]);
  assert.deepEqual(batches.flat().map(m => m.id), ids.slice(10));
  assert.deepEqual(f.state.recoverable(bot), []);
  const restarted = create();
  await restarted.bridge.recoverMessages();
  assert.deepEqual(restarted.prompts, []);
});

test('cancel removes overflow in its own conversation and leaves the next room runnable', async t => {
  const ready = gate(), prompts: string[] = [];
  const f = fixture(t).create({
    steer: async () => false,
    run: async (_mode, prompt, _key, signal) => {
      prompts.push(prompt);
      if (prompt === 'first') {
        ready.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        signal.throwIfAborted();
      }
      return 'done';
    },
  });
  const task = f.bridge.handle(room, event('$first', 'first'));
  await ready.promise;
  for (let i = 0; i < 11; i++) await f.bridge.handle(room, event('$update' + i));
  await f.bridge.handle('!other:example.com', event('$other'));
  const queued = f.state.queued(bot);
  await f.bridge.handle(room, event('$cancel', '!cancel'));
  await task;
  while (f.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  assert.equal(queued, 2);
  assert.deepEqual(prompts, ['first', '$other']);
  assert.deepEqual(f.state.recoverable(bot), []);
});

test('an attachment arriving during final cleanup starts its own turn', async t => {
  const marking = gate(), finish = gate(), inputs: string[] = [];
  const f = fixture(t).create({
    kind: 'claude',
    steer: async () => assert.fail('The task has already finished'),
    reply: async (_room, _event, _text, _markdown, _type, _mentions, sent) => { sent?.('$reply'); },
    turnCompleted: async () => { marking.resolve(); await finish.promise; },
    receive: async input => ({ path: '/file', name: input.content!.body!, image: false, mimetype: 'text/plain', size: 1 }),
    run: async (_mode, prompt, _key, _signal, _sender, files) => {
      inputs.push(files?.[0]?.name ?? prompt);
      return 'done';
    },
  });
  const first = f.bridge.handle(room, event('$first'));
  await marking.promise;
  await f.bridge.handle(room, { ...event('$file'), content: { msgtype: 'm.file', body: 'report.txt' } });
  assert.equal(f.state.queued(bot), 1);
  finish.resolve(); await first;
  while (f.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(inputs, ['$first', 'report.txt']);
  assert.deepEqual(f.state.recoverable(bot), []);
});

test('a full linked queue retains human input across shutdown without admitting extra notices', async t => {
  const { create } = fixture(t), ready = gate(), other = '!other:example.com';
  const f = create({
    linkedSession: () => 'linked',
    run: async (_mode, _prompt, _key, signal) => {
      ready.resolve();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw signal.reason;
    },
  });
  const task = f.bridge.handle(room, event('$active'));
  await ready.promise;
  const ids = Array.from({ length: 21 }, (_, i) => '$message' + i);
  for (const id of ids) await f.bridge.handle(other, event(id));
  const notice = event('$notice');
  notice.content![SERVICE] = true;
  assert.equal(f.state.enqueue(bot, { room: other, event: notice, feedback: true }), false);
  f.bridge.stop(); await task;
  const restarted = create({ linkedSession: () => 'linked' });
  assert.equal(restarted.state.queued(bot), ids.length);
  await restarted.bridge.recoverMessages();
  assert.deepEqual(restarted.prompts, ids);
  assert.equal(restarted.state.queued(bot), 0);
  assert.deepEqual(restarted.state.recoverable(bot).map(m => m.event.event_id), ['$active']);
});

test('a definitely unsent follow-up runs immediately when its predecessor fails', async t => {
  const ready = gate(), finish = gate(), prompts: string[] = [];
  const f = fixture(t).create({ steer: async () => false, run: async (_mode, prompt) => {
    prompts.push(prompt);
    if (prompt === 'first') { ready.resolve(); await finish.promise; throw Error('turn failed'); }
    return 'done';
  } });
  const first = f.bridge.handle(room, event('$first', 'first'));
  await ready.promise;
  await f.bridge.handle(room, event('$second', 'second'));
  finish.resolve(); await first;
  while (f.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(prompts, ['first', 'second']);
  assert.deepEqual(f.state.recoverable(bot).map(m => [m.event.event_id, m.attempted]), [['$first', true]]);
});

test('an earlier cancellation removes follow-ups requeued while it checks room access', async t => {
  const ready = gate(), finish = gate(), checking = gate(), allowCancel = gate();
  const prompts: string[] = [];
  let checkCancel = false;
  const f = fixture(t).create({
    steer: async () => false,
    isPrivateRoom: async () => {
      if (checkCancel) {
        checkCancel = false;
        checking.resolve();
        await allowCancel.promise;
      }
      return true;
    },
    run: async (_mode, prompt) => {
      prompts.push(prompt);
      if (prompt === 'first') { ready.resolve(); await finish.promise; throw Error('turn failed'); }
      return 'done';
    },
  });
  const first = f.bridge.handle(room, event('$first', 'first'));
  await ready.promise;
  await f.bridge.handle(room, event('$followup', 'follow-up'));
  assert.match(f.replies.at(-1)!, /processed next/);
  checkCancel = true;
  const cancelling = f.bridge.handle(room, event('$cancel', '!cancel'));
  await checking.promise;
  try {
    finish.resolve();
    await first;
    assert.equal(f.state.queued(bot), 1);
  } finally {
    allowCancel.resolve();
    await cancelling;
    while (f.bridge.busy) await new Promise(resolve => setImmediate(resolve));
  }
  assert.match(f.replies.at(-1)!, /Cancelled .* unfinished message/);
  assert.deepEqual(prompts, ['first']);
  assert.equal(f.state.recoverable(bot).length, 0);
});

test('an acknowledged unsent update survives rejected redelivery and restart', async t => {
  const { create } = fixture(t), ready = gate(), finish = gate();
  const live = create({ kind: 'pi', steer: async () => false, run: async (_mode, _prompt, _key, signal) => {
    ready.resolve();
    await finish.promise;
    signal.throwIfAborted();
    return 'done';
  } });
  const running = live.bridge.handle(room, event('$active'));
  await ready.promise;
  const update = event('$update', 'Queued update');
  try {
    await live.bridge.handle(room, update);
    assert.match(live.replies.at(-1)!, /processed next/);
    assert.equal(live.state.recoverable(bot).find(m => m.event.event_id === '$update')?.attempted, false);
    live.bridge.capture(room, update);
    live.state.discardUnroutedMessage(bot, '$update');
  } finally {
    live.bridge.stop();
    finish.resolve();
    await running;
  }

  const deniedRoute = create();
  await deniedRoute.bridge.recoverMessages(async () => false);
  assert.deepEqual(deniedRoute.prompts, []);
  const deniedRoom = create({ isPrivateRoom: async () => false });
  await deniedRoom.bridge.recoverMessages();
  assert.deepEqual(deniedRoom.prompts, []);
  assert.equal(deniedRoom.state.recoverable(bot).find(m => m.event.event_id === '$update')?.attempted, false);

  const allowed = create();
  await allowed.bridge.recoverMessages();
  await allowed.bridge.handle(room, update);
  assert.deepEqual(allowed.prompts, ['Queued update']);
});

test('legacy queued input stays admitted after a startup privacy refusal', async t => {
  const { create, file } = fixture(t);
  const saved = { room, event: event('$legacy', 'Legacy queued message'), feedback: false };
  writeFileSync(file, JSON.stringify({
    version: 1, sessions: {}, seen: [],
    pending: { [bot]: [saved] },
    messages: { [bot]: [{ ...saved, attempted: false }] },
  }));
  const denied = create({ isPrivateRoom: async () => false });
  await denied.bridge.recoverMessages();
  assert.deepEqual(denied.prompts, []);
  assert.equal(denied.state.queued(bot), 0);

  const restored = create();
  assert.equal(restored.state.admittedMessage(bot, '$legacy'), true);
  await restored.bridge.recoverMessages();
  await restored.bridge.handle(room, saved.event);
  assert.deepEqual(restored.prompts, ['Legacy queued message']);
});

test('startup recovery rechecks cancellation and authorization after waiting for admission', async t => {
  for (const action of ['cancel', 'revoke'] as const) {
    await t.test(action, async t => {
      const { create } = fixture(t), seed = create();
      seed.bridge.capture(room, event('$saved', 'Already admitted'));
      assert.equal(seed.state.claimMessage(bot, '$saved'), true);
      const checking = gate(), release = gate(), routing = gate();
      let authorized = true;
      const guarded = create({
        isAuthorized: () => authorized,
        isPrivateRoom: async () => { checking.resolve(); await release.promise; return true; },
      });
      const command = guarded.bridge.handle(room, event('$control', action === 'cancel' ? '!cancel' : '!status'));
      await checking.promise;
      const recovery = guarded.bridge.recoverMessages(async () => { routing.resolve(); return true; });
      await routing.promise;
      if (action === 'revoke') authorized = false;
      release.resolve();
      await Promise.all([command, recovery]);
      assert.deepEqual(guarded.prompts, []);

      const restored = create();
      await restored.bridge.recoverMessages();
      assert.deepEqual(restored.prompts, action === 'cancel' ? [] : ['Already admitted']);
    });
  }
});

test('a failed Matrix room-state check still suppresses restart work for a paused session', async t => {
  const { create } = fixture(t), first = create({ run: async () => { throw Error('interrupted'); } });
  await first.bridge.handle(room, event('$held'));
  first.state.update(JSON.stringify([room, owner, null]), { codex: 'session' });
  let lookups = 0;
  const second = create({ isPrivateRoom: async () => {
    if (++lookups === 1) throw Error('temporary Matrix outage');
    return true;
  } });
  second.bridge.scheduleRestart('boot', room, owner, 'session');
  await second.bridge.recoverMessages();
  await second.bridge.resumeRestart();
  assert.equal(lookups, 1);
  assert.deepEqual(second.prompts, []);
  assert.equal(second.state.recoverable(bot).length, 1);
});

test('recovery takes ownership from a redelivery still checking room state', async t => {
  const checking = gate(), authorized = gate();
  let lookups = 0, calls = 0;
  const f = fixture(t).create({
    isPrivateRoom: async () => {
      if (++lookups === 1) {
        checking.resolve();
        await authorized.promise;
      }
      return true;
    },
    run: async () => { calls++; throw Error('reply was lost'); },
  });
  const saved = event('$offline');
  f.bridge.capture(room, saved);
  const live = f.bridge.handle(room, saved);
  await checking.promise;
  const recovery = f.bridge.recoverMessages();
  await new Promise(resolve => setImmediate(resolve));
  authorized.resolve();
  await Promise.all([live, recovery]);
  await f.bridge.drainQueued();
  assert.equal(calls, 1);
  assert.equal(f.state.queued(bot), 0);
  assert.deepEqual(f.state.recoverable(bot).map(m => [m.event.event_id, m.attempted]), [['$offline', true]]);
});

test('paused messages in a non-private conversation share one startup privacy check', async t => {
  const { create } = fixture(t), first = create({ run: async () => { throw Error('interrupted'); } });
  const nonPrivate = '!former-dm:example.com';
  await first.bridge.handle(nonPrivate, event('$first'));
  await first.bridge.handle(nonPrivate, event('$second'));
  first.bridge.capture(room, event('$offline'));
  let denied = 0;
  const second = create({ isPrivateRoom: async candidate => {
    if (candidate !== nonPrivate) return true;
    denied++;
    return false;
  } });
  await second.bridge.recoverMessages();
  assert.equal(denied, 1);
  assert.deepEqual(second.prompts, ['$offline']);
  assert.deepEqual(second.state.recoverable(bot).map(m => m.event.event_id), ['$first', '$second']);
});

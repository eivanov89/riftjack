import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, realpathSync, renameSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { Bridge, sessionKey } from '../src/bridge.js';
import { BackgroundTasks } from '../src/background-tasks.js';
import { State } from '../src/state.js';
import { CONFIG_EXIT_CODE } from '../src/restart.js';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { checkExecutorJournals, loadExecutorClients } from '../src/executor-clients.js';
import { executorCrypto } from './fixtures/executor-crypto.js';
import { executorObservation } from '../src/executor-protocol.js';
import { ExecutorQueue, type ExecutorPost } from '../src/executor-queue.js';

const human = '@alice:example.com', host = '@executor:example.com';
const bot = '@builder:example.com', room = '!build:example.com';
function jobOrigin(thread?: string) {
  const room = '!dm:example.com';
  const key = sessionKey(room, { sender: human, content: thread ? { 'm.relates_to': { rel_type: 'm.thread', event_id: thread } } : {} });
  return { room, sender: human, key, thread, session: 'native', event: '$input' };
}
const origin = jobOrigin('$thread');
const run = { action: 'run', request_id: 'compile', argv: ['/bin/echo', 'hello'] };
function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'executor-client-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'clients.json'), workspace = join(dir, 'workspace'); mkdirSync(workspace);
  const config = { executors: { build: host }, bots: { [bot]: { grants: { build: room } } } };
  writeFileSync(file, JSON.stringify(config));
  const policy = loadExecutorClients(file, workspace).get(bot)!;
  const sent: { txn: string; content: any }[] = [], notices: { id: string; target: typeof origin; text: string }[] = [];
  let allowed = true, failNotify = false;
  const io: ExecutorClientTransport = {
    stopping: () => false, authorized: sender => allowed && sender === human, roomAllowed: async () => allowed, dmAllowed: async () => allowed,
    encrypt: async (_, content) => ({ fixture: content }),
    send: async (_, txn, ciphertext: any) => { sent.push({ txn, content: ciphertext.fixture }); return '$submission'; },
    notify: (id, target, text) => { if (failNotify) throw Error('disk full'); notices.push({ id, target: target as typeof origin, text }); },
  };
  const open = () => new ExecutorJobs(join(dir, 'jobs.json'), bot, 'codex', policy, human, io);
  return { dir, file, config, policy, workspace, open, sent, notices, io, revoke: () => { allowed = false; }, failNotify: (v: boolean) => { failNotify = v; } };
}
test('configuration validates fixed routes and protects policy from workspace edits', t => {
  const f = setup(t);
  assert.throws(() => loadExecutorClients(f.file, f.dir), /workspace/);
  writeFileSync(f.file, JSON.stringify({ ...f.config, bots: { [bot]: { grants: { missing: room } } } }));
  assert.throws(() => loadExecutorClients(f.file, f.workspace));
});
test('submission is durable, scoped, normalized and binds retries to the original native session', async t => {
  const f = setup(t), jobs = f.open();
  assert.throws(() => jobs.call(run, { ...origin, session: '' }), /session/);
  assert.throws(() => jobs.call(run, { ...origin, sender: '@other:example.com' }), /access/i);
  const job = JSON.parse(jobs.call(run, origin));
  assert.equal(job.state, 'pending_submission'); assert.equal(f.sent.length, 0);
  const resumed = f.open();
  assert.deepEqual(JSON.parse(resumed.call({ ...run, cwd: '.', timeout_seconds: 3600 }, { ...origin, session: 'new' })), job);
  assert.throws(() => resumed.call({ ...run, argv: ['/bin/false'] }, origin), /different/i);
  assert.throws(() => resumed.call({ action: 'status', job_id: job.job_id }, { ...origin, thread: '$other' }));
  assert.throws(() => resumed.call({ ...run, room: '!other:example.com' }, origin));
  await resumed.pump();
  assert.equal(JSON.parse(resumed.call(run, origin)).state, 'sent');
  const status = JSON.parse(resumed.call({ action: 'log', job_id: job.job_id }, origin));
  assert.equal(status.refresh_pending, true);
  assert.equal(JSON.parse(resumed.call({ action: 'cancel', job_id: job.job_id }, origin)).cancel_requested, true);
  f.revoke(); await resumed.pump(); assert.equal(f.sent.length, 1);
});
test('uncertain send retries identical ciphertext and transaction after restart', async t => {
  const f = setup(t), jobs = f.open();
  const send = f.io.send;
  f.io.send = async (...args) => { await send(...args); throw Error('connection lost'); };
  jobs.call(run, origin); await assert.rejects(jobs.pump(), /connection/);
  const resumed = f.open();
  assert.equal(JSON.parse(resumed.call(run, origin)).state, 'send_uncertain');
  f.io.encrypt = async () => assert.fail('must reuse ciphertext'); f.io.send = send;
  await resumed.pump(); assert.deepEqual(f.sent[0], f.sent[1]);
});
test('only run observations can identify the original request thread', () => {
  const meta = { action: 'run', token: 'token', jobId: 'job', state: 'running', request: '$retry', sequence: 2 };
  assert.ok(executorObservation({ ...meta, originalRequest: '$initial' }));
  for (const originalRequest of ['', null, 1]) assert.equal(executorObservation({ ...meta, originalRequest }), false);
  for (const action of ['status', 'log', 'cancel']) assert.equal(executorObservation({ ...meta, action, originalRequest: '$initial' }), false);
});

for (const timing of ['after acknowledgement', 'before acknowledgement', 'duplicate before acknowledgement', 'before duplicate receipt', 'cwd renamed after completion', 'legacy receipt after rename'] as const) {
  test('a retried Matrix transaction delivers one completion (' + timing + ')', async t => {
    const f = setup(t), launches: string[] = [], posts: ExecutorPost[] = [];
    const openQueue = () => new ExecutorQueue(join(f.dir, 'host'), host, { workspace: f.workspace, rooms: [room],
      senders: [bot], mode: 'limited', sudoActions: {} }, dir => { launches.push(dir); });
    let queue = openQueue();
    const input = { ...run, cwd: 'build' };
    mkdirSync(join(f.workspace, input.cwd));
    let jobs = f.open();
    const deliver = (post: ExecutorPost) => jobs.receive(room, { type: 'm.room.message', sender: host,
      event_id: '$' + post.id, content: { msgtype: 'm.text', 'riftjack.executor_observation': post.observation,
        'm.relates_to': { rel_type: 'm.thread', event_id: post.event } } });
    const tick = () => queue.tick({ allowed: async () => true, prepare: async () => ({}), send: async post => { posts.push(post); } });
    const crypto = await executorCrypto(t, bot, host, room);
    f.io.encrypt = (_room, content) => crypto.encrypt(content);
    const submissions: { txn: string; ciphertext: unknown }[] = [];
    let attempt = 0;
    f.io.send = async (target, txn, ciphertext) => {
      const event = '$attempt' + ++attempt;
      const decrypted = await crypto.decrypt(event, ciphertext);
      const isRun = decrypted.content['riftjack.executor_request'].action === 'run';
      if (isRun) submissions.push({ txn, ciphertext });
      await queue.receive(target, decrypted, async () => true);
      if (isRun && submissions.length === 1) throw Error('acknowledgement lost');
      if (isRun && timing === 'before acknowledgement') await deliver(posts[0]);
      if (isRun && timing === 'duplicate before acknowledgement') {
        await tick(); await tick();
        await deliver(posts.find(post => post.event === event)!);
      }
      return event;
    };
    jobs.call(input, origin);
    await assert.rejects(jobs.pump(), /acknowledgement lost/);
    await tick(); // The first event reached the executor and started the command.
    writeFileSync(join(launches[0], 'result.json'), JSON.stringify({ status: 'running', updated: Date.now() }));
    if (timing === 'cwd renamed after completion' || timing === 'legacy receipt after rename') {
      writeFileSync(join(launches[0], 'result.json'), JSON.stringify({ status: 'succeeded', updated: Date.now(), code: 0 }));
      await tick();
      renameSync(join(f.workspace, input.cwd), join(f.workspace, 'archived'));
      if (timing === 'legacy receipt after rename') {
        const path = join(f.dir, 'host', 'queue.json');
        const journal = JSON.parse(readFileSync(path, 'utf8'));
        delete journal.jobs[0].bodyHash;
        writeFileSync(path, JSON.stringify(journal));
      }
      queue = openQueue();
    }
    jobs = f.open();
    await jobs.pump();
    assert.equal(submissions.length, 2); assert.deepEqual(submissions[1], submissions[0]);
    writeFileSync(join(launches[0], 'result.json'), JSON.stringify({ status: 'succeeded', updated: Date.now(), code: 0 }));
    for (let i = 0; i < 3; i++) await tick();
    const duplicate = posts.find(post => post.event === '$attempt2')!;
    const completed = posts.find(post => post.observation?.state === 'succeeded')!;
    if (timing === 'after acknowledgement') {
      // The claimed original ID cannot authenticate a response on an unrelated thread.
      const unrelated = '$other';
      await deliver({ ...duplicate, event: unrelated, observation: { ...duplicate.observation!, request: unrelated,
        state: 'failed', sequence: completed.observation!.sequence + 1 } });
      assert.equal(JSON.parse(jobs.call(input, origin)).state, 'sent');
    }
    if (timing === 'before duplicate receipt') await deliver(completed);
    await deliver(duplicate);
    jobs = f.open();
    if (timing !== 'before duplicate receipt') {
      await deliver(completed);
      assert.equal(JSON.parse(jobs.call(input, origin)).state, 'succeeded');
    }
    const delivered = posts.length;
    await jobs.pump(); await tick(); // Allow a reconciliation read after reordered delivery.
    for (const post of posts.slice(delivered)) await deliver(post);
    assert.equal(JSON.parse(jobs.call(input, origin)).state, 'succeeded');
    assert.equal(submissions.length, 2); assert.equal(launches.length, 1);
    assert.deepEqual(f.notices.map(n => n.target.session), [origin.session]);
  });
}

test('a correlated completion before send acknowledgement survives failed handoff and delayed observations', async t => {
  const f = setup(t), jobs = f.open(), { job_id } = JSON.parse(jobs.call(run, origin));
  let acknowledge!: (event: string) => void;
  const send = f.io.send;
  f.io.send = async (...args) => { await send(...args); return new Promise(r => { acknowledge = r; }); };
  const pumping = jobs.pump(); await new Promise(resolve => setImmediate(resolve));
  const meta = f.sent[0].content['riftjack.executor_request'];
  jobs.call({ action: 'log', job_id }, origin);
  const result = { ...meta, request: '$submission', state: 'failed', sequence: 3, code: 7, tail: 'quoted data' };
  const event = (result: object) => ({ type: 'm.room.message', sender: host, event_id: '$result', content: {
    msgtype: 'm.text', 'riftjack.executor_observation': result, 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' } } });
  await jobs.receive(room, { ...event(result), sender: human }); await jobs.receive(origin.room, event(result));
  await jobs.receive(room, event({ ...result, token: 'forged' }));
  assert.equal(JSON.parse(jobs.call(run, origin)).state, 'send_uncertain');
  f.failNotify(true); await assert.rejects(jobs.receive(room, event(result)), /disk full/);
  acknowledge('$submission'); await pumping; f.io.send = send;
  const resumed = f.open(); f.failNotify(false); await resumed.pump();
  await resumed.receive(room, event(result));
  await resumed.receive(room, { ...event({ ...result, state: 'running', sequence: 2 }), event_id: '$old' });
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].target.session, origin.session);
  assert.equal(f.notices[0].target.thread, origin.thread); assert.equal(f.notices[0].target.room, origin.room);
  const saved = JSON.parse(resumed.call({ action: 'status', job_id }, { ...origin, session: 'new' }));
  assert.equal(saved.refresh_pending, false); assert.equal(f.sent.length, 1);
  assert.equal(saved.state, 'failed'); assert.equal(saved.code, 7); assert.equal(saved.tail, 'quoted data');
});
test('two independent clients use one serialized executor in separate rooms', async t => {
  const f = setup(t), other = '@coder:example.com', secondRoom = '!second:example.com';
  writeFileSync(f.file, JSON.stringify({ ...f.config, bots: { ...f.config.bots, [other]: { grants: { build: secondRoom } } } }));
  const policy = loadExecutorClients(f.file, f.workspace);
  const queue = new ExecutorQueue(join(f.dir, 'host'), host, { workspace: f.workspace, rooms: [room, secondRoom], mode: 'limited', senders: [bot, other], sudoActions: {} });
  const clients = new Map<string, ExecutorJobs>();
  for (const [sender, kind] of [[bot, 'codex'], [other, 'claude']] as const) {
    const client = new ExecutorJobs(join(f.dir, kind + '.json'), sender, kind, policy.get(sender)!, human, {
      ...f.io, send: async (room, txn, ciphertext: any) => {
        await queue.receive(room, { type: 'm.room.message', sender, origin_server_ts: Date.now(), event_id: '$' + txn, content: ciphertext.fixture }, async () => true);
        return '$' + txn;
      },
    });
    clients.set(sender, client);
    client.call(run, { ...origin, room: '!' + kind + ':example.com' }); await client.pump();
  }
  const send = async (post: ExecutorPost) => clients.get(post.sender)!.receive(post.room, { event_id: '$' + post.id, sender: host, type: 'm.room.message',
    content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: post.event }, 'riftjack.executor_observation': post.observation } });
  // The runner can report uncertainty before writing its first heartbeat.
  const completions = () => f.notices.filter(n => n.text.includes('"state":"succeeded"'));
  for (let i = 0; i < 400 && completions().length < 2; i++) {
    await queue.tick({ allowed: async () => true, prepare: async () => ({}), send });
    const data = JSON.parse(readFileSync(join(f.dir, 'host', 'queue.json'), 'utf8'));
    assert.ok(data.jobs.filter((j: any) => ['starting', 'running'].includes(j.state)).length <= 1);
    await new Promise(r => setTimeout(r, 30));
  }
  assert.deepEqual(completions().map(n => n.target.room).sort(), ['!claude:example.com', '!codex:example.com']);
  assert.ok(completions().every(n => n.text.includes('hello')), JSON.stringify(f.notices));
});

for (const timing of ['busy', 'reset before result', 'reset after result', 'revoked after result'] as const) {
  test('executor completion through background admission: ' + timing, async t => {
    const f = setup(t), jobs = f.open(), state = new State(join(f.dir, 'sessions.json'));
    const tasks = new BackgroundTasks(join(f.dir, 'tasks.json'), f.workspace);
    const turns: string[] = [], replies: string[] = [];
    let release!: () => void, jobId = '', inspected: string | undefined;
    f.io.notify = (id, target, text) => tasks.notify(id, target, text, { group: id, progress: false });
    const message = (body: string) => ({ sender: human, event_id: '$' + body, origin_server_ts: Date.now(), type: 'm.room.message',
      content: { body, msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: origin.thread } } });
    const key = sessionKey(origin.room, message('build'));
    const bridge = new Bridge({ botId: bot, kind: 'codex', since: 0, timeoutMs: 10000, isPrivateRoom: async () => true,
      isAuthorized: () => true, executorJobs: jobs, state, report: err => { throw err; },
      reply: async (room, event, text) => {
        assert.equal(room, origin.room); assert.equal(event.content?.['m.relates_to']?.event_id, origin.thread); replies.push(text);
      },
      run: async (_kind, prompt, context, signal, _sender, _files, _interact, _publish, hooks) => {
        assert.equal(context, key); turns.push(prompt);
        if (prompt === 'build') {
          state.update(key, { codex: origin.session });
          jobId = JSON.parse(await hooks!.executorJobs!(run, signal)).job_id;
        } else if (prompt === 'busy') await new Promise<void>(r => { release = r; });
        else if (prompt === 'inspect') {
          state.update(key, { codex: 'replacement' });
          inspected = JSON.parse(await hooks!.executorJobs!({ action: 'status', job_id: jobId }, signal)).state;
        }
        return 'done';
      },
    });
    t.after(() => bridge.stop());
    const pump = () => tasks.pump({
      valid: target => state.session(target.key).codex === target.session && jobs.granted(target.sender, target.executorRoute!),
      deliver: (target, event, admitted, ready, completed) => bridge.resumeBackground(target.room, event, target.session, admitted, ready, completed),
      report: err => { throw err; },
    });
    await bridge.handle(origin.room, message('build'));
    await jobs.pump(); assert.equal(f.sent.length, 1);
    let busy: Promise<void> | undefined;
    if (timing === 'busy') {
      busy = bridge.handle(origin.room, message('busy'));
      await new Promise(resolve => setImmediate(resolve)); assert.ok(bridge.busy);
    } else if (timing === 'reset before result') await bridge.handle(origin.room, message('!reset'));
    const meta = f.sent[0].content['riftjack.executor_request'];
    await jobs.receive(room, { type: 'm.room.message', sender: host, event_id: '$complete', content: { msgtype: 'm.text',
      'riftjack.executor_observation': { ...meta, sequence: 3, state: 'succeeded', code: 0, request: '$submission', tail: 'finished' },
      'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' } } });
    if (timing === 'reset after result') await bridge.handle(origin.room, message('!reset'));
    if (timing === 'revoked after result') f.revoke();
    await pump(); assert.ok(turns.every(p => !p.includes('finished')));
    if (timing === 'busy') {
      release(); await busy; await pump();
      assert.equal(turns.filter(p => p.includes('finished')).length, 1);
    } else if (timing.startsWith('reset')) {
      assert.equal(state.session(key).codex, undefined);
      await bridge.handle(origin.room, message('inspect')); assert.equal(inspected, 'succeeded');
    }
    assert.equal(f.sent.length, 1); assert.ok(replies.length);
  });
}

test('operator selects a default route or requires an alias, with named user and ordinary access checks', t => {
  const f = setup(t), guest = '@guest:example.com';
  const config = { executors: { build: host, verify: '@verify:example.com' },
    bots: { [bot]: { grants: { build: room, verify: '!verify:example.com' }, users: [guest], default: undefined as string | undefined } } };
  const make = () => {
    writeFileSync(f.file, JSON.stringify(config));
    return new ExecutorJobs(join(f.dir, 'multi.json'), bot, 'codex', loadExecutorClients(f.file, f.workspace).get(bot), human, f.io);
  };
  assert.throws(() => make().call(run, origin), /alias/);
  assert.equal(JSON.parse(make().call({ ...run, executor: 'verify' }, origin)).executor, 'verify');
  config.bots[bot].default = 'build';
  const jobs = make(); assert.equal(jobs.permitted(guest), false);
  f.io.authorized = () => true;
  assert.equal(jobs.permitted('@other:example.com'), false);
  assert.equal(JSON.parse(jobs.call(run, { ...origin, sender: guest })).executor, 'build');
});

test('a crash during the Matrix PUT retains uncertainty, wire identity and original alias after a default change', async t => {
  const f = setup(t), jobs = f.open(), receipt = JSON.parse(jobs.call(run, origin));
  const send = f.io.send;
  let acknowledge!: (event: string) => void;
  f.io.send = async (...args) => { await send(...args); return new Promise(r => { acknowledge = r; }); };
  const pending = jobs.pump(); await new Promise(resolve => setImmediate(resolve));
  writeFileSync(f.file, JSON.stringify({ executors: { build: host, second: host },
    bots: { [bot]: { default: 'second', grants: { build: room, second: '!second:example.com' } } } }));
  const recovered = new ExecutorJobs(join(f.dir, 'jobs.json'), bot, 'codex', loadExecutorClients(f.file, f.workspace).get(bot), human, f.io);
  try {
    const saved = JSON.parse(recovered.call(run, origin));
    assert.equal(saved.job_id, receipt.job_id); assert.equal(saved.executor, 'build'); assert.equal(saved.state, 'send_uncertain');
    f.io.send = send; await recovered.pump(); assert.deepEqual(f.sent[0], f.sent[1]);
  } finally { acknowledge('$submission'); await pending; }
});

test('authorization lost during the DM privacy check prevents background admission and model execution', async t => {
  const f = setup(t), state = new State(join(f.dir, 'native.json'));
  let granted = true, admitted = false, ran = false;
  const event = { type: 'm.room.message', sender: human, event_id: '$completion', origin_server_ts: Date.now(),
    content: { msgtype: 'm.text', body: 'Executor completion', 'riftjack.notice': 'background' as const } };
  state.update(sessionKey(origin.room, event), { codex: origin.session });
  const bridge = new Bridge({ kind: 'codex', botId: bot, isPrivateRoom: async () => { granted = false; return true; }, isAuthorized: () => true,
    since: 0, timeoutMs: 2000, state, report: err => { throw err; }, reply: async () => {},
    run: async () => { ran = true; return 'done'; } });
  t.after(() => bridge.stop());
  await bridge.resumeBackground(origin.room, event, origin.session, () => { admitted = true; }, () => granted);
  assert.equal(admitted, false); assert.equal(ran, false);
});

for (const outcome of ['rejected', 'failed', 'timed_out', 'cancelled', 'uncertain'] as const) {
  test('executor reports ' + outcome + ' through the encrypted request/reply contract', async t => {
    const f = setup(t), jobs = f.open(), launches: string[] = [];
    const queue = new ExecutorQueue(join(f.dir, 'host'), host, { workspace: f.workspace, rooms: [room], mode: 'limited', senders: [bot], sudoActions: {} },
      directory => { launches.push(directory); });
    f.io.send = async (target, txn, ciphertext: any) => {
      await queue.receive(target, { type: 'm.room.message', sender: bot, event_id: '$' + txn, origin_server_ts: Date.now(), content: ciphertext.fixture }, async () => true);
      return '$' + txn;
    };
    const receipt = JSON.parse(jobs.call(outcome === 'rejected' ? { ...run, sudo: true } : run, origin));
    await jobs.pump();
    if (outcome === 'cancelled') {
      assert.equal(JSON.parse(jobs.call({ action: 'cancel', job_id: receipt.job_id }, origin)).cancel_requested, true);
      await jobs.pump();
    }
    const tick = () => queue.tick({ allowed: async () => true, prepare: async () => ({}), send: async post => {
      assert.equal(post.file, undefined);
      await jobs.receive(post.room, { event_id: '$' + post.id, sender: host, type: 'm.room.message', content: { msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: post.event }, 'riftjack.executor_observation': post.observation } });
    } });
    await tick();
    if (outcome === 'failed' || outcome === 'timed_out') {
      assert.equal(launches.length, 1);
      writeFileSync(join(launches[0], 'output.log'), 'x'.repeat(10000) + ' last error');
      writeFileSync(join(launches[0], 'result.json'), JSON.stringify({ status: outcome, updated: Date.now(), code: outcome === 'failed' ? 1 : null,
        signal: outcome === 'timed_out' ? 'SIGTERM' : null }));
    }
    for (let i = 0; i < 6; i++) await tick();
    const saved = JSON.parse(jobs.call({ action: 'status', job_id: receipt.job_id }, origin));
    assert.equal(saved.state, outcome); assert.equal(saved.cancel_requested, false);
    assert.equal(f.notices.length, 1);
    if (outcome === 'failed' || outcome === 'timed_out') {
      assert.ok(saved.tail.endsWith(' last error')); assert.ok(saved.tail.length <= 2000);
      if (outcome === 'failed') assert.equal(saved.code, 1);
      else assert.equal(saved.signal, 'SIGTERM');
    }
    if (outcome === 'cancelled' || outcome === 'rejected') assert.equal(launches.length, 0);
  });
}

test('only decrypted correlated replies enter the journal and a crash after background admission replays one receipt', async t => {
  const f = setup(t), jobs = f.open(), backgroundFile = join(f.dir, 'background.json');
  const tasks = new BackgroundTasks(backgroundFile, f.workspace);
  const job = JSON.parse(jobs.call(run, origin)); await jobs.pump();
  const storage = new SimpleFsStorageProvider(join(f.dir, 'matrix.json'));
  storage.setSyncToken('previous');
  const meta = { ...f.sent[0].content['riftjack.executor_request'], request: '$submission', sequence: 3, state: 'failed' };
  const event = { type: 'm.room.message', sender: host, event_id: '$complete', content: { msgtype: 'm.text',
    'riftjack.executor_observation': meta, 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' } } };
  class FixtureClient extends MessageMatrixClient {
    run() { return this.startSyncInternal(); }
    protected override async doSync() { return { next_batch: 'next' }; }
    protected override async processSync(_raw: unknown, emit: any) {
      await emit('room.message', room, event);
      assert.equal(JSON.parse(jobs.call(run, origin)).state, 'sent');
      const forged = { ...event, content: { ...event.content, 'riftjack.executor_observation': { ...meta, request: '$different' } } };
      await emit('room.decrypted_event', room, forged); await emit('room.message', room, forged);
      assert.equal(JSON.parse(jobs.call(run, origin)).state, 'sent');
      await emit('room.decrypted_event', room, event); await emit('room.message', room, event);
      this.stop();
    }
  }
  f.io.notify = (id, target, text) => {
    tasks.notify(id, target, text, { group: id, progress: false });
    throw Error('interrupted after background journal write');
  };
  const client = new FixtureClient('https://matrix.example.com', 'fixture', storage);
  client.protocol = (room, event) => jobs.receive(room, event);
  let failed = false;
  client.on('worker.inbox_failure', () => { failed = true; });
  await client.run(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(failed, true); assert.equal(storage.getSyncToken(), 'previous');
  const restored = new BackgroundTasks(backgroundFile, f.workspace);
  f.io.notify = (id, target, text) => restored.notify(id, target, text, { group: id, progress: false });
  const restarted = f.open(); await restarted.pump(); await restarted.receive(room, event);
  const data = JSON.parse(readFileSync(backgroundFile, 'utf8'));
  assert.equal(data.watches.length, 1); assert.equal(data.notified.length, 1);
  assert.equal(JSON.parse(restarted.call({ action: 'status', job_id: job.job_id }, origin)).state, 'failed');
});

for (const replyIndex of [1, 3]) test('cancel retries stop after the executor acknowledges attempt ' + (replyIndex === 1 ? 'one' : 'two'), async t => {
  const f = setup(t), jobs = f.open(), { job_id } = JSON.parse(jobs.call(run, origin));
  const cancel = { action: 'cancel', job_id };
  await jobs.pump();
  jobs.call(cancel, origin); jobs.call(cancel, origin); await jobs.pump();
  const resumed = f.open();
  resumed.call({ action: 'status', job_id }, origin); await resumed.pump();
  const observe = (index: number) => resumed.receive(room, { type: 'm.room.message', sender: host, event_id: '$reply' + index,
    content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' },
      'riftjack.executor_observation': { ...f.sent[index].content['riftjack.executor_request'], request: '$submission', sequence: index, state: 'running' } } });
  await observe(2);
  resumed.call(cancel, origin); await resumed.pump();
  assert.deepEqual(f.sent.map(m => m.content['riftjack.executor_request'].action), ['run', 'cancel', 'status', 'cancel']);
  assert.notEqual(f.sent[1].txn, f.sent[3].txn);
  await observe(replyIndex);
  assert.equal(JSON.parse(resumed.call(cancel, origin)).cancel_requested, true);
  await resumed.pump(); assert.equal(f.sent.length, 4);
});

test('full background queue defers executor observations across restart until capacity returns', async t => {
  const f = setup(t), jobs = f.open(), file = join(f.dir, 'background.json');
  const tasks = new BackgroundTasks(file, f.workspace);
  for (let i = 0; i < 100; i++) tasks.notify('fill-' + i, origin, 'pending', { group: 'fill', progress: false });
  f.io.notify = (id, target, text) => tasks.notify(id, target, text, { group: id, progress: false });
  jobs.call(run, origin); await jobs.pump();
  const observe = (sequence: number, state: string) => jobs.receive(room, { type: 'm.room.message', sender: host, event_id: '$reply' + sequence,
    content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' },
      'riftjack.executor_observation': { ...f.sent[0].content['riftjack.executor_request'], request: '$submission', sequence, state } } });
  await observe(1, 'uncertain'); await observe(2, 'succeeded');
  const restarted = f.open();
  await restarted.pump();
  assert.equal(JSON.parse(restarted.call(run, origin)).state, 'succeeded');
  tasks.cancelNotifications('fill', origin);
  await restarted.pump(); await f.open().pump();
  const admitted = JSON.parse(readFileSync(file, 'utf8')).watches.filter((w: { id: string }) => w.id.startsWith('executor-job-'));
  assert.deepEqual(admitted.map((w: { timer: { message: string } }) => JSON.parse(w.timer.message.split('\n')[1]).state), ['uncertain', 'succeeded']);
});

test('explicit log inspection can refresh after a missing executor reply without resubmitting the run', async t => {
  const f = setup(t), jobs = f.open(), { job_id } = JSON.parse(jobs.call(run, origin));
  await jobs.pump();
  const log = { action: 'log', job_id };
  jobs.call(log, origin); await jobs.pump();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
  jobs.call(log, origin); await jobs.pump();
  assert.deepEqual(f.sent.map(m => m.content['riftjack.executor_request'].action), ['run', 'log', 'log']);
  assert.notEqual(f.sent[1].txn, f.sent[2].txn);
});

for (const phase of ['before encryption', 'before send'] as const) {
  test('shutdown during room authorization ' + phase + ' preserves the submission for restart', async t => {
    const f = setup(t), jobs = f.open();
    let stopping = false, encrypted = 0;
    const encrypt = f.io.encrypt;
    f.io.encrypt = async (...args) => { encrypted++; return encrypt(...args); };
    f.io.stopping = () => stopping;
    f.io.roomAllowed = async () => {
      if (phase === 'before encryption' || encrypted > 0) stopping = true;
      return true;
    };
    const { job_id } = JSON.parse(jobs.call(run, origin));
    await jobs.pump();
    assert.equal(stopping, true);
    assert.equal(encrypted, phase === 'before encryption' ? 0 : 1);
    assert.equal(f.sent.length, 0);
    stopping = false;
    f.io.roomAllowed = async () => true;
    await f.open().pump();
    assert.equal(encrypted, 1);
    assert.deepEqual(f.sent.map(m => m.content['riftjack.executor_request'].jobId), [job_id]);
  });
}

test('a pending restart blocks outgoing jobs and retains incoming completions across restart', async t => {
  const f = setup(t), jobs = f.open(), { job_id } = JSON.parse(jobs.call(run, origin));
  await jobs.pump();
  jobs.call({ ...run, request_id: 'later' }, origin);
  f.io.stopping = () => true;
  await jobs.pump();
  assert.equal(f.sent.length, 1);
  assert.throws(() => jobs.call(run, origin), /stopping/);
  const backgroundFile = join(f.dir, 'background.json');
  const tasks = new BackgroundTasks(backgroundFile, f.workspace);
  f.io.notify = (id, target, text) => tasks.notify(id, target, text, { group: id, progress: false });
  await jobs.receive(room, { type: 'm.room.message', sender: host, event_id: '$complete', content: { msgtype: 'm.text',
    'riftjack.executor_observation': { ...f.sent[0].content['riftjack.executor_request'], request: '$submission', sequence: 3, state: 'succeeded' },
    'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' } } });
  f.io.stopping = () => false;
  assert.equal(JSON.parse(f.open().call({ action: 'status', job_id }, origin)).state, 'succeeded');
  let resumed = false;
  await new BackgroundTasks(backgroundFile, f.workspace).pump({ valid: () => true, report: err => { throw err; },
    deliver: async (target, _event, admitted, ready) => {
      assert.equal(target.session, origin.session); assert.ok(ready()); admitted(); resumed = true; return true;
    } });
  assert.equal(resumed, true);
});

function connector(t: TestContext) {
  const f = setup(t), data = join(f.dir, 'data');
  mkdirSync(data);
  const account = { userId: bot, kind: 'codex', name: 'Builder', accessToken: 'fixture', roomId: origin.room };
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([account]));
  const botDir = (id: string) => join(data, 'bots', createHash('sha256').update(id).digest('hex'));
  const dir = botDir(bot);
  mkdirSync(dir, { recursive: true });
  const start = (policy?: string, ...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', new URL('./fixtures/executor-job-routing.ts', import.meta.url).href,
    fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...args], { cwd: f.dir, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, HOME: f.dir, DATA_DIR: data, EXECUTOR_CLIENTS_FILE: policy, RIFTJACK_WORKSPACE: f.workspace,
      MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: human, MATRIX_CONNECTOR_SUPERVISED: '1', WORKER_PORT: '8788' } });
  return { account, dir, data, botDir, start, file: f.file, workspace: f.workspace };
}

test('connector startup protects a relocated retired ledger before the first session write without a policy', t => {
  const f = connector(t), target = join(f.data, 'sessions.json.tmp'), link = join(f.dir, 'executor-jobs.json.retired');
  const ledger = JSON.stringify([{ id: 'old', requestId: run.request_id, origin, outcome: 'succeeded', generation: 'previous' }]);
  writeFileSync(target, ledger);
  symlinkSync(f.data, join(f.workspace, 'alias'));
  symlinkSync(join(f.workspace, 'alias', 'sessions.json.tmp'), link);
  const result = f.start();
  assert.equal(existsSync(join(f.data, 'sessions.json')), false);
  assert.equal(realpathSync.native(link), target);
  assert.equal(readFileSync(link, 'utf8'), ledger);
  assert.ifError(result.error);
  assert.equal(result.status, CONFIG_EXIT_CODE, result.stderr);
});

test('executor bots cannot share an empty store before their journals exist', t => {
  const f = connector(t), other = { ...f.account, userId: '@other:example.com', kind: 'claude' };
  writeFileSync(join(f.data, 'accounts.json'), JSON.stringify([f.account, other]));
  const alias = f.botDir(other.userId), third = f.botDir('@third:example.com');
  symlinkSync(f.dir, alias);
  mkdirSync(third);
  const result = f.start(undefined, '--check-config');
  assert.ifError(result.error);
  assert.equal(result.status, CONFIG_EXIT_CODE, result.stderr);
  const bots = [{ dir: f.dir, kind: 'codex' }, { dir: alias, kind: 'claude' }, { dir: third, kind: 'codex' }];
  assert.throws(() => checkExecutorJournals(f.data, bots, f.dir));
  assert.throws(() => checkExecutorJournals(f.data, bots, alias));
  assert.doesNotThrow(() => checkExecutorJournals(f.data, bots, third));
});

test('a different bot kind cannot share the store that delivers executor notifications', t => {
  const f = connector(t), pi = f.botDir('@pi:example.com'), third = f.botDir('@third:example.com');
  symlinkSync(f.dir, pi);
  mkdirSync(third);
  const bots = [{ dir: f.dir, kind: 'codex' }, { dir: pi, kind: 'pi' }, { dir: third, kind: 'claude' }];
  for (const order of [bots, [...bots].reverse()]) {
    assert.throws(() => checkExecutorJournals(f.data, order));
    assert.throws(() => checkExecutorJournals(f.data, order, pi));
    assert.throws(() => checkExecutorJournals(f.data, order, f.dir));
    assert.doesNotThrow(() => checkExecutorJournals(f.data, order, third));
  }
});

test('offline configuration rejects a relocated executor journal in another bot store', t => {
  const f = connector(t), other = '@other:example.com';
  writeFileSync(join(f.data, 'accounts.json'), JSON.stringify([f.account, { ...f.account, userId: other, kind: 'claude' }]));
  mkdirSync(f.botDir(other));
  const target = join(f.botDir(other), 'run-journal.json.tmp');
  writeFileSync(target, JSON.stringify({ version: 1, jobs: [] }));
  symlinkSync(target, join(f.dir, 'executor-jobs.json'));
  const result = f.start(undefined, '--check-config');
  assert.equal(result.status, CONFIG_EXIT_CODE, result.stderr);
  assert.match(result.stderr, /DATA_DIR/);
});

test('connector startup isolates execution rooms and persists decrypted completions during a pending restart', t => {
  const f = connector(t), dir = f.dir;
  const target = join(f.data, '..', 'jobs.tmp');
  writeFileSync(target, '[]');
  symlinkSync(target, join(dir, 'executor-jobs.json.retired'));
  const result = f.start(f.file);
  assert.ifError(result.error);
  assert.equal(result.status, 75, result.stderr);
  const jobs = JSON.parse(readFileSync(join(dir, 'executor-jobs.json'), 'utf8')).jobs;
  assert.deepEqual(jobs.map((job: { observation?: { state: string } }) => job.observation?.state), ['succeeded']);
  const background = JSON.parse(readFileSync(join(dir, 'background-tasks.json'), 'utf8'));
  assert.deepEqual(background.watches.map((w: typeof origin) => [w.room, w.thread, w.session]), [[origin.room, origin.thread, origin.session]]);
});

for (const kind of ['codex', 'claude', 'grok']) {
  test('offline checks defer an unavailable ' + kind + ' store and still check visible executor links', t => {
    const f = connector(t), offline = { ...f.account, userId: '@offline:example.com', kind };
    writeFileSync(join(f.data, 'accounts.json'), JSON.stringify([offline, f.account]));
    const unavailable = f.botDir(offline.userId);
    symlinkSync(unavailable, unavailable);
    const ledger = join(f.dir, 'executor-jobs.json.retired'), target = join(f.data, '..', 'ledger');
    writeFileSync(target, '[]');
    if (kind === 'grok') symlinkSync(target, ledger);
    const result = f.start(undefined, '--check-config');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /unavailable/i);
    assert.ok(result.stderr.includes(offline.userId));
    assert.ok(!result.stderr.includes(f.account.userId));

    if (kind === 'grok') rmSync(target);
    else {
      const reserved = join(f.data, 'sessions.json.tmp');
      writeFileSync(reserved, '[]');
      symlinkSync(reserved, ledger);
    }
    const invalid = f.start(undefined, '--check-config');
    assert.equal(invalid.status, CONFIG_EXIT_CODE, invalid.stderr);
    assert.match(invalid.stderr, kind === 'grok' ? /ENOENT|dangling/i : /dedicated/);
  });
}

test('a temporarily inaccessible ledger target defers its owner without disabling unrelated accounts', t => {
  const f = connector(t), other = f.botDir('@other:example.com'), third = f.botDir('@third:example.com');
  const volume = join(other, 'archives');
  mkdirSync(volume, { recursive: true });
  mkdirSync(third);
  const bots = [{ dir: f.dir, kind: 'codex' }, { dir: other, kind: 'claude' }, { dir: third, kind: 'codex' }];
  writeFileSync(join(volume, 'ledger'), '[]');
  symlinkSync(join(volume, 'ledger'), join(f.dir, 'executor-jobs.json.retired'));
  const stat = fs.statSync;
  const blocked = t.mock.method(fs, 'statSync', new Proxy(stat, {
    apply(target, self, args) {
      if (args[0] === volume) throw Object.assign(new Error('Unavailable'), { code: 'EACCES' });
      return Reflect.apply(target, self, args);
    },
  }));
  syncBuiltinESMExports();
  try {
    assert.ok(checkExecutorJournals(f.data, bots).unavailable.has(f.dir));
    assert.throws(() => checkExecutorJournals(f.data, bots, f.dir), { code: 'EACCES' });
    assert.doesNotThrow(() => checkExecutorJournals(f.data, bots, third));
  } finally { blocked.mock.restore(); syncBuiltinESMExports(); }
  assert.doesNotThrow(() => checkExecutorJournals(f.data, bots, f.dir));
});

test('a late conflict blocks its participants without blocking an unrelated retry', t => {
  const f = connector(t), returning = f.botDir('@returning:example.com'), third = f.botDir('@third:example.com');
  const volume = join(f.dir, 'volume');
  mkdirSync(volume);
  mkdirSync(third);
  const bots = [{ dir: f.dir, kind: 'codex' }, { dir: returning, kind: 'grok' }, { dir: third, kind: 'claude' }];
  const target = join(volume, 'run-journal.json.tmp');
  writeFileSync(target, '[]');
  symlinkSync(target, join(f.dir, 'executor-jobs.json.retired'));
  symlinkSync(volume, returning);
  assert.throws(() => checkExecutorJournals(f.data, bots, returning), /dedicated/);
  assert.throws(() => checkExecutorJournals(f.data, bots, f.dir), /dedicated/);
  assert.doesNotThrow(() => checkExecutorJournals(f.data, bots, third));
  rmSync(target);
  assert.throws(() => checkExecutorJournals(f.data, bots));
  assert.doesNotThrow(() => checkExecutorJournals(f.data, bots, third));
});

test('executor relocation checks every file link and keeps bot ledgers independent', t => {
  const f = connector(t), other = f.botDir('@other:example.com');
  mkdirSync(other);
  const check = () => checkExecutorJournals(f.data, [{ dir: f.dir, kind: 'codex' }, { dir: other, kind: 'claude' }]);
  const volume = join(f.dir, 'volume'), ledger = join(volume, 'ledger');
  mkdirSync(join(volume, 'current'), { recursive: true });
  writeFileSync(ledger, '[]');
  symlinkSync(join(volume, 'current'), join(f.dir, 'link'));
  symlinkSync('link/../ledger', join(f.dir, 'executor-jobs.json.retired'));
  const second = join(other, 'executor-jobs.json.retired');
  assert.doesNotThrow(check);
  symlinkSync(ledger, second);
  assert.throws(check, /separate/);
  rmSync(second);
  linkSync(ledger, second);
  assert.throws(check, /separate/);
  rmSync(second);
  const scratch = join(f.data, 'sessions.json.tmp');
  symlinkSync(ledger, scratch);
  symlinkSync(scratch, second);
  assert.throws(check, /dedicated/);
});

test('offline executor config tolerates a missing bot workspace and rejects policy inside an available one', t => {
  const f = setup(t);
  const data = join(f.dir, 'data'); mkdirSync(data);
  const account = { userId: bot, kind: 'codex', name: 'Builder', accessToken: 'fixture' };
  const helper = join(f.dir, 'branch-helper');
  writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const check = (workspace: string, helperPath = helper) => {
    writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ ...account, workspace }]));
    return spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], { encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: human,
        DATA_DIR: data, EXECUTOR_CLIENTS_FILE: f.file, ...(helperPath && { TASK_BRANCH_HELPER: helperPath }), RIFTJACK_WORKSPACE: f.workspace } });
  };
  const missing = check(join(f.dir, 'missing'));
  assert.equal(missing.status, 0, missing.stderr);
  const other = join(f.dir, 'other');
  mkdirSync(other);
  const outside = join(f.dir, 'outside-link'), workspaceLink = join(other, 'helper-link');
  symlinkSync(helper, outside);
  const linked = check(other, outside);
  assert.equal(linked.status, 0, linked.stderr);
  symlinkSync(helper, workspaceLink);
  const throughWorkspace = join(f.dir, 'workspace-link');
  symlinkSync(workspaceLink, throughWorkspace);
  assert.notEqual(check(other, throughWorkspace).status, 0);
  const localHelper = join(other, 'helper');
  writeFileSync(localHelper, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const denied = check(other, localHelper);
  assert.notEqual(denied.status, 0); assert.match(denied.stderr, /TASK_BRANCH_HELPER/);
  linkSync(helper, join(other, 'alias'));
  const hardLinked = check(other);
  assert.notEqual(hardLinked.status, 0); assert.match(hardLinked.stderr, /single-link/);
  rmSync(join(other, 'alias'));
  const exposed = check(f.dir, '');
  assert.notEqual(exposed.status, 0); assert.match(exposed.stderr, /outside every agent workspace/);
});

test('a relocated executor journal keeps its link and uses the original ledger across rotation', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json'), target = join(f.dir, 'volume', 'relocated-jobs.json');
  const empty = JSON.stringify({ version: 1, jobs: [] });
  mkdirSync(join(f.dir, 'volume', 'current'), { recursive: true });
  symlinkSync(join(f.dir, 'volume', 'current'), join(f.dir, 'link'));
  symlinkSync('link/../relocated-jobs.json', file);
  const sibling = join(f.dir, 'relocated-jobs.json');
  writeFileSync(sibling, empty);
  writeFileSync(target, empty);
  const admitted = JSON.parse(f.open().call(run, origin));
  assert.equal(realpathSync.native(file), realpathSync.native(target));
  assert.equal(readFileSync(sibling, 'utf8'), empty);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).jobs[0].id, admitted.job_id);
  assert.deepEqual(JSON.parse(f.open().call(run, origin)), admitted);

  const old = { id: admitted.job_id, requestId: run.request_id, origin, outcome: 'uncertain', generation: 'previous' };
  writeFileSync(file + '.retired', JSON.stringify([old]));
  assert.throws(f.open, /rotation/i);
  writeFileSync(target, empty);
  const reopened = f.open();
  assert.equal(JSON.parse(reopened.call({ action: 'status', job_id: old.id }, origin)).state, 'archived');
  assert.throws(() => reopened.call(run, { ...origin, session: 'new' }), /archived/);
});

test('a relocated ledger can occupy the temporary name beside a relocated journal', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json'), target = join(f.dir, 'volume', 'jobs');
  mkdirSync(join(f.dir, 'volume'));
  writeFileSync(target, JSON.stringify({ version: 1, jobs: [] }));
  const old = { id: 'old', requestId: 'earlier', origin, outcome: 'succeeded', generation: 'previous' };
  writeFileSync(target + '.tmp', JSON.stringify([old]));
  symlinkSync(target, file);
  symlinkSync(target + '.tmp', file + '.retired');
  const admitted = JSON.parse(f.open().call(run, origin));
  assert.equal(realpathSync.native(file), target);
  assert.equal(realpathSync.native(file + '.retired'), target + '.tmp');
  const resumed = f.open();
  assert.deepEqual(JSON.parse(resumed.call(run, origin)), admitted);
  assert.equal(JSON.parse(resumed.call({ action: 'status', job_id: old.id }, origin)).outcome, old.outcome);
});

test('background startup preserves a retired ledger relocated beside the background journal', t => {
  const f = setup(t), file = join(f.dir, 'background-tasks.json'), target = join(f.dir, 'volume', 'tasks');
  mkdirSync(join(f.dir, 'volume'));
  writeFileSync(target, JSON.stringify({ version: 1, watches: [] }));
  symlinkSync(target, file);
  const old = { id: 'old', requestId: run.request_id, origin, outcome: 'succeeded', generation: 'previous' };
  writeFileSync(target + '.tmp', JSON.stringify([old]));
  symlinkSync(target + '.tmp', join(f.dir, 'jobs.json.retired'));
  new BackgroundTasks(file, f.workspace);
  const jobs = f.open();
  assert.equal(JSON.parse(jobs.call({ action: 'status', job_id: old.id }, origin)).outcome, old.outcome);
  assert.throws(() => jobs.call(run, origin), /archived/);
});

for (const name of ['jobs.json', 'jobs.json.retired']) {
  test('startup rejects a dangling executor journal link at ' + name, t => {
    const f = setup(t);
    symlinkSync(join(f.dir, 'missing'), join(f.dir, name));
    assert.throws(f.open, { code: 'ENOENT' });
    assert.throws(() => ExecutorJobs.open('independent', join(f.dir, 'jobs.json'), bot, 'codex', undefined, human, f.io), { code: 'ENOENT' });
  });
}

test('with no executor policy, only saved jobs need room routing', t => {
  const f = setup(t);
  const withoutPolicy = () => ExecutorJobs.open('independent', join(f.dir, 'jobs.json'), bot, 'codex', undefined, human, f.io);
  assert.equal(withoutPolicy(), undefined);
  f.open().call(run, origin);
  const restored = withoutPolicy();
  assert.ok(restored && restored.executionRoom(room));
  assert.equal(restored.permitted(human), false);
});

test('switching to a linked session validates rotation without activating the executor client', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json');
  const live = JSON.parse(f.open().call(run, origin));
  const linked = () => ExecutorJobs.open('linked', file, bot, 'codex', f.policy, human, f.io);
  assert.equal(linked(), undefined);
  const old = { id: live.job_id, requestId: run.request_id, origin, outcome: 'succeeded', generation: 'previous' };
  writeFileSync(file + '.retired', JSON.stringify([old]));
  assert.throws(linked, /rotation/i);
  writeFileSync(file, JSON.stringify({ version: 1, jobs: [] }));
  assert.equal(linked(), undefined);
  writeFileSync(file + '.retired', JSON.stringify([old, old]));
  assert.throws(linked, /duplicate/i);
});

test('startup checks the identity and disposition of each archived receipt', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json.retired');
  const row = { id: 'job-1', requestId: 'original', origin: jobOrigin(), outcome: 'uncertain', generation: 'previous' };
  for (const records of [{}, [{ ...row, requestId: 'invalid id' }], [{ ...row, outcome: '' }], [{ ...row, generation: '' }],
    ...[{ session: undefined }, { key: undefined }, { thread: '' }, { thread: undefined }, { thread: '$other' },
      { room: '!other:example.com' }, { sender: '@other:example.com' }].map(change => [{ ...row, origin: { ...origin, ...change } }])]) {
    writeFileSync(file, JSON.stringify(records));
    assert.throws(f.open, /Invalid retired/);
  }
  writeFileSync(file, JSON.stringify([row]));
  assert.doesNotThrow(f.open);
});

test('a repeated rotation must leave one disposition per job even when request IDs repeat', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json.retired');
  const old = { id: 'old', requestId: run.request_id, origin, outcome: 'uncertain', generation: 'first' };
  const updated = { ...old, outcome: 'succeeded', generation: 'second' };
  writeFileSync(file, JSON.stringify([old, updated]));
  assert.throws(f.open, /duplicate/i);
  const other = { ...updated, id: 'other' };
  writeFileSync(file, JSON.stringify([old, other]));
  const jobs = f.open();
  for (const receipt of [old, other]) {
    assert.equal(JSON.parse(jobs.call({ action: 'status', job_id: receipt.id }, origin)).outcome, receipt.outcome);
  }
  assert.throws(() => jobs.call(run, origin), /archived/);
});

test('a live request can still be inspected when an older archived job used the same request ID', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json');
  const command = { ...run, argv: ['/bin/echo', 'one', 'two'] };
  const live = JSON.parse(f.open().call(command, origin));
  const retired = { id: 'older-job', requestId: run.request_id, origin, outcome: 'uncertain', generation: 'previous' };
  writeFileSync(file + '.retired', JSON.stringify([retired]));
  // An offline rotation can reserialize retained commands with a different key order.
  const active = JSON.parse(readFileSync(file, 'utf8'));
  active.jobs[0].run = Object.fromEntries(Object.entries(active.jobs[0].run).reverse());
  writeFileSync(file, JSON.stringify(active));
  const journal = readFileSync(file, 'utf8'), jobs = f.open();
  assert.equal(JSON.parse(jobs.call(command, origin)).job_id, live.job_id);
  assert.throws(() => jobs.call({ ...command, argv: ['/bin/echo', 'two', 'one'] }, origin), /bound to a different/);
  assert.equal(readFileSync(file, 'utf8'), journal);
  assert.equal(JSON.parse(jobs.call({ action: 'status', job_id: retired.id }, origin)).state, 'archived');
});

test('rotation preserves diagnostic access for the original session and blocks request replay', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json');
  const live = JSON.parse(f.open().call(run, origin));
  assert.equal(live.request_id, run.request_id);
  assert.equal(live.timeout_seconds, 3600);
  const old = { id: live.job_id, requestId: run.request_id, origin, outcome: 'uncertain', generation: 'previous' };
  writeFileSync(file + '.retired', JSON.stringify([old]));
  assert.throws(f.open, /rotation/i);
  writeFileSync(file, JSON.stringify({ version: 1, jobs: [] }));
  writeFileSync(f.file, JSON.stringify({
    executors: { replacement: '@worker:example.com' }, bots: { [bot]: { grants: { replacement: '!next:example.com' } } },
  }));
  const policy = loadExecutorClients(f.file, f.workspace).get(bot)!;
  const jobs = new ExecutorJobs(file, bot, 'codex', policy, human, f.io);
  const sameSession = { ...origin, event: '$later' }, reset = { ...origin, session: 'new' };
  for (const action of ['status', 'log']) {
    const query = { action, job_id: old.id };
    assert.deepEqual(JSON.parse(jobs.call(query, sameSession)), {
      job_id: old.id, request_id: old.requestId, state: 'archived', outcome: old.outcome, generation: old.generation,
    });
    for (const other of [reset, { ...origin, thread: '$other' }, { ...origin, key: 'other' }]) {
      assert.throws(() => jobs.call(query, other), /No accessible/);
    }
  }
  for (const caller of [sameSession, reset]) assert.throws(() => jobs.call(run, caller), /archived/);
  assert.throws(() => jobs.call({ action: 'cancel', job_id: old.id }, origin));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).jobs, []);
  const next = JSON.parse(jobs.call({ ...run, request_id: 'new-id', timeout_seconds: 90 }, origin));
  assert.equal(next.timeout_seconds, 90);
});

test('a submission warns on reaching eighty percent of client journal capacity', t => {
  const f = setup(t);
  f.open().call(run, origin);
  const file = join(f.dir, 'jobs.json');
  const sample = JSON.parse(readFileSync(file, 'utf8')).jobs[0];
  const jobs = Array.from({ length: 798 }, (_, i) => ({ ...sample, id: 'job-' + i, requestId: 'request-' + i }));
  writeFileSync(file, JSON.stringify({ version: 1, jobs }));
  writeFileSync(file + '.retired', JSON.stringify([{ id: 'old', requestId: 'earlier', origin, outcome: 'succeeded', generation: 'previous' }]));
  const client = f.open();
  const archived = (action: string) => JSON.parse(client.call({ action, job_id: 'old' }, origin));
  assert.equal(JSON.parse(client.call(run, origin)).capacity_warning, undefined);
  for (const action of ['status', 'log']) assert.equal(archived(action).capacity_warning, undefined);
  const receipt = JSON.parse(client.call({ ...run, request_id: 'another' }, origin));
  assert.match(receipt.capacity_warning, /800\/1000/);
  for (const action of ['status', 'log']) assert.equal(archived(action).capacity_warning, receipt.capacity_warning);
});

for (const counter of ['events', 'jobs', 'outbox'] as const) {
  test('executor capacity warning includes the incoming entry at the threshold for ' + counter, async t => {
    const f = setup(t), dir = join(f.dir, 'host'), file = join(dir, 'queue.json');
    const open = () => new ExecutorQueue(dir, host, { workspace: f.workspace, rooms: [room], senders: [bot], mode: 'limited', sudoActions: {} });
    let queue = open();
    const submit = (id: string, cwd = '.') => queue.receive(room, {
      type: 'm.room.message', sender: bot, event_id: '$' + id, origin_server_ts: Date.now(),
      content: { msgtype: 'm.text', body: '!exec ' + host + ' ' + JSON.stringify({ action: 'run', id, argv: run.argv, cwd }),
        'riftjack.executor_request': { action: 'run', jobId: id, token: id } },
    }, async () => true);
    await submit('seed');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const limit = counter === 'events' ? 10000 : 1000, threshold = limit * 0.8;
    const job = saved.jobs[0], reply = saved.outbox[0];
    saved[counter] = Array.from({ length: threshold - 2 }, (_, index) => {
      const id = 'old' + index;
      if (counter === 'events') return '$' + id;
      if (counter === 'jobs') return { ...job, request: { ...job.request, id } };
      return { ...reply, id };
    });
    writeFileSync(file, JSON.stringify(saved));
    queue = open();
    await submit('below');
    await submit('crossing');
    await submit('rejected', 'missing');
    const [below, crossing, rejected] = JSON.parse(readFileSync(file, 'utf8')).outbox.slice(-3);
    const label = { events: 'control messages', jobs: 'jobs', outbox: 'pending replies' }[counter];
    assert.equal(below.observation.detail, undefined);
    assert.ok(crossing.observation.detail.includes(`${threshold}/${limit} ${label}`));
    assert.equal(rejected.observation.state, 'rejected');
    assert.match(rejected.observation.detail, /missing|directory|ENOENT/i);
    assert.ok(rejected.observation.detail.includes(`${counter === 'jobs' ? threshold : threshold + 1}/${limit} ${label}`));
    if (counter === 'events') {
      // Exercise both alignments of a surrogate pair at the detail limit.
      const crypto = await executorCrypto(t, host, bot, room);
      for (const prefix of ['', 'a']) {
        await submit('long' + prefix, prefix + '𐍈'.repeat(240));
        const { body, observation } = JSON.parse(readFileSync(file, 'utf8')).outbox.at(-1);
        assert.ok(observation.detail.length <= 500 && observation.detail.includes('control messages'));
        const encrypted = await crypto.encrypt({ msgtype: 'm.text', body, 'riftjack.executor_observation': observation });
        const result = await crypto.decrypt('$result' + prefix, encrypted);
        assert.equal(result.content['riftjack.executor_observation'].detail, observation.detail);
      }
    }
  });
}

test('a pending restart prevents a task branch operation in an active turn', async t => {
  const f = setup(t), state = new State(join(f.dir, 'sessions.json'));
  let stopping = false, calls = 0, denied = false;
  const bridge = new Bridge({
    botId: bot, kind: 'codex', owner: human, since: 0, timeoutMs: 10000, state, executorJobs: f.open(),
    isPrivateRoom: async () => true, isAuthorized: () => true, isStopping: () => stopping,
    taskBranch: async () => { calls++; return 'published'; }, report: error => { throw error; }, reply: async () => {},
    run: async (_kind, _prompt, key, signal, _sender, _files, _interact, _publish, hooks) => {
      state.update(key, { codex: origin.session });
      stopping = true;
      await assert.rejects(hooks!.executorJobs!({ action: 'publish_task_branch' }, signal), /stopping/);
      denied = true; return 'done';
    },
  });
  t.after(() => bridge.stop());
  await bridge.handle(origin.room, { type: 'm.room.message', sender: human, event_id: '$question', origin_server_ts: Date.now(),
    content: { msgtype: 'm.text', body: 'Publish the task' } });
  assert.equal(calls, 0); assert.ok(denied);
});

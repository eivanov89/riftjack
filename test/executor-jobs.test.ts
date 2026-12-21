import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, realpathSync, renameSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { syncDirectory } from '../scripts/executor-storage.mjs';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { Bridge, sessionKey } from '../src/bridge.js';
import { BackgroundTasks } from '../src/background-tasks.js';
import { State } from '../src/state.js';
import { CONFIG_EXIT_CODE } from '../src/restart.js';
import { configureBallast, DiskBallast } from '../src/disk-ballast.js';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { loadExecutorClients } from '../src/executor-clients.js';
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

function traceJournal(t: TestContext, f: ReturnType<typeof setup>, full: (stage: 'rename' | 'directory') => boolean) {
  const events: string[] = [];
  const journalDir = fs.statSync(f.dir, { bigint: true });
  const { renameSync, fsyncSync } = fs;
  const noSpace = () => {
    events.push('ENOSPC');
    throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
  };
  const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const journal = to === join(f.dir, 'jobs.json');
    if (journal && full('rename')) noSpace();
    renameSync(from, to);
    if (journal) events.push('rename');
  });
  const flush = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    const stat = fs.fstatSync(fd, { bigint: true });
    const directory = stat.isDirectory();
    if (directory && (stat.dev !== journalDir.dev || stat.ino !== journalDir.ino)) return fsyncSync(fd);
    if (directory && full('directory')) noSpace();
    fsyncSync(fd);
    events.push(directory ? 'directory' : 'file');
  });
  syncBuiltinESMExports();
  t.after(() => { flush.mock.restore(); rename.mock.restore(); syncBuiltinESMExports(); });
  const send = f.io.send;
  f.io.send = async (...args) => { events.push('send'); return send(...args); };
  return events;
}

for (const failure of ['rename', 'directory'] as const) {
  const retry = failure === 'rename' ? 'replacement' : 'only directory sync';
  test(`run retries ${retry} after releasing the reserve and reuses the saved job`, async t => {
    const f = setup(t);
    const ballast = new DiskBallast(f.dir, 1, () => 10 * 1024 ** 3);
    await ballast.maintain();
    assert.equal(ballast.remaining, 1);
    configureBallast(ballast);
    t.after(() => configureBallast());
    const events = traceJournal(t, f, stage => stage === failure && ballast.remaining > 0);
    const job = JSON.parse(f.open().call(run, origin));
    assert.deepEqual(events, failure === 'rename'
      ? ['file', 'ENOSPC', 'file', 'rename', 'directory']
      : ['file', 'rename', 'ENOSPC', 'directory']);
    assert.equal(ballast.remaining, 0);

    const resumed = f.open();
    assert.deepEqual(JSON.parse(resumed.call(run, origin)), job);
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'jobs.json'), 'utf8')).jobs.length, 1);
    await resumed.pump();
    await resumed.pump();
    assert.deepEqual(f.sent.map(s => s.content['riftjack.executor_request'].jobId), [job.job_id]);
  });
}

for (const failures of [2, 3, 4]) {
  test('run waits for a successful directory sync across restarts after ' + failures + ' failures', async t => {
    const f = setup(t);
    let full = true;
    const events = traceJournal(t, f, stage => stage === 'directory' && full);
    // Flushing the workspace must neither consume a journal fault nor count as recovery.
    syncDirectory(f.workspace);
    assert.equal(events.length, 0);

    const journal = () => JSON.parse(readFileSync(join(f.dir, 'jobs.json'), 'utf8')).jobs;
    assert.throws(() => f.open().call(run, origin), /journal write failed/);
    const id = journal()[0].id;
    assert.equal(f.sent.length, 0);

    // A rename can leave the job, ciphertext and finally the uncertain marker
    // readable on successive restarts without any successful directory sync.
    for (let i = 1; i < failures; i++) {
      const client = f.open();
      assert.equal(JSON.parse(client.call(run, origin)).job_id, id);
      await assert.rejects(client.pump(), /journal write failed/);
      assert.equal(f.sent.length, 0);
    }
    assert.equal(events.filter(event => event === 'ENOSPC').length, failures);

    full = false;
    const restart = events.length;
    const recovered = f.open();
    const receipt = JSON.parse(recovered.call(run, origin));
    assert.equal(receipt.job_id, id);
    assert.equal(receipt.state, failures === 2 ? 'pending_submission' : 'send_uncertain');
    await recovered.pump();
    await recovered.pump();
    const throughSend = events.slice(restart, events.indexOf('send') + 1);
    assert.deepEqual(throughSend, receipt.state === 'send_uncertain'
      ? ['directory', 'send']
      : ['file', 'rename', 'directory', 'send']);
    assert.deepEqual(f.sent.map(s => s.content['riftjack.executor_request'].jobId), [id]);
    assert.equal(journal().length, 1);
  });
}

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

test('login rejects a linked journal before the background writer can replace its target', t => {
  const f = connector(t), other = { ...f.account, userId: '@other:example.com' };
  const dir = f.botDir(other.userId), background = join(f.workspace, 'background');
  mkdirSync(dir);
  writeFileSync(join(f.data, 'accounts.json'), JSON.stringify([other, f.account]));
  writeFileSync(background, JSON.stringify({ version: 1, watches: [] }));
  symlinkSync(background, join(dir, 'background-tasks.json'));
  const journal = join(dir, 'executor-jobs.json'), bytes = JSON.stringify({ version: 1, jobs: [] });
  writeFileSync(background + '.tmp', bytes);
  symlinkSync(background + '.tmp', journal);
  const result = f.start(f.file);
  assert.ifError(result.error);
  assert.equal(result.status, 75, result.stderr); // The other login can still complete its run and restart.
  assert.equal(readFileSync(journal, 'utf8'), bytes);
});

test('connector startup isolates execution rooms and persists decrypted completions during a pending restart', t => {
  const f = connector(t), dir = f.dir;
  const result = f.start(f.file);
  assert.ifError(result.error);
  assert.equal(result.status, 75, result.stderr);
  const jobs = JSON.parse(readFileSync(join(dir, 'executor-jobs.json'), 'utf8')).jobs;
  assert.deepEqual(jobs.map((job: { observation?: { state: string } }) => job.observation?.state), ['succeeded']);
  const background = JSON.parse(readFileSync(join(dir, 'background-tasks.json'), 'utf8'));
  assert.deepEqual(background.watches.map((w: typeof origin) => [w.room, w.thread, w.session]), [[origin.room, origin.thread, origin.session]]);
});

test('offline executor config tolerates a missing bot workspace and rejects policy inside an available one', t => {
  const f = setup(t);
  const data = join(f.dir, 'data'); mkdirSync(data);
  const account = { userId: bot, kind: 'codex', name: 'Builder', accessToken: 'fixture' };
  const check = (workspace: string) => {
    writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ ...account, workspace }]));
    return spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], { encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: human,
        DATA_DIR: data, EXECUTOR_CLIENTS_FILE: f.file, RIFTJACK_WORKSPACE: f.workspace } });
  };
  const missing = check(join(f.dir, 'missing'));
  assert.equal(missing.status, 0, missing.stderr);
  const exposed = check(f.dir);
  assert.notEqual(exposed.status, 0); assert.match(exposed.stderr, /outside every agent workspace/);
});

function retiredDigest(journal: string) {
  return createHash('sha256').update(readFileSync(journal + '.retired')).digest('hex');
}

test('an unreadable configured registry stops validation without requesting a rollback', t => {
  const f = connector(t), registry = join(f.data, 'accounts.json');
  rmSync(registry);
  symlinkSync(registry, registry);
  for (const result of [f.start(f.file), f.start(undefined, '--check-config')]) {
    assert.ifError(result.error);
    assert.equal(result.status, CONFIG_EXIT_CODE, result.stderr);
  }
  assert.equal(existsSync(join(f.data, 'sessions.json')), false);
});

test('a pruned journal rejects a missing or stale ledger across rotations and subsequent saves', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json'), ledger = file + '.retired';
  const rotate = (generation: string) => {
    const job = JSON.parse(f.open().call({ ...run, request_id: generation }, origin));
    const previous = existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8')) : [];
    previous.push({ id: job.job_id, requestId: generation, origin, outcome: 'succeeded', generation });
    writeFileSync(ledger, JSON.stringify(previous) + '\n');
    writePrunedJournal(file);
    return readFileSync(ledger);
  };
  const first = rotate('first'), second = rotate('second');
  const retry = () => f.open().call({ ...run, request_id: 'second' }, origin);
  assert.throws(retry, /archived/);
  const pruned = readFileSync(file);
  writeFileSync(ledger, first);
  assert.throws(retry, /ledger/i);
  rmSync(ledger);
  assert.throws(retry, /ledger/i);
  assert.deepEqual(readFileSync(file), pruned);
  writeFileSync(ledger, second);
  f.open().call(run, origin);
  assert.throws(retry, /archived/);
  writeFileSync(ledger, first);
  assert.throws(retry, /ledger/i);
});

test('offline checks validate rotation without an executor policy and leave both files untouched', t => {
  const f = connector(t), file = join(f.dir, 'executor-jobs.json'), ledger = file + '.retired';
  const check = (status: number) => {
    const before = readFileSync(file);
    const result = f.start(undefined, '--check-config');
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(readFileSync(file), before);
  };
  writeFileSync(file, JSON.stringify({ version: 1, jobs: [] }));
  check(0);
  assert.equal(existsSync(ledger), false);
  const old = { id: 'one', requestId: 'earlier', origin, outcome: 'succeeded', generation: 'first' };
  const full = JSON.stringify([old, { ...old, id: 'two', requestId: 'later', generation: 'second' }]);
  writeFileSync(ledger, full);
  writePrunedJournal(file);
  check(0);
  assert.equal(readFileSync(ledger, 'utf8'), full);
  const stale = JSON.stringify([old]);
  writeFileSync(ledger, stale);
  check(CONFIG_EXIT_CODE);
  assert.equal(readFileSync(ledger, 'utf8'), stale);
  rmSync(ledger);
  check(CONFIG_EXIT_CODE);
  assert.equal(existsSync(ledger), false);
  // The launcher leaves journal recovery to each account's own login.
  const preflight = f.start(undefined, '--prepare-start');
  assert.ifError(preflight.error);
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.equal(existsSync(join(f.data, 'sessions.json')), false);
});

test('a rotated journal stays unreadable to version 1 clients after a new job is saved', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json');
  writeFileSync(file + '.retired', JSON.stringify([
    { id: 'old', requestId: 'earlier', origin, outcome: 'succeeded', generation: 'first' },
  ]));
  writePrunedJournal(file);
  f.open().call(run, origin);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.retiredSha256, retiredDigest(file));
  writeFileSync(file, JSON.stringify({ ...saved, version: 1 }));
  assert.throws(f.open, /journal/i);
  rmSync(file + '.retired');
  writeFileSync(file, JSON.stringify({ ...saved, retiredSha256: undefined }));
  assert.throws(f.open, /journal/i);
});

test('a journal that has never been rotated needs no retired ledger', t => {
  const f = setup(t);
  const first = f.open().call(run, origin);
  assert.equal(f.open().call(run, origin), first);
  assert.equal(existsSync(join(f.dir, 'jobs.json.retired')), false);
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'jobs.json'), 'utf8')).version, 1);
});

function writePrunedJournal(file: string, jobs: unknown[] = []) {
  writeFileSync(file, JSON.stringify({ version: 2, jobs, retiredSha256: retiredDigest(file) }));
}

test('moving an entire bot directory keeps the journal and ledger together', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json');
  const volume = f.dir + '-volume';
  t.after(() => rmSync(volume, { recursive: true, force: true }));
  const live = JSON.parse(f.open().call(run, origin));
  writeFileSync(file + '.retired', JSON.stringify([
    { id: live.job_id, requestId: run.request_id, origin, outcome: 'succeeded', generation: 'first' },
  ]));
  writePrunedJournal(file);
  renameSync(f.dir, volume);
  symlinkSync(volume, f.dir);
  assert.throws(() => f.open().call(run, origin), /archived/);
  const next = JSON.parse(f.open().call({ ...run, request_id: 'next' }, origin));
  assert.equal(JSON.parse(readFileSync(join(volume, 'jobs.json'), 'utf8')).jobs[0].id, next.job_id);
  assert.throws(() => f.open().call(run, origin), /archived/);
});

for (const name of ['jobs.json', 'jobs.json.retired']) {
  test('executor storage rejects individual file links at ' + name, t => {
    const f = setup(t), file = join(f.dir, name), target = join(f.dir, 'other');
    symlinkSync(target, file);
    assert.throws(f.open, /regular file/i);
    writeFileSync(target, name.endsWith('.retired') ? '[]' : JSON.stringify({ version: 1, jobs: [] }));
    assert.throws(f.open, /regular file/i);
    rmSync(file);
    linkSync(target, file);
    assert.throws(f.open, /regular file/i);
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
  writePrunedJournal(file);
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
  assert.throws(f.open, /rotation/i);
  writePrunedJournal(join(f.dir, 'jobs.json'));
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
  writePrunedJournal(join(f.dir, 'jobs.json'));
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
  writePrunedJournal(file, active.jobs);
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
  writePrunedJournal(file, JSON.parse(readFileSync(file, 'utf8')).jobs);
  assert.throws(f.open, /rotation/i);
  writePrunedJournal(file);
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
  writeFileSync(file + '.retired', JSON.stringify([{ id: 'old', requestId: 'earlier', origin, outcome: 'succeeded', generation: 'previous' }]));
  writePrunedJournal(file, jobs);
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

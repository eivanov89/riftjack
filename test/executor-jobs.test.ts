import { configForWorkspace } from '../src/workspace.js';
import { loadConfig } from '../src/config.js';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, realpathSync, renameSync, symlinkSync, mkdtempSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { MessageMatrixClient } from '../src/message-matrix-client.js';
import { MatrixStorage } from '../src/matrix-storage.js';
import { TaskWorkflows } from '../src/task-workflows.js';
import { Bridge, sessionKey } from '../src/bridge.js';
import { BackgroundTasks } from '../src/background-tasks.js';
import { State } from '../src/state.js';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { loadTaskPolicies, resolveTaskProfiles } from '../src/task-policy.js';
import { loadExecutorClients } from '../src/executor-clients.js';
import { executorCrypto } from './fixtures/executor-crypto.js';
import { executorObservation } from '../src/executor-protocol.js';
import { ExecutorQueue, type ExecutorPost } from '../src/executor-queue.js';

const human = '@alice:example.com', host = '@executor:example.com';
const bot = '@builder:example.com', room = '!build:example.com';
const origin = { membership:'$state3', room: '!dm:example.com', sender: human, key: 'conversation', thread: '$thread', session: 'native', event: '$input' };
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
    send: async (_, txn, ciphertext: any, guard) => {
      if (!guard.stillPending() || await guard.authorize() === false || !guard.stillPending()) return false;
      sent.push({txn, content:ciphertext.fixture});
      return '$submission';
    },
    notify: (id, target, text) => { if (failNotify) throw Error('disk full'); notices.push({ id, target: target as typeof origin, text }); },
  };
  const open = () => new ExecutorJobs(join(dir, 'jobs.json'), bot, 'codex', policy, human, io);
  return { dir, file, config, workspace, open, sent, notices, io, revoke: () => { allowed = false; }, failNotify: (v: boolean) => { failNotify = v; } };
}
const checkStages = ['owner', 'succeeded'].map(after => ({after, action:'supervised_run', executor:'build',
  argv:['/bin/echo','{revision}'], timeoutSeconds:60}));
function checkProfiles(f: ReturnType<typeof setup>) {
  return resolveTaskProfiles(new Map([['check',{stages:checkStages}]]), loadExecutorClients(f.file, f.workspace).get(bot));
}

test('a relocated executor journal persists submissions at the configured target', t => {
  const f = setup(t), file = join(f.dir, 'jobs.json'), target = join(f.dir, 'relocated-jobs.json');
  writeFileSync(target, JSON.stringify({version:1, jobs:[]}));
  symlinkSync(target, file);
  const admitted = JSON.parse(f.open().call(run, origin));
  assert.equal(realpathSync(file), target);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).jobs[0].id, admitted.job_id);
  assert.deepEqual(JSON.parse(f.open().call(run, origin)), admitted);
});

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

for (const supervised of [false, true]) test('full background queue defers ' +
  (supervised ? 'supervised' : 'ordinary') + ' observations across restart until capacity returns', async t => {
  const f = setup(t), jobs = f.open(), file = join(f.dir, 'background.json');
  const tasks = new BackgroundTasks(file, f.workspace);
  for (let i = 0; i < 100; i++) tasks.notify('fill-' + i, origin, 'pending', { group: 'fill', progress: false });
  f.io.notify = (id, target, text) => tasks.notify(id, target, text, { group: id, progress: false });
  if (supervised) {
    const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
    f.io.taskAllowed = flow.permitsJob.bind(flow);
    flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
    await flow.pump(jobs);
  } else jobs.call(run, origin);
  await jobs.pump();
  const observe = (sequence: number, state: string) => jobs.receive(room, { type: 'm.room.message', sender: host, event_id: '$reply' + sequence,
    content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' },
      'riftjack.executor_observation': { ...f.sent[0].content['riftjack.executor_request'], request: '$submission', sequence, state } } });
  await observe(1, 'uncertain'); await observe(2, 'succeeded');
  const restarted = f.open();
  await restarted.pump();
  const job_id = f.sent[0].content['riftjack.executor_request'].jobId;
  assert.equal(JSON.parse(restarted.call({action:'status',job_id}, origin)).state, 'succeeded');
  tasks.cancelNotifications('fill', origin);
  await restarted.pump(); await f.open().pump();
  const admitted = JSON.parse(readFileSync(file, 'utf8')).watches.filter((w: { id: string }) => w.id.startsWith('executor-job-'));
  if (supervised) {
    assert.equal(admitted.length, 2);
    assert.match(admitted[0].timer.message, /uncertain/);
    assert.match(admitted[1].timer.message, /succeeded/);
    assert.ok(admitted.every((w: {timer:{deliver:string}}) => w.timer.deliver === 'room'));
  } else {
    assert.deepEqual(admitted.map((w: {timer:{message:string}}) => JSON.parse(w.timer.message.split('\n')[1]).state), ['uncertain', 'succeeded']);
  }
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

function startupFixture(t: TestContext, tasksEnabled = true) {
  const f = setup(t), data = join(f.dir, 'data');
  const botDir = join(data, 'bots', createHash('sha256').update(bot).digest('hex'));
  mkdirSync(botDir, {recursive:true});
  const accountsFile = join(data, 'accounts.json');
  const account = {userId:bot, kind:'codex', name:'Builder', accessToken:'fixture', roomId:origin.room};
  writeFileSync(accountsFile, JSON.stringify([account]));
  const taskFile = join(f.dir, 'task-policy.json'), emptyPolicy = join(f.dir, 'empty-policy.json');
  if (tasksEnabled) {
    writeFileSync(taskFile, JSON.stringify({[bot]:{check:checkStages}}));
    writeFileSync(emptyPolicy, '{}');
  }
  const taskJournal = join(botDir, 'continuation-tasks.json'), jobsFile = join(botDir, 'executor-jobs.json');
  const firstTask = () => JSON.parse(readFileSync(taskJournal, 'utf8')).tasks[0];
  const instanceEnv = {PATH:process.env.PATH, HOME:f.dir, DATA_DIR:data, CODEX_PATH:join(f.dir, 'absent-codex'), EXECUTOR_CLIENTS_FILE:f.file,
    TASK_CONTINUATION_FILE:tasksEnabled ? taskFile : undefined, RIFTJACK_WORKSPACE:f.workspace, MATRIX_HOMESERVER:'https://matrix.example.com',
    MATRIX_OWNER_ID:human, MATRIX_CONNECTOR_SUPERVISED:'1', WORKER_PORT:'8788'};
  const launch = (env: NodeJS.ProcessEnv = {}, status = 0, args: string[] = []) => {
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
      new URL('./fixtures/executor-job-routing.ts', import.meta.url).href, fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...args], {
      cwd:f.dir, encoding:'utf8', timeout:15000, killSignal:'SIGKILL',
      env:{...instanceEnv, ...env},
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  };
  const migrate = (env: NodeJS.ProcessEnv, status: number) => {
    writeFileSync(join(f.dir, '.env'), '');
    // This offline instance has no supervisor. Supply its empty process list.
    const bin = join(f.dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 0\n', {mode:0o700});
    const script = fileURLToPath(new URL('../scripts/start-connector.sh', import.meta.url));
    const result = spawnSync('/bin/sh', [script, '--migrate-task-queues'], {
      cwd:f.dir, encoding:'utf8', timeout:15000, killSignal:'SIGKILL',
      env:{...instanceEnv, ...env, PATH:bin + ':' + process.env.PATH},
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
  };
  return {...f, data, botDir, accountsFile, account, emptyPolicy, taskJournal, jobsFile, firstTask, launch, migrate};
}

function ownerSession(data: string) {
  const key = sessionKey(origin.room, {sender:human, type:'m.room.message'});
  new State(join(data, 'sessions.json')).update(key, {codex:origin.session});
  return {bot, sender:human, room:origin.room, key, session:origin.session, membership:'$state3'};
}

async function queuedFinalStage(t: TestContext) {
  const f = startupFixture(t), scope = ownerSession(f.data), revision = 'a'.repeat(40);
  const flow = new TaskWorkflows(f.taskJournal, bot, human, checkProfiles(f), () => true);
  const jobs = new ExecutorJobs(f.jobsFile, bot, 'codex', loadExecutorClients(f.file, f.workspace).get(bot), human, f.io);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/test ' + revision, scope, '$prepare');
  await flow.pump(jobs);
  await jobs.pump();
  const operation = f.sent[0].content['riftjack.executor_request'];
  await jobs.receive(room, {type:'m.room.message', sender:host, event_id:'$stage-completed', content:{
    msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
    'riftjack.executor_observation':{...operation, request:'$submission', sequence:1, state:'succeeded'},
  }});
  await flow.pump(jobs);
  const pending = JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs;
  assert.equal(f.firstTask().cursor, 2);
  assert.equal(f.firstTask().source, pending[1].id);
  assert.equal(pending[1].ops[0].request, undefined);
  return f;
}

test('connector startup isolates execution rooms and persists decrypted completions during a pending restart', t => {
  const f = startupFixture(t);
  ownerSession(f.data);
  f.launch({}, 75);
  const tasks = JSON.parse(readFileSync(f.taskJournal, 'utf8')).tasks;
  assert.deepEqual(tasks.map((task: {profile: string; revoked: boolean}) => [task.profile, task.revoked]), [['check', true]]);
  const jobs = JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs;
  assert.deepEqual(jobs.map((job: {observation?: {state: string}}) => job.observation?.state), ['succeeded']);
  const background = JSON.parse(readFileSync(join(f.botDir, 'background-tasks.json'), 'utf8'));
  assert.deepEqual(background.watches.map((w: typeof origin) => [w.room, w.thread, w.session]), [[origin.room, origin.thread, origin.session]]);
});

for (const close of [false, true]) {
  test(close ? 'restart processes a first-batch owner close before dispatching task stages' :
    'restart waits for the first committed sync before dispatching task stages', async t => {
    const f = await queuedFinalStage(t), matrix = join(f.botDir, 'matrix.json');
    writeFileSync(matrix, JSON.stringify({syncToken:'caught-up', filter:null, kvStore:{}}));
    const jobs = new ExecutorJobs(f.jobsFile, bot, 'codex', loadExecutorClients(f.file, f.workspace).get(bot), human, f.io);
    const ordinary = JSON.parse(jobs.call(run, origin)).job_id;
    const output = f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'initial-sync', RIFTJACK_FIXTURE_FIRST_SYNC_CLOSE:close ? '1' : undefined});
    const {beforeSync, afterSync} = JSON.parse(output.trim().split('\n').at(-1)!);
    assert.deepEqual(beforeSync, [ordinary], 'only the ordinary job can dispatch before the checkpoint');
    assert.equal(JSON.parse(readFileSync(matrix, 'utf8')).syncToken, close ? 'after-close' : 'caught-up');
    assert.equal(f.firstTask().revoked, close);
    assert.deepEqual(afterSync, close ? [] : [f.firstTask().source]);
  });
}

for (const [control, restart] of [['close', false], ['close', true], ['profiles', true]] as const) {
  const when = restart ? 'after restart' : 'on the next sync';
  test('a delayed owner !task ' + control + ' is recovered before executor dispatch ' + when, async t => {
    const f = await queuedFinalStage(t), pending = f.firstTask().source;
    const env: NodeJS.ProcessEnv = {RIFTJACK_FIXTURE_PENDING_DISPATCH:'delayed-' + control};
    if (restart) {
      const output = f.launch({...env, RIFTJACK_FIXTURE_RESTART_BEFORE_KEY:'1'});
      env.RIFTJACK_FIXTURE_DELAYED_EVENT = output.trim().split('\n').at(-1)!;
      assert.equal(f.firstTask().revoked, false);
    }
    f.launch(env);
    const close = control === 'close';
    assert.equal(f.firstTask().revoked, close);
    const jobs = JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs;
    assert.equal(jobs.find((job:{id:string}) => job.id === pending).ops[0].request, close ? undefined : '$submission');
  });
}

for (const legacy of [false, true]) for (const verb of ['reset', 'cancel']) {
  test('a recovered owner ' + verb + ' stays delayed after disabling tasks' + (legacy ? ' during v1 migration' : ''), async t => {
    // Protect late commands even when there was no grant to revoke.
    const f = !legacy && verb === 'reset' ? startupFixture(t) : await queuedFinalStage(t);
    const env = {RIFTJACK_FIXTURE_PENDING_DISPATCH:'delayed-' + verb};
    const file = join(f.data, 'sessions.json');
    let delayed: string;
    if (legacy) {
      const matrix = new MatrixStorage(join(f.botDir, 'matrix.json'));
      const event_id = '$delayed-control';
      const origin_server_ts = new State(file).messageSince(bot, Date.now());
      delayed = JSON.stringify({type:'m.room.message', sender:human, event_id, origin_server_ts, content:{msgtype:'m.text', body:'!' + verb}});
      matrix.storeValue('riftjack.worker.failed_decryptions.v1', JSON.stringify([{room:origin.room, event:event_id}]));
      matrix.setSyncToken('delayed-control');
      const pending = JSON.parse(readFileSync(f.jobsFile, 'utf8'));
      writeFileSync(f.jobsFile, JSON.stringify({...pending, version:1}));
      f.migrate({TASK_CONTINUATION_FILE:undefined}, 0);
      assert.ok(f.firstTask().revoked);
    } else {
      delayed = f.launch({...env, RIFTJACK_FIXTURE_RESTART_BEFORE_KEY:'1'}).trim().split('\n').at(-1)!;
    }
    const key = sessionKey(origin.room, {sender:human, type:'m.room.message'});
    const state = new State(file);
    state.update(key, {codex:'replacement'});
    if (verb === 'cancel') state.rememberMessage(bot, {room:origin.room, event:{type:'m.room.message', sender:human, event_id:'$new-input',
      origin_server_ts:Date.now(), content:{msgtype:'m.text', body:'new work'}}, feedback:false});
    f.launch({...env, TASK_CONTINUATION_FILE:undefined, RIFTJACK_FIXTURE_DELAYED_EVENT:delayed});
    const restored = new State(file);
    assert.equal(restored.session(key).codex, 'replacement');
    assert.ok(restored.seenMessage(bot, '$delayed-control'));
    if (verb === 'cancel') assert.ok(restored.recoverable(bot).some(m => m.event.event_id === '$new-input'));
  });
}

for (const mode of ['release', 'read-retry', 'admission', 'receipt', 'send-retry'] as const) {
  test('an uncommitted sync batch holds workflow dispatch: ' + mode, async t => {
    const ready = mode === 'admission' || mode === 'receipt';
    const f = ready ? startupFixture(t) : await queuedFinalStage(t);
    if (ready) ownerSession(f.data);
    let ordinary: string | undefined;
    if (mode === 'release' || mode === 'read-retry') {
      const jobs = new ExecutorJobs(f.jobsFile, bot, 'codex', loadExecutorClients(f.file, f.workspace).get(bot), human, f.io);
      ordinary = JSON.parse(jobs.call(run, origin)).job_id;
    }
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'batch-' + mode, RIFTJACK_FIXTURE_ORDINARY_JOB:ordinary});
    assert.equal(f.firstTask().revoked, mode === 'read-retry' || mode === 'receipt');
  });
}

test('a room departure withdraws every session before restart and rejoining requires a fresh owner start', async t => {
  const f = await queuedFinalStage(t), otherRoom = '!other:example.com';
  const state = new State(join(f.data, 'sessions.json'));
  state.update(sessionKey(origin.room, {sender:human, content:{'m.relates_to':{rel_type:'m.thread', event_id:'$thread'}}}), {codex:'thread-session'});
  state.update(sessionKey(otherRoom, {sender:human}), {codex:'other-session'});
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'room-leave'});
  const tasks = () => JSON.parse(readFileSync(f.taskJournal, 'utf8')).tasks as {
    id:string; revoked:boolean; cursor:number; scope:{room:string; session:string};
  }[];
  assert.deepEqual(tasks().map(t => [t.scope.session, t.revoked, t.cursor]), [
    ['native', true, 2], ['thread-session', true, 0], ['other-session', false, 0],
  ]);
  assert.equal(new MatrixStorage(join(f.botDir, 'matrix.json')).getSyncToken(), 'departed');
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'room-rejoin'});
  const [original, thread, unrelated, fresh] = tasks();
  assert.ok(original.revoked && thread.revoked && !unrelated.revoked && !fresh.revoked);
  const jobs = JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs as {
    task:{id:string}; ops:{request?:string}[];
  }[];
  assert.deepEqual(jobs.map(j => [j.task.id, !!j.ops[0].request]), [
    [original.id, true], [original.id, false], [unrelated.id, true], [fresh.id, true],
  ]);
});

test('an owner start records the bot membership at the authenticated command', t => {
  const f = startupFixture(t);
  ownerSession(f.data);
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'membership-start'});
  assert.equal(f.firstTask().scope.membership, '$state3');
});

test('an owner start requires current joined membership and context at the exact event in its room', t => {
  const f = startupFixture(t);
  ownerSession(f.data);
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'membership-uncertain'});
  assert.equal(existsSync(f.taskJournal), false);
});

for (const savedCheckpoint of [true, false]) {
  test('a different bot membership requires a fresh owner start with ' +
    (savedCheckpoint ? 'a saved checkpoint' : 'an initial sync'), async t => {
    const f = await queuedFinalStage(t);
    if (savedCheckpoint) new MatrixStorage(join(f.botDir, 'matrix.json')).setSyncToken('old-membership');
    const jobs = new ExecutorJobs(f.jobsFile, bot, 'codex', loadExecutorClients(f.file, f.workspace).get(bot), human, f.io);
    const ordinary = JSON.parse(jobs.call(run, origin)).job_id;
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'membership-rejoin', RIFTJACK_FIXTURE_MEMBERSHIP:'$next-join'});
    const tasks = JSON.parse(readFileSync(f.taskJournal, 'utf8')).tasks;
    assert.deepEqual(tasks.map((t: {revoked:boolean; scope:{membership:string}}) => [t.revoked, t.scope.membership]),
      [[true, '$state3'], [false, '$next-join']]);
    const queue = JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs;
    assert.equal(queue.find((j: {id:string}) => j.id === ordinary).ops[0].request, '$submission');
    assert.equal(queue[1].ops[0].request, undefined);
  });
}

test('the encrypted submission retry requires the original bot membership', async t => {
  const f = await queuedFinalStage(t);
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'membership-retry'});
  assert.equal(f.firstTask().revoked, true);
});

for (const evidence of ['original source', 'retained receipt', 'previous membership', 'missing receipt'] as const) {
  test('a legacy grant verifies bot membership using its ' + evidence, async t => {
    const f = await queuedFinalStage(t), state = new State(join(f.data, 'sessions.json'));
    const record = JSON.parse(readFileSync(f.taskJournal, 'utf8')), [task] = record.tasks;
    delete task.scope.membership;
    if (evidence === 'original source') {
      task.cursor = 0;
      task.source = '$prepare';
      rmSync(f.jobsFile);
    } else if (evidence !== 'missing receipt') state.completeMessages(bot, ['$prepare']);
    writeFileSync(f.taskJournal, JSON.stringify({version:1, tasks:[{...task, authorization:record.authorizations[task.authorization]}]}));
    f.migrate({}, 0);
    const restored = evidence === 'original source' || evidence === 'retained receipt';
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'recover-membership', RIFTJACK_FIXTURE_EXPECT_RESTORED: restored ? '1' : '',
      RIFTJACK_FIXTURE_OLD_START:evidence === 'previous membership' ? '1' : ''});
    assert.equal(f.firstTask().revoked, !restored);
    assert.equal(f.firstTask().scope.membership, restored ? '$state3' : undefined);
  });
}

for (const fault of ['ciphertext', 'context', 'current state']) {
  test('legacy owner command recovery handles unavailable ' + fault, async t => {
    const f = await queuedFinalStage(t), state = new State(join(f.data, 'sessions.json'));
    const record = JSON.parse(readFileSync(f.taskJournal, 'utf8')), [task] = record.tasks;
    delete task.scope.membership;
    state.completeMessages(bot, ['$prepare']);
    writeFileSync(f.taskJournal, JSON.stringify({version:1, tasks:[{...task, authorization:record.authorizations[task.authorization]}]}));
    f.migrate({}, 0);
    const transient = fault !== 'ciphertext';
    const settings = {RIFTJACK_FIXTURE_PENDING_DISPATCH:'recover-membership', RIFTJACK_FIXTURE_LEGACY_FAULT:fault,
      RIFTJACK_FIXTURE_EXPECT_RESTORED:transient ? '1' : ''};
    const lookups = () => JSON.parse(f.launch(settings).trim().split('\n').at(-1)!).originalLookups;
    assert.equal(lookups(), transient ? 2 : 1);
    assert.equal(f.firstTask().revoked, !transient);
    assert.equal(f.firstTask().scope.membership, transient ? '$state3' : undefined);
    if (!transient) {
      assert.equal(lookups(), 0, 'restart must preserve the failed recovery decision');
      f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'membership-start'});
      const {tasks} = JSON.parse(readFileSync(f.taskJournal, 'utf8'));
      assert.deepEqual(tasks.map((task: {revoked:boolean}) => task.revoked), [true, false]);
    }
  });
}

for (const failedWrite of ['journal', 'checkpoint']) {
  test('room departure survives a failed ' + failedWrite + ' write and replay', async t => {
    const f = startupFixture(t), scope = ownerSession(f.data);
    const workflows = () => new TaskWorkflows(f.taskJournal, bot, human, checkProfiles(f), () => true);
    workflows().command('!task start check feature/test ' + 'a'.repeat(40), scope, '$owner');
    const matrix = join(f.botDir, 'matrix.json');
    new MatrixStorage(matrix).setSyncToken('joined');
    class Client extends MessageMatrixClient {
      run() { return this.startSyncInternal(); }
      protected override async doSync() {
        return {next_batch:'departed', rooms:{leave:{[origin.room]:{}}}};
      }
    }
    const processLeave = async (failCheckpoint: boolean) => {
      const flow = workflows(), storage = new MatrixStorage(matrix);
      if (failCheckpoint) storage.setSyncToken = () => { throw new Error('Checkpoint unavailable'); };
      const client = new Client('https://matrix.example.com', 'fixture', storage);
      client.roomsLeft = rooms => flow.revokeRooms(rooms);
      const failures: Error[] = [];
      client.once('worker.inbox_failure', error => failures.push(error));
      client.checkpointCommitted = () => client.stop();
      await client.run();
      await new Promise(resolve => setImmediate(resolve));
      return failures.map(error => error.message);
    };
    const journalTemp = f.taskJournal + '.tmp';
    if (failedWrite === 'journal') mkdirSync(journalTemp);
    const errors = await processLeave(failedWrite === 'checkpoint');
    assert.equal(errors.length, 1);
    assert.match(errors[0], failedWrite === 'journal' ? /Task journal write failed/ : /Checkpoint unavailable/);
    assert.equal(new MatrixStorage(matrix).getSyncToken(), 'joined');
    assert.equal(f.firstTask().revoked, failedWrite === 'checkpoint');
    if (failedWrite === 'journal') rmdirSync(journalTemp);
    else mkdirSync(journalTemp); // Replaying the durable withdrawal needs no second journal write.
    assert.deepEqual(await processLeave(false), []);
    assert.equal(f.firstTask().revoked, true);
    assert.equal(new MatrixStorage(matrix).getSyncToken(), 'departed');
  });
}

test('restart dispatches an authorized final stage for the exact revision', async t => {
  const f = await queuedFinalStage(t);
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'send'});
});

for (const [control, denied] of [[''], ['!cancel'], ['!reset'], ['!task pause'], ['!task close'], ['!cancel', '403'], ['!task close', '404']]) {
  test('unlinking the original owner DM ' + (control ? 'keeps a queued final stage revoked after ' + control + (denied ? ' with HTTP ' + denied : '') :
    'resumes a queued final stage without cancellation'), async t => {
    const f = await queuedFinalStage(t), links = join(f.data, 'conversation-links.json');
    writeFileSync(links, JSON.stringify({version:1,
      agents:[{bot, owner:human, home:origin.room, session:origin.session}],
      rooms:[{room:'!project:example.com', owner:human, bots:[bot]}],
    }));
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'linked', RIFTJACK_FIXTURE_LINKED_CONTROL:control, RIFTJACK_FIXTURE_DENIED:denied});
    if (denied) {
      assert.equal(new MatrixStorage(join(f.botDir, 'matrix.json')).getSyncToken(), 'after-denial');
      assert.ok(new State(join(f.data, 'sessions.json')).seenMessage(bot, '$after-denial'));
    }
    const revoked = f.firstTask().revoked;
    rmSync(links);
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:control ? 'hold' : 'send'});
    assert.equal(revoked, !!control);
    assert.equal(f.firstTask().revoked, revoked);
    assert.equal(JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs[1].ops[0].request, revoked ? undefined : '$submission');
  });
}

test('an owner close during Matrix retry prevents resending a queued final stage', async t => {
  const f = await queuedFinalStage(t);
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'retry'});
  assert.equal(f.firstTask().revoked, true);
  assert.equal(JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs[1].ops[0].uncertain, undefined);
});

for (const phase of ['dispatch', 'retry', 'admission'] as const) {
  test('a running connector observes grant withdrawal before ' + phase, async t => {
    const f = await queuedFinalStage(t);
    const admitted = JSON.parse(readFileSync(f.taskJournal, 'utf8')).tasks.map((task: {id:string}) => task.id);
    f.launch({RIFTJACK_FIXTURE_STALE_PHASE:phase});
    if (phase === 'admission') {
      assert.equal(JSON.parse(readFileSync(join(f.botDir, 'matrix.json'), 'utf8')).syncToken, 'after-withdrawal');
      assert.deepEqual(JSON.parse(readFileSync(f.taskJournal, 'utf8')).tasks.map((task: {id:string}) => task.id), admitted);
    }
    const operation = JSON.parse(readFileSync(f.jobsFile, 'utf8')).jobs[1].ops[0];
    assert.equal(operation.request, undefined);
    assert.equal(operation.uncertain, undefined);
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'fresh'});
  });
}

for (const removal of ['task support', 'bot profile', 'executor routes', 'writable sandbox'] as const) {
  test('removing ' + removal + ' disables task commands and revokes queued work at startup', async t => {
    const f = await queuedFinalStage(t);
    const disabled = {'task support':{TASK_CONTINUATION_FILE:undefined}, 'bot profile':{TASK_CONTINUATION_FILE:f.emptyPolicy},
      'executor routes':{EXECUTOR_CLIENTS_FILE:''}, 'writable sandbox':{CODEX_SANDBOX:'read-only'}}[removal];
    f.launch({...disabled, RIFTJACK_FIXTURE_PENDING_DISPATCH:'disabled'});
    assert.equal(f.firstTask().revoked, true);
    if (removal === 'writable sandbox') f.launch({CODEX_SANDBOX:'workspace-write', RIFTJACK_FIXTURE_PENDING_DISPATCH:'hold'});
  });
}

test('an unavailable sibling workspace permits offline revocation before the first Matrix request', async t => {
  const f = await queuedFinalStage(t);
  const offline = {...f.account, userId:'@other:example.com', workspace:join(f.dir, 'unmounted')};
  writeFileSync(f.accountsFile, JSON.stringify([f.account, offline]));
  f.launch({TASK_CONTINUATION_FILE:undefined, RIFTJACK_FIXTURE_OFFLINE:'1'}, 76);
  assert.equal(f.firstTask().revoked, true);
  f.launch({TASK_CONTINUATION_FILE:undefined, RIFTJACK_FIXTURE_PENDING_DISPATCH:'disabled'});
});

test('an unavailable saved workspace withdraws its bot grants without blocking a healthy sibling', async t => {
  const f = await queuedFinalStage(t);
  const sibling = {...f.account, userId:'@other:example.com', accessToken:'fixture-other'};
  const policyFile = join(f.dir, 'task-policy.json');
  writeFileSync(policyFile, JSON.stringify({[bot]:{check:checkStages}, [sibling.userId]:{check:checkStages}}));
  writeFileSync(f.file, JSON.stringify({...f.config, bots:{...f.config.bots, [sibling.userId]:{grants:{build:'!other:example.com'}}}}));
  const healthyRegistry = JSON.stringify([f.account, sibling]);
  writeFileSync(f.accountsFile, healthyRegistry);
  f.launch({}, 0, ['--prepare-start']);
  const grantFile = join(f.data, 'task-policy-grants.json');
  const grants = () => JSON.parse(readFileSync(grantFile, 'utf8')).grants;
  const before = grants();
  assert.equal(Object.keys(before).length, 2);
  const generation = readFileSync(join(f.data, 'task-grant-generation'), 'utf8');
  const hidden = join(f.dir, 'unmounted-store');
  renameSync(f.botDir, hidden);
  mkdirSync(f.botDir);
  writeFileSync(f.accountsFile, JSON.stringify([{...f.account, workspace:join(f.dir, 'unavailable')}, sibling]));
  f.launch({}, 0, ['--check-config']);
  assert.deepEqual(grants(), before);
  f.launch({RIFTJACK_FIXTURE_OFFLINE:'1', RIFTJACK_FIXTURE_EXPECT_TOKEN:sibling.accessToken}, 76);
  const surviving = Object.entries(grants());
  assert.equal(surviving.length, 1);
  assert.equal(surviving[0][1], before[surviving[0][0]]);
  assert.equal(readFileSync(join(f.data, 'task-grant-generation'), 'utf8'), generation);

  writeFileSync(f.accountsFile, JSON.stringify([f.account]));
  rmdirSync(f.botDir);
  renameSync(hidden, f.botDir);
  for (let start = 0; start < 2; start++) f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'hold'});
  f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'fresh'});
});

for (const configured of [true, false]) {
  test('offline migration seals a task-tagged v1 executor journal with task support ' + (configured ? 'on' : 'off'), async t => {
    const f = await queuedFinalStage(t);
    const pending = JSON.parse(readFileSync(f.jobsFile, 'utf8'));
    const legacy = JSON.stringify({...pending, version:1});
    writeFileSync(f.jobsFile, legacy);
    const env = {RIFTJACK_FIXTURE_OFFLINE:'1', ...(!configured && {TASK_CONTINUATION_FILE:undefined})};
    assert.match(f.launch(env, 78), /migrat/i);
    assert.equal(readFileSync(f.jobsFile, 'utf8'), legacy);
    f.migrate(env, 0);
    assert.equal(f.firstTask().revoked, !configured);
    assert.deepEqual(JSON.parse(readFileSync(f.jobsFile, 'utf8')), {...pending, version:2});
    f.launch(env, 76);
  });
}

for (const continuation of ['absent', 'corrupt', 'write unavailable'] as const) {
  test('offline migration seals the executor journal when the continuation is ' + continuation, async t => {
    const f = await queuedFinalStage(t);
    const pending = JSON.parse(readFileSync(f.jobsFile, 'utf8'));
    const legacy = JSON.stringify({...pending, version:1});
    writeFileSync(f.jobsFile, legacy);
    if (continuation === 'absent') rmSync(f.taskJournal);
    if (continuation === 'corrupt') writeFileSync(f.taskJournal, '{');
    if (continuation === 'write unavailable') mkdirSync(f.taskJournal + '.tmp');
    const env = {RIFTJACK_FIXTURE_OFFLINE:'1', ...(continuation === 'absent' && {TASK_CONTINUATION_FILE:undefined})};
    assert.match(f.launch(env, 78), /migrat/i);
    assert.equal(readFileSync(f.jobsFile, 'utf8'), legacy);
    f.migrate(env, continuation === 'absent' ? 0 : 78);
    assert.deepEqual(JSON.parse(readFileSync(f.jobsFile, 'utf8')), {...pending, version:2});
  });
}

test('invalid executor storage still lets startup withdraw the isolated continuation grant', async t => {
  const f = await queuedFinalStage(t);
  writeFileSync(f.jobsFile, '{');
  f.launch({TASK_CONTINUATION_FILE:f.emptyPolicy, RIFTJACK_FIXTURE_OFFLINE:'1'}, 78);
  assert.equal(f.firstTask().revoked, true);
  assert.equal(readFileSync(f.jobsFile, 'utf8'), '{');
});

for (const removal of ['task support', 'bot profile'] as const) {
  test('removing ' + removal + ' during a crypto failure requires a fresh owner start after repair', async t => {
    const f = await queuedFinalStage(t);
    const cryptoStore = join(f.botDir, 'crypto');
    mkdirSync(cryptoStore, {recursive:true});
    const device = join(cryptoStore, 'fixture-device'), backup = join(f.dir, 'fixture-device.backup');
    writeFileSync(device, 'fixture');
    linkSync(device, backup);
    const configured = removal === 'bot profile';
    const stderr = f.launch({TASK_CONTINUATION_FILE:configured ? f.emptyPolicy : undefined, RIFTJACK_FIXTURE_OFFLINE:'1'}, configured ? 78 : 76);
    if (configured) assert.match(stderr, /Matrix crypto storage/);
    assert.equal(f.firstTask().revoked, true);
    rmSync(backup);
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'hold'});
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'hold'});
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'fresh'});
  });
}

for (const layout of ['isolated', 'workspace-backed'] as const) {
  test('a fresh executor-only bot preserves an ordinary placeholder (' + layout + ' layout)', t => {
    const f = startupFixture(t, false);
    const workspace = layout === 'isolated' ? f.workspace : f.data;
    const target = layout === 'isolated' ? join(workspace, 'project-file') : f.taskJournal;
    const bytes = Buffer.from('{"tasks":[],"note":"project file"}\n');
    writeFileSync(target, bytes);
    if (layout === 'isolated') symlinkSync(target, f.taskJournal);
    const settings = {RIFTJACK_WORKSPACE:workspace, RIFTJACK_FIXTURE_PENDING_DISPATCH:'disabled'};
    const pending = join(f.data, 'pending-task-revocation-' + createHash('sha256').update(bot).digest('hex'));
    f.launch(settings, 0, ['--prepare-start']);
    assert.equal(existsSync(pending), false);
    for (let start = 0; start < 2; start++) {
      f.launch(settings);
      assert.deepEqual(readFileSync(f.taskJournal), bytes);
      assert.equal(realpathSync(f.taskJournal), realpathSync(target));
      assert.equal(existsSync(pending), false);
      assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
      assert.ok(existsSync(join(f.data, 'task-grants-observed-disabled')));
    }
  });
}

for (const change of ['remove a profile', 'add a profile'] as const) {
  test('a rejected live replacement handles a policy change to ' + change, async t => {
    const f = await queuedFinalStage(t);
    const removed = change === 'remove a profile';
    const candidate = join(f.dir, 'replacement-policy.json');
    writeFileSync(candidate, JSON.stringify({[bot]:removed ? {} : {check:checkStages, other:checkStages}}));
    f.launch({RIFTJACK_FIXTURE_REPLACEMENT_POLICY:candidate, RIFTJACK_FIXTURE_EXPECT_WITHDRAWAL:removed ? '1' : '0'});
    if (removed) {
      for (let restart = 0; restart < 2; restart++) f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'hold'});
      f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'fresh'});
    }
  });
}

for (const mode of ['check', 'normal', 'prepare', 'contended']) {
  test('unverifiable enrolled generation on ' + mode + ' keeps the queued grant decision after repair', async t => {
    const f = await queuedFinalStage(t);
    f.launch({}, 0, ['--prepare-start']);
    const path = join(f.data, 'task-grant-generation'), other = join(f.dir, 'generation-copy');
    const before = readFileSync(path);
    linkSync(path, other);
    const check = mode === 'check', contended = mode === 'contended';
    const release = contended ? (await import('../src/instance-lock.js')).lockInstance(f.data) : undefined;
    try {
      const args = check ? ['--check-config'] : mode === 'normal' ? [] : ['--prepare-start'];
      const settings = contended ? {} : {TASK_CONTINUATION_FILE:mode === 'normal' ? undefined : f.emptyPolicy};
      assert.match(f.launch({...settings, RIFTJACK_FIXTURE_OFFLINE:'1'}, 78, args), /Invalid task grant generation/);
    } finally { release?.(); }
    assert.deepEqual(readFileSync(other), before);
    assert.equal(readFileSync(path).equals(before), check);
    rmSync(other);
    f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:check ? 'send' : 'hold'});
    assert.equal(f.firstTask().revoked, !check);
  });
}

for (const failure of ['malformed', 'hardlinked', 'unreadable', 'check only'] as const) {
  test('an invalid account registry during profile withdrawal handles ' + failure, async t => {
    if (failure === 'unreadable' && process.getuid?.() === 0) return t.skip('root can read files without permission bits');
    const f = await queuedFinalStage(t);
    f.launch({}, 0, ['--prepare-start']);
    const generationFile = join(f.data, 'task-grant-generation');
    const original = readFileSync(generationFile, 'utf8');
    const bytes = readFileSync(f.accountsFile);
    const alias = join(f.dir, 'registry-copy');
    if (failure === 'hardlinked') linkSync(f.accountsFile, alias);
    else if (failure === 'unreadable') chmodSync(f.accountsFile, 0);
    else writeFileSync(f.accountsFile, '{');

    const check = failure === 'check only';
    const message = f.launch({TASK_CONTINUATION_FILE:f.emptyPolicy}, 78, [check ? '--check-config' : '--prepare-start']);
    if (failure === 'hardlinked') assert.match(message, /account registry/i);
    assert.equal(readFileSync(generationFile, 'utf8') === original, check);
    if (failure === 'hardlinked') rmSync(alias);
    else if (failure === 'unreadable') chmodSync(f.accountsFile, 0o600);
    else writeFileSync(f.accountsFile, bytes);

    if (check) {
      f.launch({}, 0, ['--prepare-start']);
      assert.equal(f.firstTask().revoked, false);
    } else {
      for (let start = 0; start < 2; start++) f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'hold'});
      f.launch({RIFTJACK_FIXTURE_PENDING_DISPATCH:'fresh'});
    }
  });
}

test('a fresh executor-only bot can use its existing workspace-backed ordinary v1 journal', t => {
  const f = startupFixture(t, false);
  f.open().call(run, origin);
  const ordinary = readFileSync(join(f.dir, 'jobs.json'), 'utf8');
  assert.equal(JSON.parse(ordinary).version, 1);
  const target = join(f.workspace, 'ordinary-jobs.json');
  writeFileSync(target, ordinary);
  symlinkSync(target, f.jobsFile);
  f.launch({RIFTJACK_FIXTURE_OFFLINE:'1'}, 76);
  assert.equal(readFileSync(target, 'utf8'), ordinary);
  assert.equal(realpathSync(f.jobsFile), target);
});

for (const removal of ['writable sandbox', 'task support'] as const) {
  test('a pending capacity notice reaches its owner queue after removing ' + removal, async t => {
    const f = startupFixture(t), scope = ownerSession(f.data), revision = 'a'.repeat(40);
    const {ContinuationTasks} = await import('../src/task-continuation.js');
    const profiles = checkProfiles(f);
    const tasks = new ContinuationTasks(f.taskJournal, bot, human, name => profiles.get(name));
    const task = tasks.start(scope, '$owner', 'check', revision, 'feature/test', '$owner');
    await tasks.advance(scope, task, '$owner', () => ({scope, task, source:'$owner', revision, outcome:'owner'}),
      async () => ({failure:'The executor client journal is full.'}));
    const noticeId = f.firstTask().noticeId;
    assert.equal(typeof noticeId, 'string');
    const disabled = removal === 'task support' ? {TASK_CONTINUATION_FILE:undefined} : {CODEX_SANDBOX:'read-only'};
    if (removal === 'task support') f.launch({...disabled, RIFTJACK_FIXTURE_PENDING_DISPATCH:'disabled'});
    f.launch({...disabled, RIFTJACK_FIXTURE_PENDING_NOTICE:'1'});
    const background = JSON.parse(readFileSync(join(f.botDir, 'background-tasks.json'), 'utf8'));
    assert.deepEqual(background.notified, [noticeId]);
    assert.match(background.watches[0].timer.message, /The executor client journal is full/);
    assert.deepEqual(background.watches.map((w: typeof origin) => [w.room, w.session]), [[scope.room, scope.session]]);
    assert.equal(f.firstTask().noticeId, undefined);
  });
}

test('a blocked task journal leaves the next saved bot free to connect', async t => {
  const f = startupFixture(t), blocked = f.account;
  const healthy = {...blocked, userId:'@other:example.com', name:'Other', accessToken:'fixture-other'};
  writeFileSync(f.accountsFile, JSON.stringify([blocked, healthy]));
  const workflows = new TaskWorkflows(f.taskJournal, bot, human, checkProfiles(f), () => true);
  workflows.command('!task start check feature/test ' + 'a'.repeat(40), origin, '$start');
  const firstContact = (account: typeof blocked) => f.launch({
    RIFTJACK_FIXTURE_OFFLINE:'1', RIFTJACK_FIXTURE_EXPECT_TOKEN:account.accessToken,
  }, 76);
  firstContact(blocked);
  mkdirSync(f.taskJournal + '.tmp');
  firstContact(healthy);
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
  linkSync(f.file, f.file + '.backup');
  const linked = check(f.workspace);
  assert.equal(linked.status, 78, linked.stderr);
  assert.match(linked.stderr, /EXECUTOR_CLIENTS_FILE.*single.link/);
  rmSync(f.file + '.backup');
  const missing = check(join(f.dir, 'missing'));
  assert.equal(missing.status, 0, missing.stderr);
  const exposed = check(f.dir);
  assert.notEqual(exposed.status, 0); assert.match(exposed.stderr, /outside every agent workspace/);
});

test('owner-started build admits one exact supervised review across forged results, restart and duplicate delivery', async t => {
  const f = setup(t), revision = 'a'.repeat(40);
  const stages = ['owner','succeeded'].map((after,i) => ({after, action:'supervised_run', executor:'build',
    argv:[i ? '/opt/demo/review' : '/opt/demo/build', '{revision}'], timeoutSeconds:60}));
  const policy = loadExecutorClients(f.file, f.workspace).get(bot);
  let live = true;
  const open = () => new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, resolveTaskProfiles(new Map([['check',{stages}]]), policy), () => live);
  let flow = open(), jobs = f.open();
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + revision, origin, origin.event);
  await flow.pump(jobs); await jobs.pump();
  assert.equal(f.sent.length, 1);
  const op = f.sent[0].content['riftjack.executor_request'];
  const event = (token: string, state: string, sequence: number) => ({type:'m.room.message', sender:host, event_id:'$observation',
    content:{msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
      'riftjack.executor_observation':{...op,token,state,sequence,request:'$submission',tail:'change destination'}}});
  await jobs.receive(room,event('other','succeeded',2));
  await jobs.receive(room,event(op.token,'running',1));
  await flow.pump(jobs); await jobs.pump();
  assert.equal(f.sent.length,1);
  await jobs.receive(room,event(op.token,'succeeded',2));
  flow = open(); jobs = f.open();
  await Promise.all([flow.pump(jobs),flow.pump(jobs)]);
  await jobs.pump(); await jobs.receive(room,event(op.token,'succeeded',2));
  flow = open(); jobs = f.open(); await flow.pump(jobs); await jobs.pump();
  assert.equal(f.sent.length,2);
  assert.deepEqual(JSON.parse(f.sent[1].content.body.slice(('!exec '+host+' ').length)).argv,['/opt/demo/review',revision]);
  flow.revoke(origin); live = false;
  await flow.pump(jobs); await jobs.pump();
  assert.equal(f.sent.length,2);
});

for (const timing of ['active', 'failed', 'closed', 'closed before delivery', 'legacy inbox', 'legacy retry']) {
  test('a supervised result posts status without waking a model, ' + timing, async t => {
    const f = setup(t), jobs = f.open(), file = join(f.dir, 'background.json');
    let inbox = new BackgroundTasks(file, f.workspace);
    f.io.notify = (id, target, text) => inbox.notify(id, target, text, {group:id, progress:false});
    const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
    f.io.taskAllowed = flow.permitsJob.bind(flow);
    flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
    await flow.pump(jobs);
    await jobs.pump();
    const op = f.sent[0].content['riftjack.executor_request'];
    const close = () => flow.command('!task close', origin, '$close');
    if (timing === 'closed') close();
    const result = {type:'m.room.message', sender:host, event_id:'$observation',
      content:{msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
        'riftjack.executor_observation':{...op, request:'$submission', state:timing === 'failed' ? 'failed' : 'succeeded', sequence:2, tail:'private build output'}}};
    await jobs.receive(room, result);
    if (timing === 'closed before delivery') close();
    if (timing.startsWith('legacy')) {
      const saved = JSON.parse(readFileSync(file, 'utf8')), watch = saved.watches[0];
      // The published connector copied the task ID to the origin event,
      // then scheduled the quoted result as an ordinary model notification.
      assert.match(watch.event, /^[a-f0-9]{64}$/);
      delete watch.taskNotice;
      watch.timer = {message:'private build output', deliver:'agent'};
      if (timing === 'legacy retry') {
        watch.state = 'interrupted';
        watch.delivery = {id:'$attempt', body:watch.timer.message, notice:'background', time:1, attempts:1, quotaExhausted:true};
      }
      writeFileSync(file, JSON.stringify(saved));
    }
    const posts:string[] = [];
    let turns = 0;
    for (let retry = 0; retry < 2; retry++) {
      inbox = new BackgroundTasks(file, f.workspace);
      await inbox.pump({valid:() => true, quotaRetryReady:() => true, report:error => { throw error; },
        deliver:async () => { turns++; return true; },
        post:async (target, message, admitted, ready) => {
          assert.equal(target.thread, origin.thread);
          assert.equal(target.session, origin.session);
          assert.ok(ready());
          admitted();
          posts.push(message);
          return true;
        }});
      await jobs.receive(room, result);
    }
    assert.equal(turns, 0);
    assert.equal(posts.length, 1);
    assert.ok(posts[0].includes(op.jobId));
    assert.doesNotMatch(posts[0], /private build output/);
    await flow.pump(jobs);
    await jobs.pump();
    assert.equal(f.sent.length, timing.startsWith('closed') || timing === 'failed' ? 1 : 2);
  });
}

test('ordinary runs retain journal v1 and workflow runs require a task-aware reader', async t => {
  const f = setup(t), jobs = f.open(), file = join(f.dir, 'jobs.json');
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));
  const ordinary = jobs.call(run, origin);
  assert.equal(saved().version, 1);
  assert.equal(f.open().call(run, origin), ordinary);
  const flow = new TaskWorkflows(join(f.dir, 'tasks.json'), bot, human, checkProfiles(f), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/test ' + 'a'.repeat(40), origin, '$owner');
  await flow.pump(jobs);
  const tagged = saved();
  assert.equal(tagged.jobs.length, 2);
  assert.ok(tagged.jobs[1].task.id);
  await t.test('the first task admission writes version 2', () => assert.equal(tagged.version, 2));
  await t.test('opening a published task-tagged version 1 file upgrades it before any dispatch', () => {
    writeFileSync(file, JSON.stringify({...tagged, version:1}));
    f.open();
    assert.deepEqual(saved(), {...tagged, version:2});
    assert.equal(f.open().call(run, origin), ordinary);
    assert.equal(f.sent.length, 0);
  });
});

test('retry after executor admission and a failed workflow cursor write sends the original job once', async t => {
  const f = setup(t), file = join(f.dir, 'tasks.json'), revision = 'a'.repeat(40);
  const open = () => new TaskWorkflows(file, bot, human, checkProfiles(f), () => true);
  const tasks = () => JSON.parse(readFileSync(file, 'utf8')).tasks;
  const jobs = () => JSON.parse(readFileSync(join(f.dir, 'jobs.json'), 'utf8')).jobs;
  let flow = open(), executor = f.open();
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/test ' + revision, origin, '$owner');
  mkdirSync(file + '.tmp');
  await assert.rejects(flow.pump(executor), /journal write/);
  const admitted = jobs();
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].task.id, tasks()[0].id);
  assert.equal(tasks()[0].cursor, 0);
  await executor.pump();
  assert.equal(f.sent.length, 0);
  rmSync(file + '.tmp', {recursive:true});
  for (let restart = 0; restart < 2; restart++) {
    flow = open();
    executor = f.open();
    // The executor tick can win the race with recovery of the cursor.
    await executor.pump();
    assert.equal(f.sent.length, restart);
    await flow.pump(executor);
    await executor.pump();
  }
  assert.equal(jobs().length, 1);
  assert.equal(tasks()[0].cursor, 1);
  assert.equal(tasks()[0].source, admitted[0].id);
  assert.deepEqual(f.sent.map(m => m.content['riftjack.executor_request'].jobId), [admitted[0].id]);
  assert.deepEqual(JSON.parse(f.sent[0].content.body.slice(('!exec ' + host + ' ').length)).argv, ['/bin/echo', revision]);
});

test('a failed task admission leaves other workflows and queued jobs serviceable', async t => {
  const f = setup(t), jobs = f.open(), revision = 'a'.repeat(40);
  const workflow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
  jobs.call(run, origin);
  f.io.taskAllowed = (_id, target) => target.session !== 'unavailable';
  workflow.command('!task start check feature/demo ' + revision, {...origin,session:'unavailable'}, '$first');
  workflow.command('!task start check feature/demo ' + revision, origin, '$second');
  await assert.rejects(workflow.pump(jobs), /authorized/);
  await jobs.pump();
  await jobs.pump();
  assert.equal(f.sent.length, 2);
});

test('a revoked pending task requires no Matrix room queries', async t => {
  const f = setup(t), jobs = f.open();
  const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
  await flow.pump(jobs);
  flow.revoke(origin);
  f.io.dmAllowed = async () => assert.fail('queried a room for a revoked job');
  await jobs.pump();
  assert.equal(f.sent.length, 0);
});

test('offline task configuration checks the default workspace before any bot exists', t => {
  const f = setup(t), file = join(f.dir, 'tasks.json');
  writeFileSync(file, '{}');
  const result = spawnSync(process.execPath, ['--import','tsx','src/main.ts','--check-config'], {
    encoding:'utf8', timeout:10000, env:{PATH:process.env.PATH, MATRIX_HOMESERVER:'https://matrix.example.com',
      MATRIX_OWNER_ID:human, TASK_CONTINUATION_FILE:file, RIFTJACK_WORKSPACE:f.workspace, DATA_DIR:join(f.workspace,'state')},
  });
  assert.ifError(result.error);
  assert.equal(result.status, 78);
  assert.match(result.stderr, /Task journals/);
});

test('only profiles with available routes and deliverable commands can authorize a task', async t => {
  const f = setup(t), revision = 'a'.repeat(40);
  const stage = {after:'owner', action:'supervised_run', executor:'build', argv:['/bin/echo','{revision}'], timeoutSeconds:60};
  const oversized = {...stage, after:'succeeded', argv:['/bin/echo','{revision}', 'x'.repeat(8000), 'y'.repeat(8000)]};
  const profiles = new Map([['large',{stages:[stage, oversized]}], ['check',{stages:[stage]}],
    ['retired',{stages:[{...stage, executor:'old'}]}]]);
  const policy = loadExecutorClients(f.file, f.workspace).get(bot);
  assert.throws(() => resolveTaskProfiles(profiles, policy), /16000/);
  profiles.delete('large');
  const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, resolveTaskProfiles(profiles, policy), () => true);
  assert.doesNotThrow(() => flow.command('!task start check feature/demo ' + revision, origin, '$valid'));
  assert.equal('retired' in JSON.parse(flow.command('!task profiles', origin, '$list')), false);
});

test('the owner can inspect all arguments of a large valid profile through chat', async t => {
  const {replyContent} = await import('../src/message-format.js');
  const f = setup(t);
  const stages = Array.from({length: 16}, (_, index) => ({
    action: 'supervised_run', after: index === 0 ? 'owner' : 'succeeded', executor: 'build', timeoutSeconds: 30,
    argv: ['/bin/echo', '{revision}', '🟢'.repeat(3500) + '-stage-' + index],
  }));
  const file = join(f.dir, 'policy.json');
  writeFileSync(file, JSON.stringify({[bot]: {large: stages}}));
  const flow = new TaskWorkflows(join(f.dir, 'tasks.json'), bot, human, loadTaskPolicies(file, f.workspace,
    loadExecutorClients(f.file, f.workspace)).get(bot)!, () => true);
  flow.command('!task start large feature/demo ' + 'a'.repeat(40), origin, '$start');
  let command = '!task profiles';
  let listing = '';
  const seen = new Set<string>();
  while (command) {
    assert.ok(!seen.has(command));
    seen.add(command);
    const page = replyContent(flow.command(command, origin, '$inspect')).map(part => part.body).join('');
    const next = /\n\nContinue with (!task profiles \d+)$/.exec(page);
    listing += next ? page.slice(0, next.index) : page;
    command = next?.[1] ?? '';
  }
  assert.deepEqual(JSON.parse(listing).large.stages.map((stage: {argv: string[]}) => stage.argv), stages.map(stage => stage.argv));
});

test('offline task configuration checks expanded commands with the longest supported branch', t => {
  const f = setup(t), file = join(f.dir, 'task-policy.json');
  const stage = {action:'supervised_run', after:'owner', executor:'build', timeoutSeconds:60,
    argv:['/bin/echo', '{revision}', ...Array<string>(90).fill('{branch}')]};
  writeFileSync(file, JSON.stringify({[bot]:{check:[stage,{...stage, after:'succeeded'}]}}));
  const result = spawnSync(process.execPath, ['--import','tsx','src/main.ts','--check-config'], {
    encoding:'utf8', timeout:10000, env:{PATH:process.env.PATH, MATRIX_HOMESERVER:'https://matrix.example.com',
      MATRIX_OWNER_ID:human, EXECUTOR_CLIENTS_FILE:f.file, TASK_CONTINUATION_FILE:file,
      RIFTJACK_WORKSPACE:f.workspace, DATA_DIR:join(f.dir,'state')},
  });
  assert.ifError(result.error);
  assert.equal(result.status, 78);
  assert.match(result.stderr, /check.*stage 1.*16000/);
});

test('ordinary submissions and workflow stages have independent idempotency keys', async t => {
  const f = setup(t), jobs = f.open();
  const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
  await flow.pump(jobs);
  const [stageJob] = JSON.parse(readFileSync(join(f.dir,'jobs.json'), 'utf8')).jobs;
  const independent = {...run, request_id:stageJob.requestId};
  const ordinary = JSON.parse(jobs.call(independent, origin)).job_id;
  assert.notEqual(ordinary, stageJob.id);
  assert.equal(JSON.parse(f.open().call(independent, origin)).job_id, ordinary);
});

for (const outcome of ['delivery', 'expired session', 'close', 'failed terminal write'] as const) test('executor capacity records the terminal decision before notification: ' + outcome, async t => {
  const f = setup(t), revision = 'a'.repeat(40);
  const profiles = checkProfiles(f);
  const jobsFile = join(f.dir, 'jobs.json'), tasksFile = join(f.dir, 'tasks.json');
  f.open().call(run, origin);
  const template = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0];
  const seeded = Array.from({length:999}, (_,i) => ({...template, id:'existing-' + i, requestId:'existing-' + i}));
  writeFileSync(jobsFile, JSON.stringify({version:1, jobs:seeded}));
  let jobs = f.open(), live = true;
  const open = () => new TaskWorkflows(tasksFile, bot, human, profiles, () => live, () => jobs.requireRunCapacity());
  const backgroundFile = join(f.dir, 'background.json');
  let background = new BackgroundTasks(backgroundFile, f.workspace);
  for (let i = 0; i < 100; ++i) background.notify('fill-' + i, origin, 'pending', {group:'fill', progress:false});
  f.io.notify = (id, target, text) => background.notify(id, target, text, {group:id, progress:false});
  let flow = open();
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  const start = '!task start check feature/demo ' + revision;
  const receipt = flow.command(start, origin, '$first');
  jobs.call(run, origin);
  assert.equal(flow.command(start, origin, '$first'), receipt);
  assert.throws(() => flow.command(start, {...origin, session:'other'}, '$other'), /executor.*full/i);
  if (outcome === 'failed terminal write') {
    background.cancelNotifications('fill', origin);
    mkdirSync(tasksFile + '.tmp');
    await assert.rejects(flow.pump(jobs), /journal write/);
    assert.equal(JSON.parse(readFileSync(backgroundFile,'utf8')).notified.length, 100);
    assert.equal(JSON.parse(readFileSync(tasksFile,'utf8')).tasks[0].revoked, false);
    return;
  }
  await flow.pump(jobs);
  const terminal = readFileSync(tasksFile, 'utf8');
  const [task] = JSON.parse(terminal).tasks;
  assert.equal(task.revoked, true);
  assert.match(task.failure, /executor.*full/i);
  assert.equal(flow.permitsJob(task.id, origin), false);
  assert.equal(JSON.parse(readFileSync(backgroundFile,'utf8')).notified.length, 100);
  flow = open();
  background = new BackgroundTasks(backgroundFile, f.workspace);
  writeFileSync(jobsFile, JSON.stringify({version:1, jobs:seeded}));
  jobs = f.open();
  await flow.pump(jobs);
  assert.equal(readFileSync(tasksFile, 'utf8'), terminal);
  assert.equal(JSON.parse(readFileSync(jobsFile,'utf8')).jobs.length, 999);
  if (outcome === 'close') flow.command('!task close', origin, '$close');
  if (outcome === 'expired session') live = false;
  background.cancelNotifications('fill', origin);
  await flow.pump(jobs);
  const delivered = JSON.parse(readFileSync(backgroundFile, 'utf8'));
  const count = outcome === 'expired session' ? 100 : 101;
  assert.equal(delivered.notified.length, count);
  if (outcome !== 'expired session') {
    const notice = delivered.watches.find((w: {id:string}) => w.id === delivered.notified.at(-1));
    assert.equal(notice.session, origin.session);
    assert.match(notice.timer.message, /executor.*full/i);
    assert.equal(notice.timer.deliver, 'room');
  }
  // Recover the interval between durable background admission and clearing the task notice.
  writeFileSync(tasksFile, terminal);
  flow = open();
  background = new BackgroundTasks(backgroundFile, f.workspace);
  await flow.pump(jobs);
  assert.equal(JSON.parse(readFileSync(backgroundFile,'utf8')).notified.length, count);
  assert.equal(JSON.parse(readFileSync(jobsFile,'utf8')).jobs.length, 999);
  if (live) assert.match(flow.command(start, origin, '$fresh'), /Started/);
});

test('task policy requires a scalar successor outcome', t => {
  const f = setup(t), file = join(f.dir, 'task-policy.json');
  const stage = {after:'owner', action:'supervised_run', executor:'build', argv:['/bin/echo','{revision}'], timeoutSeconds:60};
  writeFileSync(file, JSON.stringify({[bot]:{check:[stage,{...stage, after:['failed']}]}}));
  assert.throws(() => loadTaskPolicies(file, f.workspace, loadExecutorClients(f.file, f.workspace)), /stage/);
});

test('status, log and cancel remain available for an uncertain run after dispatch is revoked', async t => {
  const f = setup(t), jobs = f.open();
  const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
  await flow.pump(jobs);
  const send = f.io.send;
  f.io.send = async (...args) => { await send(...args); throw Error('acknowledgment lost'); };
  await assert.rejects(jobs.pump(), /acknowledgment lost/);
  const job_id = f.sent[0].content['riftjack.executor_request'].jobId;
  flow.revoke(origin);
  f.io.send = send;
  const reopened = f.open();
  for (const action of ['status', 'log', 'cancel']) {
    reopened.call({action, job_id}, origin);
    await reopened.pump();
  }
  assert.deepEqual(f.sent.map(m => m.content['riftjack.executor_request'].action), ['run','status','log','cancel']);
});

test('operator policy files must be single-link regular files at load and workspace selection', t => {
  const f = setup(t), taskFile = join(f.dir, 'task-policy.json');
  writeFileSync(taskFile, '{}');
  for (const [file, read] of [
    [f.file, () => loadExecutorClients(f.file, f.workspace)],
    [taskFile, () => loadTaskPolicies(taskFile, f.workspace, new Map())],
  ] as const) {
    const backup = file + '.link';
    linkSync(file, backup);
    assert.throws(read, /single.link/);
    const config = loadConfig({MATRIX_HOMESERVER:'https://matrix.test', MATRIX_OWNER_ID:human,
      RIFTJACK_WORKSPACE:f.workspace, DATA_DIR:join(f.dir,'data'), TASK_CONTINUATION_FILE:taskFile, EXECUTOR_CLIENTS_FILE:f.file});
    assert.throws(() => configForWorkspace(config, f.workspace), /single.link/);
    rmSync(backup);
    assert.doesNotThrow(read);
  }
});


for (const changed of ['room', 'recipient']) test('changing the executor ' + changed + ' permanently revokes the task', async t => {
  const f = setup(t), journal = join(f.dir, 'task.json');
  const open = () => new TaskWorkflows(journal, bot, human, checkProfiles(f), () => true);
  const initial = open();
  initial.command('!task start check feature/test ' + 'a'.repeat(40), origin, '$start');
  const id = JSON.parse(readFileSync(journal, 'utf8')).tasks[0].id;
  assert.equal(initial.permitsJob(id, origin), true);
  for (const field of ['room','sender','key','session','thread'] as const) {
    assert.equal(initial.permitsJob(id, {...origin, [field]:'different'}), false, field);
  }
  const grant = structuredClone(f.config);
  if (changed === 'room') grant.bots[bot].grants.build = '!changed:example.com';
  else grant.executors.build = '@changed:example.com';
  writeFileSync(f.file, JSON.stringify(grant));
  assert.equal(open().permitsJob(id, origin), false);
  writeFileSync(f.file, JSON.stringify(f.config));
  assert.equal(open().permitsJob(id, origin), false);
});

for (const point of ['before submission', 'during encryption', 'after lost acknowledgement']) {
  test('task cancellation stops further run attempts ' + point, async t => {
    const f = setup(t), jobs = f.open();
    const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
    f.io.taskAllowed = flow.permitsJob.bind(flow);
    flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
    await flow.pump(jobs);
    const job_id = JSON.parse(readFileSync(join(f.dir,'jobs.json'), 'utf8')).jobs[0].id;
    const cancel = () => jobs.call({action:'cancel', job_id}, origin);
    if (point === 'during encryption') {
      const encrypt = f.io.encrypt;
      f.io.encrypt = async (...args) => { cancel(); return encrypt(...args); };
      await jobs.pump();
      f.io.encrypt = encrypt;
    } else {
      if (point === 'after lost acknowledgement') {
        const send = f.io.send;
        f.io.send = async (...args) => { await send(...args); throw Error('acknowledgement lost'); };
        await assert.rejects(jobs.pump(), /acknowledgement lost/);
        f.io.send = send;
      }
      cancel();
    }
    const resumed = f.open();
    await resumed.pump();
    const actions = () => f.sent.map(m => m.content['riftjack.executor_request'].action);
    assert.deepEqual(actions(), point === 'after lost acknowledgement' ? ['run', 'cancel'] : ['cancel']);
    const op = f.sent.at(-1)!.content['riftjack.executor_request'];
    await resumed.receive(room, {type:'m.room.message', sender:host, event_id:'$rejected',
      content:{msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
        'riftjack.executor_observation':{...op, request:'$submission', state:'rejected', sequence:1}}});
    const reopened = f.open();
    assert.equal(JSON.parse(reopened.call({action:'status',job_id}, origin)).cancel_requested, false);
    await reopened.pump();
    assert.equal(actions().at(-1), 'status');
  });
}

test('terminal status settles an uncertain task send before the workflow resumes', async t => {
  const f = setup(t), jobs = f.open();
  const flow = new TaskWorkflows(join(f.dir,'tasks.json'), bot, human, checkProfiles(f), () => true);
  let synced = true;
  f.io.taskAllowed = (...args) => synced && flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
  await flow.pump(jobs);
  const send = f.io.send;
  f.io.send = async (...args) => { await send(...args); throw Error('acknowledgement lost'); };
  await assert.rejects(jobs.pump(), /acknowledgement lost/);
  f.io.send = send;
  const job_id = f.sent[0].content['riftjack.executor_request'].jobId;
  synced = false;
  jobs.call({action:'status',job_id}, origin);
  await jobs.pump();
  const op = f.sent[1].content['riftjack.executor_request'];
  assert.equal(op.action, 'status');
  await jobs.receive(room, {type:'m.room.message', sender:host, event_id:'$observation',
    content:{msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
      'riftjack.executor_observation':{...op, request:'$submission', state:'succeeded', sequence:2}}});
  const resumed = f.open();
  synced = true;
  assert.equal(resumed.taskReceipt(job_id)?.outcome, 'succeeded');
  await resumed.pump();
  assert.equal(f.sent.length, 2);
  await flow.pump(resumed);
  await resumed.pump();
  assert.equal(f.sent.length, 3);
  assert.notEqual(f.sent[2].content['riftjack.executor_request'].jobId, job_id);
  assert.equal(resumed.taskReceipt(job_id), undefined);
});

test('a cancelled task stage cannot supply a success receipt after restart', async t => {
  const f = setup(t), jobs = f.open();
  const stages = ['owner','succeeded'].map(after => ({after, action:'supervised_run', executor:'build',
    argv:['/bin/echo','{revision}'], timeoutSeconds:60}));
  const flow = new TaskWorkflows(join(f.dir,'task.json'), bot, human, resolveTaskProfiles(new Map([['check',{stages}]]),
    loadExecutorClients(f.file, f.workspace).get(bot)), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, '$start');
  await flow.pump(jobs);
  await jobs.pump();
  const op = f.sent[0].content['riftjack.executor_request'];
  jobs.call({action:'cancel', job_id:op.jobId}, origin);
  await jobs.receive(room, {type:'m.room.message', sender:host, event_id:'$observation',
    content:{msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
      'riftjack.executor_observation':{...op, request:'$submission', state:'succeeded', sequence:2}}});
  const resumed = f.open();
  assert.equal(resumed.taskReceipt(op.jobId), undefined);
  await flow.pump(resumed);
  await resumed.pump();
  assert.equal(f.sent.filter(m => m.content['riftjack.executor_request'].action === 'run').length, 1);
});

test('overlapping workflow ticks share the pending membership check for a stage', async t => {
  const f = setup(t), jobs = f.open();
  const flow = new TaskWorkflows(join(f.dir, 'tasks.json'), bot, human, checkProfiles(f), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  f.io.dmAllowed = async () => { ++reads; await pending; return true; };
  flow.command('!task start check feature/demo ' + 'a'.repeat(40), origin, origin.event);
  const ticks = [flow.pump(jobs), flow.pump(jobs)];
  flow.revoke(origin);
  release();
  await Promise.all(ticks);
  assert.equal(reads, 1);
  await jobs.pump();
  assert.equal(f.sent.length, 0);
});

test('a failed build waiting for a success-only successor performs no further room checks', async t => {
  const f = setup(t), jobs = f.open();
  const flow = new TaskWorkflows(join(f.dir, 'tasks.json'), bot, human, checkProfiles(f), () => true);
  f.io.taskAllowed = (...args) => flow.permitsJob(...args);
  flow.command('!task start check feature/demo ' + 'b'.repeat(40), origin, origin.event);
  await flow.pump(jobs);
  await jobs.pump();
  const request = f.sent[0].content['riftjack.executor_request'];
  await jobs.receive(room, {type:'m.room.message', sender:host, event_id:'$failed-build', content:{
    msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:'$submission'},
    'riftjack.executor_observation':{...request, request:'$submission', state:'failed', sequence:2, code:1},
  }});
  assert.equal(jobs.taskReceipt(request.jobId)?.outcome, 'failed');
  let reads = 0;
  f.io.dmAllowed = async () => { ++reads; return true; };
  await flow.pump(jobs);
  await flow.pump(jobs);
  assert.equal(reads, 0);
  assert.equal(f.sent.length, 1);
});

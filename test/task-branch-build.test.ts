import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { taskBranchBuilds } from '../src/task-branch-build.js';
import type { ExecutorOperation } from '../src/executor-protocol.js';

const grant = {
  bot: '@builder:example.com', owner: '@alice:example.com', room: '!dm:example.com', thread: '$thread', session: 'native',
  task: 'demo', executor: 'build', wrapper: '/usr/local/bin/build-demo',
};
const route = { alias: grant.executor, room: '!build:example.com', recipient: '@executor:example.com' };
const requestId = 'build-1', head = 'a'.repeat(40);

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'task-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json'), policy = { users: ['@guest:example.com'], routes: new Map([[route.alias, route]]) };
  const sent: { body: string; 'riftjack.executor_request': ExecutorOperation }[] = [];
  const io: ExecutorClientTransport = {
    stopping: () => false, authorized: () => true, dmAllowed: async () => true, roomAllowed: async () => true,
    encrypt: async (_, content) => content, notify: () => {},
    send: async (_, _txn, content) => { sent.push(content as typeof sent[number]); return '$submission'; },
  };
  const open = () => new ExecutorJobs(file, grant.bot, 'codex', policy, grant.owner, io);
  return { file, policy, sent, open };
}

test('recovery finds the original build without submitting and only its correlated failure enables a fix', async t => {
  const f = fixture(t);
  const id = taskBranchBuilds(f.open(), grant).submit(requestId, head, () => {});
  const jobs = f.open(), builds = taskBranchBuilds(jobs, grant);
  assert.equal(builds.recover(requestId, head), id);
  assert.equal(builds.failed(requestId, head, id), false);
  await jobs.pump();
  const body = JSON.parse(f.sent[0].body.slice(('!exec ' + route.recipient + ' ').length));
  assert.deepEqual(body.argv, [grant.wrapper, head]);
  assert.equal(body.id, id);
  const operation = f.sent[0]['riftjack.executor_request'];
  const reply = (token: string) => jobs.receive(route.room, { type: 'm.room.message', sender: route.recipient,
    event_id: '$complete', content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' },
      'riftjack.executor_observation': { ...operation, token, request: '$submission', sequence: 3, state: 'failed' } } });
  await reply('wrong');
  assert.equal(builds.failed(requestId, head, id), false);
  await reply(operation.token);
  const resumed = f.open(), recovered = taskBranchBuilds(resumed, grant);
  assert.equal(recovered.failed(requestId, head, 'other'), false);
  assert.equal(recovered.failed(requestId, head, id), true);
  assert.equal(recovered.submit(requestId, head, () => {}), id);
  await resumed.pump();
  assert.equal(f.sent.length, 1);
});

test('binding rejects a different bot, a guest, an unknown executor or a relative wrapper before publication', t => {
  const f = fixture(t), jobs = f.open();
  for (const change of [{ bot: '@other:example.com' }, { owner: '@guest:example.com' }, { executor: 'missing' }, { wrapper: 'build' }]) {
    assert.throws(() => taskBranchBuilds(jobs, { ...grant, ...change }));
  }
  const builds = taskBranchBuilds(jobs, grant);
  f.policy.routes.set(route.alias, { ...route, recipient: '@new:example.com' });
  assert.throws(() => builds.submit(requestId, head, () => {}));
  assert.equal(existsSync(f.file), false);
});

test('a task receipt is bound to the bot, owner, task, session, conversation, route and command', t => {
  const f = fixture(t), jobs = f.open();
  const builds = taskBranchBuilds(jobs, grant);
  builds.submit(requestId, head, () => {});
  const saved = readFileSync(f.file, 'utf8');
  for (const change of [{ bot: '@other:example.com' }, { owner: '@guest:example.com' }, { session: 'replacement' },
    { task: 'second' }, { thread: '$other' }, { room: '!other:example.com' }, { wrapper: '/bin/false' }, { executor: 'other' }]) {
    assert.throws(() => taskBranchBuilds(jobs, { ...grant, ...change }).recover(requestId, head));
  }
  for (const change of [{ bot: '@other:example.com' }, { owner: '@guest:example.com' }, { session: 'replacement' }, { task: 'second' }]) {
    assert.throws(() => taskBranchBuilds(jobs, { ...grant, ...change }).submit(requestId, head, () => {}));
  }
  assert.throws(() => builds.recover(requestId, 'b'.repeat(40)));
  assert.throws(() => builds.submit('bad-head', 'abc', () => {}));
  f.policy.routes.set(route.alias, { ...route, recipient: '@new:example.com' });
  assert.throws(() => builds.recover(requestId, head));
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

test('missing and archived build receipts cannot be recreated by recovery', t => {
  const f = fixture(t), builds = taskBranchBuilds(f.open(), grant);
  assert.throws(() => builds.recover(requestId, head));
  assert.equal(existsSync(f.file), false);
  const id = builds.submit(requestId, head, () => {});
  const { origin } = JSON.parse(readFileSync(f.file, 'utf8')).jobs[0];
  const ledger = JSON.stringify([{ id, requestId, origin, generation: 'previous', outcome: 'failed' }]);
  writeFileSync(f.file + '.retired', ledger);
  const saved = JSON.stringify({ version: 2, jobs: [], retiredSha256: createHash('sha256').update(ledger).digest('hex') });
  writeFileSync(f.file, saved);
  const resumed = taskBranchBuilds(f.open(), grant);
  assert.throws(() => resumed.recover(requestId, head));
  assert.throws(() => resumed.failed(requestId, head, id));
  assert.throws(() => resumed.submit(requestId, head, () => {}));
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

test('submission checks the live assignment after looking up the receipt', t => {
  const f = fixture(t);
  const builds = taskBranchBuilds(f.open(), grant);
  assert.throws(() => builds.submit(requestId, head, () => { throw Error('expired'); }), /expired/);
  assert.equal(existsSync(f.file), false);
});

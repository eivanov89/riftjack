import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { taskBranchBuilds } from '../src/task-branch-build.js';
import type { ExecutorOperation } from '../src/executor-protocol.js';
import { retire } from './fixtures/executor-rotation.js';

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
  assert.equal(builds.find(requestId, head)?.id, id);
  assert.equal(builds.find(requestId, head)?.state, undefined);
  await jobs.pump();
  const body = JSON.parse(f.sent[0].body.slice(('!exec ' + route.recipient + ' ').length));
  assert.deepEqual(body.argv, [grant.wrapper, head]);
  assert.equal(body.id, id);
  const operation = f.sent[0]['riftjack.executor_request'];
  const reply = (token: string) => jobs.receive(route.room, { type: 'm.room.message', sender: route.recipient,
    event_id: '$complete', content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: '$submission' },
      'riftjack.executor_observation': { ...operation, token, request: '$submission', sequence: 3, state: 'failed' } } });
  await reply('wrong');
  assert.equal(builds.find(requestId, head)?.state, undefined);
  await reply(operation.token);
  const resumed = f.open(), recovered = taskBranchBuilds(resumed, grant);
  assert.deepEqual(recovered.find(requestId, head), { id, state: 'failed' });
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
    { task: 'second' }, { wrapper: '/bin/false' }, { executor: 'other' }]) {
    assert.throws(() => taskBranchBuilds(jobs, { ...grant, ...change }).find(requestId, head));
  }
  for (const change of [{ bot: '@other:example.com' }, { owner: '@guest:example.com' }, { session: 'replacement' }, { task: 'second' }]) {
    assert.throws(() => taskBranchBuilds(jobs, { ...grant, ...change }).submit(requestId, head, () => {}));
  }
  for (const change of [{ thread: '$other' }, { room: '!other:example.com' }]) {
    assert.equal(taskBranchBuilds(jobs, { ...grant, ...change }).find(requestId, head), undefined);
  }
  assert.throws(() => builds.find(requestId, 'b'.repeat(40)));
  assert.throws(() => builds.submit('bad-head', 'abc', () => {}));
  f.policy.routes.set(route.alias, { ...route, recipient: '@new:example.com' });
  assert.throws(() => builds.find(requestId, head));
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

test('missing and archived build receipts cannot be recreated by recovery', t => {
  const f = fixture(t), builds = taskBranchBuilds(f.open(), grant);
  assert.equal(builds.find(requestId, head), undefined);
  assert.equal(existsSync(f.file), false);
  const id = builds.submit(requestId, head, () => {});
  retire(f.file, job => job === id);
  const saved = readFileSync(f.file, 'utf8');
  const resumed = taskBranchBuilds(f.open(), grant);
  assert.equal(resumed.find(requestId, head), undefined);
  assert.throws(() => resumed.submit(requestId, head, () => {}));
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

test('submission checks the live assignment after looking up the receipt', t => {
  const f = fixture(t);
  const builds = taskBranchBuilds(f.open(), grant);
  assert.throws(() => builds.submit(requestId, head, () => { throw Error('expired'); }), /expired/);
  assert.equal(existsSync(f.file), false);
  const other = builds.submit('other', head, () => {});
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')).jobs.map((j: { id: string }) => j.id), [other]);
});

test('staging cannot overwrite the active journal through a linked scratch file', t => {
  const f = fixture(t), client = f.open(), builds = taskBranchBuilds(client, grant);
  builds.submit(requestId, head, () => {});
  const saved = readFileSync(f.file, 'utf8');
  symlinkSync(f.file, f.file + '.tmp');
  let admissions = 0;
  assert.throws(() => builds.submit('another', head, () => { admissions++; }));
  assert.equal(admissions, 0);
  assert.equal(readFileSync(f.file, 'utf8'), saved);
});

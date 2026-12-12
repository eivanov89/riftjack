import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ContinuationTasks, type TaskScope, type Receipt } from '../src/task-continuation.js';

const scope: TaskScope = { membership:'$join', bot: '@builder:example.com', room: '!dm:example.com', sender: '@alice:example.com', key: 'conversation', session: 'native' };
const head = 'a'.repeat(40), fixed = 'b'.repeat(40);
function fixture(t: TestContext, stages: { after: string; action: string }[]) {
  const dir = mkdtempSync(join(tmpdir(), 'continuation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = { stages };
  const open = () => new ContinuationTasks(join(dir, 'tasks.json'), scope.bot, scope.sender, () => profile);
  const receipts = new Map<string, Receipt>();
  const verify = (id: string) => receipts.get(id);
  const task = open().start(scope, '$owner', 'workflow', head, 'feature/demo', 'job-0');
  return { task, open, receipts, verify, profile };
}
for (const [title, sequence] of [
  ['failed build, fix publication, green validation and final closure', [
    ['failed','update'], ['succeeded','review'], ['succeeded','close']]],
  ['case handoff, audited publication and integration', [
    ['handoff','publish'], ['handoff','integrate']]],
] as const) {
  test(title, async t => {
    const f = fixture(t, sequence.map(([after,action]) => ({after,action})));
    const effects = new Map<string,string>();
    let revision = head;
    for (const [i, [outcome, action]] of sequence.entries()) {
      const source = 'job-' + i;
      const receipt = {scope, task: f.task, revision, outcome, source};
      f.receipts.set(source, receipt);
      const next = {source: 'job-' + (i + 1), revision: action === 'update' ? fixed : revision};
      const consume = () => f.open().advance(scope, f.task, source, f.verify, async request => {
        assert.equal(request.action, action);
        assert.equal(request.branch, 'feature/demo');
        assert.equal(request.revision, revision);
        effects.set(request.id, action);
        return next;
      });
      assert.equal(await consume(), true);
      assert.equal(await consume(), false);
      revision = next.revision;
    }
    assert.equal(effects.size, sequence.length);
  });
}
test('missing evidence, changed policy, wrong scope and revoked tasks stop', async t => {
  const f = fixture(t, [{after:'succeeded', action:'review'}]);
  const advance = (s = scope) => f.open().advance(s, f.task, 'job-0', f.verify, async () => assert.fail('unexpected effect'));
  assert.equal(await advance(), false);
  f.receipts.set('job-0', {scope, task:f.task, source:'job-0', revision:fixed, outcome:'succeeded'});
  assert.equal(await advance(), false);
  f.receipts.get('job-0')!.revision = head;
  assert.equal(await advance({...scope, session:'other'}), false);
  f.profile.stages[0].action = 'new-destination';
  assert.equal(await advance(), false);
  f.profile.stages[0].action = 'review';
  f.open().revoke(scope);
  assert.equal(await advance(), false);
});

test('starting another task preserves the preceding admitted final stage until explicit revocation', async t => {
  const f = fixture(t, [{after:'succeeded', action:'review'}]);
  f.receipts.set('job-0', {scope, task:f.task, source:'job-0', revision:head, outcome:'succeeded'});
  await f.open().advance(scope, f.task, 'job-0', f.verify, async () => ({source:'final-job', revision:head}));
  const journal = f.open();
  const next = journal.start(scope, '$next', 'workflow', head, 'feature/next', 'job-next');
  assert.ok(journal.permitsJob(f.task, scope));
  assert.ok(journal.permitsJob(next, scope));
  journal.revoke(scope);
  assert.equal(journal.permitsJob(f.task, scope), false);
  assert.equal(journal.permitsJob(next, scope), false);
});

test('task start accepts only valid Git feature branch names before writing the journal', t => {
  const f = fixture(t, [{after:'owner', action:'supervised_run'}]), journal = f.open();
  journal.revoke(scope);
  for (const branch of ['feature/', 'feature/demo.lock', 'feature/v.lock/sub', 'feature//demo', 'feature/.demo', 'feature/demo.']) {
    assert.throws(() => journal.start(scope, '$bad', 'workflow', head, branch, '$bad'), /feature branch/);
  }
  assert.ok(journal.start(scope, '$good', 'workflow', head, 'feature/api.v2/demo-1', '$good'));
});

test('task history stores a repeated profile once and retains legacy authorizations across restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-profile-storage-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'tasks.json'), marker = 'unique-profile-argument';
  const profile = {stages:[{after:'owner', action:'supervised_run', argv:[marker]}]};
  writeFileSync(file, JSON.stringify({version:1, tasks:[{id:'legacy', scope, profile:'check', authorization:profile,
    branch:'feature/demo', revision:head, source:'$legacy', cursor:1, revoked:false}]}));
  const open = () => new ContinuationTasks(file, scope.bot, scope.sender, () => profile);
  let journal = open();
  assert.equal(journal.permitsJob('legacy', scope), false);
  for (let i = 0; i < 10; i++) {
    journal.start(scope, '$event' + i, 'check', head, 'feature/demo', '$event' + i);
    journal.revoke(scope);
    journal = open();
  }
  assert.equal(readFileSync(file, 'utf8').split(marker).length - 1, 1);
  assert.equal(journal.permitsJob('legacy', scope), false);
});

test('a supervised executor stage cannot change the revision authorized by its owner', async t => {
  const f = fixture(t, [{after:'owner', action:'supervised_run'}]);
  f.receipts.set('job-0', {scope, task:f.task, source:'job-0', revision:head, outcome:'owner'});
  await assert.rejects(f.open().advance(scope, f.task, 'job-0', f.verify,
    async () => ({source:'job-1', revision:fixed})), /revision/);
  const [pending] = f.open().waiting();
  assert.equal(pending.revision, head);
  assert.equal(pending.cursor, 0);
});

test('a delayed stop reaches earlier queued stages across restart but excludes a later start', async t => {
  const f = fixture(t, [{after:'succeeded', action:'supervised_run'}]);
  f.receipts.set('job-0', {scope, task:f.task, source:'job-0', revision:head, outcome:'succeeded'});
  await f.open().advance(scope, f.task, 'job-0', f.verify, async () => ({source:'final', revision:head}));
  const journal = f.open();
  const thread = {...scope, thread:'$thread', key:'other'};
  const other = journal.start(thread, '$other', 'workflow', head, 'feature/thread', '$other');
  const next = journal.start(scope, '$next', 'workflow', head, 'feature/next', '$next');
  assert.equal(f.open().revoke(scope, other), true);
  const reopened = f.open();
  assert.equal(reopened.permitsJob(f.task, scope), false);
  assert.equal(reopened.permitsJob(other, thread), true);
  assert.equal(reopened.permitsJob(next, scope), true);
  assert.equal(reopened.revoke(scope, other), false);
  assert.equal(reopened.revoke(scope, 'missing'), false);
  assert.equal(reopened.permitsJob(next, scope), true);
});

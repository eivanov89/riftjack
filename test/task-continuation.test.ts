import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ContinuationTasks, type TaskScope, type Receipt } from '../src/task-continuation.js';

const scope: TaskScope = { bot: '@builder:example.com', room: '!dm:example.com', sender: '@alice:example.com', key: 'conversation', session: 'native' };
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

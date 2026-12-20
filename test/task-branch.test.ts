import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { taskBranchRepo } from './fixtures/task-branch-git.js';
import { TaskBranch, type TaskBranchGrant } from '../src/task-branch.js';

const [base, a, b, c] = ['0', 'a', 'b', 'c'].map(x => x.repeat(40));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'task-branch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant: TaskBranchGrant = {
    task: '$task', bot: '@builder:example.com', owner: '@alice:example.com', room: '!demo:example.com',
    session: 'original', executor: 'build', wrapper: '/bin/build', repository: '/srv/projects/demo',
    destination: 'https://example.com/demo.git', branch: 'build/demo/run-42', base, initial: a,
    expiresAt: Date.now() + 60_000, maxFixes: 2,
  };
  const pushes: [string | null, string][] = [], builds = new Map<string, string>();
  const f = {
    duringReceipt: () => {}, grant, current: { ...grant } as TaskBranchGrant | undefined, tip: null as string | null, pushes, builds,
    drop: 'none' as 'none' | 'before push' | 'after push' | 'after submit', offline: false,
    open: (bound = grant) => new TaskBranch(dir, bound, () => f.current, {
      async tip() {
        if (f.offline) throw Error('offline');
        return f.tip;
      },
      async verify() {},
      async push(_ref, expected, head) {
        pushes.push([expected, head]);
        assert.equal(f.tip, expected);
        if (f.drop === 'before push') throw Error('interrupted');
        f.tip = head;
        if (f.drop === 'after push') throw Error('interrupted');
      },
    }, {
      submit(id, head) {
        assert.equal(f.tip, head);
        assert.equal(builds.has(id), false);
        builds.set(id, head);
        if (f.drop === 'after submit') throw Error('interrupted');
        return 'job-' + head;
      },
      recover(id, head) {
        if (builds.get(id) !== head) throw Error('missing receipt');
        return 'job-' + head;
      },
      failed(id, head, job) { f.duringReceipt(); return builds.get(id) === head && job === 'job-' + head; },
    }),
  };
  return f;
}

for (const drop of ['before push', 'after push'] as const) {
  test('missing branch after interrupted create stays stopped across restarts, ' + drop, async t => {
    const f = fixture(t);
    f.drop = drop;
    await assert.rejects(f.open().start(), /interrupted/);
    f.tip = null; // No request arrived, or the owner deleted A.
    f.drop = 'none';
    await assert.rejects(f.open().resume());
    await assert.rejects(f.open().resume());
    await assert.rejects(f.open().start());
    assert.deepEqual(f.pushes, [[null, a]]);
    assert.equal(f.builds.size, 0);
  });

  test('recover only the recorded A to B after a disconnect ' + drop, async t => {
    const f = fixture(t);
    const first = await f.open().start();
    f.drop = drop;
    await assert.rejects(f.open().onFailure(first.jobId, async () => b), /interrupted/);
    f.offline = true;
    await assert.rejects(f.open().resume(), /offline/);
    assert.deepEqual(f.pushes, [[null, a], [a, b]]);
    f.drop = 'none';
    f.offline = false;
    const second = await f.open().resume();
    assert.equal(second.head, b);
    assert.deepEqual(f.pushes.slice(1), drop === 'before push' ? [[a, b], [a, b]] : [[a, b]]);
    assert.deepEqual([...f.builds.values()], [a, b]);
  });
}

test('replay after lost submission result recovers only the saved receipt', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  f.drop = 'after submit';
  await assert.rejects(f.open().onFailure(first.jobId, async () => b), /interrupted/);
  const ids = [...f.builds.keys()];
  f.drop = 'none';
  const second = await f.open().onFailure(first.jobId, async () => assert.fail());
  assert.equal(second?.head, b);
  assert.deepEqual([...f.builds.keys()], ids);
  assert.equal(f.pushes.length, 2);
});

test('missing build receipt never causes another submission', async t => {
  const f = fixture(t);
  f.drop = 'after submit';
  await assert.rejects(f.open().start(), /interrupted/);
  f.builds.clear();
  f.drop = 'none';
  await assert.rejects(f.open().resume(), /missing receipt/);
  assert.equal(f.builds.size, 0);
});

test('a different bot, session or task cannot take over a branch or change its scope', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  for (const change of [{ bot: 'other' }, { session: 'new' }, { task: '$two' }, { branch: 'build/demo/other' },
    { destination: 'https://example.com/other.git' }, { maxFixes: 5 }]) {
    const other = { ...f.grant, ...change };
    f.current = other;
    await assert.rejects(f.open().onFailure(first.jobId, async () => assert.fail()));
    await assert.rejects(f.open(other).start());
    await assert.rejects(f.open(other).finish(a));
  }
  assert.equal(f.pushes.length, 1);
});

test('refresh the assignment and remote tip before preparing or publishing another fix', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  let starts = 0;
  const prepare = async () => { starts++; return b; };
  f.current = undefined;
  await assert.rejects(f.open().onFailure(first.jobId, prepare));
  f.current = { ...f.grant };
  assert.equal(await f.open().onFailure('unrelated', prepare), undefined);
  assert.equal(starts, 0);
  await assert.rejects(f.open().onFailure(first.jobId, async () => { f.current = undefined; return b; }));
  assert.deepEqual(f.pushes, [[null, a]]);
});

for (const tip of [null, c]) {
  test('a deleted or competing branch stops a pending update even if A later returns ' + tip, async t => {
    const f = fixture(t);
    const first = await f.open().start();
    f.drop = 'before push';
    await assert.rejects(f.open().onFailure(first.jobId, async () => b));
    f.tip = tip;
    f.drop = 'none';
    await assert.rejects(f.open().resume());
    f.tip = a;
    await assert.rejects(f.open().resume());
    assert.equal(f.pushes.length, 2);
    assert.equal(f.builds.size, 1);
  });
}

test('one writer prepares a fix, and an interrupted preparation cannot silently start twice', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  let contested = false;
  await assert.rejects(f.open().onFailure(first.jobId, async () => {
    await assert.rejects(f.open().onFailure(first.jobId, async () => b), /locked/);
    contested = true;
    return a;
  }), /advance/);
  assert.ok(contested);
  await assert.rejects(f.open().onFailure(first.jobId, async () => b));
  assert.deepEqual(f.pushes, [[null, a]]);
});

test('fix budget applies before preparation and closure survives restart', async t => {
  const f = fixture(t);
  f.current!.maxFixes = f.grant.maxFixes = 1;
  const first = await f.open().start();
  const second = await f.open().onFailure(first.jobId, async () => b);
  assert.ok(second);
  let starts = 0;
  await assert.rejects(f.open().onFailure(second.jobId, async () => { starts++; return c; }));
  assert.equal(starts, 0);
  await assert.rejects(f.open().finish(a));
  await f.open().finish(b);
  await assert.rejects(f.open().resume());
  await assert.rejects(f.open().start());
  assert.equal(f.tip, b);
});

test('a confirmed first creation recovers without another push', async t => {
  const f = fixture(t);
  f.drop = 'after push';
  await assert.rejects(f.open().start(), /interrupted/);
  f.drop = 'none';
  const restored = await f.open().resume();
  assert.equal(restored.head, a);
  assert.deepEqual(f.pushes, [[null, a]]);
  assert.deepEqual([...f.builds.values()], [a]);
});

test('the original assignment can cover C, but only the failure of B starts it', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  const second = await f.open().onFailure(first.jobId, async () => b);
  assert.ok(second);
  const starts: string[] = [];
  const prepare = async (head: string) => { starts.push(head); return c; };
  await f.open().onFailure(first.jobId, prepare);
  await f.open().onFailure(second.jobId, prepare);
  await f.open().onFailure(second.jobId, prepare);
  assert.deepEqual(starts, [b]);
  assert.deepEqual(f.pushes, [[null, a], [a, b], [b, c]]);
  assert.deepEqual([...f.builds.values()], [a, b, c]);
});

test('expiry after submission stops work before the first diagnostic read', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t);
  const first = await f.open().start();
  t.mock.timers.tick(60_000);
  let started = false;
  await assert.rejects(f.open().onFailure(first.jobId, async () => { started = true; return b; }));
  assert.equal(started, false);
  assert.equal(f.pushes.length, 1);
});

for (const timing of ['before final read', 'after final read']) {
  test('a detected Git conflict remains blocked when the old tip returns ' + timing, async t => {
    const { git, repo, fork, root, backend, a, b, commit } = taskBranchRepo(t);
    const foreign = commit('Concurrent work');
    const grant: TaskBranchGrant = {
      task: '$task', bot: '@builder:example.com', owner: '@alice:example.com', room: '!demo:example.com',
      session: 'original', executor: 'build', wrapper: '/bin/build', repository: repo, destination: fork,
      branch: 'build/demo/run-42', base: a, initial: a, expiresAt: Date.now() + 60_000, maxFixes: 1,
    };
    const builds: string[] = [];
    let attempts = 0;
    const open = () => new TaskBranch(join(root, 'tasks'), grant, () => grant, {
      ...backend,
      async push(ref, expected, head, authorize) {
        attempts++;
        const compete = () => git('push', fork, foreign + ':' + ref);
        if (attempts === 2 && timing === 'before final read') compete();
        await backend.push(ref, expected, head, () => {
          authorize?.();
          if (attempts === 2 && timing === 'after final read') compete();
        });
      },
    }, {
      submit(id, head) { builds.push(head); return id; },
      recover(id) { return id; },
      failed() { return true; },
    });
    const first = await open().start();
    await assert.rejects(open().onFailure(first.jobId, async () => b));
    const ref = 'refs/heads/' + grant.branch;
    assert.equal(await backend.tip(ref), foreign);
    git('--git-dir=' + fork, 'update-ref', ref, a, foreign);
    await assert.rejects(open().resume());
    assert.equal(attempts, 2);
    assert.deepEqual(builds, [a]);
  });
}

test('expiry while checking the failed build prevents diagnostic access', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t);
  const first = await f.open().start();
  f.duringReceipt = () => t.mock.timers.tick(60_000);
  let reads = 0;
  await assert.rejects(f.open().onFailure(first.jobId, async () => { reads++; return b; }));
  assert.equal(reads, 0);
});

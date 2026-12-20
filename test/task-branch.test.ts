import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { configureBallast, DiskBallast } from '../src/disk-ballast.js';
import { TaskBranchConflict } from '../src/task-branch-git.js';
import { taskBranchRepo } from './fixtures/task-branch-git.js';
import { TaskBranch, type TaskBranchGrant } from '../src/task-branch.js';

const builder = '@builder:example.com';
const [base, a, b, c] = ['0', 'a', 'b', 'c'].map(x => x.repeat(40));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'task-branch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant: TaskBranchGrant = {
    task: '$task', bot: builder, owner: '@alice:example.com', room: '!demo:example.com',
    session: 'original', executor: 'build', wrapper: '/bin/build', repository: '/srv/projects/demo',
    destination: 'https://example.com/demo.git', branch: 'build/demo/run-42', base, initial: a,
    expiresAt: Date.now() + 60_000, maxFixes: 2,
  };
  const pushes: [string | null, string][] = [], builds = new Map<string, string>();
  const f = {
    verify: (_base: string, _head: string) => {},
    beforePush: () => {}, afterPush: () => {}, afterRead: () => {}, duringReceipt: () => {},
    dir, grant, current: { ...grant } as TaskBranchGrant | undefined, tip: null as string | null, pushes, builds,
    drop: 'none' as 'none' | 'before push' | 'after push' | 'after submit' | 'before submit' | 'refused', offline: false,
    open: (bound = grant, caller = builder) => new TaskBranch(dir, bound, {
      isolatedBot: () => caller,
      current: () => f.current,
      suspend: task => { assert.equal(task, bound.task); f.current = undefined; },
    }, {
      async tip() {
        if (f.offline) throw Error('offline');
        f.afterRead();
        return f.tip;
      },
      async verify(parent, head) { f.verify(parent, head); },
      async push(_ref, expected, head, begin) {
        f.beforePush();
        if (f.offline) throw Error('offline');
        if (f.tip !== expected) throw new TaskBranchConflict(f.tip === head);
        begin();
        pushes.push([expected, head]);
        assert.equal(f.tip, expected);
        if (f.drop === 'refused') throw new TaskBranchConflict();
        if (f.drop === 'before push') throw Error('interrupted');
        f.tip = head;
        f.afterPush();
        if (f.drop === 'after push') throw Error('interrupted');
      },
    }, {
      submit(id, head, begin) {
        begin();
        assert.equal(f.tip, head);
        if (f.drop === 'before submit') throw Error('interrupted');
        if (builds.has(id)) assert.equal(builds.get(id), head);
        builds.set(id, head);
        if (f.drop === 'after submit') throw Error('interrupted');
        return 'job-' + head;
      },
      find(id, head) {
        f.duringReceipt();
        if (builds.get(id) === head) return { id: 'job-' + head, state: 'failed' };
      },
    }),
  };
  return f;
}

test('retry start after interrupted validation, before there is a binding', async t => {
  const f = fixture(t);
  const checks: string[][] = [];
  f.verify = (parent, head) => {
    checks.push([parent, head]);
    if (checks.length === 1) throw Error('unavailable');
  };
  await assert.rejects(f.open().start(), /unavailable/);
  assert.equal(f.pushes.length, 0);
  const first = await f.open().start();
  assert.deepEqual(await f.open().resume(), first);
  assert.deepEqual(checks, [[base, a], [base, a]]);
  assert.deepEqual(f.pushes, [[null, a]]);
  assert.deepEqual([...f.builds.values()], [a]);
});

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

test('a failed preflight cannot adopt another writer’s publication of the intended commit', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  f.beforePush = () => { throw Error('preflight'); };
  await assert.rejects(f.open().onFailure(first.jobId, async () => b), /preflight/);
  f.tip = b;
  await assert.rejects(f.open().resume());
  await assert.rejects(f.open().resume());
  assert.deepEqual(f.pushes, [[null, a]]);
  assert.deepEqual([...f.builds.values()], [a]);
});

for (const observed of ['acknowledgement', 'recovery read']) {
  test('a known update survives a failed check and cannot undo a rollback after ' + observed, async t => {
    const f = fixture(t);
    const first = await f.open().start();
    if (observed === 'acknowledgement') {
      f.afterPush = () => { f.offline = true; };
      await assert.rejects(f.open().onFailure(first.jobId, async () => b), /offline/);
      f.offline = false;
      f.afterPush = () => {};
    } else {
      f.drop = 'after push';
      await assert.rejects(f.open().onFailure(first.jobId, async () => b), /interrupted/);
      f.drop = 'none';
      f.afterRead = () => { f.current = undefined; };
      await assert.rejects(f.open().resume());
      f.afterRead = () => {};
      f.current = f.grant;
    }
    f.tip = a; // The owner restored A after B was acknowledged or observed.
    await assert.rejects(f.open().resume());
    await assert.rejects(f.open().resume());
    assert.deepEqual(f.pushes, [[null, a], [a, b]]);
    assert.deepEqual([...f.builds.values()], [a]);
  });
}

test('a known update with a delayed confirmation can still build once through replay', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  f.afterPush = () => { f.offline = true; };
  await assert.rejects(f.open().onFailure(first.jobId, async () => b), /offline/);
  await assert.rejects(f.open().resume(), /offline/);
  f.offline = false;
  const second = await f.open().onFailure(first.jobId, async () => assert.fail());
  assert.equal(second?.head, b);
  assert.deepEqual(await f.open().resume(), second);
  assert.deepEqual(f.pushes, [[null, a], [a, b]]);
  assert.deepEqual([...f.builds.values()], [a, b]);
});

test('authorization lost at dispatch leaves no push for another writer to complete', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  f.beforePush = () => { f.current = undefined; };
  await assert.rejects(f.open().onFailure(first.jobId, async () => b), /assignment/);
  f.current = f.grant;
  f.tip = b;
  await assert.rejects(f.open().resume());
  assert.deepEqual(f.pushes, [[null, a]]);
  assert.deepEqual([...f.builds.values()], [a]);
});

test('a completed fix survives a failed preflight read without a second preparation', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  await assert.rejects(f.open().onFailure(first.jobId, async () => { f.offline = true; return b; }), /offline/);
  await assert.rejects(f.open().resume(), /offline/);
  f.offline = false;
  f.current = undefined;
  await assert.rejects(f.open().resume(), /assignment/);
  f.current = f.grant;
  const second = await f.open().onFailure(first.jobId, async () => assert.fail());
  assert.equal(second?.head, b);
  assert.deepEqual(await f.open().resume(), second);
  assert.deepEqual(f.pushes, [[null, a], [a, b]]);
  assert.deepEqual([...f.builds.values()], [a, b]);
});

test('a failure arriving before resume can match an accepted build whose reply was lost', async t => {
  const f = fixture(t);
  f.drop = 'after submit';
  await assert.rejects(f.open().start(), /interrupted/);
  f.drop = 'none';
  await f.open().onFailure('unrelated', async () => assert.fail());
  const fix = await f.open().onFailure('job-' + a, async () => b);
  assert.equal(fix?.head, b);
  assert.deepEqual([...f.builds.values()], [a, b]);
});

test('a refused update stays stopped even when the previous tip still matches', async t => {
  const f = fixture(t);
  const first = await f.open().start();
  f.drop = 'refused';
  await assert.rejects(f.open().onFailure(first.jobId, async () => b));
  f.drop = 'none';
  assert.equal(f.tip, a);
  await assert.rejects(f.open().resume());
  assert.deepEqual(f.pushes, [[null, a], [a, b]]);
  assert.deepEqual([...f.builds.values()], [a]);
});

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

test('restart between the task record and executor admission resumes the same revision', async t => {
  const f = fixture(t);
  f.drop = 'before submit';
  await assert.rejects(f.open().start(), /interrupted/);
  assert.equal(f.builds.size, 0);
  f.drop = 'none';
  await f.open().onFailure('unrelated', async () => assert.fail());
  assert.equal(f.builds.size, 0);
  const first = await f.open().resume();
  assert.equal(first.head, a);
  assert.deepEqual(f.pushes, [[null, a]]);
  assert.deepEqual([...f.builds.values()], [a]);
});

test('missing build receipt never causes another submission after the job ID is recorded', async t => {
  const f = fixture(t);
  await f.open().start();
  f.builds.clear();
  await assert.rejects(f.open().resume(), /Missing or changed build receipt/);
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
    const handle = f.open(other, change.bot);
    if (change.bot) await assert.rejects(handle.start(), /different assignment/);
    else await assert.rejects(handle.start());
    await assert.rejects(handle.finish(a));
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
    await assert.rejects(f.open().onFailure(first.jobId, async () => b), { name: 'TaskBranchBusyError' });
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
      task: '$task', bot: builder, owner: '@alice:example.com', room: '!demo:example.com',
      session: 'original', executor: 'build', wrapper: '/bin/build', repository: repo, destination: fork,
      branch: 'build/demo/run-42', base: a, initial: a, expiresAt: Date.now() + 60_000, maxFixes: 1,
    };
    const builds: string[] = [];
    let attempts = 0;
    const open = () => new TaskBranch(join(root, 'tasks'), grant, {
      isolatedBot: () => builder, current: () => grant, suspend: () => assert.fail(),
    }, {
      ...backend,
      async push(ref, expected, head, authorize) {
        attempts++;
        const compete = () => git('push', fork, foreign + ':' + ref);
        if (attempts === 2 && timing === 'before final read') compete();
        await backend.push(ref, expected, head, () => {
          authorize();
          if (attempts === 2 && timing === 'after final read') compete();
        });
      },
    }, {
      submit(id, head, begin) { begin(); builds.push(head); return id; },
      find(id) { return { id, state: 'failed' }; },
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

for (const competing of [false, true]) {
  test('a Git spawn failure keeps creation conditional on absence, competing writer ' + competing, async t => {
    const { root, repo, fork, a, backend, git } = taskBranchRepo(t);
    const grant = { ...fixture(t).grant, repository: repo, destination: fork, base: a, initial: a };
    let fail = true;
    const submitted: string[] = [];
    const open = () => new TaskBranch(join(root, 'tasks'), grant, {
      isolatedBot: () => builder, current: () => grant, suspend: () => assert.fail(),
    }, {
      ...backend,
      async push(ref, expected, head, begin) {
        const path = process.env.PATH!;
        try {
          await backend.push(ref, expected, head, () => {
            begin();
            if (fail) process.env.PATH = root; // No Git executable here.
          });
        } finally { process.env.PATH = path; }
      },
    }, {
      submit(id, head, begin) { begin(); submitted.push(head); return id; },
      find(id) { return { id, state: undefined }; },
    });
    await assert.rejects(open().start(), /Git/);
    assert.equal(await backend.tip('refs/heads/' + grant.branch), null);
    fail = false;
    if (competing) {
      git('push', fork, a + ':refs/heads/' + grant.branch);
      await assert.rejects(open().resume());
      assert.equal(submitted.length, 0);
      return;
    }
    const first = await open().resume();
    assert.equal(first.head, a);
    assert.deepEqual(await open().resume(), first);
    assert.deepEqual(submitted, [a]);
  });
}

for (const timing of ['before retry', 'after interrupted retry']) {
  test('an uncertain update can complete late, ' + timing, async t => {
    const f = fixture(t);
    const first = await f.open().start();
    f.drop = 'before push';
    await assert.rejects(f.open().onFailure(first.jobId, async () => b), /interrupted/);
    f.drop = 'none';
    if (timing === 'before retry') {
      f.beforePush = () => { f.tip = b; };
    } else {
      f.beforePush = () => { throw Error('preflight'); };
      await assert.rejects(f.open().resume(), /preflight/);
      f.tip = b;
      f.beforePush = () => {};
    }
    const second = await f.open().resume();
    assert.equal(second.head, b);
    assert.deepEqual(await f.open().resume(), second);
    assert.deepEqual(f.pushes, [[null, a], [a, b]]);
    assert.deepEqual([...f.builds.values()], [a, b]);
  });
}

for (const outcome of ['blocked', 'confirming']) {
  for (const reserve of [true, false]) {
    test('retain Git outcome or suspend the task on SQLite failure, ' + outcome + ', reserve ' + reserve, async t => {
      const f = fixture(t);
      const first = await f.open().start();
      if (outcome === 'blocked') f.drop = 'refused';
      const ballast = new DiskBallast(f.dir, reserve ? 1 : 0, () => 10 * 1024 ** 3);
      if (reserve) {
        await ballast.maintain();
        assert.equal(ballast.remaining, 1);
        configureBallast(ballast);
      }
      let failures = 0;
      const run = StatementSync.prototype.run;
      const fault = t.mock.method(StatementSync.prototype, 'run', function (this: StatementSync, ...args: SQLInputValue[]) {
        if (JSON.parse(String(args.at(-1))).phase === outcome && (!reserve || failures === 0)) {
          failures++;
          throw Object.assign(Error('disk full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
        }
        return Reflect.apply(run, this, args);
      });
      try {
        const update = f.open().onFailure(first.jobId, async () => b);
        if (!reserve) await assert.rejects(update, /storage failed/);
        else if (outcome === 'blocked') await assert.rejects(update, /Reconcile/);
        else assert.equal((await update)?.head, b);
      } finally {
        fault.mock.restore();
        configureBallast();
      }
      assert.equal(failures, 1);
      assert.equal(ballast.remaining, 0);
      assert.equal(f.current !== undefined, reserve);
      // A refused update still has A. After acknowledgement the owner restored A.
      f.tip = a;
      f.drop = 'none';
      await assert.rejects(f.open().resume(), /assignment|Reconcile|interrupted/);
      assert.deepEqual(f.pushes, [[null, a], [a, b]]);
      assert.deepEqual([...f.builds.values()], reserve && outcome === 'confirming' ? [a, b] : [a]);
    });
  }
}

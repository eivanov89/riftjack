import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { configureBallast, DiskBallast } from '../src/disk-ballast.js';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { parseExecutorRequest, type ExecutorOperation } from '../src/executor-protocol.js';
import { closeAbandonedTaskBranch, openTaskBranch, type TaskBranchGrant } from '../src/task-branch.js';
import { retire } from './fixtures/executor-rotation.js';
import { taskBranchRepo } from './fixtures/task-branch-git.js';

function workflow(t: TestContext) {
  const { root, repo, fork, git, a: base, b: initial, commit } = taskBranchRepo(t);
  const grant: TaskBranchGrant = {
    task: '$task', bot: '@builder:example.com', owner: '@alice:example.com', room: '!dm:example.com', thread: '$thread', session: 'native',
    repository: repo, destination: fork, branch: 'build/demo/run-42', base, initial, maxFixes: 2, expiresAt: Date.now() + 360_000,
    executor: 'build', wrapper: join(root, 'build'),
  };
  writeFileSync(grant.wrapper, `#!/bin/sh
echo "$1" >> "$0.runs"
printf "failure %s" "$1" > "$0.log.$1"
exit 1
`, { mode: 0o700 });
  const file = join(root, 'jobs.json');
  const route = { alias: grant.executor, room: '!build:example.com', recipient: '@executor:example.com' };
  const tip = () => git('--git-dir=' + fork, 'rev-parse', 'refs/heads/' + grant.branch);
  const sent: ExecutorOperation[] = [];
  const notices: string[] = [];
  const delivery = { loseReplyFor: '' };
  const io: ExecutorClientTransport = {
    authorized: sender => sender === grant.owner, stopping: () => false, dmAllowed: async () => true, roomAllowed: async () => true,
    encrypt: async (_, content) => content, notify: id => { notices.push(id); },
    send: async (room, _txn, ciphertext) => {
      assert.equal(room, route.room);
      const event = ciphertext as { body: string; 'riftjack.executor_request': ExecutorOperation };
      const run = parseExecutorRequest(event.body, route.recipient, {
        workspace: repo, rooms: [room], mode: 'limited', senders: [grant.bot], sudoActions: {},
      });
      assert.ok(run?.action === 'run');
      assert.equal(run.timeoutSeconds, 3600);
      assert.deepEqual(run.argv, [grant.wrapper, tip()]);
      assert.equal(spawnSync(run.argv[0], run.argv.slice(1)).status, 1);
      sent.push(event['riftjack.executor_request']);
      if (run.id === delivery.loseReplyFor) throw Error('Lost build reply');
      return '$' + run.id;
    },
  };
  const openJobs = () => new ExecutorJobs(file, grant.bot, 'codex',
    { routes: new Map([[route.alias, route]]), users: [] }, grant.owner, io);
  const host = {
    jobs: openJobs(), active: grant as TaskBranchGrant | undefined,
    current(task: string) { return task === this.active?.task ? this.active : undefined; },
    suspend(task: string) { assert.equal(task, grant.task); this.active = undefined; },
  };
  const open = () => openTaskBranch(join(root, 'tasks'), grant, host);
  const fail = async (jobId: string, state = 'failed') => {
    const operation = sent.at(-1)!;
    assert.equal(operation.jobId, jobId);
    const request = '$' + jobId;
    await host.jobs.receive(route.room, { type: 'm.room.message', sender: route.recipient, event_id: request + '-failed',
      content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: request },
        'riftjack.executor_observation': { ...operation, request, sequence: 1, state, code: 1 } } });
  };
  const diagnostics: string[] = [];
  const prepare = async (head: string) => {
    diagnostics.push(head); // First request for the build log, before any edit.
    assert.equal(readFileSync(grant.wrapper + '.log.' + head, 'utf8'), 'failure ' + head);
    return commit('Fix');
  };
  const saved = () => {
    const db = new DatabaseSync(join(root, 'tasks', 'task-branches.sqlite'), { readOnly: true });
    try { return JSON.parse(String(db.prepare('SELECT step FROM branches WHERE task = ?').get(grant.task)!.step)); }
    finally { db.close(); }
  };
  return { root, fork, git, initial, grant, file, tip, sent, notices, delivery, io, openJobs, host, open, fail, diagnostics, prepare, saved };
}

for (const reset of ['before failure', 'while queued', 'none']) {
  test('lost build reply, restart and archived replay with reset ' + reset, async t => {
    const { root, fork, git, initial, grant, file, tip, sent, notices, delivery, io, openJobs, host, open, fail, diagnostics, prepare, saved } = workflow(t);
    // Restart begins after publication but before the journal accepts the build.
    io.stopping = () => git('--git-dir=' + fork, 'for-each-ref', '--format=%(objectname)', 'refs/heads/' + grant.branch) === initial;
    await assert.rejects(open().start(), /unavailable|stopping/);
    assert.equal(tip(), initial);
    assert.equal(existsSync(file), false);
    io.stopping = () => false;
    host.jobs = openJobs();
    const first = await open().resume();
    assert.deepEqual(await open().resume(), first);
    await host.jobs.pump();
    await fail(first.jobId);
    const fix = await open().onFailure(first.jobId, prepare);
    assert.ok(fix);
    assert.equal(tip(), fix.head);
    delivery.loseReplyFor = fix.jobId;
    await assert.rejects(host.jobs.pump(), /Lost build reply/);

    host.jobs = openJobs();
    if (reset === 'before failure') host.active = undefined;
    await fail(fix.jobId);
    assert.equal(notices.length, 2);
    if (reset === 'while queued') host.active = undefined;

    const journal = JSON.parse(readFileSync(file, 'utf8'));
    const { id, origin } = journal.jobs[1];
    assert.equal(id, fix.jobId);
    const status = () => JSON.parse(host.jobs.call({ action: 'status', job_id: id },
      { ...origin, session: host.active?.session ?? 'replacement', event: '$status' }));
    assert.equal(status().state, 'failed');
    const replay = async () => {
      for (const job of [first.jobId, fix.jobId]) {
        const delivery = open().onFailure(job, prepare);
        if (host.active) await delivery;
        else await assert.rejects(delivery);
      }
      await host.jobs.pump();
      const runs = readFileSync(grant.wrapper + '.runs', 'utf8').trim().split('\n');
      assert.equal(runs.filter(head => head === fix.head).length, 1);
      assert.deepEqual(diagnostics, host.active ? [initial, fix.head] : [initial]);
    };
    if (host.active) assert.deepEqual(await open().resume(), fix);
    else await assert.rejects(open().resume());
    await replay();

    retire(file, job => job === id);
    host.jobs = openJobs();
    if (host.active) assert.equal(status().state, 'archived');
    else assert.throws(status);
    await replay();

    if (!host.active) {
      // No live executor or native session is needed for operator reconciliation.
      const close = (head: string | null, original = grant) => closeAbandonedTaskBranch(join(root, 'tasks'), original, head);
      await assert.rejects(close(fix.head, { ...grant, session: 'replacement' }));
      await assert.rejects(close(initial));
      git('--git-dir=' + fork, 'update-ref', 'refs/heads/' + grant.branch, initial, fix.head);
      await assert.rejects(close(fix.head));
      const observed = reset === 'before failure' ? null : initial;
      if (!observed) git('--git-dir=' + fork, 'update-ref', '-d', 'refs/heads/' + grant.branch, initial);
      await close(observed);
      const closed = saved();
      assert.equal(closed.phase, 'closed');
      assert.equal(closed.finalTip, observed);
      assert.equal(closed.head, fix.head);
      await assert.rejects(close(observed));
      host.active = grant;
      await assert.rejects(open().start());
      await assert.rejects(open().resume(), /closed/);
      assert.equal(git('ls-remote', '--refs', fork), observed ? observed + '\trefs/heads/' + grant.branch : '');
      assert.equal(sent.length, 2);
    }
  });
}

test('operator closure retains the attempt when preparation is interrupted', async t => {
  const { root, grant, host, open, fail, saved } = workflow(t);
  const first = await open().start();
  await host.jobs.pump();
  await fail(first.jobId);
  await assert.rejects(open().onFailure(first.jobId, async () => { throw Error('interrupted'); }), /interrupted/);
  host.active = undefined;
  await closeAbandonedTaskBranch(join(root, 'tasks'), grant, first.head);
  assert.equal(saved().fixes, 1);
});

test('a full executor journal defers admission of the published fix until rotation', async t => {
  const { file, host, open, openJobs, tip, fail, prepare, diagnostics, saved, sent } = workflow(t);
  const first = await open().start();
  await host.jobs.pump();
  await fail(first.jobId);
  const [sample] = JSON.parse(readFileSync(file, 'utf8')).jobs;
  const full = Array.from({ length: 999 }, (_, i) => ({ ...sample, id: 'old-' + i, requestId: 'old-' + i }));
  writeFileSync(file, JSON.stringify({ version: 1, jobs: [sample, ...full] }));
  host.jobs = openJobs();
  await assert.rejects(open().onFailure(first.jobId, prepare), /journal is full/);
  const { requestId, head } = saved();
  assert.equal(tip(), head);
  assert.notEqual(head, first.head);

  retire(file, job => job !== first.jobId);
  host.jobs = openJobs();
  const fix = await open().resume();
  assert.equal(fix.head, head);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).jobs[1].requestId, requestId);
  assert.deepEqual(await open().resume(), fix);
  assert.deepEqual(diagnostics, [first.head]);
  await host.jobs.pump();
  assert.deepEqual(sent.map(op => op.jobId), [first.jobId, fix.jobId]);
});

test('reset preserves an admitted but unsent build without transferring its assignment', async t => {
  const { root, grant, host, open, openJobs, fail, sent, prepare, diagnostics } = workflow(t);
  const first = await open().start();
  assert.equal(sent.length, 0);
  host.active = { ...grant, session: 'replacement' };
  host.jobs = openJobs();
  await host.jobs.pump();
  await fail(first.jobId);
  await assert.rejects(open().onFailure(first.jobId, prepare));
  const replacement = openTaskBranch(join(root, 'tasks'), host.active, host);
  await assert.rejects(replacement.onFailure(first.jobId, prepare));
  host.jobs = openJobs();
  await host.jobs.pump();
  assert.deepEqual(sent.map(op => op.jobId), [first.jobId]);
  assert.deepEqual(diagnostics, []);
});

for (const fault of ['open', 'file sync', 'directory sync', 'retry succeeds', 'retry fails'] as const) {
  test('build journal recovery keeps the original request, fault at ' + fault, async t => {
    const { root, file, host, open, openJobs, tip, fail, prepare, diagnostics, saved, sent } = workflow(t);
    const first = await open().start();
    await host.jobs.pump();
    await fail(first.jobId);

    const retry = fault === 'retry succeeds' || fault === 'retry fails';
    const replaced = fault === 'directory sync' || retry;
    const temporary = file + '.tmp';
    if (fault === 'open') mkdirSync(temporary);
    const ballast = new DiskBallast(root, retry ? 1 : 0, () => 10 * 1024 ** 3);
    if (retry) {
      await ballast.maintain();
      assert.equal(ballast.remaining, 1);
      configureBallast(ballast);
    }
    const sync = fs.fsyncSync;
    const flush = t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fs.fstatSync(fd).isDirectory() !== replaced) return sync(fd);
      if (retry) {
        if (!ballast.remaining && fault === 'retry succeeds') return sync(fd);
        // A completed replacement is already admitted. Losing the assignment
        // now cannot undo it or authorize a second admission.
        if (fault === 'retry succeeds') host.active = undefined;
        throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
      }
      throw Error('sync failure');
    });
    syncBuiltinESMExports();
    try {
      const update = open().onFailure(first.jobId, prepare);
      if (fault === 'retry succeeds') {
        const accepted = await update;
        assert.ok(accepted);
        assert.equal(saved().jobId, accepted.jobId);
        assert.equal(host.active, undefined);
      } else {
        await assert.rejects(update, /journal write failed/);
        await assert.rejects(host.jobs.pump(), /journal write failed/);
      }
      if (retry) assert.equal(ballast.remaining, 0);
    } finally {
      configureBallast();
      flush.mock.restore();
      syncBuiltinESMExports();
    }
    const fix = saved();
    assert.equal(fix.phase, fault === 'retry succeeds' ? 'building' : 'confirming');
    assert.equal(tip(), fix.head);
    assert.notEqual(fix.head, first.head);
    const prior = JSON.parse(readFileSync(file, 'utf8')).jobs;
    assert.equal(prior.length, replaced ? 2 : 1);
    if (fault === 'open') rmdirSync(temporary);
    host.jobs = openJobs();
    if (!host.active) {
      await assert.rejects(open().resume());
      await host.jobs.pump();
      assert.deepEqual(sent.map(op => op.jobId), [first.jobId, prior[1].id]);
      return;
    }
    const resumed = await open().resume();
    if (replaced) assert.equal(resumed.jobId, prior[1].id);
    assert.equal(resumed.head, fix.head);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).jobs[1].requestId, fix.requestId);
    assert.deepEqual(await open().resume(), resumed);
    await host.jobs.pump();
    assert.deepEqual(diagnostics, [first.head]);
    assert.deepEqual(sent.map(op => op.jobId), [first.jobId, resumed.jobId]);
  });
}

test('an invalid initial base does not consume the task or branch', async t => {
  const { open, host, grant, initial, tip } = workflow(t);
  const approved = { ...grant };
  grant.base = initial;
  grant.initial = approved.base;
  await assert.rejects(open().start(), /descend/);
  Object.assign(grant, approved);
  host.active = approved;
  const first = await open().start();
  assert.equal(first.head, initial);
  assert.equal(tip(), initial);
});

test('archiving the current job before closure requires operator reconciliation', async t => {
  const { root, file, grant, host, open, openJobs, fail, diagnostics, prepare, saved, tip } = workflow(t);
  const first = await open().start();
  await host.jobs.pump();
  await fail(first.jobId);
  retire(file, job => job === first.jobId);
  host.jobs = openJobs();

  await assert.rejects(open().resume(), /receipt/);
  assert.equal(await open().onFailure('unrelated', prepare), undefined);
  await assert.rejects(open().onFailure(first.jobId, prepare), /receipt/);
  assert.deepEqual(diagnostics, []);
  await assert.rejects(open().finish(first.head), /receipt/);
  assert.equal(saved().phase, 'building');
  await closeAbandonedTaskBranch(join(root, 'tasks'), grant, tip());
  assert.equal(saved().phase, 'closed');
  assert.equal(saved().finalTip, first.head);
});

test('two tasks opened before admission share the bot journal across restart', async t => {
  const { root, grant, host, open, openJobs, file, sent } = workflow(t);
  const other = { ...grant, task: '$other', branch: 'build/demo/another' };
  host.current = task => task === other.task ? other : host.active;
  const second = () => openTaskBranch(join(root, 'tasks'), other, host);
  const one = open(), two = second();
  const first = await one.start();
  const next = await two.start();
  assert.notEqual(first.jobId, next.jobId);
  const ids = [first.jobId, next.jobId];
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).jobs.map((j: { id: string }) => j.id), ids);
  host.jobs = openJobs();
  await assert.rejects(one.resume(), /assignment/);
  assert.deepEqual(await open().resume(), first);
  assert.deepEqual(await second().resume(), next);
  await host.jobs.pump();
  await host.jobs.pump();
  assert.deepEqual(sent.map(op => op.jobId), ids);
});

test('a pinned HTTPS mirror refusing B cannot be retried by resume or failure replay', async t => {
  const { root, grant, initial, host, open, fail, prepare, diagnostics, saved, tip } = workflow(t);
  grant.destination = 'https://mirror.example/example/project.git';
  const oldPath = process.env.PATH!;
  t.after(() => { process.env.PATH = oldPath; });
  // Route the successful creation and subsequent reads to the private test fork.
  writeFileSync(join(root, 'git'), `#!/bin/sh
PATH="\${PATH#*:}"
export GIT_ALLOW_PROTOCOL=file
case " $* " in
  *" ls-remote "*) exec git ls-remote --refs "$HOME/fork.git" "refs/heads/${grant.branch}" ;;
  *" push "*)
    echo push >> "$HOME/attempts"
    if [ ! -f "$HOME/created" ]; then
      touch "$HOME/created"
      exec git push --porcelain "$HOME/fork.git" "${initial}:refs/heads/${grant.branch}"
    fi
    echo "remote: Permission to example/project.git denied to demo-user." >&2
    exit 128 ;;
  *) exec git "$@" ;;
esac
`, { mode: 0o700 });
  process.env.PATH = root + ':' + oldPath;
  const first = await open().start();
  await host.jobs.pump();
  await fail(first.jobId);
  await assert.rejects(open().onFailure(first.jobId, prepare));
  await assert.rejects(open().resume());
  await open().onFailure(first.jobId, prepare);
  assert.equal(readFileSync(join(root, 'attempts'), 'utf8'), 'push\npush\n');
  assert.equal(saved().phase, 'blocked');
  assert.equal(tip(), initial);
  assert.deepEqual(diagnostics, [initial]);
});

for (const stage of ['file sync', 'rename']) {
  test('expiry before journal replacement prevents admission on disk reserve retry, ' + stage, async t => {
    const { root, file, grant, host, open, openJobs, fail, prepare, diagnostics, saved, sent } = workflow(t);
    const first = await open().start();
    await host.jobs.pump();
    await fail(first.jobId);
    const ballast = new DiskBallast(root, 1, () => 10 * 1024 ** 3);
    await ballast.maintain();
    assert.equal(ballast.remaining, 1);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const full = () => {
      t.mock.timers.tick(grant.expiresAt - Date.now());
      throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    };
    const sync = fs.fsyncSync, rename = fs.renameSync;
    const fault = stage === 'file sync'
      ? t.mock.method(fs, 'fsyncSync', (fd: number) => ballast.remaining ? full() : sync(fd))
      : t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => ballast.remaining ? full() : rename(from, to));
    syncBuiltinESMExports();
    configureBallast(ballast);
    try {
      await assert.rejects(open().onFailure(first.jobId, prepare), /assignment/);
    } finally {
      configureBallast();
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(ballast.remaining, 0);
    assert.equal(saved().phase, 'confirming');
    assert.deepEqual(diagnostics, [first.head]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).jobs.map((j: { id: string }) => j.id), [first.jobId]);
    await host.jobs.pump();
    host.jobs = openJobs();
    await assert.rejects(open().resume(), /assignment/);
    await host.jobs.pump();
    assert.deepEqual(sent.map(op => op.jobId), [first.jobId]);
  });
}

test('an amended fix blocks further preflight without spending another attempt', async t => {
  const { host, open, initial, tip, saved, git, fail } = workflow(t);
  const first = await open().start();
  await host.jobs.pump();
  await fail(first.jobId);
  let attempts = 0;
  const amend = async () => {
    attempts++;
    git('commit', '--amend', '--allow-empty', '-m', 'Amended fix');
    return git('rev-parse', 'HEAD');
  };
  await assert.rejects(open().onFailure(first.jobId, amend), /descend/);
  const stopped = saved();
  assert.equal(stopped.phase, 'blocked');
  assert.equal(stopped.trigger, first.jobId);
  assert.equal(stopped.fixes, 1);
  await assert.rejects(open().resume(), /interrupted/);
  await open().onFailure(first.jobId, amend);
  assert.equal(attempts, 1);
  assert.equal(tip(), initial);
});

test('a timed-out build reports the stop without using a fix', async t => {
  const { host, open, fail, prepare, diagnostics, saved, sent } = workflow(t);
  const first = await open().start();
  await host.jobs.pump();
  await fail(first.jobId, 'timed_out');
  await assert.rejects(open().onFailure(first.jobId, prepare), /timed_out/);
  assert.deepEqual(diagnostics, []);
  assert.equal(saved().fixes, 0);
  assert.deepEqual(sent.map(op => op.jobId), [first.jobId]);
  await open().finish(first.head);
});

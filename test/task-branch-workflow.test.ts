import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ExecutorJobs, type ExecutorClientTransport } from '../src/executor-jobs.js';
import { parseExecutorRequest, type ExecutorOperation } from '../src/executor-protocol.js';
import { closeAbandonedTaskBranch, openTaskBranch, type TaskBranchGrant } from '../src/task-branch.js';
import { taskBranchRepo } from './fixtures/task-branch-git.js';

for (const reset of ['before failure', 'while queued', 'none']) {
  test('lost build reply, restart and archived replay with reset ' + reset, async t => {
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
    let current: TaskBranchGrant | undefined = grant;
    const route = { alias: grant.executor, room: '!build:example.com', recipient: '@executor:example.com' };
    const tip = () => git('--git-dir=' + fork, 'rev-parse', 'refs/heads/' + grant.branch);
    const sent: ExecutorOperation[] = [];
    const notices: string[] = [];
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
        assert.deepEqual(run.argv, [grant.wrapper, tip()]);
        assert.equal(spawnSync(run.argv[0], run.argv.slice(1)).status, 1);
        sent.push(event['riftjack.executor_request']);
        if (sent.length === 2) throw Error('Lost build reply');
        return '$' + run.id;
      },
    };
    const openJobs = () => new ExecutorJobs(file, grant.bot, 'codex',
      { routes: new Map([[route.alias, route]]), users: [] }, grant.owner, io);
    let jobs = openJobs();
    const open = () => openTaskBranch(join(root, 'tasks'), grant, () => current, jobs);
    const fail = async (jobId: string) => {
      const operation = sent.at(-1)!;
      assert.equal(operation.jobId, jobId);
      const request = '$' + jobId;
      await jobs.receive(route.room, { type: 'm.room.message', sender: route.recipient, event_id: request + '-failed',
        content: { msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: request },
          'riftjack.executor_observation': { ...operation, request, sequence: 1, state: 'failed', code: 1 } } });
    };
    const diagnostics: string[] = [];
    const prepare = async (head: string) => {
      diagnostics.push(head); // First request for the build log, before any edit.
      assert.equal(readFileSync(grant.wrapper + '.log.' + head, 'utf8'), 'failure ' + head);
      return commit('Fix');
    };
    const first = await open().start();
    await jobs.pump();
    await fail(first.jobId);
    const fix = await open().onFailure(first.jobId, prepare);
    assert.ok(fix);
    assert.equal(tip(), fix.head);
    await assert.rejects(jobs.pump(), /Lost build reply/);

    jobs = openJobs();
    if (reset === 'before failure') current = undefined;
    await fail(fix.jobId);
    assert.equal(notices.length, 2);
    if (reset === 'while queued') current = undefined;

    const journal = JSON.parse(readFileSync(file, 'utf8'));
    const { id, origin, requestId } = journal.jobs[1];
    assert.equal(id, fix.jobId);
    const status = () => JSON.parse(jobs.call({ action: 'status', job_id: id },
      { ...origin, session: current?.session ?? 'replacement', event: '$status' }));
    assert.equal(status().state, 'failed');
    const replay = async () => {
      for (const job of [first.jobId, fix.jobId]) {
        const delivery = open().onFailure(job, prepare);
        if (current) await delivery;
        else await assert.rejects(delivery);
      }
      await jobs.pump();
      const runs = readFileSync(grant.wrapper + '.runs', 'utf8').trim().split('\n');
      assert.equal(runs.filter(head => head === fix.head).length, 1);
      assert.deepEqual(diagnostics, current ? [initial, fix.head] : [initial]);
    };
    if (current) assert.deepEqual(await open().resume(), fix);
    else await assert.rejects(open().resume());
    await replay();

    // Model an offline rotation after the pending notifications have been handled.
    const ledger = JSON.stringify([{ id, origin, requestId, generation: 'previous', outcome: 'failed' }]);
    writeFileSync(file + '.retired', ledger);
    const active = JSON.parse(readFileSync(file, 'utf8')).jobs.filter((job: { id: string }) => job.id !== id);
    writeFileSync(file, JSON.stringify({ version: 2, jobs: active, retiredSha256: createHash('sha256').update(ledger).digest('hex') }));
    jobs = openJobs();
    if (current) assert.equal(status().state, 'archived');
    else assert.throws(status);
    await replay();

    if (!current) {
      // No live executor or native session is needed for operator reconciliation.
      const close = (head: string, original = grant) => closeAbandonedTaskBranch(join(root, 'tasks'), original, head);
      await assert.rejects(close(fix.head, { ...grant, session: 'replacement' }));
      await assert.rejects(close(initial));
      git('--git-dir=' + fork, 'update-ref', 'refs/heads/' + grant.branch, initial, fix.head);
      await assert.rejects(close(fix.head));
      git('--git-dir=' + fork, 'update-ref', 'refs/heads/' + grant.branch, fix.head, initial);
      await close(fix.head);
      await assert.rejects(close(fix.head));
      current = grant;
      await assert.rejects(open().start());
      await assert.rejects(open().resume(), /closed/);
      assert.equal(tip(), fix.head);
      assert.equal(sent.length, 2);
    }
  });
}

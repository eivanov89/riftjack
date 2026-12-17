import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, utimesSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { DetachedRuns } from '../src/detached-runs.js';
import { save } from '../scripts/detached-runner.mjs';
import type { Interact } from '../src/interactions.js';

const target = { key: 'room-key', room: '!room:example.com', sender: '@alice:example.com', session: 'session' };
const signal = new AbortController().signal;
const approve: Interact = async request => request.approve!;
function setup(t: test.TestContext) {
  const workspace = mkdtempSync(join(tmpdir(), 'detached-test-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const directory = join(workspace, 'runs');
  const notices: any[] = [];
  const hooks = { processTable: () => [] as any[], notify: (...args: any[]) => { notices.push(args); } };
  const manager = new DetachedRuns(directory, workspace, hooks);
  const request = { action: 'start', label: 'fixture', cwd: workspace, argv: [process.execPath, '-e', 'console.log("hello")'] };
  const action = (input: unknown, interact = approve, t = target, auth = async () => {}) => manager.action(input, t, signal, interact, auth).then(JSON.parse);
  return { workspace, directory, notices, hooks, manager, request, action };
}
test('lost capture completion delivers final output once and still occupies uncertain capacity', async t => {
  const f = setup(t), run = await f.action(f.request);
  const file = join(f.directory, run.id, 'status.json');
  const state = { id: run.id, status: 'lost', reason: 'process_observation_failed', output_capture: 'collecting' };
  save(file, state); writeFileSync(join(f.directory, run.id, 'output.log'), 'early');
  f.manager.pump(() => true);
  assert.equal(f.notices.length, 1);
  const restored = new DetachedRuns(f.directory, f.workspace, f.hooks);
  restored.pump(() => true); assert.equal(f.notices.length, 1);
  save(file, { ...state, output_capture: 'closed', finished_at: new Date().toISOString(), exit_code: 0 });
  writeFileSync(join(f.directory, run.id, 'output.log'), 'late result');
  restored.pump(() => true); restored.pump(() => true);
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1][2], /late result/);
  assert.match(f.notices[1][2], /"status":"lost"/);
  const action = (input: unknown) => restored.action(input, target, signal, approve, async () => {});
  await action(f.request);
  await assert.rejects(action(f.request), /Two runs/);
});
test('start stages one reviewed command and script snapshot, but executes nothing', async t => {
  const f = setup(t);
  const script = join(f.workspace, 'task.mjs'); writeFileSync(script, 'console.log("before")');
  let proposal = '';
  const run = await f.action({ ...f.request, argv: [process.execPath, script], snapshot_args: [1] }, async r => {
    proposal = JSON.stringify(r); writeFileSync(script, 'throw new Error("after")'); return r.approve!;
  });
  assert.equal(run.status, 'prepared'); assert.equal(run.launch_argv[0], process.execPath);
  assert.equal(run.approval_source, 'matrix');
  assert.match(proposal, /survive this turn/);
  const spec = JSON.parse(readFileSync(join(f.directory, run.id, 'command.json'), 'utf8'));
  assert.equal(readFileSync(spec.argv[1], 'utf8'), 'console.log("before")');
  assert.equal((await f.action({ action: 'status', id: run.id })).status, 'prepared');
  assert.equal(f.notices.length, 0);
});
test('decline, cancellation and authorization changes never prepare a launch', async t => {
  const f = setup(t);
  assert.deepEqual(await f.action(f.request, async r => r.deny), { status: 'declined' });
  await assert.rejects(f.action(f.request, async () => { throw new Error('delivery failed'); }), /delivery failed/);
  await assert.rejects(f.action(f.request, approve, target, async () => { throw new Error('revoked'); }), /revoked/);
  assert.deepEqual(await f.action({ action: 'list' }), []);
  assert.equal(readdirSync(f.directory).length, 0);
});
test('strict input and real paths prevent out-of-workspace staging', async t => {
  const f = setup(t), outside = mkdtempSync(join(tmpdir(), 'outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  t.after(() => {
    assert.ok(!existsSync(f.workspace));
    assert.ok(!existsSync(outside));
  });
  for (const change of [{ cwd: outside }, { argv: ['node'] }, { argv: [] }, { snapshot_args: [9] },
    { timeout_seconds: 0 }, { env: { X: 1 } }, { unknown: true }]) {
    await assert.rejects(f.action({ ...f.request, ...change }));
  }
});
test('runs remain scoped to room, sender and session; stop is only a request', async t => {
  const f = setup(t), run = await f.action(f.request);
  for (const t of [{ ...target, room: '!other:example.com' }, { ...target, session: 'other' }, { ...target, sender: '@bob:example.com' }]) {
    assert.deepEqual(await f.action({ action: 'list' }, approve, t), []);
    await assert.rejects(f.action({ action: 'stop', id: run.id }, approve, t), /not found/);
  }
  const stopped = await f.action({ action: 'stop', id: run.id });
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.stop_requested, true);
});
test('recovery detects reused PID and retains capacity for uncertain descendants', async t => {
  const f = setup(t), run = await f.action(f.request);
  const identity = { pid: 123, ppid: 1, pgid: 123, birth: 'old' };
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'running', supervisor: identity, updated_at: new Date().toISOString() });
  f.hooks.processTable = () => [{ ...identity, birth: 'new' }];
  const recovered = new DetachedRuns(f.directory, f.workspace, f.hooks);
  recovered.pump(() => true);
  assert.equal(f.notices.length, 1); assert.match(f.notices[0][2], /pid_reused/);
  recovered.pump(() => true); assert.equal(f.notices.length, 1);
  const second = await recovered.action(f.request, target, signal, approve, async () => {});
  assert.equal(JSON.parse(second).status, 'prepared');
  await assert.rejects(recovered.action(f.request, target, signal, approve, async () => {}), /already active or uncertain/);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'succeeded', exit_code: 0 });
  recovered.pump(() => true); assert.equal(f.notices.length, 2); assert.match(f.notices[1][0], /succeeded/);
  new DetachedRuns(f.directory, f.workspace, f.hooks).pump(() => true); assert.equal(f.notices.length, 2);
});
test('notification admission failure is retried; a reset revokes unlaunched runs', async t => {
  const f = setup(t), run = await f.action(f.request);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'failed', exit_code: 7 });
  let fail = true;
  f.hooks.notify = (...args) => { if (fail) throw new Error('queue full'); f.notices.push(args); };
  assert.throws(() => f.manager.pump(() => true), /queue full/);
  fail = false; f.manager.pump(() => true); assert.equal(f.notices.length, 1);
  const next = await f.action(f.request);
  f.manager.pump(() => false);
  assert.equal((await f.action({ action: 'status', id: next.id })).status, 'stopped');
});
test('deadlines, stale heartbeat and process-table errors never claim successful termination', async t => {
  const f = setup(t), run = await f.action(f.request);
  const indexFile = join(f.directory, 'index.json');
  const index = JSON.parse(readFileSync(indexFile, 'utf8')); index.runs[0].launchBy = Date.now() - 1;
  save(indexFile, index);
  const expired = new DetachedRuns(f.directory, f.workspace, f.hooks);
  const read = () => expired.action({ action: 'status', id: run.id }, target, signal, approve, async () => {}).then(JSON.parse);
  assert.equal((await read()).status, 'stopped');
  writeFileSync(join(f.directory, run.id, 'claimed'), '');
  assert.equal((await read()).status, 'lost');
  const identity = { pid: 123, ppid: 1, pgid: 123, birth: 'fixture' };
  f.hooks.processTable = () => [identity];
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'running', supervisor: identity, updated_at: 'invalid' });
  assert.equal((await read()).reason, 'heartbeat_stale');
  f.hooks.processTable = () => { throw new Error('EPERM'); };
  assert.equal((await read()).reason, 'process_observation_unavailable');
});
test('a claimed launch still becomes lost after five minutes and can be inspected and closed', async t => {
  const f = setup(t), run = await f.action(f.request);
  const claim = join(f.directory, run.id, 'claimed');
  writeFileSync(claim, '');
  assert.equal((await f.action({ action: 'status', id: run.id })).status, 'starting');
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'lost', reason: 'supervisor_failed' });
  await assert.rejects(f.action({ action: 'close', id: run.id, evidence: 'Checked processes.' }), /startup window/);
  const earlier = new Date(Date.now() - 6 * 60_000); utimesSync(claim, earlier, earlier);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'prepared' });
  const status = await f.action({ action: 'status', id: run.id });
  assert.equal(status.status, 'lost'); assert.equal(status.reason, 'launch_not_observed');
  const closed = await f.action({ action: 'close', id: run.id, evidence: 'Checked processes and groups; none remain.' });
  assert.ok(closed.closed); assert.equal(closed.status, 'lost');
});
test('log control bytes cannot prevent durable completion notification', async t => {
  const f = setup(t), run = await f.action(f.request);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'succeeded', exit_code: 0 });
  writeFileSync(join(f.directory, run.id, 'output.log'), '\x1b[31mhello\0\n');
  f.manager.pump(() => true);
  assert.equal(f.notices.length, 1);
  assert.ok(!/[\x00-\x08\x0b-\x1f]/.test(f.notices[0][2]));
});

test('observation failures retain safe diagnostics through status and completion notification', async t => {
  const f = setup(t), run = await f.action(f.request);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'running',
    supervisor: { pid: 123, ppid: 1, pgid: 123, birth: 'fixture' }, updated_at: new Date().toISOString() });
  f.hooks.processTable = () => { throw Object.assign(new Error('private command and token'), { code: 'EPERM' }); };
  const status = await f.action({ action: 'status', id: run.id });
  assert.equal(status.status, 'lost');
  assert.deepEqual(status.diagnostic, { stage: 'inspect_process_table', type: 'Error', code: 'EPERM' });
  f.manager.pump(() => true);
  assert.match(JSON.stringify(f.notices), /inspect_process_table.*EPERM/);
  assert.doesNotMatch(JSON.stringify(f.notices), /private command|token/);
  writeFileSync(join(f.directory, run.id, 'status.json'), '{private secret');
  assert.equal((await f.action({ action: 'status', id: run.id })).diagnostic.type, 'SyntaxError');
});

async function lostRun(f: ReturnType<typeof setup>) {
  const run = await f.action(f.request);
  const index = JSON.parse(readFileSync(join(f.directory, 'index.json'), 'utf8'));
  index.runs.find((r: any) => r.id === run.id).launchBy = Date.now() - 1;
  save(join(f.directory, 'index.json'), index);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'lost', reason: 'supervisor_failed',
    supervisor: { pid: 123, ppid: 1, pgid: 123, birth: 'old' },
    child: { pid: 124, ppid: 123, pgid: 124, birth: 'old-child' },
    descendants: [{ pid: 125, ppid: 1, pgid: 125, birth: 'escaped' }] });
  return run;
}
const evidence = 'Checked the full process table at 12:00 UTC; recorded groups and escaped descendants are absent.';
test('closing lost runs retains forensic files, releases capacity and survives restart', async t => {
  const f = setup(t), first = await lostRun(f);
  const manager = new DetachedRuns(f.directory, f.workspace, f.hooks);
  const act = (input: unknown, interact = approve) => manager.action(input, target, signal, interact, async () => {}).then(JSON.parse);
  await act(f.request);
  await assert.rejects(act(f.request), /already active/);
  const statusPath = join(f.directory, first.id, 'status.json'), original = readFileSync(statusPath, 'utf8');
  writeFileSync(join(f.directory, first.id, 'output.log'), 'original output');
  const closed = await act({ action: 'close', id: first.id, evidence });
  assert.equal(closed.status, 'lost'); assert.equal(closed.closed.evidence, evidence);
  assert.equal(readFileSync(statusPath, 'utf8'), original);
  assert.equal(readFileSync(join(f.directory, first.id, 'output.log'), 'utf8'), 'original output');
  assert.ok(!readdirSync(join(f.directory, first.id)).includes('stop'));
  const repeat = await act({ action: 'close', id: first.id, evidence }, async () => { throw Error('Unexpected repeat confirmation'); });
  assert.deepEqual(repeat.closed, closed.closed);
  const recovered = new DetachedRuns(f.directory, f.workspace, f.hooks);
  const list = JSON.parse(await recovered.action({ action: 'list' }, target, signal, approve, async () => {}));
  assert.deepEqual(list[0].closed, closed.closed);
  assert.equal(JSON.parse(await recovered.action(f.request, target, signal, approve, async () => {})).status, 'prepared');
});
test('closure rejects live supervisors, children, escaped descendants and remaining groups', async t => {
  const f = setup(t), run = await lostRun(f), manager = new DetachedRuns(f.directory, f.workspace, f.hooks);
  for (const process of [
    { pid: 123, pgid: 999, birth: 'old' }, { pid: 124, pgid: 999, birth: 'old-child' },
    { pid: 125, pgid: 999, birth: 'escaped' }, { pid: 900, pgid: 124, birth: 'other' },
  ]) {
    f.hooks.processTable = () => [process];
    await assert.rejects(manager.action({ action: 'close', id: run.id, evidence }, target, signal, approve, async () => {}), /still present/);
  }
  f.hooks.processTable = () => [{ pid: 123, pgid: 999, birth: 'reused' }];
  const result = JSON.parse(await manager.action({ action: 'close', id: run.id, evidence }, target, signal, approve, async () => {}));
  assert.equal(result.status, 'lost'); assert.ok(result.closed);
});
test('closure rechecks after confirmation, requires readable process table and preserves refusal', async t => {
  const f = setup(t), run = await lostRun(f), manager = new DetachedRuns(f.directory, f.workspace, f.hooks);
  const request = { action: 'close', id: run.id, evidence };
  const act = (interact = approve, auth = async () => {}) => manager.action(request, target, signal, interact, auth).then(JSON.parse);
  assert.deepEqual(await act(async r => r.deny), { status: 'declined' });
  await assert.rejects(act(async () => { throw Error('delivery failed'); }), /delivery failed/);
  await assert.rejects(act(approve, async () => { throw Error('revoked'); }), /revoked/);
  await assert.rejects(act(async r => {
    f.hooks.processTable = () => [{ pid: 125, pgid: 125, birth: 'escaped' }]; return r.approve!;
  }), /still present/);
  f.hooks.processTable = () => { throw Object.assign(new Error('private detail'), { code: 'EPERM' }); };
  await assert.rejects(act(), /Cannot verify processes/);
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'index.json'), 'utf8')).runs[0].closed, undefined);
});
test('closure requires evidence, scope, lost status and an expired launch window', async t => {
  const f = setup(t), run = await f.action(f.request);
  await assert.rejects(f.action({ action: 'close', id: run.id, evidence }), /Only a lost/);
  save(join(f.directory, run.id, 'status.json'), { id: run.id, status: 'lost' });
  await assert.rejects(f.action({ action: 'close', id: run.id, evidence }), /launch window/);
  for (const value of [undefined, '', ' ', 'x'.repeat(2001)]) {
    await assert.rejects(f.action({ action: 'close', id: run.id, evidence: value }), /inspection|evidence/);
  }
  await assert.rejects(f.action({ action: 'close', id: run.id, evidence }, approve, { ...target, room: '!other:test' }), /not found/);
});

test('failed closure persistence does not release capacity in memory', async t => {
  const f = setup(t), run = await lostRun(f);
  const manager = new DetachedRuns(f.directory, f.workspace, f.hooks);
  await manager.action(f.request, target, signal, approve, async () => {});
  mkdirSync(join(f.directory, 'index.json.tmp'));
  await assert.rejects(manager.action({ action: 'close', id: run.id, evidence }, target, signal, approve, async () => {}));
  const status = JSON.parse(await manager.action({ action: 'status', id: run.id }, target, signal, approve, async () => {}));
  assert.equal(status.closed, undefined);
  await assert.rejects(manager.action(f.request, target, signal, approve, async () => {}), /already active/);
});
test('restart context separates the saved status from a fresh process check, per conversation', async t => {
  const f = setup(t), lost = await f.action(f.request), done = await f.action(f.request);
  const identity = { pid: 123, ppid: 1, pgid: 123, birth: 'fixture' };
  save(join(f.directory, lost.id, 'status.json'), { id: lost.id, status: 'running', supervisor: identity, updated_at: '2026-10-28T00:14:03Z' });
  writeFileSync(join(f.directory, lost.id, 'output.log'), 'building\n');
  save(join(f.directory, done.id, 'status.json'), { id: done.id, status: 'succeeded', exit_code: 0 });
  // After a restart the supervisor is gone: the record says running, the check says lost.
  const restarted = new DetachedRuns(f.directory, f.workspace, f.hooks), now = Date.parse('2026-10-28T00:30:00Z');
  assert.deepEqual(restarted.unfinished(target, now), [{ id: lost.id, label: 'fixture',
    saved: { status: 'running', updated_at: '2026-10-28T00:14:03Z' },
    observed: { status: 'lost', reason: 'supervisor_missing_or_pid_reused',
      process_check: { checked_at: '2026-10-28T00:30:00.000Z', result: 'recorded_processes_absent', recorded: 1, present: 0 } },
    log: join(f.directory, lost.id, 'output.log') }]);
  // Linked rooms share a key and session: another room, sender, thread or a reset session does not see the run.
  for (const other of [{ ...target, room: '!shared:example.com' }, { ...target, sender: '@bob:example.com' },
    { ...target, thread: '$thread' }, { ...target, key: 'other-key' }, { ...target, session: 'new-session' }]) {
    assert.deepEqual(restarted.unfinished(other), []);
  }
  // Listing only reads: nothing is notified, stopped or closed.
  assert.equal(f.notices.length, 0);
  assert.equal(readdirSync(join(f.directory, lost.id)).includes('stop'), false);
  assert.equal(restarted.unfinished(target).length, 1);
});
test('restart context checks processes of a saved lost run now, and omits it once closed', async t => {
  const f = setup(t), run = await lostRun(f);
  let reads = 0;
  // An escaped descendant's process group is still present.
  f.hooks.processTable = () => { reads++; return [{ pid: 999, ppid: 1, pgid: 125, birth: 'new' }]; };
  const manager = new DetachedRuns(f.directory, f.workspace, f.hooks);
  const [listed] = manager.unfinished(target, Date.parse('2026-10-28T00:30:00Z'));
  assert.equal(reads, 1);
  assert.deepEqual(listed.saved, { status: 'lost' });
  assert.deepEqual(listed.observed, { status: 'lost', reason: 'supervisor_failed',
    process_check: { checked_at: '2026-10-28T00:30:00.000Z', result: 'recorded_processes_present', recorded: 3, present: 1 } });
  // A failed check is reported as such, never as absence.
  f.hooks.processTable = () => { throw Object.assign(new Error('ps denied'), { code: 'EPERM' }); };
  assert.equal(manager.unfinished(target)[0].observed.process_check.result, 'check_failed');
  f.hooks.processTable = () => [];
  await manager.action({ action: 'close', id: run.id, evidence }, target, signal, approve, async () => {});
  assert.deepEqual(manager.unfinished(target), []);
  assert.deepEqual(new DetachedRuns(f.directory, f.workspace, f.hooks).unfinished(target), []);
});

for (const failure of ['write', 'rename']) test(`failed run preparation preserves active capacity after ${failure} failure`, async t => {
  const f = setup(t);
  const first = await f.action(f.request);
  const before = await f.action({ action: 'list' });
  const index = join(f.directory, 'index.json'), backup = index + '.before';
  const blocked = failure === 'write' ? index + '.tmp' : index;
  if (failure === 'rename') renameSync(index, backup);
  mkdirSync(blocked);
  try { await assert.rejects(f.action(f.request)); }
  finally {
    rmSync(blocked, { recursive: true });
    if (failure === 'rename') renameSync(backup, index);
  }
  // No launch argv was returned, so no new prepared run may consume capacity.
  assert.deepEqual(await f.action({ action: 'list' }), before);
  const second = await f.action(f.request);
  const restored = new DetachedRuns(f.directory, f.workspace, f.hooks);
  const runs = JSON.parse(await restored.action({ action: 'list' }, target, signal, approve, async () => {}));
  assert.deepEqual(runs.map((run: { id: string }) => run.id), [first.id, second.id]);
  await assert.rejects(f.action(f.request), /Two runs/);
});

test('owner can prepare a matching host-configured argv without a Matrix question', async t => {
  const f = setup(t);
  const executable = '/opt/review/bin/check';
  const review = [executable, 'changes', ''];
  const manager = new DetachedRuns(f.directory, f.workspace, f.hooks, { owner: target.sender, prefixes: [review] });
  const start = { ...f.request, argv: [...review, 'example'] };
  const noQuestion: Interact = async () => { throw new Error('unexpected Matrix question'); };
  let authorized = 0;
  const result = JSON.parse(await manager.action(start, target, signal, noQuestion, async () => { authorized++; }, target.sender));
  assert.equal(authorized, 1);
  assert.equal(result.status, 'prepared');
  assert.equal(result.approval_source, 'host_policy');
  assert.deepEqual(JSON.parse(readFileSync(join(f.directory, result.id, 'command.json'), 'utf8')).argv, start.argv);
  await assert.rejects(manager.action(start, target, signal, noQuestion, async () => { throw new Error('revoked'); }, target.sender), /revoked/);

  const decline: Interact = async request => request.deny;
  for (const change of [{ argv: [executable + '-extra', 'changes', ''] }, { argv: [executable, 'changes-extra', ''] },
    { argv: [executable] }, { argv: [executable, 'changes', 'example'] }, { argv: ['/bin/sh', '-c', review.join(' ')] }, { env: { PATH: '/tmp' } }]) {
    const reply = await manager.action({ ...start, ...change }, target, signal, decline, async () => {}, target.sender);
    assert.equal(JSON.parse(reply).status, 'declined');
  }
  const bob = '@bob:example.com';
  const denied = await manager.action(start, { ...target, sender: bob }, signal, decline, async () => {}, bob);
  assert.equal(JSON.parse(denied).status, 'declined');
  writeFileSync(join(f.workspace, 'example'), 'selected file');
  for (const [request, sender] of [[{ ...start, snapshot_args: [3] }, target.sender], [start, '@bob:example.com']] as const) {
    const reply = await manager.action(request, { ...target, sender }, signal, decline, async () => {}, target.sender);
    assert.equal(JSON.parse(reply).status, 'declined');
  }
});

const reviewBot = '@review:example.com';
function detachedPolicies(value?: string) {
  const env = { MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: target.sender, RIFTJACK_WORKSPACE: process.cwd() };
  return loadConfig({ ...env, DETACHED_AUTO_APPROVE_ARGV: value }).detachedApprovalByBot;
}

test('detached host policy uses the launch argument limits', () => {
  const policy = (prefix: string[]) => detachedPolicies(JSON.stringify({ [reviewBot]: [prefix] })).get(reviewBot);
  const prefix = ['/opt/tools/check', 'x'.repeat(8192), ...Array<string>(126).fill('')];
  assert.deepEqual(policy(prefix)?.prefixes, [prefix]);
  assert.throws(() => policy([...prefix, '']), /DETACHED_AUTO_APPROVE_ARGV/);
  assert.throws(() => policy([prefix[0], 'x'.repeat(8193)]), /DETACHED_AUTO_APPROVE_ARGV/);
});

test('detached host policy defaults to no grants and maps full bot IDs to absolute argv prefixes', () => {
  const prefixes = [['/opt/review/check'], ['/opt/review/session', 'commit', '']];
  for (const value of [undefined, ' ', '{}']) assert.equal(detachedPolicies(value).size, 0);
  const policies = detachedPolicies(JSON.stringify({ [reviewBot]: prefixes, '@build:example.com': [['/opt/build']] }));
  assert.deepEqual(policies.get(reviewBot), { owner: target.sender, prefixes });
  assert.deepEqual(policies.get('@build:example.com')?.prefixes, [['/opt/build']]);
  for (const value of ['invalid', 'null', '[]', JSON.stringify(prefixes), JSON.stringify({ '*': prefixes }),
    JSON.stringify({ review: prefixes }), JSON.stringify({ '@review': prefixes })]) {
    assert.throws(() => detachedPolicies(value), /DETACHED_AUTO_APPROVE_ARGV/);
  }
  for (const invalid of [null, {}, [''], [[]], [['relative']], [['/opt/check', null]]]) {
    assert.throws(() => detachedPolicies(JSON.stringify({ [reviewBot]: prefixes, '@build:example.com': invalid })), /DETACHED_AUTO_APPROVE_ARGV/);
  }
});

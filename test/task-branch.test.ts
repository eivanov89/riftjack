import { test, type TestContext } from 'node:test';
import childProcess, { type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { checkTaskBranchHelper, taskBranchAction } from '../src/task-branch.js';

const origin = { room: '!room:example.org', sender: '@owner:example.org', key: 'key', session: 'native', event: '$event' };
const request = { action: 'publish_task_branch', branch: 'demo', head: 'a'.repeat(40), base: 'b'.repeat(40) };

test('helper links stay outside the workspace and point to a single-link executable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-helper-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace'), helper = join(dir, 'helper');
  mkdirSync(workspace);
  writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const outside = join(dir, 'outside'), inside = join(workspace, 'inside'), via = join(dir, 'via');
  symlinkSync(helper, outside);
  assert.doesNotThrow(() => checkTaskBranchHelper(outside, workspace));
  symlinkSync(helper, inside);
  symlinkSync(inside, via);
  assert.throws(() => checkTaskBranchHelper(via, workspace), /TASK_BRANCH_HELPER.*outside/);
  linkSync(helper, join(workspace, 'alias'));
  assert.throws(() => checkTaskBranchHelper(helper, workspace), /TASK_BRANCH_HELPER.*single-link/);
});

test('task publication binds an owner request to its native session', async () => {
  const calls: string[][] = [];
  const run = async (_file: string, args: string[]) => { calls.push(args); return 'published'; };
  const publish = taskBranchAction('/trusted/helper', '/workspace', '@bot:example.org', origin.sender, run);
  assert.equal(await publish(request, origin), 'published');
  await publish(request, { ...origin, event: '$later' });
  assert.equal(calls[0][1], calls[1][1]);
  await publish(request, { ...origin, session: 'reset' });
  assert.notEqual(calls[0][1], calls[2][1]);
  await assert.rejects(publish(request, { ...origin, sender: '@other:example.org' }));
  await assert.rejects(publish({ ...request, remote: 'another' }, origin), /only action, branch, head and base/i);
  for (const branch of ['', '-demo', 'a b', 'a\n', 'x'.repeat(256)]) await assert.rejects(publish({ ...request, branch }, origin));
  for (const head of ['a'.repeat(39), 'A'.repeat(40), 'a'.repeat(41)]) await assert.rejects(publish({ ...request, head }, origin));
  assert.equal(calls.length, 3);
  const unicodeBranch = 'demo/étape\u00a0deux';
  await publish({ ...request, branch: unicodeBranch }, origin);
  assert.equal(calls.at(-1)![2], unicodeBranch);
});

test('the executable receives a stable scope for leased publication through closure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-helper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace'), helper = join(dir, 'helper.cjs'), state = join(dir, 'state.json');
  mkdirSync(workspace);
  const base = '1'.repeat(40), first = '2'.repeat(40), next = '3'.repeat(40);
  // A disposable host knows a two-commit ancestry and owns the lease and binding.
  writeFileSync(helper, `#!${process.execPath}
const fs = require('node:fs');
const [action, session, branch, head, base] = process.argv.slice(2);
const file = ${JSON.stringify(state)};
const parents = ${JSON.stringify({ [first]: base, [next]: first })};
const record = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { session, branch, base, tip: base };
if (process.cwd() !== fs.realpathSync(${JSON.stringify(workspace)}) || record.closed ||
    session !== record.session || branch !== record.branch || base !== record.base) process.exit(1);
if (action === 'finish_task_branch' && head === record.tip) record.closed = true;
else if (action === 'publish_task_branch' && parents[head] === record.tip) record.tip = head;
else process.exit(1);
fs.writeFileSync(file, JSON.stringify(record));
console.log(record.tip);
`, { mode: 0o700 });
  const action = taskBranchAction(helper, workspace, '@bot:example.org', origin.sender);
  const publish = { ...request, base, head: first };
  await assert.rejects(action(publish, { ...origin, sender: '@other:example.org' }));
  assert.equal((await action(publish, origin)).trim(), first);
  await assert.rejects(action({ ...publish, head: next }, { ...origin, session: 'other' }));
  assert.equal((await action({ ...publish, head: next }, { ...origin, event: '$again' })).trim(), next);
  await assert.rejects(action(publish, origin));
  await action({ ...publish, action: 'finish_task_branch', head: next }, origin);
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).closed, true);
  await assert.rejects(action({ ...publish, head: next }, origin));
});

test('task branches accept full SHA-256 object names from the same Git repository', async () => {
  const calls: string[][] = [];
  const publish = taskBranchAction('/trusted/helper', '/workspace', '@bot:example.org', origin.sender, async (_file, args) => {
    calls.push(args); return 'published';
  });
  const sha256 = { ...request, head: 'a'.repeat(64), base: 'b'.repeat(64) };
  await publish(sha256, origin);
  assert.deepEqual(calls[0].slice(3), [sha256.head, sha256.base]);
  await assert.rejects(publish({ ...sha256, base: request.base }, origin));
});

test('a failed helper spawn without output pipes reports the original error', async t => {
  // Node can return a child without stdio before reporting EMFILE asynchronously.
  const child = new EventEmitter();
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const publish = taskBranchAction('/trusted/helper', '/workspace', '@bot:example.org', origin.sender);
  const failure = Object.assign(new Error('Too many open files'), { code: 'EMFILE' });
  const outcome = publish(request, origin).catch(error => error);
  child.emit('error', failure);
  child.emit('close', -1);
  assert.equal(await outcome, failure);
});

// Observe the actual child without polling process IDs or adding a hook to the runner.
function executableFixture(t: TestContext, program: string) {
  const dir = mkdtempSync(join(tmpdir(), 'task-helper-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'helper.cjs');
  writeFileSync(file, '#!' + process.execPath + '\n' + program, { mode: 0o700 });
  const invoke = taskBranchAction(file, dir, '@bot:example.org', origin.sender);
  return (branch: string, signal?: AbortSignal) => {
    let child: ChildProcess | undefined;
    const created = channel('child_process');
    const capture = (message: unknown) => { child = (message as { process: ChildProcess }).process; };
    created.subscribe(capture);
    try {
      const result = invoke({ ...request, branch }, origin, signal);
      assert.ok(child);
      return { result, child, dir };
    } finally { created.unsubscribe(capture); }
  };
}

test('cancelling the helper stops its pending child process', { skip: process.platform === 'win32' }, async t => {
  // The descendant itself signals readiness. Its deadline only bounds a broken runner.
  const run = executableFixture(t, `
require('node:child_process').spawn(process.execPath, ['-e', "console.log('ready'); setTimeout(() => {}, 15000)"],
  { stdio: 'inherit' });
`);
  const controller = new AbortController();
  const { child, result } = run('cancel', controller.signal);
  child.stdout!.once('data', () => controller.abort());
  await assert.rejects(result, /interrupted/);
  assert.equal(child.signalCode, 'SIGKILL');
  assert.ok(child.pid);
  // Reaping the descendant can lag behind the helper's exit.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { process.kill(-child.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('The helper process group survived cancellation');
});

test('the connector passes only the selected host environment to spawn', async t => {
  const spawn = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const run = executableFixture(t, "console.log('done')");
  await run('demo').result;
  const names = Object.keys(spawn.mock.calls[0].arguments[2]?.env ?? {});
  const expected = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'SSH_AUTH_SOCK'];
  assert.deepEqual(names.sort(), expected.filter(key => process.env[key] !== undefined).sort());
});

test('helper output is capped across stdout and stderr together', async t => {
  const run = executableFixture(t, `
const overflow = process.argv[4] === 'overflow';
process.stdout.write('o'.repeat(8192));
process.stderr.write('e'.repeat(overflow ? 8193 : 8192));
if (overflow) setTimeout(() => process.exit(0), 10000);
`);
  assert.equal(await run('at-limit').result, 'o'.repeat(8192));
  const { result, child } = run('overflow');
  await assert.rejects(result, /exceeded its output limit.*remote ref.*helper record.*before retrying/i);
  assert.equal(child.signalCode, 'SIGKILL');
});

test('a nonzero exit reports an uncertain result without forwarding partial helper output', async t => {
  const run = executableFixture(t, "console.log('partial result'); console.error('diagnostic'); process.exitCode = 1;");
  await assert.rejects(run('demo').result, (error: Error) => {
    assert.match(error.message, /remote ref.*helper record.*before retrying/i);
    assert.doesNotMatch(error.message, /partial result|diagnostic/);
    return true;
  });
});

for (const when of ['running', 'exited', 'success']) test('helper completes with inherited output pipes: ' + when,
  { skip: process.platform === 'win32' }, async t => {
    // The descendant holds both pipes until fixture cleanup. Its own deadline only bounds a broken runner.
    const holder = `const fs = require('node:fs');
      setInterval(() => { if (!fs.existsSync(process.argv[1])) process.exit(); }, 50);
      setTimeout(() => { fs.writeFileSync('expired', ''); process.exit(); }, 10000);`;
    const run = executableFixture(t, `
const fs = require('node:fs');
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(holder)}, process.cwd()],
  { stdio: ['ignore', 1, 2], detached: true }).unref();
console.log('published');
if (process.argv[4] === 'running') setTimeout(() => process.exit(1), 10000);
`);
    const controller = new AbortController();
    const { result, child, dir } = run(when, controller.signal);
    if (when === 'running') {
      child.stdout!.once('data', () => controller.abort());
      await assert.rejects(result, /interrupted/);
      assert.equal(child.signalCode, 'SIGKILL');
    } else if (when === 'exited') {
      const signals = t.mock.method(process, 'kill', () => true);
      child.once('exit', () => controller.abort());
      await assert.rejects(result, /interrupted/);
      assert.equal(signals.mock.callCount(), 0);
    } else {
      assert.equal((await result).trim(), 'published');
    }
    assert.equal(existsSync(join(dir, 'expired')), false, 'The call waited for the descendant to close its pipes');
  });

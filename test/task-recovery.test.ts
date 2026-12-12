import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { ContinuationTasks, type TaskProfile } from '../src/task-continuation.js';
import { TaskStoreHolds, reconcileTaskJournal, recordTaskPolicyGrants, requireIsolatedTaskWorkspace, taskGrantEnrollment, taskGrantIsCurrent, withdrawTaskGrants } from '../src/task-recovery.js';
import { TaskWorkflows } from '../src/task-workflows.js';
import { beginTaskQueueMigration } from '../src/task-queue-migration.js';
import { taskStateFiles } from '../src/workspace.js';

test('first enrollment preserves a withdrawal recorded concurrently by a replacement preflight', t => {
  const root = mkdtempSync(join(tmpdir(), 'task-enrollment-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, 'task-grant-generation');
  const replacement = mkdtempSync(join(tmpdir(), 'task-withdrawal-'));
  t.after(() => rmSync(replacement, {recursive:true, force:true}));
  withdrawTaskGrants(replacement);
  const withdrawal = taskGrantEnrollment(replacement).generation!;
  const record = readFileSync(join(replacement, 'task-grant-generation'));
  const inspect = fs.lstatSync;
  // Interleave the preflight after the first launch observes an absent record.
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof inspect>) => {
    const found = inspect(...args);
    if (args[0] === file && !found) writeFileSync(file, record, {flag:'wx'});
    return found;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(taskGrantEnrollment(root, true), {generation:withdrawal, adoptLegacy:false});
    assert.ok(taskGrantIsCurrent(root, withdrawal));
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

for (const point of ['created', 'flushed', 'published', 'unlinked', 'synced']) {
  test('first grant enrollment survives interruption after ' + point, t => {
    const data = mkdtempSync(join(tmpdir(), 'task-enrollment-'));
    t.after(() => rmSync(data, {recursive:true, force:true}));
    const crash = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('./fixtures/interrupt-enrollment.ts', import.meta.url)), data, point],
      {encoding:'utf8', timeout:10000});
    assert.ifError(crash.error);
    assert.equal(crash.status, 42, crash.stderr);
    const file = join(data, 'task-grant-generation');
    const published = !['created', 'flushed'].includes(point);
    assert.equal(existsSync(file), published);
    const before = readdirSync(data).sort();
    const seen = taskGrantEnrollment(data);
    assert.equal(!!seen.generation, published);
    assert.deepEqual(readdirSync(data).sort(), before);
    if (point === 'published') assert.equal(lstatSync(file).nlink, 2);
    const retry = taskGrantEnrollment(data, true);
    assert.equal(retry.adoptLegacy, !published);
    if (published) assert.equal(retry.generation, seen.generation);
    assert.ok(taskGrantIsCurrent(data, retry.generation));
    assert.equal(lstatSync(file).nlink, 1);
    assert.equal(taskGrantEnrollment(data, true).adoptLegacy, false);
  });
}

test('enrollment rejects an unrelated hard link and a non-UUID generation', t => {
  const data = mkdtempSync(join(tmpdir(), 'task-enrollment-'));
  t.after(() => rmSync(data, {recursive:true, force:true}));
  const file = join(data, 'task-grant-generation'), other = join(data, 'other');
  taskGrantEnrollment(data, true);
  const record = readFileSync(file, 'utf8');
  fs.linkSync(file, other);
  assert.throws(() => taskGrantEnrollment(data, true), /generation/i);
  assert.equal(readFileSync(other, 'utf8'), record);
  rmSync(other);
  writeFileSync(file, 'initial');
  assert.equal(taskGrantIsCurrent(data, undefined), false);
  assert.throws(() => taskGrantEnrollment(data, true), /generation/i);
});

test('a failed journal revocation survives profile restoration while another bot reconciles independently', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-recovery-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const data = join(root, 'data'), workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const workspaces = new Set([workspace]);
  const owner = '@alice:example.com', revision = 'a'.repeat(40);
  const profiles = new Map<string, TaskProfile>([['build', {stages:[{
    after:'owner', action:'supervised_run', executor:'build', argv:['/bin/echo', '{revision}'], timeoutSeconds:60,
  }]}]]);
  function seed(bot: string) {
    const dir = join(data, 'bots', createHash('sha256').update(bot).digest('hex'));
    mkdirSync(dir, {recursive:true});
    const file = join(dir, taskStateFiles.continuation);
    const scope = {membership:'$state3', bot, room:'!build:example.com', sender:owner, key:'build', session:'native'};
    const open = () => new ContinuationTasks(file, bot, owner, name => profiles.get(name));
    const id = open().start(scope, '$first', 'build', revision, 'feature/build', '$first');
    assert.ok(open().permitsJob(id, scope));
    return {bot, file, scope, open, id};
  }
  const blocked = seed('@builder:example.com'), healthy = seed('@other:example.com');
  mkdirSync(blocked.file + '.tmp');
  assert.throws(() => reconcileTaskJournal(data, blocked.bot, owner, undefined, workspaces));
  assert.equal(reconcileTaskJournal(data, healthy.bot, owner, undefined, workspaces), 'isolated');
  assert.equal(healthy.open().permitsJob(healthy.id, healthy.scope), false);

  rmdirSync(blocked.file + '.tmp');
  for (let restart = 0; restart < 2; restart++) {
    assert.equal(reconcileTaskJournal(data, blocked.bot, owner, profiles, workspaces), 'isolated');
    assert.equal(blocked.open().permitsJob(blocked.id, blocked.scope), false);
  }
  const fresh = blocked.open().start(blocked.scope, '$fresh', 'build', revision, 'feature/build', '$fresh');
  assert.ok(blocked.open().permitsJob(fresh, blocked.scope));
  assert.equal(blocked.open().permitsJob(blocked.id, blocked.scope), false);
});

for (const [failure, settings] of [
  ['executor policy unavailable', {EXECUTOR_CLIENTS_FILE:'missing.json'}],
  ['Matrix transport unavailable', {MATRIX_HTTP_VERSION:'invalid'}],
] as const) {
  test('an explicit offline withdrawal is durable when ' + failure, t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'withdrawal-')));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    const bot = '@builder:example.com', owner = '@alice:example.com';
    const workspace = join(root, 'project'), data = join(root, 'data');
    const directory = join(data, 'bots', createHash('sha256').update(bot).digest('hex'));
    mkdirSync(workspace);
    mkdirSync(directory, {recursive:true});
    writeFileSync(join(data, 'accounts.json'), JSON.stringify([{userId:bot, kind:'codex', name:'Builder', accessToken:'fixture'}]));
    const policy = {stages:[{after:'owner', action:'supervised_run'}]};
    const file = join(directory, taskStateFiles.continuation);
    const open = () => new ContinuationTasks(file, bot, owner, () => policy);
    const scope = {membership:'$state3', bot, room:'!build:example.com', sender:owner, key:'build', session:'native'};
    const id = open().start(scope, '$first', 'build', 'a'.repeat(40), 'feature/build', '$first');
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('../src/main.ts', import.meta.url))], {cwd:root, timeout:10000, encoding:'utf8',
      env:{PATH:process.env.PATH, HOME:root, DATA_DIR:data, MATRIX_HOMESERVER:'https://matrix.invalid',
        MATRIX_OWNER_ID:owner, RIFTJACK_WORKSPACE:workspace, TASK_CONTINUATION_FILE:'', ...settings}});
    assert.ifError(result.error);
    assert.equal(result.status, 78, result.stderr);
    assert.equal(open().permitsJob(id, scope), false);
  });
}

test('revoking a relocated journal updates its backing file and retains its location', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-location-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const bot = '@builder:example.com', owner = '@alice:example.com';
  const directory = join(root, 'bots', createHash('sha256').update(bot).digest('hex'));
  mkdirSync(directory, {recursive:true});
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const target = join(root, 'operator-journal.json'), file = join(directory, taskStateFiles.continuation);
  const scope = {membership:'$state3', bot, sender:owner, room:'!build:example.com', key:'build', session:'native'};
  const profile = {stages:[{after:'owner', action:'supervised_run'}]};
  const id = new ContinuationTasks(target, bot, owner, () => profile)
    .start(scope, '$first', 'build', 'a'.repeat(40), 'feature/build', '$first');
  symlinkSync(target, file);
  reconcileTaskJournal(root, bot, owner, undefined, new Set([workspace]));
  assert.equal(realpathSync(file), target);
  assert.equal(new ContinuationTasks(target, bot, owner, () => profile).permitsJob(id, scope), false);
});

function layoutFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-layout-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const bot = '@builder:example.com', owner = '@alice:example.com', host = '@executor:example.com';
  const workspace = join(root, 'project'), data = join(root, 'data'), room = '!build:example.com';
  mkdirSync(workspace);
  const dir = join(data, 'bots', createHash('sha256').update(bot).digest('hex'));
  mkdirSync(dir, {recursive:true});
  const account = {userId:bot, kind:'codex', name:'Builder', accessToken:'fixture'};
  const saveWorkspace = (custom?: string) =>
    writeFileSync(join(data, 'accounts.json'), JSON.stringify([{...account, workspace:custom}]));
  saveWorkspace();
  const stages = ['owner', 'succeeded'].map(after => ({after, action:'supervised_run', executor:'build', argv:['/bin/echo','{revision}'], timeoutSeconds:60}));
  const tasks = join(root, 'tasks.json'), executors = join(root, 'executors.json');
  writeFileSync(tasks, JSON.stringify({[bot]:{check:stages}}));
  writeFileSync(executors, JSON.stringify({executors:{build:host}, bots:{[bot]:{grants:{build:room}}}}));
  const launch = (settings: NodeJS.ProcessEnv = {}, args: string[] = [], fixture = 'executor-job-routing') => {
    const outcome = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
      new URL('./fixtures/' + fixture + '.ts', import.meta.url).href, fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...args],
      {cwd:root, timeout:10000, encoding:'utf8', env:{PATH:process.env.PATH, HOME:root, DATA_DIR:data,
        MATRIX_HOMESERVER:'https://matrix.invalid', MATRIX_OWNER_ID:owner, RIFTJACK_WORKSPACE:workspace,
        TASK_CONTINUATION_FILE:tasks, EXECUTOR_CLIENTS_FILE:executors, RIFTJACK_FIXTURE_OFFLINE:'1', ...settings}});
    assert.ifError(outcome.error);
    return outcome;
  };
  const hostLaunch = (mode: string, settings: NodeJS.ProcessEnv = {}) => {
    writeFileSync(join(root, '.env'), '');
    // Most cases have no processes in this fixture. The lifecycle regression
    // supplies the real process table while its writer and supervisor exist.
    const bin = join(root, 'fixture-bin');
    mkdirSync(bin, {recursive:true});
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 0\n', {mode:0o700});
    const script = fileURLToPath(new URL('../scripts/start-connector.sh', import.meta.url));
    const result = spawnSync('/bin/sh', [script, mode], {cwd:root, timeout:15000, encoding:'utf8',
      env:{PATH:bin + ':' + process.env.PATH, HOME:root, DATA_DIR:data, MATRIX_HOMESERVER:'https://matrix.invalid',
        MATRIX_OWNER_ID:owner, RIFTJACK_WORKSPACE:workspace, TASK_CONTINUATION_FILE:tasks, EXECUTOR_CLIENTS_FILE:executors, ...settings}});
    assert.ifError(result.error);
    return result;
  };
  const profile = {stages:stages.map(stage => ({...stage, room, recipient:host}))};
  const file = join(dir, taskStateFiles.continuation);
  const open = () => new ContinuationTasks(file, bot, owner, () => profile, undefined,
    existsSync(file) ? undefined : taskGrantEnrollment(data).generation);
  const scope = {membership:'$state3', bot, sender:owner, room:'!build:example.com', key:'build', session:'native'};
  const migrate = (settings?: NodeJS.ProcessEnv) => hostLaunch('--migrate-task-queues', settings);
  return {root, data, dir, bot, owner, host, room, profile, launch, hostLaunch, migrate, saveWorkspace, open, scope};
}

function taskLayoutFixture(t: TestContext) {
  const f = layoutFixture(t);
  const enabled = f.launch();
  assert.equal(enabled.status, 76, enabled.stderr);
  const id = f.open().start(f.scope, '$first', 'check', 'a'.repeat(40), 'feature/build', '$first');
  assert.equal(f.open().permitsJob(id, f.scope), true);
  return {...f, id};
}

for (const issue of ['ordinary placeholder', 'corrupt executor', 'missing journal', 'invalid marker', 'nonempty marker'] as const) {
  test('read-only startup checks account for ' + issue + ' and allow a healthy sibling', async t => {
    const f = layoutFixture(t), accounts = join(f.data, 'accounts.json');
    const continuation = join(f.dir, taskStateFiles.continuation), executor = join(f.dir, taskStateFiles.executor);
    const marker = join(f.data, 'pending-task-revocation-' + createHash('sha256').update(f.bot).digest('hex'));
    const current = f.launch({TASK_CONTINUATION_FILE:''}, ['--prepare-start']);
    assert.equal(current.status, 0, current.stderr);
    if (issue === 'ordinary placeholder') writeFileSync(continuation, '{"tasks":[],"note":"project file"}');
    if (issue === 'corrupt executor') writeFileSync(executor, '{"version":2,"jobs":[{}]}');
    if (issue === 'invalid marker') writeFileSync(marker, 'ordinary file');
    if (issue === 'missing journal' || issue === 'nonempty marker') mkdirSync(marker);
    if (issue === 'nonempty marker') {
      writeFileSync(join(marker, 'keep'), 'retain');
      writeFileSync(continuation, '{"version":2,"authorizations":{},"tasks":[]}');
    }
    const snapshot = () => [continuation, executor, marker].map(path => {
      if (!existsSync(path)) return null;
      return lstatSync(path).isDirectory() ? readdirSync(path) : readFileSync(path, 'utf8');
    });
    const before = snapshot(), {lockInstance} = await import('../src/instance-lock.js');
    const release = lockInstance(f.data);
    try {
      for (const siblings of [false, true]) {
        if (siblings) {
          const [original] = JSON.parse(readFileSync(accounts, 'utf8'));
          writeFileSync(accounts, JSON.stringify([original, {...original, userId:'@healthy:example.com'}]));
        }
        for (const option of ['--prepare-start', '--check-config']) {
          const result = f.launch({}, [option]);
          assert.equal(result.status, siblings ? 0 : 78, result.stderr);
          assert.deepEqual(snapshot(), before);
          assert.equal(readFileSync(join(f.data, 'connector.pid'), 'utf8'), String(process.pid));
        }
      }
    } finally { release(); }
  });
}

test('read-only startup checks leave a recoverable pending journal for the lock owner', async t => {
  const f = taskLayoutFixture(t), journal = join(f.dir, taskStateFiles.continuation);
  const marker = join(f.data, 'pending-task-revocation-' + createHash('sha256').update(f.bot).digest('hex'));
  mkdirSync(marker);
  const before = readFileSync(journal);
  const {lockInstance} = await import('../src/instance-lock.js');
  const release = lockInstance(f.data);
  try {
    for (const option of ['--check-config', '--prepare-start']) {
      const result = f.launch({}, [option]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(readFileSync(journal), before);
      assert.ok(lstatSync(marker).isDirectory());
    }
  } finally { release(); }
  const started = f.launch({}, ['--prepare-start']);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).tasks[0].revoked, true);
  assert.equal(existsSync(marker), false);
});

for (const failure of ['missing workspace', 'invalid owner', 'invalid sandbox'] as const) {
  test('invalid startup scope withdraws enrolled grants on ' + failure, t => {
    const f = taskLayoutFixture(t);
    const invalid = failure === 'missing workspace' ? {RIFTJACK_WORKSPACE:join(f.root, 'unavailable')}
      : failure === 'invalid owner' ? {MATRIX_OWNER_ID:'invalid'} : {CODEX_SANDBOX:'invalid'};
    const file = join(f.data, 'task-grant-generation');
    const generation = readFileSync(file, 'utf8');
    assert.equal(f.launch(invalid, ['--check-config']).status, 78);
    assert.equal(readFileSync(file, 'utf8'), generation);
    assert.equal(f.launch(invalid, ['--prepare-start']).status, 78);
    assert.notEqual(readFileSync(file, 'utf8'), generation);
    assert.equal(f.launch().status, 76);
    assert.equal(f.open().permitsJob(f.id, f.scope), false);
  });
}

for (const phase of ['initial enrollment check', 'withdrawal after verification'] as const) {
  test('rejected hot replacement stops queued dispatch despite generation I/O failure during ' + phase, async t => {
    const f = taskLayoutFixture(t), journal = join(f.dir, taskStateFiles.continuation);
    const generation = taskGrantEnrollment(f.data).generation, current = () => taskGrantIsCurrent(f.data, generation);
    const {lockInstance} = await import('../src/instance-lock.js');
    const {ExecutorJobs} = await import('../src/executor-jobs.js');
    const release = lockInstance(f.data);
    try {
      const flow = new TaskWorkflows(journal, f.bot, f.owner, new Map([['check', f.profile]]),
        () => true, undefined, generation, current);
      const route = {alias:'build', room:f.room, recipient:f.host};
      let sends = 0;
      const jobs = new ExecutorJobs(join(f.dir, taskStateFiles.executor), f.bot, 'codex',
        {users:[], routes:new Map([[route.alias, route]])}, f.owner, {
          authorized:sender => sender === f.owner, stopping:() => false, taskAllowed:(...args) => flow.permitsJob(...args),
          dmAllowed:async () => true, roomAllowed:async () => true, notify:() => {},
          encrypt:async (_room, message) => message, send:async () => { sends++; return '$sent'; },
        });
      await flow.pump(jobs);
      assert.equal(f.open().waiting()[0].cursor, 1);

      // Reading the continuation journal follows enrollment verification. Arm
      // the late fault only then, without counting incidental metadata probes.
      const fixture = join(f.root, 'generation-once.mjs');
      writeFileSync(fixture, `
        import fs from 'node:fs';
        import {syncBuiltinESMExports} from 'node:module';
        const stat = fs.lstatSync, read = fs.readFileSync;
        let armed = ${phase === 'initial enrollment check'}, failed = false;
        fs.readFileSync = function(path, ...args) {
          const result = read(path, ...args);
          if (path === ${JSON.stringify(journal)}) armed = true;
          return result;
        };
        fs.lstatSync = function(path, ...args) {
          if (armed && !failed && path === ${JSON.stringify(join(f.data, 'task-grant-generation'))}) {
            failed = true;
            throw Object.assign(new Error('Fixture generation metadata unavailable.'), {code:'EIO'});
          }
          return stat(path, ...args);
        };
        syncBuiltinESMExports();
      `);
      const replacement = {TASK_CONTINUATION_FILE:'', MATRIX_HTTP_VERSION:'invalid', NODE_OPTIONS:'--import=' + fixture};
      const check = f.launch(replacement, ['--check-config']);
      assert.equal(check.status, 78, check.stderr);
      assert.ok(current());
      assert.ok(flow.permitsJob(f.id, f.scope));
      const rejected = f.launch(replacement, ['--prepare-start']);
      assert.equal(rejected.status, 78, rejected.stderr);
      await jobs.pump();
      assert.equal(sends, 0, rejected.stderr);
      assert.equal(current(), false);
    } finally { release(); }
    const restored = f.launch({}, ['--prepare-start']);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(f.open().permitsJob(f.id, f.scope), false);
  });
}

test('an inventory inspection failure after verified enrollment preserves the error and withdrawal', t => {
  const f = taskLayoutFixture(t), fixture = join(f.root, 'unavailable-inventory.mjs');
  writeFileSync(fixture, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const original = fs.lstatSync;
    fs.lstatSync = function(path, ...args) {
      if (path === ${JSON.stringify(join(f.data, 'task-queue-migration-pending.json'))}) throw new Error('Fixture inventory unavailable.');
      return original(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const generation = join(f.data, 'task-grant-generation'), before = readFileSync(generation);
  const settings = {TASK_CONTINUATION_FILE:'', NODE_OPTIONS:'--import=' + fixture};
  for (const mode of ['--check-config', '--prepare-start']) {
    const rejected = f.launch(settings, [mode]);
    assert.equal(rejected.status, 78, rejected.stderr);
    assert.match(rejected.stderr, /Fixture inventory unavailable/);
    assert.equal(readFileSync(generation).equals(before), mode === '--check-config');
  }
  const repaired = f.launch({}, ['--prepare-start']);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(f.open().permitsJob(f.id, f.scope), false);
});

for (const mode of ['startup gate', 'offline inventory', 'unverified migration', 'config check']) {
  test('enrolled migration refusal persists the requested withdrawal at ' + mode, t => {
    const f = taskLayoutFixture(t), path = join(f.data, 'task-queue-migration-pending.json');
    const generation = join(f.data, 'task-grant-generation'), before = readFileSync(generation);
    const settings = {TASK_CONTINUATION_FILE:''};
    writeFileSync(path, '{}');
    const result = mode === 'offline inventory' ? f.migrate(settings) : f.launch(settings,
      [mode === 'startup gate' ? '--prepare-start' : mode === 'unverified migration' ? '--migrate-task-queues' : '--check-config']);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, mode === 'offline inventory' ? /Invalid migration inventory/ : /migrate-task-queues/);
    const withdrew = mode === 'startup gate' || mode === 'offline inventory';
    assert.equal(readFileSync(generation).equals(before), !withdrew);
    assert.equal(readFileSync(path, 'utf8'), '{}');
    rmSync(path);
    const repaired = f.launch({}, ['--prepare-start']);
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(f.open().permitsJob(f.id, f.scope), !withdrew);
  });
}

test('invalid startup scope leaves a never-enrolled data directory untouched', t => {
  const f = layoutFixture(t), before = readdirSync(f.data).sort();
  const failed = f.launch({MATRIX_OWNER_ID:'invalid'}, ['--prepare-start']);
  assert.equal(failed.status, 78, failed.stderr);
  assert.deepEqual(readdirSync(f.data).sort(), before);
});

for (const firstLaunch of ['disabled', 'enabled', 'check only'] as const) {
  test('a first ' + firstLaunch + ' upgrade handles an unavailable legacy grant on restoration', t => {
    const f = layoutFixture(t);
    const id = f.open().start(f.scope, '$legacy', 'check', 'a'.repeat(40), 'feature/build', '$legacy');
    const saved = join(f.root, 'offline-store');
    renameSync(f.dir, saved);
    mkdirSync(f.dir);
    const settings = firstLaunch === 'enabled' ? {} : {TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data};
    const first = f.launch(settings, [firstLaunch === 'check only' ? '--check-config' : '--prepare-start']);
    assert.equal(first.status, 0, first.stderr);
    rmdirSync(f.dir);
    renameSync(saved, f.dir);
    for (let restart = 0; restart < 2; restart++) {
      const restored = f.launch({}, ['--prepare-start']);
      assert.equal(restored.status, 0, restored.stderr);
      const journal = JSON.parse(readFileSync(join(f.dir, taskStateFiles.continuation), 'utf8'));
      assert.equal(journal.tasks.find((task: {id:string}) => task.id === id).revoked, firstLaunch !== 'check only');
    }
  });
}

function publishedQueue(f: ReturnType<typeof layoutFixture>, bot = f.bot) {
  const id = createHash('sha256').update(JSON.stringify([bot, '$legacy'])).digest('hex');
  const job = 'd5912c4a-536b-4121-bc58-41d46ef53b44', revision = 'b'.repeat(40);
  const {membership: _unused, ...legacyScope} = f.scope;
  const scope = {...legacyScope, bot};
  const task = {id, scope, profile:'check', authorization:f.profile, branch:'feature/build',
    revision, source:job, cursor:f.profile.stages.length, revoked:false};
  const queued = {id:job, bot, backend:'codex', origin:{...scope, event:id}, task:{id, revision},
    route:{alias:'build', room:f.room, recipient:f.host}, requestId:'stage', run:{cwd:'.', timeoutSeconds:60, argv:['/fixture/never-run', revision]},
    ops:[{action:'run', jobId:job, token:'fixture-token', txn:'fixture-transaction'}]};
  const directory = join(f.data, 'bots', createHash('sha256').update(bot).digest('hex'));
  mkdirSync(directory, {recursive:true});
  const file = join(directory, taskStateFiles.continuation), queue = join(directory, taskStateFiles.executor);
  writeFileSync(file, JSON.stringify({version:1, tasks:[task]}));
  writeFileSync(queue, JSON.stringify({version:1, jobs:[queued]}));
  return {id, file, queue};
}

for (const restored of ['ordinary', 'v1'] as const) {
  test('an unavailable ordinary bot permits sibling startup and rechecks a returning ' + restored + ' queue on retry', t => {
    const f = layoutFixture(t), accounts = join(f.data, 'accounts.json');
    const [original] = JSON.parse(readFileSync(accounts, 'utf8'));
    writeFileSync(accounts, JSON.stringify([original, {...original, userId:'@sibling:example.com', accessToken:'sibling'}]));
    const disabled = {TASK_CONTINUATION_FILE:''};
    assert.equal(f.launch(disabled, ['--prepare-start']).status, 0);
    const queue = join(f.dir, taskStateFiles.executor), unmounted = join(f.root, 'offline-queue'), awaiting = join(f.root, 'mounted-queue');
    if (restored === 'v1') {
      // Only the executor queue returns. Its published task tag independently requires a cold handoff.
      const legacy = publishedQueue(f);
      rmSync(legacy.file);
    } else writeFileSync(queue, '{ "version": 1, "jobs": [] }\n');
    renameSync(queue, unmounted);
    symlinkSync(awaiting, queue);
    const bytes = readFileSync(unmounted);
    for (const mode of ['--check-config', '--prepare-start']) {
      const probe = f.launch(disabled, [mode]);
      assert.equal(probe.status, 0, probe.stderr);
      const enabled = f.launch({}, [mode]);
      assert.equal(enabled.status, 78, enabled.stderr);
    }
    const result = f.launch({...disabled, FIXTURE_MOUNT_FROM:unmounted, FIXTURE_JOURNAL:queue},
      [], 'ordinary-store-retry');
    assert.equal(result.status, restored === 'ordinary' ? 76 : 78, result.stderr);
    assert.match(result.stdout, /ordinary sibling reached transport/);
    if (restored === 'v1') assert.match(result.stderr, /migrate-task-queues/);
    assert.deepEqual(readFileSync(queue), bytes);
    assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
    assert.equal(existsSync(join(f.data, 'task-policy-grants.json')), false);
    assert.equal(existsSync(join(f.data, 'task-queue-migration-pending.json')), false);
  });
}

for (const mode of ['start', 'hot preflight'] as const) {
  test('an enrolled ' + mode + ' quarantines one unreadable account and preserves its healthy sibling grant', async t => {
    const f = taskLayoutFixture(t), accounts = join(f.data, 'accounts.json');
    const [healthy] = JSON.parse(readFileSync(accounts, 'utf8'));
    const offline = {...healthy, userId:'@offline:example.com', accessToken:'offline'};
    writeFileSync(accounts, JSON.stringify([offline, healthy]));
    const store = join(f.data, 'bots', createHash('sha256').update(offline.userId).digest('hex'));
    mkdirSync(store);
    symlinkSync(join(f.root, 'offline-volume'), join(store, taskStateFiles.executor));
    const generation = taskGrantEnrollment(f.data).generation;
    const grantFile = join(f.data, 'task-policy-grants.json'), grants = readFileSync(grantFile);
    const release = mode === 'hot preflight' ? (await import('../src/instance-lock.js')).lockInstance(f.data) : undefined;
    try {
      const probe = f.launch({RIFTJACK_FIXTURE_EXPECT_TOKEN:healthy.accessToken},
        mode === 'hot preflight' ? ['--prepare-start'] : []);
      assert.equal(probe.status, mode === 'hot preflight' ? 0 : 76, probe.stderr);
      assert.equal(taskGrantEnrollment(f.data).generation, generation);
      assert.deepEqual(readFileSync(grantFile), grants);
      assert.deepEqual(readdirSync(store), [taskStateFiles.executor]);
      assert.equal(f.open().permitsJob(f.id, f.scope), true);
    } finally { release?.(); }
  });
}

function botMetadataFault(root: string, file: string, operation: string, code: string, volume?: {directory:string; backing:string}) {
  const mock = join(root, 'unavailable-metadata.mjs');
  writeFileSync(mock, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const operation = ${JSON.stringify(operation)}, path = ${JSON.stringify(file)};
    const original = fs[operation];
    fs[operation] = function(actual, ...args) {
      if (actual === path) {
        const volume = ${JSON.stringify(volume) ?? 'undefined'};
        if (volume && !fs.existsSync(volume.backing)) {
          fs.renameSync(volume.directory, volume.backing);
          fs.mkdirSync(volume.directory);
        }
        throw Object.assign(new Error('Unavailable metadata at ' + path), {
          code:${JSON.stringify(code)}, path, syscall:operation.replace('Sync', '')});
      }
      return original(actual, ...args);
    };
    syncBuiltinESMExports();
  `);
  return {NODE_OPTIONS:'--import=' + mock};
}

for (const [mode, kind, operation, code] of [
  ['hot preflight', 'journal', 'lstatSync', 'EIO'], ['start', 'journal', 'lstatSync', 'ESTALE'],
  ['config check', 'journal', 'lstatSync', 'EIO'], ['start', 'Matrix state', 'lstatSync', 'EIO'],
  ['start', 'crypto archive', 'readdirSync', 'ESTALE'], ['hot preflight', 'relocated journal', 'lstatSync', 'EIO'],
] as const) {
  test(mode + ' isolates ' + kind + ' metadata failure ' + code + ' and preserves healthy grants', async t => {
    const f = taskLayoutFixture(t), accounts = join(f.data, 'accounts.json');
    const [healthy] = JSON.parse(readFileSync(accounts, 'utf8'));
    const offline = {...healthy, userId:'@offline:example.com', accessToken:'offline'};
    writeFileSync(accounts, JSON.stringify([offline, healthy]));
    const dir = join(f.data, 'bots', createHash('sha256').update(offline.userId).digest('hex'));
    mkdirSync(dir);
    const file = kind === 'crypto archive' ? join(dir, 'crypto', 'device') : kind === 'Matrix state' ? join(dir, 'matrix.json') :
      kind === 'relocated journal' ? join(f.root, 'backing-journal') : join(dir, taskStateFiles.continuation);
    if (kind === 'crypto archive') mkdirSync(file, {recursive:true});
    else writeFileSync(file, kind === 'Matrix state' ? '{"syncToken":null,"filter":null,"kvStore":{}}' : 'ordinary fixture');
    if (kind === 'relocated journal') symlinkSync(file, join(dir, taskStateFiles.continuation));
    const fault = botMetadataFault(f.root, file, operation, code);
    const generation = taskGrantEnrollment(f.data).generation, before = readdirSync(f.data).sort(), original = readdirSync(dir).sort();
    const release = mode === 'hot preflight' ? (await import('../src/instance-lock.js')).lockInstance(f.data) : undefined;
    try {
      const probe = f.launch({...fault, RIFTJACK_FIXTURE_EXPECT_TOKEN:healthy.accessToken},
        mode === 'hot preflight' ? ['--prepare-start'] : mode === 'start' ? [] : ['--check-config']);
      assert.equal(taskGrantEnrollment(f.data).generation, generation, probe.stderr);
      assert.equal(probe.status, mode === 'start' ? 76 : 0, probe.stderr);
      assert.deepEqual(readdirSync(dir).sort(), original);
      if (mode === 'config check') assert.deepEqual(readdirSync(f.data).sort(), before);
      assert.equal(f.open().permitsJob(f.id, f.scope), true);
    } finally { release?.(); }
  });
}

for (const [failure, mode, relativeFile, operation] of [
  ['Matrix checkpoint', 'start', taskStateFiles.matrix, 'lstatSync'],
  ['crypto device', 'hot preflight', 'crypto/device', 'readdirSync'],
  ['journal temporary file', 'hot preflight', taskStateFiles.background + '.tmp', 'lstatSync'],
  ['executor reconciliation', 'hot preflight', taskStateFiles.executor, 'readFileSync'],
] as const) {
  test(mode + ' preserves both observed journal names across a later ' + failure + ' failure', async t => {
    const f = taskLayoutFixture(t), accounts = join(f.data, 'accounts.json');
    const [healthy] = JSON.parse(readFileSync(accounts, 'utf8'));
    const offline = {...healthy, userId:'@offline:example.com', accessToken:'offline'};
    writeFileSync(accounts, JSON.stringify([offline, healthy]));
    const directory = join(f.data, 'bots', createHash('sha256').update(offline.userId).digest('hex'));
    const backing = join(f.root, 'detached'), names = [taskStateFiles.continuation, taskStateFiles.executor];
    mkdirSync(join(directory, 'crypto', 'device'), {recursive:true});
    writeFileSync(join(directory, names[0]), '{"version":2,"authorizations":{},"tasks":[]}');
    writeFileSync(join(directory, names[1]), '{ "version": 1, "jobs": [] }');
    const file = join(directory, relativeFile);
    const holds = () => [...(new TaskStoreHolds(f.data, false).stores.get(directory) ?? [])].sort();
    const generation = taskGrantEnrollment(f.data).generation, grantFile = join(f.data, 'task-policy-grants.json');
    const grants = readFileSync(grantFile), healthyTransport = {RIFTJACK_FIXTURE_EXPECT_TOKEN:healthy.accessToken};
    const check = f.launch(botMetadataFault(f.root, file, operation, 'EIO'), ['--check-config']);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(holds(), []);
    const {lockInstance} = await import('../src/instance-lock.js');
    const release = mode === 'hot preflight' ? lockInstance(f.data) : undefined;
    try {
      // Detach after inventory, at the exact failing probe. The evidence now
      // exists only in the first observation of this volume.
      const fault = botMetadataFault(f.root, file, operation, 'EIO', {directory, backing});
      const result = f.launch({...fault, ...healthyTransport}, mode === 'start' ? [] : ['--prepare-start']);
      assert.equal(result.status, mode === 'start' ? 76 : 0, result.stderr);
      assert.deepEqual(holds(), names);
    } finally { release?.(); }
    const empty = f.launch(healthyTransport);
    assert.equal(empty.status, 76, empty.stderr);
    assert.deepEqual(readdirSync(directory), []);
    renameSync(join(backing, names[0]), join(directory, names[0]));
    const partial = f.launch(healthyTransport);
    assert.equal(partial.status, 76, partial.stderr);
    assert.deepEqual(readdirSync(directory), [names[0]]);
    renameSync(join(backing, names[1]), join(directory, names[1]));
    const checkpoint = join(directory, taskStateFiles.background + '.tmp');
    const recovering = f.launch({...botMetadataFault(f.root, checkpoint, 'lstatSync', 'ESTALE'), ...healthyTransport});
    assert.equal(recovering.status, 76, recovering.stderr);
    assert.deepEqual(holds(), names);
    const stillRunning = lockInstance(f.data);
    try {
      const replacement = f.launch({}, ['--prepare-start']);
      assert.equal(replacement.status, 0, replacement.stderr);
      assert.deepEqual(holds(), names);
    } finally { stillRunning(); }
    // whoami precedes the asynchronous crypto open. Finish the account's
    // storage startup before expecting the lock owner to release the hold.
    const restored = f.launch({RIFTJACK_FIXTURE_EXPECT_TOKEN:offline.accessToken}, [], 'bot-store-startup');
    assert.equal(restored.status, 76, restored.stderr);
    assert.deepEqual(holds(), []);
    assert.deepEqual(readFileSync(grantFile), grants);
    assert.equal(taskGrantEnrollment(f.data).generation, generation);
    assert.equal(f.open().permitsJob(f.id, f.scope), true);
  });
}

test('a journal name observed despite a failed lstat remains held through an empty view', t => {
  const f = taskLayoutFixture(t), accounts = join(f.data, 'accounts.json');
  const [unavailable] = JSON.parse(readFileSync(accounts, 'utf8'));
  writeFileSync(accounts, JSON.stringify([unavailable, {...unavailable, userId:'@healthy:example.com', accessToken:'sibling'}]));
  const file = join(f.dir, taskStateFiles.continuation), original = readFileSync(file);
  const held = f.launch(botMetadataFault(f.root, file, 'lstatSync', 'EIO'), ['--prepare-start']);
  assert.equal(held.status, 0, held.stderr);
  rmSync(file);
  const hidden = f.launch({RIFTJACK_FIXTURE_EXPECT_TOKEN:'sibling'});
  assert.equal(hidden.status, 76, hidden.stderr);
  writeFileSync(file, original);
  const restored = f.launch({RIFTJACK_FIXTURE_EXPECT_TOKEN:unavailable.accessToken});
  assert.equal(restored.status, 76, restored.stderr);
  assert.equal(f.open().permitsJob(f.id, f.scope), true);
});

for (const location of ['journal', 'crypto directory'] as const) {
  test('an accessible overlapping link in the same ' + location + ' scan survives a different metadata failure', t => {
    const f = taskLayoutFixture(t), backing = join(f.root, 'project', 'background');
    let faultPath: string;
    if (location === 'journal') {
      faultPath = join(f.dir, taskStateFiles.executor);
      renameSync(join(f.dir, taskStateFiles.background), backing);
      symlinkSync(backing, join(f.dir, taskStateFiles.background));
    } else {
      faultPath = join(f.dir, 'crypto', 'offline');
      writeFileSync(faultPath, 'fixture');
      writeFileSync(backing, 'fixture');
      symlinkSync(backing, join(f.dir, 'crypto', 'visible'));
    }
    const result = f.launch(botMetadataFault(f.root, faultPath, 'lstatSync', 'EIO'), ['--check-config']);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /separate|overlap|outside/i);
  });
}

test('crypto discovery enumerates an accessible alias after a directory read fails', t => {
  const f = layoutFixture(t), crypto = join(f.dir, 'crypto'), device = join(f.root, 'device');
  mkdirSync(crypto);
  mkdirSync(device);
  const aliases = [join(crypto, 'first'), join(crypto, 'second')];
  for (const alias of aliases) symlinkSync(device, alias);
  const read = fs.readdirSync, visited: string[] = [];
  t.mock.method(fs, 'readdirSync', (...args: Parameters<typeof read>) => {
    const path = args[0];
    if (typeof path === 'string' && aliases.includes(path)) {
      visited.push(path);
      if (visited.length === 1) throw Object.assign(new Error('Device unavailable through this name'), {code:'EIO'});
    }
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    requireIsolatedTaskWorkspace(f.data, join(f.root, 'project'), true, () => {});
    assert.deepEqual(visited.sort(), aliases);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('a relocated backing with failed metadata still checks its Linux mount evidence', t => {
  const f = taskLayoutFixture(t), backing = join(f.root, 'backing-journal'), pointer = join(f.dir, taskStateFiles.executor);
  writeFileSync(backing, '{"version":1,"jobs":[]}');
  symlinkSync(backing, pointer);
  const fault = botMetadataFault(f.root, backing, 'lstatSync', 'ESTALE');
  const workspace = join(f.root, 'project');
  for (const [source, reason] of [[backing, /separate|overlap|outside/i], ['/gone//deleted', /deleted backing path/i]] as const) {
    const mounted = linuxTopologyFixture(f.root, [syntheticRootMount, `2 1 8:1 ${source} ${workspace}/fixture rw - ext4 disk rw`]);
    const probe = f.launch({...mounted, NODE_OPTIONS:mounted.NODE_OPTIONS + ' ' + fault.NODE_OPTIONS}, ['--check-config']);
    assert.equal(probe.status, 78, probe.stderr);
    assert.match(probe.stderr, reason);
  }
});

for (const [mode, kind] of [['first enrollment', 'journal'], ['first enrollment', 'Matrix state'],
  ['offline migration', 'journal'], ['offline migration', 'Matrix state'], ['first enrollment', 'shared store enumeration']] as const) {
  test(mode + ' requires complete storage metadata for ' + kind, t => {
    const f = layoutFixture(t), root = join(f.data, 'bots');
    const fault = kind === 'shared store enumeration' ? botMetadataFault(f.root, root, 'readdirSync', 'EIO')
      : botMetadataFault(f.root, join(f.dir, kind === 'Matrix state' ? taskStateFiles.matrix : taskStateFiles.continuation), 'lstatSync', 'ESTALE');
    const result = mode === 'offline migration' ? f.migrate(fault) : f.launch(fault, ['--prepare-start']);
    assert.equal(result.status, 78, result.stderr);
    if (mode === 'offline migration') assert.ok(existsSync(join(f.data, 'task-queue-migration-pending.json')));
    else assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  });
}

test('a hot replacement carries an unavailable journal name into the lock-owning start', async t => {
  const f = taskLayoutFixture(t), accounts = join(f.data, 'accounts.json');
  const [unavailable] = JSON.parse(readFileSync(accounts, 'utf8'));
  writeFileSync(accounts, JSON.stringify([unavailable, {...unavailable, userId:'@healthy:example.com', accessToken:'sibling'}]));
  const file = join(f.dir, taskStateFiles.executor);
  symlinkSync(join(f.root, 'offline-volume'), file);
  const release = (await import('../src/instance-lock.js')).lockInstance(f.data);
  try {
    const before = readdirSync(f.data).sort();
    assert.equal(f.launch({}, ['--check-config']).status, 0);
    assert.deepEqual(readdirSync(f.data).sort(), before);
    const prepared = f.launch({}, ['--prepare-start']);
    assert.equal(prepared.status, 0, prepared.stderr);
  } finally { release(); }
  rmSync(file);
  const next = f.launch({RIFTJACK_FIXTURE_EXPECT_TOKEN:'sibling'});
  assert.equal(next.status, 76, next.stderr);
  assert.equal(f.open().permitsJob(f.id, f.scope), true);
});

test('an unfinished first grant enrollment still requires every store for enabling tasks', t => {
  const f = layoutFixture(t);
  taskGrantEnrollment(f.data, true); // Crash between generation publication and policy reconciliation.
  symlinkSync(join(f.root, 'missing'), join(f.dir, taskStateFiles.executor));
  const result = f.launch({}, ['--check-config']);
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /unreadable bot stores/i);
  assert.equal(existsSync(join(f.data, 'task-policy-grants.json')), false);
});

for (const mode of ['ordinary', 'enrolled'] as const) {
  test(mode + ' restart retains an unreadable journal name across an empty bot mount', t => {
    const f = layoutFixture(t), settings = mode === 'ordinary' ? {TASK_CONTINUATION_FILE:''} : {};
    assert.equal(f.launch(settings, ['--prepare-start']).status, 0);
    const accounts = join(f.data, 'accounts.json');
    const [first] = JSON.parse(readFileSync(accounts, 'utf8'));
    const healthy = {...first, userId:'@healthy:example.com', accessToken:'sibling'};
    writeFileSync(accounts, JSON.stringify([first, healthy]));
    const queue = join(f.dir, taskStateFiles.executor), backing = join(f.root, 'backing');
    symlinkSync(backing, queue);
    const partial = f.launch(settings, ['--prepare-start']);
    assert.equal(partial.status, 0, partial.stderr);
    rmSync(queue);
    const retry = f.launch({...settings, RIFTJACK_FIXTURE_EXPECT_TOKEN:'sibling'});
    assert.equal(retry.status, 76, retry.stderr);
    assert.deepEqual(readdirSync(f.dir), []);
    const legacy = publishedQueue(f);
    rmSync(legacy.file);
    const restored = f.launch(settings, ['--prepare-start']);
    assert.equal(restored.status, 78, restored.stderr);
    assert.match(restored.stderr, /migrate-task-queues/);
    const ordinary = '{ "version": 1, "jobs": [] }\n';
    writeFileSync(queue, ordinary);
    const repaired = f.launch({...settings, RIFTJACK_FIXTURE_EXPECT_TOKEN:first.accessToken});
    assert.equal(repaired.status, 76, repaired.stderr);
    assert.equal(readFileSync(queue, 'utf8'), ordinary);
  });
}

test('an unavailable orphan permits ordinary startup and blocks enrollment and migration', t => {
  const f = layoutFixture(t), orphan = join(f.data, 'bots', 'd'.repeat(64));
  const disabled = {TASK_CONTINUATION_FILE:''};
  symlinkSync(join(f.root, 'missing-orphan'), orphan);
  const started = f.launch(disabled);
  assert.equal(started.status, 76, started.stderr);
  for (const mode of ['--check-config', '--prepare-start']) {
    const enabled = f.launch({}, [mode]);
    assert.equal(enabled.status, 78, enabled.stderr);
    assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  }
  const attempt = f.migrate(disabled);
  assert.equal(attempt.status, 78, attempt.stderr);
  assert.ok(existsSync(join(f.data, 'task-queue-migration-pending.json')));
  const pending = f.launch(disabled, ['--check-config']);
  assert.equal(pending.status, 78, pending.stderr);
  assert.match(pending.stderr, /migrate-task-queues/);
});

test('an unreadable journal cannot hide positive v1 evidence in the other journal', t => {
  const f = layoutFixture(t), legacy = publishedQueue(f), fixture = join(f.root, 'unreadable.mjs');
  writeFileSync(fixture, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const original = fs.openSync;
    fs.openSync = function(path, ...args) {
      if (path === ${JSON.stringify(legacy.file)}) throw Object.assign(new Error('Fixture unreadable.'), {code:'EACCES'});
      return original(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const result = f.launch({TASK_CONTINUATION_FILE:'', NODE_OPTIONS:'--import=' + fixture}, ['--check-config']);
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /migrate-task-queues/);
});

test('incomplete store enumeration refuses enablement and leaves an offline migration pending', t => {
  const f = layoutFixture(t), fixture = join(f.root, 'incomplete-inventory.mjs');
  const disabled = {TASK_CONTINUATION_FILE:''};
  assert.equal(f.launch(disabled, ['--prepare-start']).status, 0);
  writeFileSync(fixture, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const original = fs.opendirSync;
    fs.opendirSync = function(path, ...args) {
      if (path === ${JSON.stringify(join(f.data, 'bots'))}) throw Object.assign(new Error('Fixture inventory unreadable.'), {code:'EIO'});
      return original(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const fault = {NODE_OPTIONS:'--import=' + fixture};
  for (const mode of ['--check-config', '--prepare-start']) {
    const ordinary = f.launch({...disabled, ...fault}, [mode]);
    assert.equal(ordinary.status, 78, ordinary.stderr);
    assert.match(ordinary.stderr, /enumerate the bot stores/i);
    const enable = f.launch(fault, [mode]);
    assert.equal(enable.status, 78, enable.stderr);
    assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  }
  const migrate = f.migrate({...disabled, ...fault});
  assert.equal(migrate.status, 78, migrate.stderr);
  assert.ok(existsSync(join(f.data, 'task-queue-migration-pending.json')));
});

test('reading published task journals validates both formats without migrating them', async t => {
  const f = layoutFixture(t), {file, queue} = publishedQueue(f);
  const continuation = readFileSync(file), executor = readFileSync(queue);
  const {readContinuationJournal} = await import('../src/task-continuation.js');
  const {readExecutorJournal} = await import('../src/executor-jobs.js');
  assert.equal(readContinuationJournal(file, f.bot).tasks.length, 1);
  assert.equal(readExecutorJournal(queue, f.bot, 'codex').jobs.length, 1);
  assert.deepEqual(readFileSync(file), continuation);
  assert.deepEqual(readFileSync(queue), executor);
});

test('checking an installation with no account registry leaves DATA_DIR absent', t => {
  const f = layoutFixture(t), data = join(f.root, 'new-data');
  const result = f.launch({DATA_DIR:data}, ['--check-config']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(data), false);
});

test('cold upgrade decisions follow the observed task history', async () => {
  const { taskQueueStartupError } = await import('../src/task-queue-migration.js');
  const fresh = {legacy:false, enrolled:false, priorStart:false, observedDisabled:false, inventoryIncomplete:false, unavailableStores:new Set<string>()};
  const started = {...fresh, priorStart:true};
  const current = {...started, enrolled:true};
  const seenDisabled = {...started, observedDisabled:true};
  // Legacy stores hidden from an archive or git install look like the pre-task era.
  // Choosing the offline command is the operator's statement that those stores are mounted.
  for (const [era, state, ordinary, configured] of [
    ['fresh', fresh, 'ready', 'ready'],
    ['pre-task or hidden v1 stores', started, 'ready', 'confirm history'],
    ['visible v1 stores', {...started, legacy:true}, 'cold', 'cold'],
    ['current ordinary startup', seenDisabled, 'ready', 'ready'],
    ['v1 store remounted after an ordinary startup', {...seenDisabled, legacy:true}, 'cold', 'cold'],
    ['current enrollment', current, 'ready', 'ready'],
    ['pending migration after enrollment', {...current, legacy:true}, 'cold', 'cold'],
  ] as const) {
    for (const enabled of [false, true]) {
      const expected = enabled ? configured : ordinary;
      const message = taskQueueStartupError(state, enabled);
      if (expected === 'ready') assert.equal(message, undefined, era);
      else {
        assert.match(message ?? '', /migrate-task-queues/, era);
        assert.equal(message!.includes('TASK_CONTINUATION_FILE'), expected === 'confirm history', era);
      }
    }
  }
});

for (const installation of ['git', 'source archive'] as const) {
  test('the config check predicts first task enablement on a previously started ' + installation + ' install', async t => {
    const f = layoutFixture(t);
    const {lockInstance} = await import('../src/instance-lock.js');
    if (installation === 'git') writeFileSync(join(f.data, 'startup-version.json'), '{}');
    else lockInstance(f.data)(); // Even archive builds leave the SQLite lock file after exiting.
    const before = readdirSync(f.data).sort();
    const check = () => f.launch({}, ['--check-config']);
    const refused = check();
    assert.equal(refused.status, 78, refused.stderr);
    assert.match(refused.stderr, /TASK_CONTINUATION_FILE/);
    assert.match(refused.stderr, /migrate-task-queues/);
    assert.deepEqual(readdirSync(f.data).sort(), before);
    for (const args of [[], ['--prepare-start']]) {
      const candidate = f.launch({}, args);
      assert.equal(candidate.status, 78, candidate.stderr);
      assert.equal(candidate.stderr, refused.stderr);
    }

    const release = lockInstance(f.data);
    try {
      const contended = f.launch({}, ['--prepare-start']);
      assert.equal(contended.status, 78, contended.stderr);
      assert.equal(contended.stderr, refused.stderr);
      assert.equal(check().status, 78);
      assert.equal(readFileSync(join(f.data, 'connector.pid'), 'utf8'), String(process.pid));
    } finally { release(); }

    // The operator knows this instance never used the published task writer.
    const ordinary = f.launch({TASK_CONTINUATION_FILE:''}, ['--prepare-start']);
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.equal(check().status, 0);
    const enabled = f.launch({}, ['--prepare-start']);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.ok(taskGrantEnrollment(f.data).generation);
  });
}

test('a preflight racing the first connector observes its new lock file', t => {
  const f = layoutFixture(t), fixture = join(f.root, 'concurrent-start.mjs');
  // Interleave another SQLite connection between the observation of a fresh
  // instance and the preflight's attempt to acquire the instance lock.
  writeFileSync(fixture, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {DatabaseSync} from 'node:sqlite';
    const lock = ${JSON.stringify(join(f.data, 'connector.lock.sqlite'))};
    const inspect = fs.lstatSync;
    let writer;
    fs.lstatSync = function(path, ...args) {
      const result = inspect(path, ...args);
      if (path === lock && !result && !writer) {
        writer = new DatabaseSync(lock);
        writer.exec('BEGIN EXCLUSIVE');
      }
      return result;
    };
    syncBuiltinESMExports();
  `);
  const candidate = f.launch({NODE_OPTIONS:'--import=' + fixture}, ['--prepare-start']);
  assert.equal(candidate.status, 78, candidate.stderr);
  assert.match(candidate.stderr, /TASK_CONTINUATION_FILE/);
  assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  assert.equal(existsSync(join(f.data, 'task-grants-observed-disabled')), false);
});

test('the offline handoff of a hidden published archive queue requires the operator to restore its store', async t => {
  const f = layoutFixture(t), {id, file, queue} = publishedQueue(f);
  const {lockInstance} = await import('../src/instance-lock.js');
  lockInstance(f.data)();
  const offline = join(f.root, 'unmounted');
  renameSync(f.dir, offline);
  const hidden = f.launch({}, ['--check-config']);
  assert.equal(hidden.status, 78, hidden.stderr);
  assert.match(hidden.stderr, /TASK_CONTINUATION_FILE/);
  // A read-only check cannot discover an unmounted volume on an ordinary start.
  const ordinary = f.launch({TASK_CONTINUATION_FILE:''}, ['--check-config']);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  renameSync(offline, f.dir);
  const visible = f.launch({TASK_CONTINUATION_FILE:''}, ['--check-config']);
  assert.equal(visible.status, 78, visible.stderr);
  assert.match(visible.stderr, /migrate-task-queues/);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 1);
  const complete = f.migrate();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
  // Read-only checks leave the grant intact until membership can be verified.
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].revoked, false);
  const tasks = f.open();
  assert.equal(tasks.permitsJob(id, f.scope), false);
  await tasks.restoreMemberships({receipts:() => ['$legacy'], verify:async () => f.scope.membership});
  assert.equal(tasks.permitsJob(id, f.scope), true);
});

test('a first enabled upgrade holds a visible v1 final stage until its owner event is verified', t => {
  const f = layoutFixture(t), {id, file, queue} = publishedQueue(f);
  for (const args of [['--check-config'], [], ['--prepare-start']]) {
    const refused = f.launch({}, args);
    assert.equal(refused.status, 78, refused.stderr);
    assert.match(refused.stderr, /migrate-task-queues/);
    assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 1);
    assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  }
  const ordinaryBot = '@ordinary:example.com';
  const ordinary = publishedQueue(f, ordinaryBot);
  rmSync(ordinary.file);
  const contents = JSON.parse(readFileSync(ordinary.queue, 'utf8'));
  delete contents.jobs[0].task;
  const bytes = JSON.stringify(contents, null, 2);
  writeFileSync(ordinary.queue, bytes);
  const migrated = f.migrate();
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /migration complete/i);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
  assert.equal(readFileSync(ordinary.queue, 'utf8'), bytes);
  for (let restart = 0; restart < 2; restart++) {
    const boot = f.launch({}, ['--prepare-start']);
    assert.equal(boot.status, 0, boot.stderr);
    assert.equal(f.open().permitsJob(id, f.scope), false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].revoked, false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).generation, taskGrantEnrollment(f.data).generation);
  }
});

for (const fault of ['metadata error', 'process interruption']) {
  test('migration discovery retains its inventory after a ' + fault, t => {
    const f = layoutFixture(t), legacy = publishedQueue(f);
    const bots = join(f.data, 'bots'), sibling = 'f'.repeat(64), ordinary = join(bots, sibling);
    mkdirSync(ordinary);
    const bytes = '{ "version": 1, "jobs": [] }\n';
    writeFileSync(join(ordinary, taskStateFiles.executor), bytes);
    const manifest = join(f.data, 'task-queue-migration-pending.json');
    const fixture = join(f.root, 'interrupt-discovery.mjs');
    writeFileSync(fixture, `
      import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      const original = fs.lstatSync, list = fs.readdirSync;
      fs.readdirSync = function(path, ...args) {
        const entries = list(path, ...args);
        return path === ${JSON.stringify(bots)} ? entries.sort() : entries;
      };
      fs.lstatSync = function(path, ...args) {
        if (path === ${JSON.stringify(join(ordinary, fault === 'metadata error' ? taskStateFiles.continuation : taskStateFiles.executor))} && fs.existsSync(${JSON.stringify(manifest)})) {
          if (${JSON.stringify(fault)} === 'process interruption') process.exit(42);
          throw Object.assign(new Error('Fixture bot metadata is inaccessible.'), {code:'EACCES'});
        }
        return original(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    const disabled = {TASK_CONTINUATION_FILE:''};
    const failed = f.migrate({...disabled, NODE_OPTIONS:'--import=' + fixture});
    assert.equal(failed.status, fault === 'metadata error' ? 78 : 42, failed.stderr);
    const paths = new Set(JSON.parse(readFileSync(manifest, 'utf8')).paths);
    assert.ok(paths.has(basename(f.dir)));
    assert.ok(paths.has(sibling));
    assert.ok(paths.has(basename(f.dir) + '/' + taskStateFiles.continuation));
    if (fault === 'metadata error') {
      assert.ok(paths.has(basename(f.dir) + '/' + taskStateFiles.executor));
      assert.ok(paths.has(sibling + '/' + taskStateFiles.executor));
    }
    const offline = join(f.root, 'offline-store');
    renameSync(f.dir, offline);
    mkdirSync(f.dir);
    const refused = f.migrate(disabled);
    assert.equal(refused.status, 78, refused.stderr);
    assert.match(refused.stderr, /Restore/);
    rmdirSync(f.dir);
    renameSync(offline, f.dir);
    const done = f.migrate(disabled);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(JSON.parse(readFileSync(legacy.queue, 'utf8')).version, 2);
    assert.equal(JSON.parse(readFileSync(legacy.file, 'utf8')).tasks[0].revoked, true);
    assert.equal(readFileSync(join(ordinary, taskStateFiles.executor), 'utf8'), bytes);
  });
}

test('rejected retries add newly mounted queues to an existing migration inventory', t => {
  const f = layoutFixture(t), legacy = publishedQueue(f);
  const overlap = {RIFTJACK_WORKSPACE:f.data, TASK_CONTINUATION_FILE:''};
  assert.equal(f.migrate(overlap).status, 78);
  const ordinary = join(f.data, 'bots', 'd'.repeat(64));
  mkdirSync(ordinary);
  const file = join(ordinary, taskStateFiles.executor), bytes = '{"version":1,"jobs":[]}\n';
  writeFileSync(file, bytes);
  const refused = f.migrate(overlap);
  assert.equal(refused.status, 78, refused.stderr);
  const offline = join(f.root, 'offline-queue');
  renameSync(file, offline);
  const retry = f.migrate();
  assert.equal(retry.status, 78, retry.stderr);
  assert.match(retry.stderr, /Restore/);
  renameSync(offline, file);
  const done = f.migrate();
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(readFileSync(legacy.queue, 'utf8')).version, 2);
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

test('the offline migration remains incomplete until an unavailable executor queue is restored', t => {
  const f = layoutFixture(t), {queue} = publishedQueue(f);
  const target = join(f.root, 'temporarily-absent-jobs');
  renameSync(queue, target + '.offline');
  symlinkSync(target, queue);
  const incomplete = f.migrate();
  assert.equal(incomplete.status, 78, incomplete.stderr);
  assert.match(incomplete.stderr, /migration incomplete/i);
  rmSync(queue);
  const missing = f.migrate();
  assert.equal(missing.status, 78, missing.stderr);
  assert.match(missing.stderr, /migration incomplete/i);
  assert.equal(f.launch({}, ['--prepare-start']).status, 78);
  renameSync(target + '.offline', queue);
  const completed = f.migrate();
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
});

test('a different mounted queue cannot complete a previously admitted legacy stage', t => {
  const f = layoutFixture(t), {queue} = publishedQueue(f);
  const bytes = readFileSync(queue);
  writeFileSync(queue, '{"version":1,"jobs":[]}');
  const incomplete = f.migrate();
  assert.equal(incomplete.status, 78, incomplete.stderr);
  assert.match(incomplete.stderr, /migration incomplete/i);
  writeFileSync(queue, bytes);
  const complete = f.migrate();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
});

for (const version of [1, 2, 4]) {
  test('migration preserves an unsupported v' + version + ' inventory and the published journals', t => {
    const f = layoutFixture(t), {file, queue} = publishedQueue(f);
    const grant = readFileSync(file), jobs = readFileSync(queue);
    const pending = join(f.data, 'task-queue-migration-pending.json');
    const path = basename(f.dir) + '/' + taskStateFiles.executor;
    const bytes = JSON.stringify({kind:'riftjack-task-queue-migration', version, paths:[basename(f.dir), path],
      evidence:version === 1 ? undefined : {}, probes:version === 4 ? {} : undefined});
    writeFileSync(pending, bytes);
    const refused = f.migrate();
    assert.equal(refused.status, 78, refused.stderr);
    assert.match(refused.stderr, /Invalid migration inventory/);
    assert.equal(readFileSync(pending, 'utf8'), bytes);
    assert.deepEqual(readFileSync(file), grant);
    assert.deepEqual(readFileSync(queue), jobs);
  });
}

test('migration records one full fingerprint per active grant and task job', t => {
  const f = layoutFixture(t);
  publishedQueue(f);
  const {evidence} = beginTaskQueueMigration(f.data);
  assert.equal(evidence.get(basename(f.dir) + '/' + taskStateFiles.continuation)?.size, 1);
  assert.equal(evidence.get(basename(f.dir) + '/' + taskStateFiles.executor)?.size, 1);
});

test('migration preserves a damaged current inventory and reports its history for withdrawal', t => {
  const f = layoutFixture(t), pending = join(f.data, 'task-queue-migration-pending.json');
  publishedQueue(f);
  beginTaskQueueMigration(f.data);
  const saved = JSON.parse(readFileSync(pending, 'utf8'));
  const task = basename(f.dir) + '/' + taskStateFiles.continuation;
  assert.equal(saved.version, 3);
  for (const invalid of [{probes:undefined}, {probes:{[task]:{backing:'incomplete', legacy:true}}},
    {evidence:undefined}, {evidence:{[task]:[]}}, {paths:[basename(f.dir), task]}]) {
    const bytes = JSON.stringify({...saved, ...invalid});
    writeFileSync(pending, bytes);
    let history = false;
    assert.throws(() => beginTaskQueueMigration(f.data, () => { history = true; }), /Invalid migration inventory/);
    assert.ok(history);
    assert.equal(readFileSync(pending, 'utf8'), bytes);
  }
});

test('a cold retry requires the observed executor jobs even after their continuation journal is gone', t => {
  const f = layoutFixture(t);
  beginTaskQueueMigration(f.data);
  const {file, queue} = publishedQueue(f);
  rmSync(file);
  const job = JSON.parse(readFileSync(queue, 'utf8')).jobs[0], second = structuredClone(job);
  second.id = 'd5912c4a-536b-4121-bc58-41d46ef53b45';
  second.ops[0].jobId = second.id;
  const original = JSON.stringify({version:1, jobs:[job, second]});
  writeFileSync(queue, original);
  const pending = join(f.data, 'task-queue-migration-pending.json');
  const absentStore = join(f.data, 'bots', 'd'.repeat(64));
  symlinkSync(join(f.root, 'offline-sibling'), absentStore);
  const interrupted = f.migrate();
  assert.equal(interrupted.status, 78, interrupted.stderr);
  assert.ok(existsSync(pending));
  assert.equal(readFileSync(queue, 'utf8'), original);
  rmSync(absentStore);
  mkdirSync(absentStore);

  const ordinary = {...job};
  delete ordinary.task;
  for (const replacement of [
    {version:1, jobs:[ordinary]},
    {version:2, jobs:[job]},
    {version:2, jobs:[second, {...job, id:'other-job'}]},
    {version:2, jobs:[second, {...job, task:{...job.task, id:'e'.repeat(64)}}]},
    {version:2, jobs:[second, {...job, task:{...job.task, revision:'f'.repeat(40)}}]},
    {version:1, jobs:[second, {...job, task:{...job.task, revision:'f'.repeat(40)}}]},
  ]) {
    const bytes = JSON.stringify(replacement, null, 2);
    writeFileSync(queue, bytes);
    const refused = f.migrate();
    assert.equal(refused.status, 78, refused.stderr);
    assert.match(refused.stderr, /Restore.*executor queue/);
    assert.ok(existsSync(pending));
    assert.equal(readFileSync(queue, 'utf8'), bytes);
  }
  writeFileSync(queue, original);
  const done = f.migrate();
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
  assert.equal(existsSync(pending), false);
});

test('a cold retry requires an observed continuation grant even before its first executor job', t => {
  const f = layoutFixture(t), {file, queue} = publishedQueue(f);
  rmSync(queue);
  const grant = JSON.parse(readFileSync(file, 'utf8')).tasks[0];
  grant.cursor = 0;
  grant.source = '$legacy';
  const original = JSON.stringify({version:1, tasks:[grant]});
  writeFileSync(file, original);
  const pending = join(f.data, 'task-queue-migration-pending.json');
  const absentStore = join(f.data, 'bots', 'd'.repeat(64));
  symlinkSync(join(f.root, 'offline-sibling'), absentStore);
  const interrupted = f.migrate();
  assert.equal(interrupted.status, 78, interrupted.stderr);
  assert.ok(existsSync(pending));
  assert.equal(readFileSync(file, 'utf8'), original);
  rmSync(absentStore);
  mkdirSync(absentStore);

  const authorization = createHash('sha256').update(JSON.stringify([grant.authorization])).digest('hex');
  const sealed = {...grant, authorization};
  const otherProfile = {stages:[]};
  const otherAuthorization = createHash('sha256').update(JSON.stringify([otherProfile])).digest('hex');
  for (const tasks of [[], [{...sealed, id:'c'.repeat(64)}], [{...sealed, branch:'feature/other'}],
    [{...sealed, authorization:otherAuthorization}]]) {
    const authorizations = Object.fromEntries(tasks.map(task => [task.authorization,
      task.authorization === authorization ? grant.authorization : otherProfile]));
    writeFileSync(file, JSON.stringify({version:2, tasks, authorizations}));
    const refused = f.migrate();
    assert.equal(refused.status, 78, refused.stderr);
    assert.ok(existsSync(pending));
    assert.equal(existsSync(queue), false);
  }
  writeFileSync(file, JSON.stringify({version:1, tasks:[{...grant, branch:'feature/other'}]}));
  const stale = f.migrate();
  assert.equal(stale.status, 78, stale.stderr);
  writeFileSync(file, original);
  const done = f.migrate();
  assert.equal(done.status, 0, done.stderr);
  const result = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(result.version, 2);
  assert.equal(result.tasks[0].id, grant.id);
  assert.equal(existsSync(pending), false);
});

for (const name of [taskStateFiles.continuation, taskStateFiles.executor]) {
  for (const fault of ['hard link', 'evidence read', 'sealed evidence read', 'short prefix evidence read', 'after signature', 'initial history scan']) {
    test('cold migration preserves the original ' + name + ' across a failed ' + fault, t => {
      const f = layoutFixture(t), {file, queue} = publishedQueue(f);
      const isExecutor = name === taskStateFiles.executor, path = isExecutor ? queue : file;
      rmSync(isExecutor ? file : queue);
      const legacy = JSON.parse(readFileSync(path, 'utf8'));
      if (!isExecutor) {
        legacy.tasks[0].cursor = 0;
        legacy.tasks[0].source = '$legacy';
        writeFileSync(path, JSON.stringify(legacy));
      }
      if (fault === 'sealed evidence read') {
        const first = f.migrate();
        assert.equal(first.status, 0, first.stderr);
        assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 2);
      }
      const original = join(f.root, 'original-journal'), extra = join(f.root, 'extra-link');
      const pending = join(f.data, 'task-queue-migration-pending.json');
      const fixture = join(f.root, 'interrupt-journal-read.mjs');
      if (fault === 'hard link') fs.linkSync(path, extra);
      writeFileSync(fixture, `
        import fs from 'node:fs';
        import {syncBuiltinESMExports} from 'node:module';
        const expected = fs.statSync(${JSON.stringify(path)}), fault = ${JSON.stringify(fault)};
        const same = fd => typeof fd === 'number' && fs.fstatSync(fd).ino === expected.ino && fs.fstatSync(fd).dev === expected.dev;
        const read = fs.readFileSync, block = fs.readSync;
        fs.readFileSync = function(fd, ...args) {
          if (same(fd)) {
            if (fault === 'after signature') process.exit(42);
            if (fault.endsWith('evidence read')) throw Object.assign(new Error('Fixture full journal read failed.'), {code:'EIO'});
          }
          return read(fd, ...args);
        };
        fs.readSync = function(fd, ...args) {
          if (fault === 'short prefix evidence read' && same(fd) && args[3] === 0) args[2] = 6;
          const n = block(fd, ...args);
          if (fault === 'initial history scan' && n && same(fd)) process.exit(42);
          return n;
        };
        syncBuiltinESMExports();
      `);
      const interrupted = f.migrate({NODE_OPTIONS:'--import=' + fixture});
      assert.equal(interrupted.status, fault === 'after signature' || fault === 'initial history scan' ? 42 : 78, interrupted.stderr);
      renameSync(path, original);
      if (fault === 'hard link') rmSync(extra);
      const other = structuredClone(legacy);
      if (isExecutor) other.jobs[0].task.id = 'e'.repeat(64);
      else other.tasks[0].id = 'e'.repeat(64);
      const empty = isExecutor ? {version:1, jobs:[]} : {version:2, authorizations:{}, tasks:[]};
      for (const substitute of [empty, other]) {
        const bytes = JSON.stringify(substitute);
        writeFileSync(path, bytes);
        const refused = f.migrate();
        assert.equal(refused.status, 78, refused.stderr);
        assert.ok(existsSync(pending));
        assert.equal(readFileSync(path, 'utf8'), bytes);
      }
      rmSync(path);
      renameSync(original, path);
      const done = f.migrate();
      assert.equal(done.status, 0, done.stderr);
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 2);
      assert.equal(existsSync(pending), false);
    });
  }
}

test('a completed ordinary scan permits restoring a copy and resuming migration', t => {
  const f = layoutFixture(t), path = join(f.dir, taskStateFiles.executor), bytes = '{ "version": 1, "jobs": [] }\n';
  writeFileSync(path, bytes);
  const pending = join(f.data, 'task-queue-migration-pending.json');
  beginTaskQueueMigration(f.data);
  const absentStore = join(f.data, 'bots', 'd'.repeat(64));
  symlinkSync(join(f.root, 'offline-sibling'), absentStore);
  const rejected = f.migrate();
  assert.equal(rejected.status, 78, rejected.stderr);
  renameSync(path, join(f.root, 'ordinary-original'));
  writeFileSync(path, bytes);
  rmSync(absentStore);
  mkdirSync(absentStore);
  const complete = f.migrate();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(readFileSync(path, 'utf8'), bytes);
  assert.equal(existsSync(pending), false);
});

// Exercise recovery against disposable archive copies. The offline converter
// cannot start a transport or run an executor operation.
function interruptedRecord(t: TestContext, name: string, older: object, observed: object) {
  const prior = layoutFixture(t), current = layoutFixture(t);
  const path = basename(current.dir) + '/' + name, file = join(current.dir, name);
  writeFileSync(join(prior.dir, name), JSON.stringify(older));
  const previous = beginTaskQueueMigration(prior.data).evidence.get(path)!;
  writeFileSync(file, JSON.stringify(observed));
  const stop = join(current.root, 'stop-before-enrollment.mjs');
  writeFileSync(stop, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const original = fs.lstatSync, manifest = ${JSON.stringify(join(current.data, 'task-queue-migration-pending.json'))};
    fs.lstatSync = function(file, ...args) {
      if (file === ${JSON.stringify(join(current.data, 'task-grant-generation'))} && fs.existsSync(manifest) &&
          JSON.parse(fs.readFileSync(manifest, 'utf8')).evidence?.[${JSON.stringify(path)}]?.length) process.exit(42);
      return original(file, ...args);
    };
    syncBuiltinESMExports();
  `);
  const first = current.migrate({NODE_OPTIONS:'--import=' + stop});
  assert.equal(first.status, 42, first.stderr);
  assert.equal(existsSync(join(current.data, 'task-grant-generation')), false);
  const inventory = beginTaskQueueMigration(current.data);
  assert.ok([...inventory.evidence.get(path)!].some(record => !previous.has(record)),
    'the inventory should retain the state that changed between archive snapshots');
  writeFileSync(file, JSON.stringify(older));
  assert.throws(() => beginTaskQueueMigration(current.data), /Restore the previously observed/);
  assert.equal(existsSync(join(current.data, 'task-grant-generation')), false);
  writeFileSync(file, JSON.stringify(observed));
  const restored = current.migrate();
  assert.equal(restored.status, 0, restored.stderr);
  return current;
}

test('interrupted migration retains a closure recorded by the published writer', async t => {
  // Captured immediately before and after ContinuationTasks.revoke in 4a62ab6.
  const {opened, closed} = JSON.parse(readFileSync(new URL('./fixtures/v1-task-close.json', import.meta.url), 'utf8'));
  const active = layoutFixture(t);
  writeFileSync(join(active.dir, taskStateFiles.continuation), JSON.stringify(opened));
  const migrated = active.migrate();
  assert.equal(migrated.status, 0, migrated.stderr);
  const control = active.open();
  await control.restoreMemberships({receipts:() => ['$legacy'], verify:async (_task, event) => {
    assert.equal(event, '$legacy');
    return '$originalMembership';
  }});
  assert.deepEqual(control.waiting().map(task => task.id), [opened.tasks[0].id]);
  const current = interruptedRecord(t, taskStateFiles.continuation, opened, closed);
  const restored = current.open();
  let verifications = 0;
  await restored.restoreMemberships({receipts:() => ['$legacy'], verify:async () => { verifications++; return '$originalMembership'; }});
  assert.equal(verifications, 0);
  assert.deepEqual(restored.waiting(), []);
  assert.equal(restored.permitsJob(closed.tasks[0].id, current.scope), false);
});

for (const state of ['cancelled', 'sent', 'receipt'] as const) {
  test('interrupted migration retains ' + state + ' state of the same executor job', t => {
    const source = layoutFixture(t), {queue} = publishedQueue(source);
    const earlier = JSON.parse(readFileSync(queue, 'utf8')), later = structuredClone(earlier), job = later.jobs[0];
    if (state === 'cancelled') Object.assign(job, {cancelRequested:true, taskCancelled:true});
    if (state === 'sent') Object.assign(job.ops[0], {request:'$recorded-send', sentAt:25});
    if (state === 'receipt') {
      job.ops[0].answered = true;
      job.observation = {state:'succeeded', code:0};
    }
    // Older writers kept a single notice; sealing converts it to the same
    // notice list that a current reader exposes.
    for (const archive of [earlier, later]) archive.jobs[0].notice = {id:'fixture', text:'Owner notice'};
    const current = interruptedRecord(t, taskStateFiles.executor, earlier, later);
    const sealed = JSON.parse(readFileSync(join(current.dir, taskStateFiles.executor), 'utf8'));
    assert.equal(sealed.version, 2);
    const {notice, ...record} = job;
    assert.deepEqual(sealed.jobs, [{...record, notices:[notice]}]);
  });
}

test('cold handoff checkpoints the withdrawal it applies before clearing pending inventory', t => {
  const f = layoutFixture(t), path = basename(f.dir) + '/' + taskStateFiles.continuation;
  const {opened} = JSON.parse(readFileSync(new URL('./fixtures/v1-task-close.json', import.meta.url), 'utf8'));
  const file = join(f.dir, taskStateFiles.continuation), pending = join(f.data, 'task-queue-migration-pending.json');
  writeFileSync(file, JSON.stringify(opened));
  const before = beginTaskQueueMigration(f.data).evidence.get(path)!;
  const stop = join(f.root, 'interrupt-before-completion.mjs');
  writeFileSync(stop, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const original = fs.unlinkSync;
    fs.unlinkSync = function(file) {
      if (file === ${JSON.stringify(pending)}) process.exit(42);
      return original(file);
    };
    syncBuiltinESMExports();
  `);
  const stopped = f.migrate({TASK_CONTINUATION_FILE:'', NODE_OPTIONS:'--import=' + stop});
  assert.equal(stopped.status, 42, stopped.stderr);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].revoked, true);
  const recorded: string[] = JSON.parse(readFileSync(pending, 'utf8')).evidence[path];
  assert.ok(recorded.some(record => !before.has(record)), 'the sealed withdrawal must survive an interrupted handoff');
  const done = f.migrate();
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(f.open().waiting(), []);
});

for (const point of ['before journal replacement', 'after revocation marker removal'] as const) {
  test('cold conversion retains a pending withdrawal across an interruption ' + point, t => {
    const f = taskLayoutFixture(t), file = join(f.dir, taskStateFiles.continuation);
    const marker = join(f.data, 'pending-task-revocation-' + basename(f.dir));
    const pending = join(f.data, 'task-queue-migration-pending.json');
    const active = readFileSync(file, 'utf8');
    mkdirSync(marker);
    // The active grant was already inventoried. Only conversion knows about
    // the withdrawal requested by the marker outside the bot volume.
    beginTaskQueueMigration(f.data);
    const stop = join(f.root, 'interrupt-withdrawal.mjs');
    writeFileSync(stop, `
      import fs from 'node:fs';
      import {syncBuiltinESMExports} from 'node:module';
      const rename = fs.renameSync, remove = fs.rmdirSync;
      fs.renameSync = function(from, to) {
        if (${point === 'before journal replacement'} && to === ${JSON.stringify(file)}) process.exit(42);
        return rename(from, to);
      };
      fs.rmdirSync = function(path, ...args) {
        const result = remove(path, ...args);
        if (path === ${JSON.stringify(marker)}) process.exit(42);
        return result;
      };
      syncBuiltinESMExports();
    `);
    const stopped = f.migrate({NODE_OPTIONS:'--import=' + stop});
    assert.equal(stopped.status, 42, stopped.stderr);
    assert.ok(existsSync(pending));
    if (point === 'before journal replacement') {
      assert.equal(readFileSync(file, 'utf8'), active);
    } else {
      assert.equal(existsSync(marker), false);
      const closed = readFileSync(file, 'utf8');
      assert.equal(JSON.parse(closed).tasks[0].revoked, true);
      writeFileSync(file, active);
      const stale = f.migrate();
      assert.equal(stale.status, 78, stale.stderr);
      assert.ok(existsSync(pending));
      writeFileSync(file, closed);
    }
    const done = f.migrate();
    assert.equal(done.status, 0, done.stderr);
    assert.equal(existsSync(pending), false);
    assert.equal(existsSync(marker), false);
    assert.equal(f.open().permitsJob(f.id, f.scope), false);
    assert.deepEqual(f.open().waiting(), []);
  });
}

test('a pending inventory captures a sealed withdrawal before a sibling failure', t => {
  const f = taskLayoutFixture(t), file = join(f.dir, taskStateFiles.continuation);
  const active = readFileSync(file);
  beginTaskQueueMigration(f.data);
  assert.ok(f.open().revoke(f.scope));
  const closed = readFileSync(file);
  const sibling = join(f.data, 'bots', 'd'.repeat(64));
  symlinkSync(join(f.root, 'offline-sibling'), sibling);
  const stopped = f.migrate();
  assert.equal(stopped.status, 78, stopped.stderr);
  rmSync(sibling);
  mkdirSync(sibling);
  writeFileSync(file, active);
  assert.throws(() => beginTaskQueueMigration(f.data), /Restore the previously observed/);
  writeFileSync(file, closed);
  const done = f.migrate();
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].revoked, true);
});

// Stop after discovery and retry in a fresh process. Even a sealed backup with
// the same task and job IDs must account for the last observed progress.
function retrySealedJournal(f: ReturnType<typeof layoutFixture>, file: string, older: string) {
  const pending = join(f.data, 'task-queue-migration-pending.json');
  const observed = readFileSync(file, 'utf8');
  beginTaskQueueMigration(f.data);
  writeFileSync(file, older);
  const refused = f.migrate();
  assert.equal(refused.status, 78, refused.stderr);
  assert.ok(existsSync(pending));
  assert.equal(readFileSync(file, 'utf8'), older);
  writeFileSync(file, observed);
  const restored = f.migrate();
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(existsSync(pending), false);
}

test('repeat migration retains a sealed closure before the first executor job', t => {
  const f = layoutFixture(t), file = join(f.dir, taskStateFiles.continuation);
  const first = f.migrate();
  assert.equal(first.status, 0, first.stderr);
  const id = f.open().start(f.scope, '$first', 'check', 'a'.repeat(40), 'feature/build', '$first');
  assert.equal(f.open().permitsJob(id, f.scope), true);
  const active = readFileSync(file, 'utf8');
  assert.ok(f.open().revoke(f.scope));
  retrySealedJournal(f, file, active);
  assert.deepEqual(f.open().waiting(), []);
  assert.equal(f.open().permitsJob(id, f.scope), false);
});

for (const state of ['send', 'terminal receipt'] as const) {
  test('pending repeat migration retains a ' + state + ' in a newly discovered sealed mixed queue', t => {
    const f = layoutFixture(t), {file, queue} = publishedQueue(f);
    rmSync(file);
    const legacy = JSON.parse(readFileSync(queue, 'utf8')), ordinary = structuredClone(legacy.jobs[0]);
    delete ordinary.task;
    ordinary.id = ordinary.ops[0].jobId = 'd5912c4a-536b-4121-bc58-41d46ef53b45';
    legacy.jobs.unshift(ordinary);
    writeFileSync(queue, JSON.stringify(legacy));
    const first = f.migrate();
    assert.equal(first.status, 0, first.stderr);
    const sealed = JSON.parse(readFileSync(queue, 'utf8')), job = sealed.jobs[1];
    assert.equal(sealed.version, 2);
    const beforeSend = JSON.stringify(sealed);
    Object.assign(job.ops[0], {request:'$recorded-send', sentAt:25});
    const older = state === 'send' ? beforeSend : JSON.stringify(sealed);
    if (state === 'terminal receipt') {
      job.ops[0].answered = true;
      job.observation = {state:'succeeded', code:0};
    }
    const offline = join(f.root, 'offline-queue');
    writeFileSync(queue, JSON.stringify(sealed));
    renameSync(queue, offline);
    beginTaskQueueMigration(f.data);
    renameSync(offline, queue);
    retrySealedJournal(f, queue, older);
    assert.deepEqual(JSON.parse(readFileSync(queue, 'utf8')).jobs, sealed.jobs);
  });
}

test('migration refuses to seal a legacy queue exposed through a workspace', t => {
  const f = layoutFixture(t), {queue} = publishedQueue(f);
  const exposed = join(f.root, 'project', 'exposed-queue');
  renameSync(queue, exposed);
  symlinkSync(exposed, queue);
  const refused = f.migrate();
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /migration incomplete/i);
  assert.equal(JSON.parse(readFileSync(exposed, 'utf8')).version, 1);
  rmSync(queue);
  renameSync(exposed, queue);
  const complete = f.migrate();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
});

test('a refused exposed migration remembers its queue when the volume disappears', t => {
  const f = layoutFixture(t), {queue} = publishedQueue(f);
  const refused = f.migrate({RIFTJACK_WORKSPACE:f.data});
  assert.equal(refused.status, 78, refused.stderr);
  const offline = join(f.root, 'offline-volume');
  renameSync(f.dir, offline);
  const start = f.launch({}, ['--prepare-start']);
  assert.equal(start.status, 78, start.stderr);
  const missing = f.migrate();
  assert.equal(missing.status, 78, missing.stderr);
  assert.match(missing.stderr, /Restore bot store [a-f0-9]{64}/);
  renameSync(offline, f.dir);
  const complete = f.migrate();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
});

test('a project file sharing the migration inventory name stays ordinary', t => {
  const f = layoutFixture(t), path = join(f.data, 'task-queue-migration-pending.json');
  writeFileSync(path, 'project fixture');
  const start = f.launch({RIFTJACK_WORKSPACE:f.data, TASK_CONTINUATION_FILE:''}, ['--prepare-start']);
  assert.equal(start.status, 0, start.stderr);
  assert.equal(readFileSync(path, 'utf8'), 'project fixture');
});

for (const [kind, bytes] of [
  ['text', 'ordinary project state'], ['empty', ''], ['UUID', 'a0000000-0000-4000-8000-000000000001'],
]) {
  test('ordinary project grant metadata with ' + kind + ' contents survives starts and refusals', t => {
    const f = layoutFixture(t), generation = join(f.data, 'task-grant-generation');
    const files = new Map([
      [generation, bytes], [generation + '.a0000000-0000-4000-8000-000000000001.tmp', 'temporary project notes'],
      [join(f.data, 'task-policy-grants.json'), '{"version":1,"grants":{}}'],
      [join(f.data, 'task-queue-migration-pending.json'), '{"version":1,"paths":[]}'],
    ]);
    if (kind === 'text') files.delete(join(f.data, 'task-queue-migration-pending.json'));
    for (const [path, content] of files) writeFileSync(path, content);
    const ordinary = {TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data};
    function preserved() {
      for (const [path, content] of files) assert.equal(readFileSync(path, 'utf8'), content);
    }
    for (const args of [['--check-config'], ['--prepare-start'], []]) {
      const boot = f.launch(ordinary, args);
      assert.equal(boot.status, args.length ? 0 : 76, boot.stderr);
      preserved();
    }
    requireIsolatedTaskWorkspace(f.data, f.data);
    for (const failure of [{MATRIX_OWNER_ID:'invalid'}, {TASK_CONTINUATION_FILE:join(f.root, 'tasks.json')}]) {
      const rejected = f.launch({...ordinary, ...failure}, ['--prepare-start']);
      assert.equal(rejected.status, 78, rejected.stderr);
      preserved();
    }
    writeFileSync(join(f.data, 'accounts.json'), '{');
    const rejected = f.launch(ordinary, ['--prepare-start']);
    assert.equal(rejected.status, 78, rejected.stderr);
    preserved();
  });
}

test('a concurrent project file at first withdrawal is preserved', t => {
  const root = mkdtempSync(join(tmpdir(), 'task-withdrawal-')), path = join(root, 'task-grant-generation');
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const inspect = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof inspect>) => {
    const found = inspect(...args);
    if (args[0] === path && !found) writeFileSync(path, 'project data', {flag:'wx'});
    return found;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => withdrawTaskGrants(root), /occupied/); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(path, 'utf8'), 'project data');
});

for (const damaged of ['policy snapshot', 'generation']) {
  test('a damaged ' + damaged + ' alone cannot establish ownership on refusal', t => {
    const f = layoutFixture(t), enrolled = layoutFixture(t);
    const started = enrolled.launch({}, ['--prepare-start']);
    assert.equal(started.status, 0, started.stderr);
    const name = damaged === 'generation' ? 'task-grant-generation' : 'task-policy-grants.json';
    const partial = readFileSync(join(enrolled.data, name), 'utf8').slice(0, -4);
    const project = join(f.data, 'task-grant-generation');
    const bytes = damaged === 'generation' ? partial : 'project data';
    writeFileSync(project, bytes);
    writeFileSync(join(f.data, name), partial);
    const rejected = f.launch({MATRIX_OWNER_ID:'invalid'}, ['--prepare-start']);
    assert.equal(rejected.status, 78, rejected.stderr);
    assert.equal(readFileSync(project, 'utf8'), bytes);
  });
}

test('rejected cold migration preserves an occupied project generation path and withdraws legacy work', t => {
  const f = layoutFixture(t), legacy = publishedQueue(f);
  const path = join(f.data, 'task-grant-generation'), bytes = 'project data';
  writeFileSync(path, bytes);
  const refused = f.migrate({RIFTJACK_WORKSPACE:f.data});
  assert.equal(refused.status, 78, refused.stderr);
  assert.equal(readFileSync(path, 'utf8'), bytes);
  renameSync(path, join(f.root, 'project-file'));
  const repaired = f.migrate();
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(JSON.parse(readFileSync(legacy.file, 'utf8')).tasks[0].revoked, true);
});

for (const lost of ['missing', 'empty', 'damaged']) {
  test('independent grant history withdraws hidden work with a ' + lost + ' generation', t => {
    const f = taskLayoutFixture(t), offline = join(f.root, 'offline-store');
    const file = join(f.data, 'task-grant-generation');
    renameSync(f.dir, offline);
    if (lost === 'missing') rmSync(file);
    else writeFileSync(file, lost === 'empty' ? '' : 'damaged');
    const rejected = f.launch({MATRIX_OWNER_ID:'invalid'}, ['--prepare-start']);
    assert.equal(rejected.status, 78, rejected.stderr);
    assert.ok(taskGrantEnrollment(f.data).generation);
    renameSync(offline, f.dir);
    const restored = f.launch({}, ['--prepare-start']);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(f.open().permitsJob(f.id, f.scope), false);
  });
}

test('enabling tasks after a current ordinary startup needs no legacy handoff', t => {
  const f = layoutFixture(t);
  const ordinary = f.launch({TASK_CONTINUATION_FILE:''}, ['--prepare-start']);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  writeFileSync(join(f.data, 'startup-version.json'), '{}');
  const enabled = f.launch({}, ['--prepare-start']);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.ok(taskGrantEnrollment(f.data).generation);
});

test('the offline migration refuses a queue whose bot is absent from the trusted registry', t => {
  const f = layoutFixture(t), {queue} = publishedQueue(f, '@unknown:example.com');
  const refused = f.migrate();
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /migration incomplete/i);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 1);
});

test('a live v1 writer and its supervising parent must both exit before migration', {timeout:30000}, async t => {
  const census = spawnSync('ps', ['-p', String(process.pid), '-o', 'pid='], {encoding:'utf8'});
  if (census.error || census.status !== 0) { t.skip('Host process inspection is unavailable.'); return; }
  const f = layoutFixture(t), {queue} = publishedQueue(f);
  const src = join(f.root, 'legacy', 'src');
  mkdirSync(src, {recursive:true});
  writeFileSync(join(f.root, 'legacy', 'package.json'), '{"type":"module"}');
  // Model the published writer's in-memory v1 queue and exclusive SQLite
  // transaction. Its checkpoint talks only to the fixture filesystem.
  writeFileSync(join(src, 'main.ts'), `
    import { lockInstance } from ${JSON.stringify(new URL('../src/instance-lock.ts', import.meta.url).href)};
    import { readFileSync, writeFileSync } from 'node:fs';
    const release = lockInstance(${JSON.stringify(f.data)});
    const file = ${JSON.stringify(queue)}, saved = JSON.parse(readFileSync(file, 'utf8'));
    process.on('message', step => {
      if (step === 'exit-writer') { release(); process.exit(0); }
      saved.jobs[0].ops[0].ciphertext = 'offline fixture';
      writeFileSync(file, JSON.stringify({version:1, jobs:saved.jobs}));
      process.send('checkpoint');
    });
    process.send('ready');
  `);
  writeFileSync(join(src, 'supervisor.ts'), `
    import { fork } from 'node:child_process';
    const writer = fork(new URL('./main.ts', import.meta.url), {stdio:['ignore','ignore','inherit','ipc']});
    writer.on('message', message => process.send(message));
    writer.on('exit', () => process.send('writer-exited'));
    process.on('disconnect', () => { if (writer.exitCode === null) writer.kill(); process.exit(0); });
    process.on('message', command => command === 'exit-supervisor' ? process.exit(0) : writer.send(command));
  `);
  const supervisor = fork(join(src, 'supervisor.ts'), {cwd:f.root, execArgv:['--import', import.meta.resolve('tsx')],
    stdio:['ignore','ignore','inherit','ipc']});
  t.after(() => { if (supervisor.connected) supervisor.disconnect(); });
  assert.equal((await once(supervisor, 'message'))[0], 'ready');
  const rejected = f.launch({RIFTJACK_WORKSPACE:f.data, TASK_CONTINUATION_FILE:''}, ['--prepare-start']);
  assert.equal(rejected.status, 78, rejected.stderr);
  assert.match(rejected.stderr, /migrate-task-queues/);
  assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  assert.equal(f.migrate({PATH:process.env.PATH}).status, 78);
  const checkpoint = once(supervisor, 'message');
  supervisor.send('checkpoint');
  assert.equal((await checkpoint)[0], 'checkpoint');
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 1);
  const stopped = once(supervisor, 'message');
  supervisor.send('exit-writer');
  assert.equal((await stopped)[0], 'writer-exited');
  // No connector owns SQLite during this former supervisor's restart gap.
  const refused = f.migrate({PATH:process.env.PATH});
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /Stop the legacy supervisor/);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 1);
  const closed = once(supervisor, 'exit');
  supervisor.send('exit-supervisor');
  assert.deepEqual(await closed, [0, null]);
  const complete = f.migrate({PATH:process.env.PATH});
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
});

test('an ordinary workspace-backed startup preserves an existing entry at the disabled observation path', t => {
  const f = layoutFixture(t), marker = join(f.data, 'task-grants-observed-disabled');
  const absent = join(f.root, 'absent-project-file');
  symlinkSync(absent, marker);
  for (let start = 0; start < 2; start++) {
    const boot = f.launch({TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data}, ['--prepare-start']);
    assert.equal(boot.status, 0, boot.stderr);
    assert.ok(lstatSync(marker).isSymbolicLink());
    assert.equal(existsSync(absent), false);
    assert.equal(existsSync(join(f.data, 'task-grant-generation')), false);
  }
});

for (const selection of ['default', 'saved'] as const) {
  test('a previously task-enabled connector refuses its data directory as the ' + selection + ' workspace', t => {
    const f = taskLayoutFixture(t);
    const disabled: NodeJS.ProcessEnv = {TASK_CONTINUATION_FILE:''};
    if (selection === 'saved') f.saveWorkspace(f.data);
    else disabled.RIFTJACK_WORKSPACE = f.data;
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = f.launch(disabled);
      assert.equal(refused.status, 78, refused.stderr);
    }
    f.saveWorkspace();
    for (let restart = 0; restart < 2; restart++) {
      const restored = f.launch();
      assert.equal(restored.status, 76, restored.stderr);
      assert.equal(f.open().permitsJob(f.id, f.scope), false);
    }
    const fresh = f.open().start(f.scope, '$fresh', 'check', 'b'.repeat(40), 'feature/build', '$fresh');
    assert.equal(f.open().permitsJob(fresh, f.scope), true);
    assert.equal(f.open().permitsJob(f.id, f.scope), false);
  });
}

test('checking an overlapping workspace reports the configuration error without withdrawing a grant', t => {
  const f = taskLayoutFixture(t);
  const probe = f.launch({TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data}, ['--check-config']);
  assert.equal(probe.status, 78, probe.stderr);
  const restored = f.launch();
  assert.equal(restored.status, 76, restored.stderr);
  assert.equal(f.open().permitsJob(f.id, f.scope), true);
});


for (const [evidence, enabled] of [['task', true], ['task', false], ['executor', false]] as const) {
  test('upgrading a v1 ' + evidence + ' journal refuses overlap with tasks ' + (enabled ? 'enabled' : 'disabled'), t => {
    const f = layoutFixture(t), revision = 'a'.repeat(40), event = '$first';
    const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
    const id = hash([f.bot, event]), job = 'd5912c4a-536b-4121-bc58-41d46ef53b44';
    // The published v1 writer stored the complete authorization in each record.
    const task = {id, scope:f.scope, profile:'check', authorization:f.profile, branch:'feature/build',
      revision, source:evidence === 'task' ? event : job, cursor:evidence === 'task' ? 0 : 1, revoked:false};
    const taskFile = join(f.dir, taskStateFiles.continuation);
    const saveTasks = () => writeFileSync(taskFile, JSON.stringify({version:1, tasks:[task]}));
    if (evidence === 'task') saveTasks();
    else {
      const queued = {id:job, bot:f.bot, backend:'codex', origin:{...f.scope, event:id}, task:{id, revision},
        route:{alias:'build', room:f.room, recipient:f.host}, requestId:hash([id, 0]),
        run:{cwd:'.', timeoutSeconds:60, argv:['/bin/echo', revision]},
        ops:[{action:'run', jobId:job, token:'fixture-token', txn:'fixture-transaction'}]};
      writeFileSync(join(f.dir, taskStateFiles.executor), JSON.stringify({version:1, jobs:[queued]}));
    }
    const settings: NodeJS.ProcessEnv = enabled ? {} : {TASK_CONTINUATION_FILE:''};
    if (enabled) settings.RIFTJACK_WORKSPACE = f.data;
    else f.saveWorkspace(f.data);
    const overlap = f.migrate(settings);
    assert.equal(overlap.status, 78, overlap.stderr);
    f.saveWorkspace();
    if (evidence === 'executor') saveTasks();
    const handoff = f.migrate();
    assert.equal(handoff.status, 0, handoff.stderr);
    assert.equal(JSON.parse(readFileSync(taskFile, 'utf8')).tasks[0].revoked, true);
    const restored = f.launch();
    assert.equal(restored.status, 76, restored.stderr);
    const fresh = f.open().start(f.scope, '$new', 'check', revision, 'feature/build', '$new');
    assert.equal(f.open().permitsJob(fresh, f.scope), true);
  });
}

test('an executor-only instance can retain a workspace-owned placeholder with a tasks list', t => {
  const f = layoutFixture(t);
  writeFileSync(join(f.dir, taskStateFiles.continuation), JSON.stringify({tasks:[], note:'local project file'}));
  const result = f.launch({TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data});
  assert.equal(result.status, 76, result.stderr);
});

for (const relocation of ['bot directory', 'task journal', 'Matrix crypto store'] as const) {
  test('an enrolled instance refuses a workspace holding its relocated ' + relocation, t => {
    const f = taskLayoutFixture(t);
    const backing = join(f.root, 'storage');
    const original = relocation === 'bot directory' ? f.dir : join(f.dir,
      relocation === 'task journal' ? taskStateFiles.continuation : 'crypto');
    const moved = relocation === 'task journal' ? join(backing, 'tasks.json') : backing;
    if (relocation === 'task journal') mkdirSync(backing);
    renameSync(original, moved);
    symlinkSync(moved, original);
    const isolated = f.launch();
    assert.equal(isolated.status, 76, isolated.stderr);
    assert.equal(f.open().permitsJob(f.id, f.scope), true);
    const refused = f.launch({TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:backing});
    assert.equal(refused.status, 78, refused.stderr);
    const restored = f.launch();
    assert.equal(restored.status, 76, restored.stderr);
    assert.equal(f.open().permitsJob(f.id, f.scope), false);
  });
}

test('launcher preflight records an overlapping withdrawal before reporting configuration failure', t => {
  const f = taskLayoutFixture(t);
  const refused = f.launch({TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data}, ['--prepare-start']);
  assert.equal(refused.status, 78, refused.stderr);
  const restored = f.launch();
  assert.equal(restored.status, 76, restored.stderr);
  assert.equal(f.open().permitsJob(f.id, f.scope), false);
});

test('launcher preflight also records withdrawal when replacing a running isolated instance', async t => {
  const f = taskLayoutFixture(t);
  const {lockInstance} = await import('../src/instance-lock.js');
  const release = lockInstance(f.data);
  try {
    assert.equal(f.launch({}, ['--prepare-start']).status, 0);
    const refused = f.launch({TASK_CONTINUATION_FILE:'', RIFTJACK_WORKSPACE:f.data}, ['--prepare-start']);
    assert.equal(refused.status, 78, refused.stderr);
  } finally { release(); }
  assert.equal(f.launch().status, 76);
  assert.equal(f.open().permitsJob(f.id, f.scope), false);
});

for (const withdrawal of ['task support', 'executor route', 'one profile'] as const) {
  test('withdrawing ' + withdrawal + ' while the bot store is absent survives restoration', t => {
    const f = layoutFixture(t), policy = join(f.root, 'tasks.json');
    const original = JSON.parse(readFileSync(policy, 'utf8'));
    original[f.bot].other = original[f.bot].check;
    writeFileSync(policy, JSON.stringify(original));
    const enabled = f.launch({RIFTJACK_FIXTURE_EXPECT_TOKEN:'fixture'}, [], 'bot-store-startup');
    assert.equal(enabled.status, 76, enabled.stderr);
    const id = f.open().start(f.scope, '$first', 'check', 'a'.repeat(40), 'feature/build', '$first');
    const otherScope = {...f.scope, key:'other', session:'other'};
    const other = f.open().start(otherScope, '$other', 'other', 'b'.repeat(40), 'feature/other', '$other');
    const saved = join(f.root, 'unmounted-bot-store');
    renameSync(f.dir, saved);
    mkdirSync(f.dir);
    const disabled: NodeJS.ProcessEnv = {};
    if (withdrawal === 'task support') disabled.TASK_CONTINUATION_FILE = '';
    if (withdrawal === 'executor route') disabled.EXECUTOR_CLIENTS_FILE = '';
    if (withdrawal === 'one profile') writeFileSync(policy, JSON.stringify({[f.bot]:{other:original[f.bot].other}}));
    const prepared = f.launch(disabled, ['--prepare-start']);
    assert.equal(prepared.status, 0, prepared.stderr);
    writeFileSync(policy, JSON.stringify(original));
    const reenabled = f.launch({}, ['--prepare-start']);
    assert.equal(reenabled.status, 0, reenabled.stderr);
    rmdirSync(f.dir);
    renameSync(saved, f.dir);
    const restored = f.launch();
    assert.equal(restored.status, 76, restored.stderr);
    assert.equal(f.open().permitsJob(id, f.scope), false);
    assert.equal(f.open().permitsJob(other, otherScope), withdrawal === 'one profile');
  });
}

test('a returning profile accepts fresh owner starts and leaves another bot’s runs valid', t => {
  const f = layoutFixture(t), otherBot = '@other:example.com';
  function open(enabled: boolean) {
    const policies = new Map([[otherBot, new Map([['check', f.profile]])]]);
    if (enabled) policies.set(f.bot, new Map([['check', f.profile]]));
    recordTaskPolicyGrants(f.data, f.owner, policies, taskGrantEnrollment(f.data, true));
    return (bot: string) => new TaskWorkflows(join(f.root, bot === f.bot ? 'first.json' : 'other.json'),
      bot, f.owner, policies.get(bot)!, () => true);
  }
  const first = open(true), target = {...f.scope, event:'$event'};
  const command = '!task start check feature/build ' + 'c'.repeat(40);
  function start(workflows: TaskWorkflows, event: string) {
    const reply = workflows.command(command, target, event);
    return /^Started task ([0-9a-f]{64}) /.exec(reply)![1];
  }
  const stale = start(first(f.bot), '$first'), surviving = start(first(otherBot), '$other');
  open(false);
  const restored = open(true);
  assert.equal(restored(f.bot).permitsJob(stale, target), false);
  assert.equal(restored(otherBot).permitsJob(surviving, target), true);
  assert.deepEqual(JSON.parse(restored(f.bot).command('!task profiles', target, '$show')), {check:f.profile});
  const fresh = start(restored(f.bot), '$fresh');
  assert.equal(open(true)(f.bot).permitsJob(fresh, target), true);
});

test('a rotation between enrollment and recording the policy forbids legacy tokens', t => {
  const f = layoutFixture(t), enrollment = taskGrantEnrollment(f.data, true);
  assert.ok(enrollment.adoptLegacy);
  withdrawTaskGrants(f.data);
  const profiles = new Map<string, TaskProfile>([['check', f.profile]]);
  recordTaskPolicyGrants(f.data, f.owner, new Map([[f.bot, profiles]]), enrollment);
  assert.equal(typeof profiles.get('check')?.incarnation, 'string');
});

test('losing the grant snapshot after an offline withdrawal keeps returning work revoked', t => {
  const f = layoutFixture(t), policy = join(f.root, 'tasks.json');
  function prepare() {
    const result = f.launch({}, ['--prepare-start']);
    assert.equal(result.status, 0, result.stderr);
  }
  prepare();
  const id = f.open().start(f.scope, '$first', 'check', 'a'.repeat(40), 'feature/build', '$first');
  const original = readFileSync(policy);
  const offline = join(f.root, 'offline-store');
  renameSync(f.dir, offline);
  writeFileSync(policy, '{}');
  prepare();
  rmSync(join(f.data, 'task-policy-grants.json'));
  writeFileSync(policy, original);
  renameSync(offline, f.dir);
  for (let restart = 0; restart < 2; restart++) {
    prepare();
    const journal = JSON.parse(readFileSync(join(f.dir, taskStateFiles.continuation), 'utf8'));
    assert.equal(journal.tasks.find((task: {id:string}) => task.id === id).revoked, true);
  }
});

for (const lost of ['neither', 'policy', 'generation'] as const) {
  test('grant enrollment after the loss of ' + lost + ' record', t => {
    const f = layoutFixture(t);
    const policy = join(f.data, 'task-policy-grants.json'), generation = join(f.data, 'task-grant-generation');
    const first = f.launch({}, ['--prepare-start']);
    assert.equal(first.status, 0, first.stderr);
    const tokens = () => Object.values(JSON.parse(readFileSync(policy, 'utf8')).grants);
    assert.deepEqual(tokens(), [null]);
    if (lost === 'generation') rmSync(generation);
    if (lost === 'policy') rmSync(policy);
    if (lost === 'generation') assert.equal(taskGrantEnrollment(f.data, true).adoptLegacy, false);
    const retry = f.launch({}, ['--prepare-start']);
    assert.equal(retry.status, 0, retry.stderr);
    if (lost === 'policy') assert.equal(typeof tokens()[0], 'string');
    else assert.deepEqual(tokens(), [null]);
  });
}

test('unreadable policy grant history prevents startup and withdraws pending work', t => {
  const f = taskLayoutFixture(t), file = join(f.data, 'task-policy-grants.json');
  const saved = readFileSync(file);
  writeFileSync(file, 'invalid');
  const failed = f.launch();
  assert.equal(failed.status, 78, failed.stderr);
  writeFileSync(file, saved);
  const restored = f.launch();
  assert.equal(restored.status, 76, restored.stderr);
  assert.equal(f.open().permitsJob(f.id, f.scope), false);
});

for (const mode of ['configuration check', 'host replacement'] as const) {
  test(mode + ' detects unreadable grant history while the incumbent holds the lock', async t => {
    const f = taskLayoutFixture(t), file = join(f.data, 'task-policy-grants.json');
    const before = taskGrantEnrollment(f.data).generation, history = readFileSync(file);
    const {lockInstance} = await import('../src/instance-lock.js');
    const release = lockInstance(f.data);
    try {
      writeFileSync(file, '{');
      const guard = join(f.root, 'offline-supervisor.mjs');
      // Stop any erroneously accepted replacement before its supervisor can start.
      writeFileSync(guard, "if (process.argv[1]?.endsWith('/src/supervisor.ts')) process.exit(60);");
      const result = mode === 'configuration check' ? f.launch({}, ['--check-config'])
        : f.hostLaunch('--foreground', {NODE_OPTIONS:'--import=' + guard});
      assert.equal(result.status, 78, result.stderr);
      assert.match(result.stderr, /policy grant record/i);
      assert.equal(readFileSync(file, 'utf8'), '{');
      assert.equal(readFileSync(join(f.data, 'connector.pid'), 'utf8'), String(process.pid));
      assert.equal(taskGrantIsCurrent(f.data, before), mode === 'configuration check');
    } finally { release(); }
    writeFileSync(file, history);
    const restored = f.launch({}, ['--prepare-start']);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(f.open().permitsJob(f.id, f.scope), mode === 'configuration check');
  });
}

// Exercise the real check and replacement entry points with a synthetic mount
// table. The test only substitutes the topology reader and its platform check.
function linuxTopologyFixture(root: string, lines: string[]) {
  const preload = join(root, 'mount-table.mjs');
  writeFileSync(preload, `
    import fs from 'node:fs';
    import os from 'node:os';
    import {syncBuiltinESMExports} from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (path === '/proc/self/mountinfo') return ${JSON.stringify([...lines, ''].join('\n'))};
      return read(path, ...args);
    };
    os.platform = () => 'linux';
    syncBuiltinESMExports();
  `);
  return {NODE_OPTIONS:'--import=' + preload};
}

const syntheticRootMount = '1 0 8:1 / / rw - ext4 /dev/example rw';

test('cold task enrollment requires a verified Linux workspace including mounted policy and journal targets', t => {
  for (const backing of ['policy', 'journal', 'temporary journal', 'intermediate link', 'unknown']) {
    const f = layoutFixture(t), project = join(f.root, 'project');
    const external = join(f.root, 'records');
    mkdirSync(external);
    const policy = join(f.root, 'tasks.json');
    const state = join(f.dir, taskStateFiles.executor), record = join(external, 'journal');
    symlinkSync(record, state);
    writeFileSync(record, '{"version":1,"jobs":[]}');
    let source = backing === 'policy' ? policy : backing === 'temporary journal' ? record + '.tmp' : record;
    if (backing === 'intermediate link') {
      const chain = join(f.root, 'chain');
      renameSync(state, chain);
      symlinkSync(chain, state);
      source = chain;
    }
    const line = backing === 'unknown' ? 'incomplete mount record' : `2 1 8:1 ${source} ${project}/entry rw - ext4 disk rw`;
    const rejection = f.launch(linuxTopologyFixture(f.root, [syntheticRootMount, line]), ['--prepare-start']);
    assert.equal(rejection.status, 78, backing + '\n' + rejection.stderr);
    assert.equal(taskGrantEnrollment(f.data).generation, undefined, backing);
  }
});

test('a Linux workspace submount is checked on enrolled disabled config checks and refused replacements', async t => {
  const f = layoutFixture(t), workspace = join(f.root, 'project');
  const clean = linuxTopologyFixture(f.root, [syntheticRootMount]);
  const start = f.launch(clean, ['--prepare-start']);
  assert.equal(start.status, 0, start.stderr);
  const before = taskGrantEnrollment(f.data).generation;
  assert.ok(before);
  const {lockInstance} = await import('../src/instance-lock.js');
  const release = lockInstance(f.data);
  try {
    const alias = `2 1 8:1 ${f.data}/bots ${workspace}/cache rw - ext4 disk rw`;
    const settings = {...linuxTopologyFixture(f.root, [syntheticRootMount, alias]), TASK_CONTINUATION_FILE:''};
    const check = f.launch(settings, ['--check-config']);
    assert.equal(check.status, 78, check.stderr);
    assert.ok(taskGrantIsCurrent(f.data, before));
    const refused = f.launch(settings, ['--prepare-start']);
    assert.equal(refused.status, 78, refused.stderr);
    assert.equal(taskGrantIsCurrent(f.data, before), false);
    assert.equal(readFileSync(join(f.data, 'connector.pid'), 'utf8'), String(process.pid));
  } finally { release(); }
});

test('never-enrolled ordinary configuration does not require Linux mount evidence', t => {
  const f = layoutFixture(t);
  const settings = {...linuxTopologyFixture(f.root, ['incomplete']), TASK_CONTINUATION_FILE:''};
  const checked = f.launch(settings, ['--check-config']);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(taskGrantEnrollment(f.data).generation, undefined);
});

test('enrolled Linux preflight retains grants across unrelated namespace handles and identifies a relevant one', async t => {
  const f = layoutFixture(t), project = join(f.root, 'project');
  const start = f.launch(linuxTopologyFixture(f.root, [syntheticRootMount]), ['--prepare-start']);
  assert.equal(start.status, 0, start.stderr);
  const generation = taskGrantEnrollment(f.data).generation;
  assert.ok(generation);
  const {lockInstance} = await import('../src/instance-lock.js');
  const release = lockInstance(f.data);
  try {
    const handle = (point: string) => `2 1 0:44 net:[12345] ${point} rw - nsfs nsfs rw`;
    const unrelated = f.launch(linuxTopologyFixture(f.root, [syntheticRootMount, handle('/run/example/ns')]), ['--prepare-start']);
    assert.equal(unrelated.status, 0, unrelated.stderr);
    assert.ok(taskGrantIsCurrent(f.data, generation));
    const point = join(project, 'handle');
    const check = f.launch(linuxTopologyFixture(f.root, [syntheticRootMount, handle(point)]), ['--check-config']);
    assert.equal(check.status, 78, check.stderr);
    assert.ok(check.stderr.includes(point), check.stderr);
    assert.match(check.stderr, /mount 2 .*filesystem root/i);
    assert.ok(taskGrantIsCurrent(f.data, generation));
  } finally { release(); }
});

test('a rejected replacement distinguishes an unavailable workspace from a removed grant', async t => {
  const f = layoutFixture(t), other = '@other:example.com';
  const accounts = join(f.data, 'accounts.json'), policy = join(f.root, 'tasks.json');
  const [account] = JSON.parse(readFileSync(accounts, 'utf8'));
  const sibling = {...account, userId:other, name:'Other'};
  const profiles = JSON.parse(readFileSync(policy, 'utf8'))[f.bot];
  const executors = join(f.root, 'executors.json'), config = JSON.parse(readFileSync(executors, 'utf8'));
  config.bots[other] = {grants:{build:'!other:example.com'}};
  writeFileSync(executors, JSON.stringify(config));
  writeFileSync(policy, JSON.stringify({[f.bot]:profiles, [other]:profiles}));
  writeFileSync(accounts, JSON.stringify([account, sibling]));
  const first = f.launch({}, ['--prepare-start']);
  assert.equal(first.status, 0, first.stderr);
  const generation = taskGrantEnrollment(f.data).generation;
  const id = f.open().start(f.scope, '$first', 'check', 'a'.repeat(40), 'feature/build', '$first');
  const flow = new TaskWorkflows(join(f.dir, taskStateFiles.continuation), f.bot, f.owner,
    new Map([['check', f.profile]]), () => true, undefined, generation, () => taskGrantIsCurrent(f.data, generation));
  assert.ok(flow.permitsJob(id, f.scope));
  writeFileSync(accounts, JSON.stringify([account, {...sibling, workspace:join(f.root, 'missing')}]));
  const {lockInstance} = await import('../src/instance-lock.js');
  const release = lockInstance(f.data);
  try {
    for (const removed of [false, true]) {
      if (removed) writeFileSync(policy, JSON.stringify({[f.bot]:profiles}));
      const rejected = f.launch({MATRIX_HTTP_VERSION:'invalid'}, ['--prepare-start']);
      assert.equal(rejected.status, 78, rejected.stderr);
      assert.match(rejected.stderr, /MATRIX_HTTP_VERSION/);
      assert.equal(flow.permitsJob(id, f.scope), !removed);
    }
  } finally { release(); }
});

test('a refused first migration reports withdrawal before a repaired retry seals legacy work', t => {
  const f = layoutFixture(t), {file, queue} = publishedQueue(f);
  const refused = f.migrate({MATRIX_OWNER_ID:'invalid'});
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /withdraw.*grant.*fresh.*!task start/i);
  const retry = f.migrate();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tasks[0].revoked, true);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).version, 2);
});

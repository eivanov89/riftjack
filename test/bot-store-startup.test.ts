import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lockInstance } from '../src/instance-lock.js';
import { ContinuationTasks } from '../src/task-continuation.js';
import { botTaskDirectory, TaskStoreHolds, taskGrantEnrollment } from '../src/task-recovery.js';
import { botStateFiles, taskStateFiles } from '../src/workspace.js';

const database = 'crypto/' + 'a'.repeat(64) + '/matrix-sdk-crypto.sqlite3';
function fixture(t: TestContext, enrolled: boolean, profile = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'account-open-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const bot = '@builder:example.com', offline = '@offline:example.com', owner = '@alice:example.com';
  const workspace = join(root, 'project'), data = join(root, 'data'), room = '!build:example.com', recipient = '@runner:example.com';
  const directory = botTaskDirectory(data, offline), sibling = botTaskDirectory(data, bot);
  mkdirSync(workspace);
  mkdirSync(sibling, {recursive:true});
  mkdirSync(join(directory, 'crypto', 'a'.repeat(64)), {recursive:true});
  const accounts = [offline, bot].map((userId, i) => ({userId, name:'Builder', kind:'codex', accessToken:i ? 'healthy' : 'offline', roomId:room}));
  writeFileSync(join(data, 'accounts.json'), JSON.stringify(accounts));
  const file = (name:string, value:string) => writeFileSync(join(directory, name), value);
  file(taskStateFiles.executor, '{ "version": 1, "jobs": [] }\n');
  file(taskStateFiles.matrix, '{"syncToken":"original","filter":null,"kvStore":{}}');
  file(taskStateFiles.background, '{"version":1,"watches":[],"notified":[]}');
  file('run-journal.json', '{"version":1,"entries":[]}');
  file('crypto/bot-sdk.json', '{"deviceId":"DEVICE","rooms":{}}');
  file(database, 'original crypto backing');
  if (enrolled) file(taskStateFiles.continuation, '{"version":2,"authorizations":{},"tasks":[]}');
  const stages = ['owner','succeeded'].map(after => ({after, action:'supervised_run', executor:'build', argv:['/fixture/never-run','{revision}'], timeoutSeconds:60}));
  const tasks = join(root, 'tasks.json'), executors = join(root, 'executors.json');
  writeFileSync(tasks, JSON.stringify({[bot]:{check:stages}, ...profile && {[offline]:{check:stages}}}));
  writeFileSync(executors, JSON.stringify({executors:{build:recipient}, bots:{[bot]:{grants:{build:room}}, ...profile && {[offline]:{grants:{build:'!runner:example.com'}}}}}));
  function launch(settings: NodeJS.ProcessEnv = {}, mode?: string, status = 0) {
    const outcome = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
      new URL('./fixtures/bot-store-startup.ts', import.meta.url).href, fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...mode ? [mode] : []],
      {cwd:root, timeout:10000, encoding:'utf8', env:{PATH:process.env.PATH, HOME:root, DATA_DIR:data,
        MATRIX_HOMESERVER:'https://matrix.invalid', MATRIX_OWNER_ID:owner, RIFTJACK_WORKSPACE:workspace,
        TASK_CONTINUATION_FILE:enrolled ? tasks : '', EXECUTOR_CLIENTS_FILE:executors, FIXTURE_STORE:directory, ...settings}});
    assert.ifError(outcome.error);
    assert.equal(outcome.status, status, outcome.stdout + outcome.stderr);
    return outcome.stdout.split('\n').filter(line => line.startsWith('{"online"')).map(line => JSON.parse(line));
  }
  launch({}, '--prepare-start');
  const generation = taskGrantEnrollment(data).generation;
  const grant = () => enrolled && readFileSync(join(data, 'task-policy-grants.json'));
  const grants = grant();
  const scope = {membership:'$member', bot, sender:owner, room, key:'build', session:'native'};
  const open = () => new ContinuationTasks(join(sibling, taskStateFiles.continuation), bot, owner,
    () => ({stages:stages.map(stage => ({...stage, room, recipient}))}), undefined, generation);
  const id = enrolled && open().start(scope, '$first', 'check', 'a'.repeat(40), 'feature/build', '$first');
  if (profile) {
    const active = new ContinuationTasks(join(directory, taskStateFiles.continuation), offline, owner,
      () => ({stages:stages.map(stage => ({...stage, room:'!runner:example.com', recipient}))}), undefined, generation);
    active.start({...scope, bot:offline}, '$active', 'check', 'b'.repeat(40), 'feature/check', '$active');
  }
  const check = () => {
    assert.equal(taskGrantEnrollment(data).generation, generation);
    assert.deepEqual(grant(), grants);
    if (id) assert.ok(open().permitsJob(id, scope));
  };
  return {root, data, directory, launch, check};
}

for (const [enrolled, fault, missing] of [
  [false, taskStateFiles.matrix, taskStateFiles.matrix],
  [true, taskStateFiles.matrix, taskStateFiles.executor],
  [false, 'run-journal.json', 'run-journal.json'],
  [true, 'crypto', 'crypto'],
  [false, 'unmounted', taskStateFiles.executor],
] as const) {
  test((enrolled ? 'an enrolled' : 'an ordinary') + ' account retains its store through a failed ' + fault + ' open and timed retry', t => {
    const f = fixture(t, enrolled);
    if (enrolled) {
      const prior = new TaskStoreHolds(f.data, true);
      prior.observe(f.directory, taskStateFiles.executor);
      prior.hold(f.directory);
    }
    const before = readdirSync(f.directory).sort(), queue = join(f.directory, taskStateFiles.executor), bytes = readFileSync(queue);
    const reports = f.launch({FIXTURE_FAULT:fault, FIXTURE_RETRY:missing});
    assert.deepEqual(reports.slice(0, 3).map(r => [r.online, r.held]), Array(3).fill([['healthy'], true]));
    assert.deepEqual(reports.map(r => r.recoveries), [1, 1, 1, 2]);
    assert.deepEqual(reports[1].files, []);
    assert.deepEqual(reports[2].files, before.filter(n => n !== missing).sort());
    assert.deepEqual(reports[3].online, ['healthy', 'offline']);
    assert.equal(reports[3].held, false);
    assert.deepEqual(readFileSync(queue), bytes);
    f.check();
  });
}

for (const [enrolled, fault, missing] of [
  [false, taskStateFiles.matrix, taskStateFiles.matrix], [true, 'crypto', database],
] as const) {
  test('an interrupted ' + fault + ' open survives partial restoration, read-only checks and a replacement process', t => {
    const f = fixture(t, enrolled);
    f.launch({FIXTURE_FAULT:fault, FIXTURE_CRASH:'1'}, undefined, 42);
    const path = join(f.directory, missing), saved = join(f.root, 'saved');
    renameSync(path, saved);
    const markers = () => readdirSync(f.data).filter(n => n.startsWith('unavailable-bot-store-')).sort();
    const before = markers();
    assert.ok(before.length);
    f.launch({}, '--check-config');
    assert.deepEqual(markers(), before);
    const [partial] = f.launch();
    assert.deepEqual(partial.online, ['healthy']);
    assert.equal(partial.held, true);
    renameSync(saved, path);
    const release = lockInstance(f.data);
    try { f.launch({}, '--prepare-start'); } finally { release(); }
    f.launch({}, '--prepare-start');
    assert.ok(markers().length);
    const [restored] = f.launch();
    assert.deepEqual(restored.online, ['offline', 'healthy']);
    assert.equal(restored.held, false);
    f.check();
  });
}

test('first provision retries a temporary homeserver outage and finishes opening the new account', t => {
  const f = fixture(t, true);
  renameSync(f.directory, join(f.root, 'unused'));
  const registry = join(f.data, 'accounts.json'), accounts = JSON.parse(readFileSync(registry, 'utf8'));
  delete accounts[0].roomId;
  writeFileSync(registry, JSON.stringify(accounts));
  const [disconnected, connected] = f.launch({FIXTURE_FAULT:'network', FIXTURE_RETRY:'network'});
  assert.deepEqual(disconnected.online, ['healthy']);
  assert.equal(disconnected.held, true);
  assert.deepEqual(connected.online, ['healthy', 'offline']);
  assert.equal(connected.held, false);
  f.check();
});

test('a homeserver outage during a restore keeps the earlier requirements until a complete local open', t => {
  const f = fixture(t, false);
  const prior = new TaskStoreHolds(f.data, true);
  prior.observe(f.directory, taskStateFiles.executor);
  prior.hold(f.directory);
  const [disconnected, connected] = f.launch({FIXTURE_FAULT:'network', FIXTURE_RETRY:'network'});
  assert.deepEqual(disconnected.online, ['healthy']);
  assert.equal(disconnected.held, true);
  assert.deepEqual(connected.online, ['healthy', 'offline']);
  assert.equal(connected.held, false);
  f.check();
});

for (const [name, code, profile] of [
  [taskStateFiles.continuation, 'EIO', true],
  [taskStateFiles.executor, 'ENOENT', true],
  [taskStateFiles.continuation, 'ENOENT', false],
  [taskStateFiles.executor, 'EIO', false],
  [taskStateFiles.background, 'EIO', false],
  [taskStateFiles.background, 'ENOENT', false],
  [taskStateFiles.matrix, 'ENOENT', false],
  ['crypto/bot-sdk.json', 'EIO', false],
  [botStateFiles.runs, 'ENOENT', false],
  [botStateFiles.confirmations, 'EIO', false],
  [botStateFiles.deliveries, 'ENOENT', false],
  [botStateFiles.subscriptions, 'EIO', false],
] as const) {
  test('a live ' + name + ' lookup reporting ' + code + ' after reconciliation keeps the mounted store offline until retry', t => {
    const f = fixture(t, true, profile);
    const file = join(f.directory, name);
    if (name === taskStateFiles.background) writeFileSync(file, '{"version":1,"watches":[],"notified":["original"]}');
    if (name === botStateFiles.confirmations) writeFileSync(file, '{"version":1,"jobs":[]}');
    if (name === botStateFiles.deliveries) writeFileSync(file, '{"version":1,"records":[]}');
    if (name === botStateFiles.subscriptions) writeFileSync(file, '{"version":1,"subscriptions":[]}');
    const before = readFileSync(file);
    const [failed, restored] = f.launch({FIXTURE_LOOKUP:name, FIXTURE_FAULT:code});
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(failed.online, ['healthy']);
    assert.equal(failed.held, true);
    assert.equal(failed.recoveries, 1);
    assert.deepEqual(restored.online, ['healthy', 'offline']);
    assert.equal(restored.held, false);
    f.check();
  });
}

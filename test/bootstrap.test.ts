import { claudeHelp } from './fixtures/claude-help.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const exec = promisify(execFile);

function bootstrapFixture(t: TestContext, engine = 'codex') {
  const root = mkdtempSync(join(tmpdir(), 'riftjack-bootstrap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mock = join(root, 'matrix.mjs');
  // No server or provider account is contacted; unexpected network calls fail.
  writeFileSync(mock, `
    import {appendFileSync} from 'node:fs';
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://matrix.test/_synapse/admin/v1/register') throw new Error('Unexpected request');
      if (!options.body) return new Response(JSON.stringify({ nonce: 'test-nonce' }));
      const body = JSON.parse(options.body);
      if (process.env.FAIL_CODEX && body.username.startsWith('bot_codex_')) throw new Error('fixture registration failure');
      if (body.admin !== false) throw new Error('Unexpected administrator account');
      appendFileSync('registrations', body.username + '\\n');
      return new Response(JSON.stringify({
        user_id: '@' + body.username + ':test', access_token: 'test-token', device_id: 'test-device',
      }));
    };
  `);
  const claude = join(root, 'claude');
  writeFileSync(claude, `#!/usr/bin/env node
    if (process.argv.includes('--help')) {
      console.log(${JSON.stringify(claudeHelp)});
    } else if (process.argv[2] === 'auth') {
      console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }));
    } else { process.exitCode = 1; }
  `, { mode: 0o700 });
  const run = (flag = `--bootstrap-${engine}`, env: NodeJS.ProcessEnv = {}) => exec(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--import', pathToFileURL(mock).href,
    fileURLToPath(new URL('../src/main.ts', import.meta.url)),
    flag,
  ], {
    cwd: root, timeout: 10_000,
    env: {
      PATH: process.env.PATH, HOME: root,
      MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test',
      SYNAPSE_REGISTRATION_SHARED_SECRET: 'test-secret', RIFTJACK_WORKSPACE: root,
      CODEX_PATH: join(root, 'missing-codex'), WORKER_PORT: '8788',
      CLAUDE_PATH: engine === 'claude' ? claude : join(root, 'missing-claude'), ...env,
    },
  });
  const data = join(root, 'data'), workspace = join(root, 'project'), policy = join(root, 'tasks.json');
  mkdirSync(workspace);
  writeFileSync(policy, '{}');
  return {root, data, run, taskEnv:{RIFTJACK_WORKSPACE:workspace, TASK_CONTINUATION_FILE:policy}};
}

for (const engine of ['codex', 'claude', 'grok']) test(`${engine} bootstrap creates its manager and resumes without duplicate accounts`, async t => {
  const {root, run} = bootstrapFixture(t, engine);
  await run();
  const accounts = readFileSync(join(root, 'data/accounts.json'), 'utf8');
  assert.deepEqual(JSON.parse(accounts).map((a: { kind: string }) => a.kind), ['manager', engine]);
  await run();
  assert.equal(readFileSync(join(root, 'data/accounts.json'), 'utf8'), accounts);
  if (engine === 'codex') await assert.rejects(run('--bootstrap'), { code: 78 });
});

for (const interrupted of [false, true]) {
  test('a fresh ' + (interrupted ? 'resumed' : 'completed') + ' bootstrap supports a first task-enabled start', async t => {
    const {data, run, taskEnv} = bootstrapFixture(t);
    const bootstrapEnv = interrupted ? taskEnv : {RIFTJACK_WORKSPACE:taskEnv.RIFTJACK_WORKSPACE};
    await run('--check-config', bootstrapEnv);
    if (interrupted) {
      await assert.rejects(run('--bootstrap-codex', {...taskEnv, FAIL_CODEX:'1'}), {code:1});
      assert.equal(JSON.parse(readFileSync(join(data, 'accounts.json'), 'utf8')).length, 1);
    }
    await run('--bootstrap-codex', bootstrapEnv);
    await run('--check-config', taskEnv);
    assert.equal(existsSync(join(data, 'task-grant-generation')), false);
    await run('--prepare-start', taskEnv);
    assert.ok(existsSync(join(data, 'task-grant-generation')));
  });
}

for (const existing of ['archive lock', 'registry', 'legacy store', 'held lock'] as const) {
  test('bootstrap preserves the upgrade requirement for a prior ' + existing, async t => {
    const {data, run, taskEnv} = bootstrapFixture(t);
    const {lockInstance} = await import('../src/instance-lock.js');
    mkdirSync(data);
    let release: (() => void) | undefined;
    if (existing === 'archive lock') lockInstance(data)();
    else if (existing === 'held lock') release = lockInstance(data);
    else if (existing === 'registry') writeFileSync(join(data, 'accounts.json'), '[]');
    else {
      const bot = join(data, 'bots', 'a'.repeat(64));
      mkdirSync(bot, {recursive:true});
      writeFileSync(join(bot, 'continuation-tasks.json'), '{"version":1,"tasks":[]}');
    }
    try {
      await assert.rejects(run('--bootstrap-codex', {...taskEnv, FAIL_CODEX:'1'}), {code:release ? 78 : 1});
      assert.equal(existsSync(join(data, 'task-grants-observed-disabled')), false);
    } finally { release?.(); }
    await run('--bootstrap-codex', taskEnv);
    assert.equal(existsSync(join(data, 'task-grants-observed-disabled')), false);
    await assert.rejects(run('--check-config', taskEnv), {code:78, stderr:/migrate-task-queues/});
    await assert.rejects(run('--prepare-start', taskEnv), {code:78, stderr:/migrate-task-queues/});
  });
}

for (const overlap of ['none', 'data', 'policy'] as const) {
  test('bootstrap rechecks a concurrent registration with ' + overlap + ' overlap', async t => {
    const {root, data, run, taskEnv} = bootstrapFixture(t);
    const file = join(data, 'accounts.json'), register = join(root, 'registrations'), winner = join(root, 'winning-registry.json');
    mkdirSync(data);
    writeFileSync(file, '[]');
    const policyDir = join(root, 'policy');
    mkdirSync(policyDir);
    taskEnv.TASK_CONTINUATION_FILE = join(policyDir, 'tasks.json');
    writeFileSync(taskEnv.TASK_CONTINUATION_FILE, '{}');
    const interleave = join(root, 'interleave.mjs');
    // Let another provisioner finish immediately before the candidate's lock
    // attempt. It uses the same normal bootstrap entry point and mocked Synapse.
    writeFileSync(interleave, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import {spawnSync} from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      const open = fs.openSync;
      fs.openSync = function(path, flags, ...rest) {
        if (path === ${JSON.stringify(join(data, 'connector.lock.sqlite'))} && flags === 'wx') {
          fs.openSync = open;
          syncBuiltinESMExports();
          const sibling = spawnSync(process.execPath, [...process.execArgv, process.argv[1], '--bootstrap-grok'],
            {encoding:'utf8', env:{...process.env, NODE_OPTIONS:''}, timeout:5000});
          assert.ifError(sibling.error);
          assert.equal(sibling.status, 0, sibling.stderr);
          fs.copyFileSync(${JSON.stringify(file)}, ${JSON.stringify(winner)});
          if (${overlap !== 'none'}) {
            const file = ${JSON.stringify(file)};
            const accounts = JSON.parse(fs.readFileSync(file, 'utf8'));
            accounts[0].workspace = ${JSON.stringify(overlap === 'data' ? data : policyDir)};
            fs.writeFileSync(file, JSON.stringify(accounts));
          }
        }
        return open(path, flags, ...rest);
      };
      syncBuiltinESMExports();
    `);
    const attempt = run('--bootstrap-codex', {...taskEnv, DATA_DIR:data, NODE_OPTIONS:'--import=' + pathToFileURL(interleave).href});
    if (overlap !== 'none') {
      await assert.rejects(attempt, {code:78, stderr:overlap === 'policy' ? /TASK_CONTINUATION_FILE/ : /workspace/i});
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(saved.map((a: {kind:string}) => a.kind), ['manager', 'grok']);
      assert.equal(readFileSync(register, 'utf8').trim().split('\n').length, 2);
      delete saved[0].workspace;
      writeFileSync(file, JSON.stringify(saved));
    } else await attempt;
    const committed = JSON.parse(readFileSync(winner, 'utf8'));
    assert.deepEqual(committed.map((a: {kind:string}) => a.kind), ['manager', 'grok']);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).slice(0, 2), committed, 'preserve the winning accounts');
    await run('--bootstrap-codex', taskEnv);
    await run('--bootstrap-grok', taskEnv);
    const accounts = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(accounts.map((a: {kind:string}) => a.kind), ['manager', 'grok', 'codex']);
    assert.deepEqual(accounts.map((a: {userId:string}) => a.userId),
      readFileSync(register, 'utf8').trim().split('\n').map(user => '@' + user + ':test'));
  });
}

test('invalid fresh bootstrap configuration leaves the instance untouched', async t => {
  const {data, run, taskEnv} = bootstrapFixture(t);
  await assert.rejects(run('--bootstrap-codex', {...taskEnv, MATRIX_HTTP_VERSION:'invalid'}), {code:78});
  assert.equal(existsSync(data), false);
});

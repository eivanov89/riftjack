import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const bot = '@builder:example.com', sibling = '@other:example.com';
const sessions = {version:1, sessions:{build:{codex:'original'}, review:{claude:'sibling'}},
  seen:[JSON.stringify([bot, '$start'])], uncheckpointedControls:{[sibling]:['$close']}};

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shared-start-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const data = join(root, 'data'), workspace = join(root, 'project');
  mkdirSync(data);
  mkdirSync(workspace);
  const file = (name:string) => join(data, name);
  writeFileSync(file('accounts.json'), JSON.stringify([bot,sibling].map(userId =>
    ({userId, name:'Builder', kind:'codex', accessToken:userId, roomId:'!home:example.com'}))));
  writeFileSync(join(root, 'policy.json'), '{}');
  const mock = join(root, 'lookup.mjs');
  writeFileSync(mock, `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const {FAIL_PATH:path, FAIL_CODE:code, DATA_DIR:data} = process.env;
    const {lstatSync:lstat, existsSync:exists, readdirSync:list, readFileSync:read} = fs;
    let observed = false, live = false, failed = false;
    fs.readdirSync = (dir, ...args) => {
      const entries = list(dir, ...args);
      if (dir === data && entries.some(name => data + '/' + name === path)) {
        if (!observed && code === 'disappeared') fs.renameSync(path, path + '.offline');
        observed = true;
      }
      return entries;
    };
    // Only the registry is loaded during configuration. Other faults occur
    // after storage validation and before any account may start.
    fs.readFileSync = (name, ...args) => {
      const result = read(name, ...args);
      if (name === data + '/allowed-users.json') live = true;
      return result;
    };
    function fail(name) {
      if (code === 'disappeared' || failed || !observed || name !== path || !(live || name.endsWith('/accounts.json') || name.endsWith('/allowed-users.json'))) return false;
      failed = true;
      return true;
    }
    fs.existsSync = name => !fail(name) && exists(name);
    fs.lstatSync = (name, opts) => {
      if (!fail(name)) return lstat(name, opts);
      if (code === 'ENOENT' && opts?.throwIfNoEntry === false) return;
      throw Object.assign(new Error('Shared storage unavailable'), {code, path});
    };
    syncBuiltinESMExports();
  `);
  const launch = (name?:string, code?:string, check = false) => {
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
      new URL('./fixtures/bot-store-startup.ts', import.meta.url).href, '--import', mock,
      fileURLToPath(new URL('../src/main.ts', import.meta.url)), ...check ? ['--check-config'] : []],
      {cwd:root, timeout:10000, encoding:'utf8', env:{PATH:process.env.PATH, HOME:root, DATA_DIR:data,
        MATRIX_HOMESERVER:'https://matrix.invalid', MATRIX_OWNER_ID:'@alice:example.com', RIFTJACK_WORKSPACE:workspace,
        TASK_CONTINUATION_FILE:name === 'allowed-users.json' ? '' : join(root, 'policy.json'), RIFTJACK_FIXTURE_EXPECT_TOKEN:bot, FAIL_PATH:name && file(name), FAIL_CODE:code}});
    assert.ifError(result.error);
    return result;
  };
  return {file, launch};
}

for (const [name, code] of [
  ['sessions.json', 'EIO'], ['sessions.json', 'ENOENT'], ['allowed-users.json', 'ENOENT'],
  ['conversation-links.json', 'EIO'], ['shared-room-history.json', 'ENOENT'], ['accounts.json', 'ENOENT'],
] as const) {
  test('startup rejects ' + code + ' for previously observed ' + name + ' without replacing shared sessions', t => {
    const {file, launch} = fixture(t);
    writeFileSync(file('sessions.json'), JSON.stringify(sessions));
    writeFileSync(file('allowed-users.json'), '["@member:example.com"]');
    writeFileSync(file('conversation-links.json'), '{"version":1,"agents":[],"rooms":[]}');
    writeFileSync(file('shared-room-history.json'), '{}');
    const before = readFileSync(file(name)), check = name === 'accounts.json';
    const failed = launch(name, code, check);
    assert.deepEqual(JSON.parse(readFileSync(file('sessions.json'), 'utf8')), sessions);
    assert.deepEqual(readFileSync(file(name)), before);
    assert.equal(failed.status, check ? 78 : 1, failed.stdout + failed.stderr);
    const retry = launch();
    assert.equal(retry.status, 76, retry.stderr);
    const {messageSince, ...restored} = JSON.parse(readFileSync(file('sessions.json'), 'utf8'));
    assert.ok(messageSince[bot]);
    assert.deepEqual(restored, sessions);
  });
}

test('a fresh instance may initialize missing session state without optional shared records', t => {
  const {file, launch} = fixture(t);
  const ready = launch();
  assert.equal(ready.status, 76, ready.stderr);
  assert.ok(JSON.parse(readFileSync(file('sessions.json'), 'utf8')).messageSince[bot]);
  for (const name of ['allowed-users.json','conversation-links.json','shared-room-history.json']) assert.equal(existsSync(file(name)), false);
});

test('startup cannot reinitialize sessions lost after the first data directory listing', t => {
  const {file, launch} = fixture(t);
  writeFileSync(file('sessions.json'), JSON.stringify(sessions));
  const result = launch('sessions.json', 'disappeared');
  assert.deepEqual(JSON.parse(readFileSync(file('sessions.json.offline'), 'utf8')), sessions);
  assert.equal(existsSync(file('sessions.json')), false);
  assert.equal(result.status, 1, result.stdout + result.stderr);
});

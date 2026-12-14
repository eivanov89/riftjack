import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function startConnector(root: string, offline: string, volume?: string, missing?: string) {
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
    '--import', new URL('./fixtures/executor-store-recovery.ts', import.meta.url).href,
    fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    cwd: root, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, HOME: root, DATA_DIR: join(root, 'data'), RIFTJACK_WORKSPACE: root,
      MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', WORKER_PORT: '8788',
      TEST_OFFLINE_DIR: offline, TEST_RESTORED_VOLUME: volume, TEST_MISSING_TARGET: missing },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(join(root, 'lifecycle'), 'utf8').trim().split('\n');
}

test('a non-directory Pi store leaves healthy bots online and can be repaired before retry', t => {
  const root = mkdtempSync(join(tmpdir(), 'riftjack-store-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  const accounts = ['offline', 'healthy'].map(name => ({
    userId: `@${name}:test`, accessToken: name, kind: 'pi', name, roomId: `!${name}:test`,
  }));
  const offline = join(data, 'bots', createHash('sha256').update(accounts[0].userId).digest('hex'));
  mkdirSync(join(data, 'bots'), { recursive: true });
  writeFileSync(join(data, 'accounts.json'), JSON.stringify(accounts));
  writeFileSync(offline, 'temporarily unavailable', { mode: 0o700 });
  assert.deepEqual(startConnector(root, offline), ['backoff', 'start:healthy', 'start:offline']);
});

test('a failed workspace lookup consumes the initial store check before retry', t => {
  const root = mkdtempSync(join(tmpdir(), 'riftjack-store-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), volume = join(root, 'volume');
  const accounts = ['offline', 'waiting', 'healthy'].map(name => ({
    userId: `@${name}:test`, accessToken: name, kind: 'codex', name, roomId: `!${name}:test`,
  }));
  const [offline, waiting] = accounts.map(({ userId }) => join(data, 'bots', createHash('sha256').update(userId).digest('hex')));
  mkdirSync(waiting, { recursive: true });
  symlinkSync(offline, offline);
  mkdirSync(join(volume, 'workspace'), { recursive: true });
  const target = join(waiting, 'run-journal.json.tmp');
  writeFileSync(target, '[]');
  symlinkSync(target, join(volume, 'executor-jobs.json.retired'));
  // The fixture restores the volume and fires the last scheduled retry (waiting).
  // Its workspace is now available, but the restored ledger points into its store.
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([
    accounts[0], { ...accounts[1], workspace: join(offline, 'workspace') }, accounts[2],
  ]));
  assert.deepEqual(startConnector(root, offline, volume), ['backoff', 'backoff', 'start:healthy', 'backoff']);
  assert.equal(existsSync(join(waiting, 'background-tasks.json')), false);
});

for (const scenario of ['repaired before retry', 'conflict on retry', 'conflict before first login', 'empty shared store on retry']) {
  test('connector handles a returning Codex store with ' + scenario, t => {
    const early = scenario === 'conflict before first login', conflict = scenario !== 'repaired before retry';
    const shared = scenario === 'empty shared store on retry';
    const root = mkdtempSync(join(tmpdir(), 'riftjack-store-retry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, 'data'), volume = join(root, 'volume');
    const accounts = ['offline', 'healthy'].map(name => ({
      userId: `@${name}:test`, accessToken: name, kind: 'codex', name, roomId: `!${name}:test`,
    }));
    const [offline, healthy] = accounts.map(({ userId }) => join(data, 'bots', createHash('sha256').update(userId).digest('hex')));
    mkdirSync(healthy, { recursive: true });
    writeFileSync(join(data, 'accounts.json'), JSON.stringify(early ? [...accounts].reverse() : accounts));
    const missing = join(root, 'missing');
    symlinkSync(early ? missing : offline, offline);
    const journal = join(healthy, 'executor-jobs.json'), contents = JSON.stringify({ version: 1, jobs: [] });
    const run = join(volume, 'run-journal.json');
    const interrupted = JSON.stringify({ version: 1, entries: [
      { id: 'run', key: 'chat', event: '$input', started: 1, updated: 1, stage: 'running' },
    ] });
    if (conflict && !shared) {
      mkdirSync(volume);
      // RunJournal repairs interrupted entries via this scratch file as soon as the bot opens its store.
      writeFileSync(run, interrupted);
      symlinkSync(run + '.tmp', journal);
    }
    if (!shared) writeFileSync(journal, contents);
    const events = startConnector(root, offline, shared ? healthy : conflict ? volume : undefined, early ? missing : undefined);
    if (conflict && !shared) assert.equal(readFileSync(run, 'utf8'), interrupted);
    if (!shared) assert.equal(readFileSync(journal, 'utf8'), contents);
    assert.deepEqual(events, early ? ['start:healthy', 'backoff'] : [
      'backoff', 'start:healthy', conflict ? 'backoff' : 'start:offline',
    ]);
  });
}

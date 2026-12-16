import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SimpleFsStorageProvider } from '@vector-im/matrix-bot-sdk';
import { loadConfig } from '../src/config.js';
import { DiskBallast, configureBallast } from '../src/disk-ballast.js';
import { WorkerQueue } from '../src/worker-queue.js';
import { DatabaseSync } from 'node:sqlite';
import { MatrixMedia } from '../src/media.js';
import { State } from '../src/state.js';
import { MatrixStorage } from '../src/matrix-storage.js';
import { MessageMatrixClient } from '../src/message-matrix-client.js';

const MiB = 1024 ** 2;
const full = Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'ballast-'));
  let free = 8192 * MiB;
  const start = (size: number) => {
    const ballast = new DiskBallast(root, size, () => free);
    configureBallast(ballast);
    return ballast;
  };
  t.after(() => {
    configureBallast();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, start, space: (bytes: number) => { free = bytes; } };
}

test('ballast defaults to 256 MiB and accepts zero or an integral size', () => {
  const config = (value?: string) => loadConfig({ MATRIX_HOMESERVER: 'https://matrix.example.com',
    MATRIX_OWNER_ID: '@owner:example.com', RIFTJACK_WORKSPACE: '.', DISK_BALLAST_MIB: value });
  assert.equal(config().diskBallastMiB, 256);
  assert.equal(config('0').diskBallastMiB, 0);
  assert.equal(config('33').diskBallastMiB, 33);
  for (const invalid of ['1.5', '-1', '1e9', '4097']) assert.throws(() => config(invalid), /DISK_BALLAST_MIB/);
});

test('allocate real chunks, reuse after restart, release one on failure and replenish only above low water', async t => {
  const { root, start, space } = fixture(t);
  const initial = start(33);
  await Promise.all([initial.maintain(), initial.maintain()]);
  assert.equal(initial.remaining, 32);
  const path = join(root, 'disk-ballast', 'reserve-0.bin');
  assert.ok(fs.statSync(path).blocks * 512 >= 32 * MiB);
  await initial.maintain();
  const ballast = start(33);
  assert.equal(ballast.remaining, 33);
  let attempts = 0;
  ballast.write(() => { if (!attempts++) throw full; });
  assert.equal(attempts, 2);
  assert.equal(ballast.remaining, 1);
  assert.ok(!fs.existsSync(path));
  const messages: string[] = [];
  const deliver = async (body: string) => { messages.push(body); return true; };
  await ballast.deliver(async () => false);
  await ballast.deliver(deliver);
  assert.match(messages[0], /Released 32 MiB.*1 MiB remaining. State saved successfully/);
  space(4000 * MiB);
  await ballast.maintain();
  await ballast.maintain();
  assert.equal(ballast.remaining, 1);
  await ballast.deliver(deliver);
  space(6000 * MiB);
  await ballast.maintain();
  await ballast.deliver(deliver);
  assert.equal(messages.length, 3);
  assert.match(messages[2], /restored to 33 MiB/);
  assert.equal(start(1).remaining, 0);
  const off = start(0);
  await off.maintain();
  assert.deepEqual(fs.readdirSync(join(root, 'disk-ballast')), []);
  assert.throws(() => off.write(() => { throw full; }), e => e === full);
});

test('never follow a ballast directory link or use an incomplete chunk', async t => {
  const { root, start } = fixture(t);
  const dir = join(root, 'disk-ballast');
  const other = join(root, 'other');
  fs.mkdirSync(other);
  const path = join(other, 'reserve-0.bin');
  fs.writeFileSync(path, 'untouched');
  fs.symlinkSync(other, dir);
  const ballast = start(1);
  await ballast.maintain();
  assert.equal(fs.readFileSync(path, 'utf8'), 'untouched');
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, 'reserve-0.bin'), 'partial');
  assert.equal(start(1).remaining, 0);
  await ballast.maintain();
  assert.equal(ballast.remaining, 1);
});

for (const stage of ['openSync', 'renameSync'] as const) {
  test(`room history survives ENOSPC during ${stage} without a second admission`, async t => {
    const { root, start } = fixture(t);
    const ballast = start(1);
    await ballast.maintain();
    const file = join(root, 'sessions.json');
    const state = new State(file);
    const heads = { '!room': '$first' };
    state.saveRoomHeads('bot', heads);
    const original = fs[stage] as Function;
    let attempts = 0;
    t.mock.method(fs, stage, (...args: unknown[]) => {
      if (args[0] === file + '.tmp' && attempts++ === 0) throw full;
      return original(...args);
    });
    syncBuiltinESMExports();
    state.saveRoomHeads('bot', { ...heads });
    assert.equal(attempts, 0);
    state.saveRoomHeads('bot', { '!room': '$next' });
    assert.equal(attempts, 2);
    assert.equal(ballast.remaining, 0);
    assert.deepEqual(new State(file).roomHeads('bot'), { '!room': '$next' });
  });
}

test('only retry ENOSPC once and report failed retries accurately', async t => {
  const { start } = fixture(t);
  const ballast = start(1);
  await ballast.maintain();
  assert.throws(() => ballast.write(() => { throw new Error('denied'); }), /denied/);
  assert.equal(ballast.remaining, 1);
  let attempts = 0;
  assert.throws(() => ballast.write(() => { attempts++; throw full; }), e => e === full);
  assert.equal(attempts, 2);
  let notice = '';
  await ballast.deliver(async body => { notice = body; return true; });
  assert.match(notice, /State save failed/);
  assert.throws(() => ballast.write(() => { attempts++; throw full; }), e => e === full);
  assert.equal(attempts, 3);
});

test('a full worker database retries only the failed insert', async t => {
  const { root, start } = fixture(t);
  const ballast = start(1);
  await ballast.maintain();
  const queue = new WorkerQueue(join(root, 'queue.sqlite'));
  try {
    const original = DatabaseSync.prototype.prepare;
    let attempts = 0;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('INSERT') && !attempts++) throw Object.assign(new Error('database full'), {
        code: 'ERR_SQLITE_ERROR', errcode: 13,
      });
      return original.call(this, sql);
    });
    const task = queue.enqueue('!room:test', { event_id: '$one', sender: '@user:test', content: {} }, 'session');
    assert.equal(queue.list().length, 1);
    assert.equal(queue.list()[0].id, task.id);
    assert.equal(attempts, 2);
    assert.equal(ballast.remaining, 0);
  } finally { queue.close(); }
});

test('low-space media refusal does not spend ballast or start a download', async t => {
  const { root, start, space } = fixture(t);
  const ballast = start(1);
  await ballast.maintain();
  space(1024 * MiB);
  let requested = false;
  const media = new MatrixMedia({ mxcToHttp: async () => 'https://matrix.example.org/media',
    sendMessage: async () => '$unused' }, { workspace: root, homeserver: 'https://matrix.example.org',
    accessToken: 'test', scope: 'test', maxBytes: 100 }, async () => { requested = true; throw new Error(); });
  await assert.rejects(media.receive({ file: { url: 'mxc://matrix.example.org/image' } as any, info: { size: 3 } },
    'test', new AbortController().signal, async () => {}), /free space/);
  assert.equal(requested, false);
  assert.equal(ballast.remaining, 1);
});

test('Matrix store can round-trip the SDK format and keeps the old token after a failed write', t => {
  const { root } = fixture(t);
  const file = join(root, 'matrix.json');
  const sdk = new SimpleFsStorageProvider(file);
  sdk.setSyncToken('saved');
  sdk.storeValue('key', 'value');
  sdk.addRegisteredUser('@user:test');
  const storage = new MatrixStorage(file);
  assert.equal(storage.readValue('key'), 'value');
  fs.mkdirSync(file + '.tmp');
  assert.throws(() => storage.setSyncToken('failed'));
  assert.equal(storage.getSyncToken(), 'saved');
  assert.equal(new MatrixStorage(file).getSyncToken(), 'saved');
  fs.rmdirSync(file + '.tmp');
  storage.setSyncToken('next');
  storage.setFilter({ id: 7, filter: {} });
  storage.storeValue('key', 'changed');
  const reopened = new SimpleFsStorageProvider(file);
  assert.equal(reopened.getSyncToken(), 'next');
  assert.equal(reopened.getFilter().id, 7);
  assert.equal(reopened.readValue('key'), 'changed');
  assert.ok(reopened.isUserRegistered('@user:test'));
});

for (const failAt of ['history', 'token']) test(`space exhaustion at ${failAt} waits with the old sync token`, async t => {
  const { root, start, space } = fixture(t);
  space(0);
  start(1);
  let waits = 0, admissions = 0;
  const storage = new MatrixStorage(join(root, 'matrix.json'));
  storage.setSyncToken('previous');
  class Client extends MessageMatrixClient {
    run() { return this.startSyncInternal(); }
    protected override async doSync(token: string) {
      assert.equal(token, 'previous');
      return { next_batch: 'next', rooms: { join: {} } };
    }
    protected override async waitForRetry() {
      assert.equal(storage.getSyncToken(), 'previous');
      if (++waits === 2) space(128 * MiB);
    }
    protected override syncCommitted() { this.stop(); }
  }
  const client = new Client('https://matrix.example.com', 'test', storage);
  const failures: unknown[] = [];
  client.on('worker.inbox_failure', error => failures.push(error));
  client.history = { since: 0, heads: () => ({}), save: () => {
    admissions++;
    if (failAt === 'history' && !waits) throw full;
  } };
  if (failAt === 'token') t.mock.method(storage, 'setSyncToken', () => { throw full; }, { times: 1 });
  await client.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waits, 2);
  assert.deepEqual(failures, []);
  assert.equal(admissions, failAt === 'token' ? 1 : 2);
  assert.equal(storage.getSyncToken(), 'next');
});

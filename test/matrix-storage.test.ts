import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {RustSdkCryptoStorageProvider, SimpleFsStorageProvider} from '@vector-im/matrix-bot-sdk';
import {StoreType} from '@matrix-org/matrix-sdk-crypto-nodejs';
import {MatrixStorage, openMatrixCryptoStorage} from '../src/matrix-storage.js';

test('Matrix metadata round trips through the SDK while keeping its device database location', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'matrix-metadata-')));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const legacy = () => new RustSdkCryptoStorageProvider(dir, StoreType.Sqlite);
  const before = legacy();
  await before.setDeviceId('first');
  await before.storeRoom('!one:test', {historyVisibility:'invited'});
  const file = join(dir, 'bot-sdk.json');
  const bytes = fs.readFileSync(file);
  const opened = openMatrixCryptoStorage(file);
  assert.ok(opened instanceof RustSdkCryptoStorageProvider);
  assert.equal(opened.storagePath, dir);
  assert.equal(await opened.getMachineStoragePath('first'), await before.getMachineStoragePath('first'));
  assert.equal(await opened.getDeviceId(), 'first');
  assert.deepEqual(await opened.getRoom('!one:test'), {historyVisibility:'invited'});
  assert.deepEqual(fs.readFileSync(file), bytes);
  await opened.setDeviceId('second');
  await opened.storeRoom('!two:test', {historyVisibility:'joined'});
  const restored = legacy();
  assert.equal(await restored.getDeviceId(), 'second');
  assert.deepEqual(await restored.getRoom('!one:test'), {historyVisibility:'invited'});
  assert.deepEqual(await restored.getRoom('!two:test'), {historyVisibility:'joined'});
  fs.writeFileSync(file, '');
  assert.throws(() => openMatrixCryptoStorage(file));
  assert.equal(fs.readFileSync(file, 'utf8'), '');
});

test('each Matrix storage update replaces the complete legacy checkpoint and preserves its fields and link', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'matrix-store-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const target = join(dir, 'old.json'), file = join(dir, 'matrix.json');
  const old = new SimpleFsStorageProvider(target);
  old.setSyncToken('old');
  old.storeValue('existing.key', 'value');
  old.addRegisteredUser('@old:test');
  fs.symlinkSync('old.json', file);
  const store = new MatrixStorage(file);
  assert.equal(store.getSyncToken(), 'old');
  assert.equal(store.readValue('existing.key'), 'value');
  for (const update of [() => store.setFilter({id:1, filter:{}}), () => store.storeValue('other', 'more'), () => store.setSyncToken('new')]) {
    const before = fs.statSync(target).ino;
    update();
    assert.notEqual(fs.statSync(target).ino, before);
    assert.equal(fs.readlinkSync(file), 'old.json');
  }
  const reopened = new SimpleFsStorageProvider(target);
  assert.equal(reopened.getSyncToken(), 'new');
  assert.equal(reopened.readValue('other'), 'more');
  assert.deepEqual(reopened.getFilter(), {id:1, filter:{}});
  assert.equal(reopened.isUserRegistered('@old:test'), true);
});

test('existing empty Matrix checkpoints remain intact and prevent startup', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'matrix-store-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'matrix.json');
  fs.writeFileSync(file, '');
  assert.throws(() => new MatrixStorage(file));
  assert.equal(fs.readFileSync(file, 'utf8'), '');
});

test('a failed Matrix checkpoint flush preserves the last committed data in memory and on disk', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'matrix-store-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'matrix.json'), storage = new MatrixStorage(file);
  storage.setSyncToken('previous');
  storage.storeValue('record', 'saved');
  const bytes = fs.readFileSync(file);
  const mock = t.mock.method(fs, 'fsyncSync', () => { throw new Error('test flush failure'); });
  syncBuiltinESMExports();
  try { assert.throws(() => storage.setSyncToken('next'), /test flush failure/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(storage.getSyncToken(), 'previous');
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(new MatrixStorage(file).readValue('record'), 'saved');
  assert.deepEqual(fs.readdirSync(dir), ['matrix.json']);
});

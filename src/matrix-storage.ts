import { botStoreFile, type BotStoreFile } from './bot-store-file.js';
import {createHash, randomUUID} from 'node:crypto';
import {closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {StoreType} from '@matrix-org/matrix-sdk-crypto-nodejs';
import {RustSdkCryptoStorageProvider, type ICryptoRoomInformation} from '@vector-im/matrix-bot-sdk';
import type {IFilterInfo, IStorageProvider} from '@vector-im/matrix-bot-sdk';
import {syncDirectory} from '../scripts/executor-storage.mjs';

interface Checkpoint {
  [field: string]: unknown;
  syncToken: string | null;
  filter: IFilterInfo | null;
  kvStore: Record<string, string>;
}

// Keep the SDK file format, including fields owned by older SDK clients.
export class MatrixStorage implements IStorageProvider {
  private readonly file: string;
  private data: Checkpoint;

  constructor(source: BotStoreFile) {
    const {path, exists} = botStoreFile(source);
    this.file = exists ? realpathSync(path) : path;
    if (exists) {
      const data = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!data || (data.syncToken !== null && typeof data.syncToken !== 'string')
        || (data.filter !== null && (typeof data.filter !== 'object' || Array.isArray(data.filter)))
        || !data.kvStore || typeof data.kvStore !== 'object' || Array.isArray(data.kvStore)) {
        throw new Error('Invalid Matrix storage checkpoint.');
      }
      this.data = data;
    } else {
      this.data = {syncToken:null, filter:null, kvStore:{}, appserviceUsers:{}, appserviceTransactions:{}};
      this.save(this.data);
    }
  }

  getSyncToken() { return this.data.syncToken; }
  setSyncToken(syncToken: string | null) { this.save({...this.data, syncToken}); }
  // The SDK documents and handles null before initial sync, despite its return type.
  getFilter(): IFilterInfo { return this.data.filter!; }
  setFilter(filter: IFilterInfo) { this.save({...this.data, filter}); }
  readValue(key: string) { return Object.hasOwn(this.data.kvStore, key) ? this.data.kvStore[key] : undefined; }
  storeValue(key: string, value: string) { this.save({...this.data, kvStore:{...this.data.kvStore, [key]:value}}); }

  private save(next: Checkpoint) {
    replaceJson(this.file, next);
    this.data = next;
    syncDirectory(dirname(this.file));
  }
}

function replaceJson(file: string, next: unknown) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(next)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

type Metadata = {deviceId?:string | null; rooms?:Record<string, ICryptoRoomInformation>};

// MatrixClient requires a RustSdkCryptoStorageProvider. Its constructor opens
// an optional JSON file and can overwrite it with {} on a failed existence
// check. Give that adapter an empty private directory, and use the checked
// store for metadata. The SDK still manages the original SQLite database.
export function openMatrixCryptoStorage(source: BotStoreFile) {
  const {path, exists} = botStoreFile(source);
  const directory = resolve(dirname(path));
  if (!exists) mkdirSync(directory, {recursive:true, mode:0o700});
  const file = exists ? realpathSync(path) : path;
  const data = exists ? JSON.parse(readFileSync(file, 'utf8')) : {deviceId:null, rooms:{}};
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      (data.deviceId != null && typeof data.deviceId !== 'string') ||
      (data.rooms !== undefined && (!data.rooms || typeof data.rooms !== 'object' || Array.isArray(data.rooms))))
    throw new Error('Invalid Matrix metadata. Restore the bot store before restarting.');
  if (!exists) {
    replaceJson(file, data);
    syncDirectory(directory);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'riftjack-sdk-'));
  try { return new MatrixCryptoStorage(scratch, directory, file, data); }
  finally { rmSync(scratch, {recursive:true, force:true}); }
}

class MatrixCryptoStorage extends RustSdkCryptoStorageProvider {
  constructor(scratch: string, override readonly storagePath: string, private file: string, private data: Metadata) {
    super(scratch, StoreType.Sqlite);
  }
  private key(room: string) { return createHash('sha512').update(room).digest('hex'); }
  private commit(data: Metadata) {
    replaceJson(this.file, data);
    this.data = data;
    syncDirectory(dirname(this.file));
    return Promise.resolve();
  }
  override async getDeviceId() { return this.data.deviceId!; }
  override setDeviceId(deviceId: string) { return this.commit({...this.data, deviceId}); }
  override async getRoom(room: string) { return this.data.rooms?.[this.key(room)]!; }
  override storeRoom(room: string, config: ICryptoRoomInformation) {
    return this.commit({...this.data, rooms:{...this.data.rooms, [this.key(room)]:config}});
  }
}

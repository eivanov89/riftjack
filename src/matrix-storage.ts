import { existsSync, readFileSync } from 'node:fs';
import type { IFilterInfo, IStorageProvider } from '@vector-im/matrix-bot-sdk';
import { saveState } from './disk-ballast.js';

type Data = {
  syncToken: string | null;
  filter: IFilterInfo | null;
  kvStore: Record<string, string>;
};

// Keep the SDK's SimpleFsStorageProvider format, including unrelated fields.
// Its in-place writes can truncate the last good token before ENOSPC.
export class MatrixStorage implements IStorageProvider {
  private data: Data;
  constructor(private file: string) {
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))
      : { syncToken: null, filter: null, kvStore: {}, appserviceUsers: {}, appserviceTransactions: {} };
    if (!this.data?.kvStore || typeof this.data.kvStore !== 'object' || Array.isArray(this.data.kvStore) ||
        (this.data.syncToken !== null && typeof this.data.syncToken !== 'string')) throw new Error('Invalid Matrix storage.');
  }
  private save(next: Data) {
    saveState(this.file, JSON.stringify(next));
    this.data = next;
  }
  getSyncToken() { return this.data.syncToken; }
  setSyncToken(syncToken: string | null) { this.save({ ...this.data, syncToken }); }
  // The SDK interface omits the documented null value before the first filter.
  getFilter() { return this.data.filter as IFilterInfo; }
  setFilter(filter: IFilterInfo) { this.save({ ...this.data, filter }); }
  readValue(key: string) { return Object.hasOwn(this.data.kvStore, key) ? this.data.kvStore[key] : undefined; }
  storeValue(key: string, value: string) {
    this.save({ ...this.data, kvStore: { ...this.data.kvStore, [key]: value } });
  }
}

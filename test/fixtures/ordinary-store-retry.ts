import assert from 'node:assert/strict';
import { renameSync, unlinkSync } from 'node:fs';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';

// The connector attempts the unavailable account first. Release its normal
// retry timer as soon as the healthy sibling reaches the transport boundary.
const timeout = globalThis.setTimeout;
let restored = false, empty = false;
globalThis.setTimeout = Object.assign((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
  ms === 30_000 ? timeout(async () => {
    await fn(...args);
    if (empty) {
      renameSync(process.env.FIXTURE_MOUNT_FROM!, process.env.FIXTURE_JOURNAL!);
      restored = true;
      empty = false;
    }
  }, 50) : timeout(fn, ms, ...args), timeout);
MatrixClient.prototype.doRequest = async function (method, endpoint) {
  assert.equal(method, 'GET');
  assert.match(endpoint, /\/account\/whoami$/);
  if (this.accessToken === 'sibling') {
    unlinkSync(process.env.FIXTURE_JOURNAL!);
    empty = true;
    console.log('ordinary sibling reached transport');
    return new Promise(() => {});
  }
  if (!restored) process.exit(77);
  process.exit(76);
};
globalThis.fetch = async () => { throw new Error('Unexpected network request'); };

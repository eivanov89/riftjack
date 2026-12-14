import { appendFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { setTimeout as realTimeout } from 'node:timers';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { WorkerServer } from '../../src/worker-server.js';

const record = (event: string) => appendFileSync('lifecycle', event + '\n');
let retry: (() => Promise<void>) | undefined;
globalThis.setTimeout = new Proxy(realTimeout, {
  apply(target, self, args) {
    if (args[1] === 30_000) {
      record('backoff');
      retry = args[0];
    }
    return Reflect.apply(target, self, args);
  },
});
MatrixClient.prototype.getWhoAmI = async function () {
  Object.defineProperty(this, 'crypto', { value: { prepare: async () => {}, isReady: false } });
  return { user_id: '@' + this.accessToken + ':test', device_id: 'test-device' };
};
MatrixClient.prototype.start = async function () {
  record('start:' + this.accessToken);
  if (this.accessToken === 'healthy' && process.env.TEST_MISSING_TARGET) {
    symlinkSync(process.env.TEST_RESTORED_VOLUME!, process.env.TEST_MISSING_TARGET);
  }
};
MatrixClient.prototype.doRequest = async () => { throw new Error('Unexpected Matrix request'); };
// The connector reaches this point only after initial startup and at least one successful login.
WorkerServer.prototype.start = async () => {
  if (!process.env.TEST_MISSING_TARGET) {
    const dir = process.env.TEST_OFFLINE_DIR!;
    unlinkSync(dir);
    if (process.env.TEST_RESTORED_VOLUME) symlinkSync(process.env.TEST_RESTORED_VOLUME, dir);
    await retry?.();
  }
  setImmediate(() => process.kill(process.pid, 'SIGTERM'));
  return 8788;
};
WorkerServer.prototype.stop = async () => {};
globalThis.fetch = async () => { throw new Error('Unexpected network request'); };

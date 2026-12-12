import fs, { readFileSync, readdirSync, renameSync, mkdirSync, rmdirSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import { Bridge } from '../../src/bridge.js';

// Run the real startup and its retry callbacks. Keep the Matrix SDK's local
// provider construction, but stop before native crypto, network or /sync.
const { DATA_DIR:data, FIXTURE_STORE:store, FIXTURE_FAULT:fault, FIXTURE_RETRY:retry } = process.env;
const accounts = JSON.parse(readFileSync(join(data!, 'accounts.json'), 'utf8'));
const detached = store + '.offline';
let attempted = false;
function interrupt() {
  attempted = true;
  if (retry && fault !== 'network') {
    renameSync(store!, detached);
    mkdirSync(store!);
  }
  if (fault === 'unmounted') return;
  if (process.env.FIXTURE_CRASH) process.exit(42);
  if (fault === 'network') throw Object.assign(new Error('Homeserver unavailable'), {statusCode:503});
  throw Object.assign(new Error('Account storage unavailable'), {code:'EIO'});
}
// Inject a single metadata fault only after the account reaches its live
// constructors. The earlier discovery and reconciliation see the intact file.
const lookup = process.env.FIXTURE_LOOKUP;
if (lookup) {
  const mkdir = fs.mkdirSync, lstat = fs.lstatSync, exists = fs.existsSync;
  let live = false;
  fs.mkdirSync = ((path, options) => {
    if (path === store) live = true;
    return mkdir(path, options);
  }) as typeof mkdir;
  function failed(path: fs.PathLike) {
    if (!live || attempted || path !== join(store!, lookup!)) return false;
    attempted = true;
    return true;
  }
  fs.existsSync = path => failed(path) ? false : exists(path);
  // The pinned SDK's metadata adapter takes a copy of the fs API.
  if (lookup === 'crypto/bot-sdk.json') createRequire(import.meta.url)('graceful-fs').existsSync = fs.existsSync;
  Object.assign(fs, {lstatSync:((path, options) => {
    if (!failed(path)) return lstat(path, options);
    if (fault === 'ENOENT' && options?.throwIfNoEntry === false) return;
    throw Object.assign(new Error('Account lookup unavailable'), {code:fault});
  }) as typeof lstat});
}
const read = fs.readFileSync;
fs.readFileSync = ((path, ...args) => {
  if (!attempted && fault?.endsWith('.json') && path === join(store!, fault)) interrupt();
  return read(path, ...args);
}) as typeof read;
syncBuiltinESMExports();
MatrixClient.prototype.doRequest = async function (method, endpoint): ReturnType<MatrixClient['doRequest']> {
  if (method === 'POST' && endpoint.endsWith('/createRoom')) return {room_id:'!dm:example.com'};
  if (method !== 'GET' || !endpoint.endsWith('/account/whoami')) throw new Error('Unexpected request ' + endpoint);
  const target = this.accessToken === 'offline';
  if (target && !attempted && fault === 'network') interrupt();
  Object.defineProperty(this, 'crypto', {value:{
    isReady:false,
    prepare:async () => {
      await new Promise(resolve => setImmediate(resolve));
      if (target && !attempted && (fault === 'crypto' || fault === 'unmounted')) interrupt();
    },
  }});
  return {user_id:accounts.find((a: {accessToken:string}) => a.accessToken === this.accessToken).userId, device_id:'DEVICE'};
};
globalThis.fetch = async () => { throw new Error('Unexpected network request'); };
const online: string[] = [];
let recoveries = 0;
const recover = Bridge.prototype.recoverMessages;
Bridge.prototype.recoverMessages = function (...args) { recoveries++; return recover.call(this, ...args); };
MatrixClient.prototype.start = async function () {
  if (!store) process.exit(this.accessToken === process.env.RIFTJACK_FIXTURE_EXPECT_TOKEN ? 76 : 77);
  online.push(this.accessToken!);
};

const timeout = globalThis.setTimeout;
const retries: (() => Promise<void>)[] = [];
globalThis.setTimeout = Object.assign((fn: (...args: unknown[]) => Promise<void>, ms?: number, ...args: unknown[]) => {
  if (ms !== 30_000) return timeout(fn, ms, ...args);
  retries.push(() => fn(...args));
  return timeout(() => process.exit(77), ms);
}, timeout);
const log = console.log;
console.log = (...args) => {
  log(...args);
  if (String(args[0]).includes('"event":"connector-startup"')) setImmediate(async () => {
    const report = () => log(JSON.stringify({online, recoveries, held:readdirSync(data!).some(n => n.startsWith('unavailable-bot-store-' + basename(store!))),
      files:fs.existsSync(store!) ? readdirSync(store!).sort() : []}));
    report();
    if (retry || lookup) {
      if (retry && fault !== 'network') {
        await retries.shift()?.();
        report();
        if (readdirSync(store!).length) process.exit(0);
        for (const name of readdirSync(detached)) if (name !== retry) renameSync(join(detached, name), join(store!, name));
        await retries.shift()?.();
        report();
        renameSync(join(detached, retry), join(store!, retry));
        rmdirSync(detached);
      }
      await retries.shift()?.();
      report();
    }
    process.exit(0);
  });
};

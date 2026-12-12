import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { State } from '../../src/state.js';
import { sessionKey } from '../../src/bridge.js';
import { WorkerQueue } from '../../src/worker-queue.js';

for (const withManager of [false, true]) {
  test('Grok startup retries and serves its saved task ' + (withManager ? 'alongside an online manager' : 'as the only bot'), async t => {
    const root = mkdtempSync(join(tmpdir(), 'riftjack-retry-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, 'data'), bot = '@grok:test', room = '!grok:test';
    const dir = join(data, 'bots', createHash('sha256').update(bot).digest('hex'), 'worker');
    mkdirSync(dir, { recursive: true });
    const token = 't'.repeat(43);
    writeFileSync(join(dir, 'token'), token);
    writeFileSync(join(data, 'accounts.json'), JSON.stringify([
      { userId: bot, accessToken: 'grok', kind: 'grok', name: 'Worker', inviteUserId: '@owner:test' },
      ...(withManager ? [{ userId: '@manager:test', accessToken: 'manager', kind: 'manager', name: 'Manager', roomId: '!manager:test' }] : []),
    ]));
    const event = { event_id: '$queued', sender: '@owner:test', content: { msgtype: 'm.text', body: 'saved task' } };
    const key = sessionKey(room, event);
    new State(join(data, 'sessions.json')).update(key, { grok: 'saved-session' });
    const queue = new WorkerQueue(join(dir, 'queue.sqlite'));
    const saved = queue.enqueue(room, event, key + '\nsaved-session');
    queue.close();

    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'),
      '--import', new URL('../fixtures/grok-start-retry.ts', import.meta.url).href,
      fileURLToPath(new URL('../../src/main.ts', import.meta.url))], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: process.env.PATH, HOME: root, MATRIX_HOMESERVER: 'https://matrix.test',
        MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: root, DATA_DIR: data, WORKER_PORT: '8788',
      },
    });
    let output = '';
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdout.on('data', chunk => { output += chunk; });
    const ended = new Promise(resolve => child.once('exit', resolve));
    try {
      const lifecycle = join(root, 'lifecycle'), port = join(root, 'port');
      const deadline = AbortSignal.timeout(15_000);
      while (!existsSync(port) || !existsSync(lifecycle) || !readFileSync(lifecycle, 'utf8').includes('worker-online')) {
        assert.equal(child.exitCode, null, output);
        await delay(20, undefined, { signal: deadline });
      }
      const events = readFileSync(lifecycle, 'utf8').trim().split('\n');
      assert.deepEqual(events.filter(e => e !== 'start:manager'), [
        'create-room', 'start:grok', 'backoff', 'start:grok', 'backoff', 'start:grok', 'worker-online',
      ]);
      if (withManager) {
        assert.equal(events.filter(e => e === 'start:manager').length, 1);
        assert.ok(events.indexOf('start:manager') < events.lastIndexOf('start:grok'));
      }
      const response = await fetch('http://127.0.0.1:' + readFileSync(port, 'utf8') + '/v1/bots/%40grok%3Atest/tasks',
        { headers: { authorization: 'Bearer ' + token }, signal: deadline });
      assert.equal(response.status, 200, output);
      assert.equal((await response.json()).task.id, saved.id);
    } finally {
      child.kill('SIGTERM');
      await ended;
    }
    assert.equal(child.exitCode, 0, output);
    assert.ok(output.includes(join(dir, 'token')));
    assert.ok(!output.includes(token));
  });
}

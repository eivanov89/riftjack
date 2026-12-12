import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MatrixError, type MatrixClient } from '@vector-im/matrix-bot-sdk';
import { RateLimitedMatrixClient, matrixRetryDelay } from '../src/rate-limited-matrix-client.js';
import { sendConfirmation } from '../src/confirmation-message.js';
import { Interactions } from '../src/interactions.js';
import { diagnosticOperation, diagnosticRecord } from '../src/diagnostics.js';

type Args = Parameters<MatrixClient['doRequest']>;
const limited = (ms = 1000) => new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', error: 'Slow down', retry_after_ms: ms }, 429, {});
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
class Client extends RateLimitedMatrixClient {
  calls: Args[] = [];
  waits: number[] = [];
  respond: (args: Args) => Promise<any> = async () => ({});
  onWait: (ms: number) => Promise<void> = async () => {};
  constructor() { super('https://matrix.example.org', 'test-token'); }
  protected override async requestOnce(...args: Args) { this.calls.push(args); return this.respond(args); }
  protected override async waitForRetry(ms: number) { this.waits.push(ms); await this.onWait(ms); }
}

test('diagnostics distinguish sync from worker authorization and do not change retry outcomes', async () => {
  const client = new Client(), records: ReturnType<typeof diagnosticRecord>[] = [];
  client.diagnosticBot = '@private-bot:test';
  client.diagnosticReport = (error, details) => { records.push(diagnosticRecord(error, details)); };
  const error = Object.assign(new Error('private-response'), { code: 'UND_ERR_BODY_TIMEOUT' });
  client.respond = async () => { throw error; };
  await assert.rejects(diagnosticOperation({ operation: 'worker.authorize', task: 'private-task' },
    () => client.doRequest('GET', '/_matrix/client/v3/rooms/private-room/state')), e => e === error);
  await assert.rejects(client.doRequest('GET', '/_matrix/client/v3/sync'), e => e === error);
  assert.equal(client.calls.length, 6);
  assert.deepEqual(records.map(record => record.attempt), [3, 3]);
  assert.equal(records[0].endpoint, 'room-state');
  assert.deepEqual(records[0].operations, ['worker.authorize', 'matrix.request']);
  assert.equal(records[1].endpoint, 'sync');
  assert.equal(records[1].task, undefined);
  assert.doesNotMatch(JSON.stringify(records), /private/);
  client.diagnosticReport = () => { throw new Error('broken observer'); };
  await assert.rejects(client.doRequest('GET', '/state'), e => e === error);
  records.length = 0;
  client.diagnosticReport = (error, details) => { records.push(diagnosticRecord(error, details)); };
  const rateLimit = limited();
  client.respond = async () => { if (records.length < 2) throw rateLimit; return 'recovered'; };
  assert.equal(await client.doRequest('GET', '/state'), 'recovered');
  assert.deepEqual(records.map(record => record.attempt), [1, 2]);
});

test('room state has a short timeout and sync allows the full server wait', async () => {
  const client = new Client();
  let syncs = 0;
  client.syncSucceeded = () => { syncs++; };
  client.respond = async () => [];
  await client.getRoomState('!room:test');
  await client.doRequest('GET', '/_matrix/client/v3/sync', { timeout: 30_000 }, null, 40_000);
  await client.doRequest('GET', '/_matrix/client/v3/sync', { timeout: 30_000 }, null, 600_000);
  assert.deepEqual(client.calls.map(args => args[4]), [15_000, 45_000, 600_000]);
  assert.equal(syncs, 2);
});

test('a connection reset after submitting an event does not repeat the write', async () => {
  const client = new Client(), failure = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
  client.respond = async () => { throw failure; };
  await assert.rejects(client.sendRawEvent('!room:test', 'm.room.message', {}), e => e === failure);
  assert.equal(client.calls.length, 1);
});

test('rate limit delays honor SDK/header/body hints with bounded fallback', () => {
  assert.equal(matrixRetryDelay(limited(1200), 0), 1200);
  assert.equal(matrixRetryDelay(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', error: 'Slow down', retry_after_ms: 1000 }, 429,
    { 'retry-after': '3' }), 0), 3000);
  assert.equal(matrixRetryDelay({ statusCode: 429, headers: { 'retry-after': '2' } }, 0), 2000);
  assert.equal(matrixRetryDelay({ statusCode: 429, retryAfterMs: NaN }, 2), 4000);
  assert.equal(matrixRetryDelay({ statusCode: 429, retryAfterMs: 0 }, 0), 250);
  assert.equal(matrixRetryDelay({ statusCode: 403, errcode: 'M_LIMIT_EXCEEDED' }, 0), undefined);
});

test('a retried SDK event retains its transaction ID and exact body', async () => {
  const client = new Client();
  let tries = 0;
  client.respond = async () => { if (++tries === 1) throw limited(2400); return { event_id: '$sent' }; };
  const content = { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$request', key: '✅' } };
  assert.equal(await client.sendRawEvent('!room:example.org', 'm.reaction', content), '$sent');
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0][1], client.calls[1][1]);
  assert.equal(client.calls[0][3], content);
  assert.equal(client.calls[1][3], content);
  assert.deepEqual(client.waits, [2400]);
});

test('event cooldown queues other sends but allows authorization reads', async () => {
  const client = new Client();
  const waiting = gate(), release = gate();
  client.onWait = async () => { waiting.resolve(); await release.promise; };
  let sends = 0;
  client.respond = async ([method]) => {
    if (method === 'PUT' && ++sends === 1) throw limited();
    return { event_id: '$event' };
  };
  const first = client.sendRawEvent('!room:example.org', 'm.reaction', {});
  await waiting.promise;
  const second = client.sendRawEvent('!room:example.org', 'm.reaction', {});
  await client.doRequest('GET', '/_matrix/client/v3/rooms/room/state');
  assert.equal(sends, 1);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(sends, 3);
});

for (const phase of ['queued', 'retry', 'authorization'] as const) {
  test(`resolved confirmation suppresses an encrypted reminder at ${phase}`, async () => {
    const client = new Client();
    const waiting = gate(), release = gate(), encrypted = gate();
    Object.defineProperty(client, 'crypto', { value: {
      encryptRoomEvent: async () => { encrypted.resolve(); return { ciphertext: 'sealed' }; },
    } });
    client.onWait = async () => { waiting.resolve(); await release.promise; };
    let sends = 0, authorizations = 0, pending = true;
    client.respond = async ([method]) => {
      if (method === 'PUT' && ++sends === 1 && phase !== 'authorization') throw limited();
      return { event_id: '$event' };
    };
    const blocker = phase === 'queued' ? client.sendRawEvent('!room:example.org', 'm.reaction', {}) : undefined;
    if (blocker) await waiting.promise;
    const reminder = client.sendGuardedEncryptedMessage('!room:example.org', { body: 'Still awaiting your response.' }, {
      authorize: async () => {
        await client.doRequest('GET', '/_matrix/client/v3/rooms/room/state');
        if (++authorizations === 2 && phase === 'authorization') {
          waiting.resolve();
          await release.promise;
        }
      },
      stillPending: () => pending,
    });
    await (phase === 'queued' ? encrypted.promise : waiting.promise);
    pending = false;
    release.resolve();
    assert.equal(await reminder, false);
    await blocker;
    assert.equal(client.calls.filter(([, endpoint]) => endpoint.includes('/send/m.room.encrypted/')).length,
      phase === 'retry' ? 1 : 0);
    assert.equal(authorizations, phase === 'queued' ? 1 : 2);
    assert.equal(await client.sendRawEvent('!room:example.org', 'm.reaction', {}), '$event');
  });
}

test('still-pending encrypted reminder rechecks room authorization on retry', async () => {
  const client = new Client();
  const ciphertext = { ciphertext: 'sealed' };
  Object.defineProperty(client, 'crypto', { value: { encryptRoomEvent: async () => ciphertext } });
  let sends = 0, permitted = true;
  client.respond = async ([method]) => {
    if (method === 'PUT' && ++sends % 2 === 1) throw limited();
    return { event_id: '$event' };
  };
  const withheld = new Error('Room access changed');
  const remind = () => client.sendGuardedEncryptedMessage('!room:example.org', { body: 'Still awaiting your response.' }, {
    authorize: async () => {
      await client.doRequest('GET', '/_matrix/client/v3/rooms/room/state');
      if (!permitted) throw withheld;
    },
    stillPending: () => true,
  });
  assert.equal(await remind(), true);
  const sent = client.calls.filter(([method]) => method === 'PUT');
  assert.equal(sent.length, 2);
  assert.equal(sent[0][1], sent[1][1], 'retry must keep the encrypted transaction ID');
  assert.match(sent[0][1], /\/send\/m\.room\.encrypted\//);
  assert.equal(sent[0][3], ciphertext);
  assert.equal(sent[1][3], ciphertext);
  client.onWait = async () => { permitted = false; };
  await assert.rejects(remind(), error => error === withheld);
  assert.equal(sends, 3);
});

test('persistent 429 terminates, preserves its cause, and releases the event queue', async () => {
  const client = new Client(), error = limited();
  client.respond = async () => { throw error; };
  await assert.rejects(client.sendRawEvent('!room:example.org', 'm.reaction', {}), e => e === error);
  assert.equal(client.calls.length, 6);
  client.respond = async () => ({ event_id: '$next' });
  assert.equal(await client.sendRawEvent('!room:example.org', 'm.reaction', {}), '$next');
  client.respond = async () => { throw limited(61_000); };
  const before = client.waits.length;
  await assert.rejects(client.doRequest('GET', '/state'));
  assert.equal(client.waits.length, before, 'never retry earlier than requested by server');
});

test('unknown errors, forbidden responses and rate-limited sync or typing do not retry here', async () => {
  for (const error of [new Error('offline'), { statusCode: 403 }, { statusCode: 500 }]) {
    const client = new Client();
    client.respond = async () => { throw error; };
    await assert.rejects(client.doRequest('GET', '/state'), e => e === error);
    assert.equal(client.calls.length, 1);
  }
  for (const endpoint of ['/_matrix/client/v3/sync', '/_matrix/client/v3/rooms/room/typing/user']) {
    const client = new Client();
    client.respond = async () => { throw limited(); };
    await assert.rejects(client.doRequest('GET', endpoint));
    assert.equal(client.calls.length, 1);
  }
});

test('stopping aborts cooldown and queued sends without sending them', async () => {
  class StoppingClient extends RateLimitedMatrixClient {
    calls = 0;
    waiting = gate();
    protected override async requestOnce() { this.calls++; throw limited(10_000); }
    protected override waitForRetry(ms: number) { this.waiting.resolve(); return super.waitForRetry(ms); }
  }
  const client = new StoppingClient('https://matrix.example.org', 'test-token');
  const first = client.sendRawEvent('!room:example.org', 'm.reaction', {});
  await client.waiting.promise;
  const second = client.sendRawEvent('!room:example.org', 'm.reaction', {});
  const done = Promise.allSettled([first, second]);
  client.stop();
  assert.deepEqual((await done).map(r => r.status), ['rejected', 'rejected']);
  assert.equal(client.calls, 1);
});

test('twelve sequential approvals survive 429 on messages, seeds and permission reads', async () => {
  const client = new Client(), interactions = new Interactions();
  const attempted = new Set<string>();
  const seeds: string[] = [];
  let event = 0;
  client.respond = async ([method, endpoint, , body]) => {
    const key = method + endpoint;
    if (!attempted.has(key)) { attempted.add(key); throw limited(); }
    if (endpoint.includes('/send/m.reaction/')) seeds.push(body['m.relates_to'].key);
    return { event_id: '$' + ++event };
  };
  for (let i = 0; i < 12; i++) {
    let target = '';
    const result = await interactions.ask({ text: 'Approve action?', approve: { approved: true }, deny: {} },
      new AbortController().signal, async (text, controls, markdown) => {
        await sendConfirmation(text, controls, {
          authorize: async () => { await client.doRequest('GET', '/_matrix/client/v3/rooms/room/state'); },
          sendMessage: async content => (target = await client.sendRawEvent('!room:example.org', 'm.room.message', content)),
          sendReaction: (id, key) => client.sendRawEvent('!room:example.org', 'm.reaction', {
            'm.relates_to': { rel_type: 'm.annotation', event_id: id, key } }),
          report: error => { throw error; },
        }, markdown);
        assert.match(interactions.react(target, '✅')!, /Answer sent/);
      });
    assert.deepEqual(result, { approved: true });
    assert.equal(interactions.size, 0);
  }
  assert.deepEqual(seeds, Array.from({ length: 12 }, () => ['✅', '❌']).flat());
});

test('manual approval remains actionable while a seed is rate limited', async () => {
  const client = new Client(), interactions = new Interactions();
  let delivered!: Promise<void>;
  let target = '', seedAttempts = 0, authorizations = 0;
  client.respond = async ([, endpoint]) => {
    if (endpoint.includes('/send/m.reaction/') && ++seedAttempts === 1) throw limited();
    return { event_id: '$request' };
  };
  client.onWait = async () => {
    await client.doRequest('GET', '/_matrix/client/v3/rooms/room/state');
    assert.match(interactions.react(target, '✅')!, /Answer sent/);
  };
  const result = await interactions.ask({ text: 'Approve action?', approve: { approved: true }, deny: {} },
    new AbortController().signal, (text, controls) => delivered = sendConfirmation(text, controls, {
      authorize: async () => {
        assert.ok(++authorizations <= 2, 'no new authorization after manual decision');
      },
      sendMessage: async content => (target = await client.sendRawEvent('!room:example.org', 'm.room.message', content)),
      sendReaction: (id, key) => client.sendRawEvent('!room:example.org', 'm.reaction', { id, key }),
      report: error => { throw error; },
    }));
  assert.deepEqual(result, { approved: true });
  await delivered;
  assert.equal(seedAttempts, 2, 'second seed is skipped once answered');
});

test('a saved executor PUT checks its grant after waiting in the account send queue', async () => {
  const client = new Client(), entered = gate(), release = gate();
  client.respond = async () => { entered.resolve(); await release.promise; return {event_id:'$ok'}; };
  const occupied = client.sendRawEvent('!room:example.org', 'm.reaction', {});
  await entered.promise;
  let authorized = true;
  const guard = {stillPending:() => true, authorize:async () => authorized};
  const ciphertext = {ciphertext:'sealed'};
  const pending = client.sendEncryptedTransaction('!room:example.org', 'saved-txn', ciphertext, guard);
  authorized = false;
  release.resolve();
  await occupied;
  assert.equal(await pending, false);
  assert.equal(client.calls.length, 1);
  authorized = true;
  assert.equal(await client.sendEncryptedTransaction('!room:example.org', 'saved-txn', ciphertext, guard), '$ok');
  assert.match(client.calls[1][1], /m\.room\.encrypted\/saved-txn$/);
  assert.equal(client.calls[1][3], ciphertext);
});

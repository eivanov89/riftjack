import { test, type TestContext } from 'node:test';
import { mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { MatrixError, type MatrixClient } from '@vector-im/matrix-bot-sdk';
import { RateLimitedMatrixClient, matrixRetryDelay } from '../src/rate-limited-matrix-client.js';
import { sendConfirmation } from '../src/confirmation-message.js';
import { Interactions } from '../src/interactions.js';
import { diagnosticOperation, diagnosticRecord } from '../src/diagnostics.js';
import { CASE_HANDOFF, CaseHandoffs, linkedCaseNotices } from '../src/case-handoffs.js';
import { DeliveryReceipts } from '../src/delivery-receipts.js';
import { linkedRoomMessages, roomMessageDelivery } from '../src/room-messages.js';
import { bot, event, home, homeTarget, key, linkedToolsFixture, owner, peer, peerHome, shared, signal } from './fixtures/linked-tools.js';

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

function handoffFixture(t: TestContext, extraRooms: string[] = []) {
  const { dir, links } = linkedToolsFixture(t, extraRooms), client = new Client();
  const ledger = join(dir, 'ledger.json'), state = join(dir, 'case.json');
  const handoff = { case: 'demo/0001_report', revision: 'a'.repeat(40), phase: 'report' as const };
  writeFileSync(state, JSON.stringify({ active: { case: handoff.case, dispatch: 'demo' } }));
  writeFileSync(ledger, '{}');
  const handoffs = new CaseHandoffs({ author: bot, coordinator: peer, room: shared, state }, ledger);
  const recipient = { room: peerHome, sender: owner, key: 'peer', session: 'peer-session' };
  handoffs.validateParticipants(id => id === bot ? homeTarget : recipient);
  const request = { action: 'send' as const, id: 'report', room: shared, text: 'Ready.', mentions: [peer], handoff };
  const accepted = handoffs.reserve(bot, shared, peer, handoff, request.text);
  const echo = () => handoffs.receive(shared, peer, { type: 'm.room.message', sender: bot, event_id: '$accepted',
    content: { msgtype: 'm.text', body: request.text, 'm.mentions': { user_ids: [peer] }, [CASE_HANDOFF]: accepted.grant } }, recipient);
  return { dir, client, links, handoffs, request, accepted, echo };
}

for (const phase of ['authorization', 'encryption', 'queued', 'retry', 'revoked', 'denial'] as const) {
  test(`handoff checks prevent a redundant or denied encrypted PUT (${phase})`, async t => {
    const { client, links, handoffs, request, accepted, echo } = handoffFixture(t);
    const encrypted = gate();
    let access = true, attempts = 0, authorizations = 0;
    Object.defineProperty(client, 'crypto', { value: {
      isRoomEncrypted: async () => true,
      encryptRoomEvent: async () => {
        if (phase === 'encryption') echo();
        encrypted.resolve();
        return { ciphertext: 'sealed' };
      },
    } });
    client.respond = async ([, endpoint]) => {
      if (endpoint.includes('/send/m.reaction/')) {
        await encrypted.promise;
        // Hold the send queue until the encrypted handoff is waiting behind us.
        await new Promise(resolve => setImmediate(resolve));
        echo();
        return { event_id: '$reaction' };
      }
      if (++attempts === 1 && (phase === 'retry' || phase === 'revoked')) throw limited();
      return { event_id: '$accepted' };
    };
    client.onWait = async () => {
      echo();
      if (phase === 'revoked') access = false;
    };
    const blocker = phase === 'queued' ? client.sendRawEvent(shared, 'm.reaction', {}) : undefined;
    const notices = linkedCaseNotices(handoffs, bot, homeTarget, async () => access, () => assert.fail());
    const send = linkedRoomMessages(links, bot, { room: home, event: event('$home-thread'), key }, {
      handoffs, stopping: () => false, send: async () => assert.fail(), allowed: notices.privateRoom,
      sendHandoff: (room, content, id, authorize, stillPending) =>
        client.sendHandoffTransaction(room, content, id, async () => {
          await authorize();
          // Resolve the echo between the last asynchronous check and the PUT.
          if (++authorizations === 2 && phase === 'authorization') queueMicrotask(echo);
          if (authorizations === 2 && phase === 'denial') {
            access = false;
            assert.equal(await notices.privateRoom(home, owner), false);
          }
        }, stillPending),
    });
    const retry = send(request, signal());
    await blocker;
    if (phase === 'revoked' || phase === 'denial') await assert.rejects(retry, /destination access/);
    else {
      const result = JSON.parse(await retry);
      assert.equal(result.event_id, '$accepted');
      assert.equal(result.transaction_id, accepted.grant.id);
    }
    assert.equal(attempts, phase === 'retry' || phase === 'revoked' ? 1 : 0);
  });
}

const source = '!source:test';
for (const stage of ['report check', 'receipt update']) for (const deniedRoom of [source, shared, home]) {
  test(`recovering a verified handoff echo with denial in ${deniedRoom} at ${stage}`, async t => {
    const { dir, links, handoffs, request, accepted, echo } = handoffFixture(t, [source]);
    const scope = { ...homeTarget, room: source, thread: '$shared-thread' };
    const load = () => new DeliveryReceipts(join(dir, 'deliveries.json')).scoped(scope, 'rooms');
    const store = load();
    const denied = handoffs.observeAccess(async () => false);
    let recovering = false, checkedSource = false, sends = 0;
    const send = roomMessageDelivery(linkedRoomMessages(links, bot, { room: source, event: event(), key }, {
      handoffs, stopping: () => false, send: async () => assert.fail(),
      allowed: handoffs.observeAccess(async room => {
        if (recovering && room === source) checkedSource = true;
        if (recovering && stage === 'report check' && room === shared) await denied(deniedRoom, owner);
        return true;
      }),
      sendHandoff: async (_room, _content, _id, authorize, stillPending) => {
        await authorize();
        if (!stillPending()) return undefined;
        sends++;
        throw new Error('Response lost');
      },
    }), () => ({
      ...store,
      run: (id, content, deliver, ...options) => store.run(id, content, async () => {
        const result = await deliver();
        if (recovering && stage === 'receipt update') await denied(deniedRoom, owner);
        return result;
      }, ...options),
    }));
    const retry = async () => JSON.parse(await send(request, signal()));
    assert.equal((await retry()).status, 'uncertain');
    echo();
    recovering = true;
    if (deniedRoom !== home) {
      assert.equal((await retry()).status, 'uncertain');
      assert.equal(JSON.parse(load().read(request.id)).status, 'uncertain');
      recovering = false;
    }
    const result = await retry();
    assert.equal(result.status, 'sent');
    assert.equal(result.event_id, '$accepted');
    assert.equal(result.transaction_id, accepted.grant.id);
    assert.equal(checkedSource, true);
    assert.equal(sends, 1);
  });
}

for (const confirmation of ['echo', 'PUT']) {
  test(`an identical retry persists a failed ${confirmation} receipt without sending again`, async t => {
    const { dir, links, handoffs, request, echo } = handoffFixture(t);
    const file = join(dir, 'deliveries.json');
    const open = () => new DeliveryReceipts(file).scoped(homeTarget, 'rooms');
    const store = open();
    let sends = 0;
    const send = linkedRoomMessages(links, bot, { room: home, event: event('$home-thread'), key }, {
      handoffs, stopping: () => false, send: async () => assert.fail(), allowed: async () => true,
      sendHandoff: async (_room, _content, _id, authorize, stillPending) => {
        await authorize();
        assert.ok(stillPending());
        sends++;
        if (confirmation === 'echo') throw new Error('Response lost');
        mkdirSync(file + '.tmp');
        return '$accepted';
      },
    });
    const submit = () => send(request, signal(), store);
    if (confirmation === 'echo') {
      assert.equal(JSON.parse(await submit()).status, 'uncertain');
      echo();
      mkdirSync(file + '.tmp');
    }
    await assert.rejects(submit(), { code: 'EISDIR' });
    assert.equal(JSON.parse(open().read(request.id)).status, 'uncertain');
    rmdirSync(file + '.tmp');
    const result = JSON.parse(await submit());
    assert.equal(result.event_id, '$accepted');
    const saved = JSON.parse(open().read(request.id));
    assert.equal(saved.status, 'sent');
    assert.deepEqual(saved.result, result);
    assert.equal(sends, 1);
  });
}

test('a completed handoff PUT remains confirmed after a subsequent denial', async t => {
  const { dir, links, handoffs, request } = handoffFixture(t);
  const store = new DeliveryReceipts(join(dir, 'deliveries.json')).scoped(homeTarget, 'rooms');
  const denied = handoffs.observeAccess(async () => false);
  const send = linkedRoomMessages(links, bot, { room: home, event: event('$home-thread'), key }, {
    handoffs, stopping: () => false, send: async () => assert.fail(), allowed: async () => true,
    sendHandoff: async (_room, _content, _id, authorize, stillPending) => {
      await authorize();
      assert.ok(stillPending());
      await denied(home, owner);
      return '$accepted';
    },
  });
  assert.equal(JSON.parse(await send(request, signal(), store)).event_id, '$accepted');
  assert.equal(JSON.parse(store.read(request.id)).status, 'sent');
});

for (const deniedRoom of [source, home]) {
  test(`handoff retry from a linked room with concurrent denial in ${deniedRoom}`, async t => {
    const { client, links, handoffs, request } = handoffFixture(t, [source]);
    Object.defineProperty(client, 'crypto', { value: {
      isRoomEncrypted: async () => true, encryptRoomEvent: async () => ({ ciphertext: 'sealed' }),
    } });
    client.respond = async () => {
      if (client.calls.length === 1) throw limited();
      return { event_id: '$accepted' };
    };
    let retrying = false, denied = false;
    client.onWait = async () => { retrying = true; };
    const notices = linkedCaseNotices(handoffs, bot, homeTarget, async room => !denied || room !== deniedRoom, () => assert.fail());
    const send = linkedRoomMessages(links, bot, { room: source, event: event(), key }, {
      handoffs, stopping: () => false, send: async () => assert.fail(), allowed: notices.privateRoom,
      sendHandoff: (room, content, id, authorize, stillPending) =>
        client.sendHandoffTransaction(room, content, id, async () => {
          await authorize();
          if (!retrying) return;
          retrying = false;
          denied = true;
          assert.equal(await notices.privateRoom(deniedRoom, owner), false);
        }, stillPending),
    });
    if (deniedRoom === source) {
      await assert.rejects(send(request, signal()), /destination access/);
      assert.equal(client.calls.length, 1);
      denied = false;
    }
    assert.equal(JSON.parse(await send(request, signal())).event_id, '$accepted');
    assert.equal(client.calls.length, 2);
  });
}

test('an unconfirmed handoff retries the same encrypted transaction and preserves an ambiguous failure', async () => {
  const client = new Client(), ciphertext = { ciphertext: 'sealed' }, failure = new Error('Response lost');
  Object.defineProperty(client, 'crypto', { value: {
    isRoomEncrypted: async () => true, encryptRoomEvent: async () => ciphertext,
  } });
  client.respond = async () => { throw client.calls.length === 1 ? limited() : failure; };
  await assert.rejects(client.sendHandoffTransaction(shared, {}, 'case-demo', async () => {}, () => true), e => e === failure);
  assert.equal(client.calls.length, 2);
  for (const [method, endpoint, , body] of client.calls) {
    assert.equal(method, 'PUT');
    assert.match(endpoint, /\/send\/m\.room\.encrypted\/case-demo$/);
    assert.equal(body, ciphertext);
  }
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

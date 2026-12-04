import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge, type MatrixEvent } from '../src/bridge.js';
import { State } from '../src/state.js';
import { requestConfirmation } from '../src/confirmation-mcp.js';

test('proposal confirmation is scoped to its human and room and expires with its turn', async t => {
  const root = mkdtempSync(join(tmpdir(), 'confirmation-bridge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let ready!: () => void;
  const shown = new Promise<void>(resolve => { ready = resolve; });
  const replies: string[] = [];
  let result: string | undefined;
  let savedHook: ((input: unknown, signal: AbortSignal) => Promise<string>) | undefined;
  const bridge = new Bridge({ botId: '@bot:test', kind: 'codex', since: 0, timeoutMs: 10_000,
    state: new State(join(root, 'state.json')), isAuthorized: user => user === '@alice:test' || user === '@bob:test',
    isPrivateRoom: async () => true, requestConfirmation,
    confirmation: async (_room, _event, _text, controls) => { controls.bind('$proposal'); ready(); },
    reply: async (_room, _event, text) => { replies.push(text); }, report: () => {},
    run: async (_mode, _prompt, _key, signal, _sender, _attachments, _interact, _publish, hooks) => {
      savedHook = hooks!.confirmation!;
      result = await savedHook({ question: 'Proceed with local implementation?' }, signal);
      return result;
    },
  });
  const task = bridge.handle('!room:test', { type: 'm.room.message', event_id: '$request', sender: '@alice:test',
    origin_server_ts: Date.now(), content: { body: 'Ask me first.', msgtype: 'm.text' } });
  await shown;
  const reaction = (id: string, sender = '@alice:test'): MatrixEvent => ({ type: 'm.reaction', event_id: id, sender,
    origin_server_ts: Date.now(), content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$proposal', key: '✅' } } });
  await bridge.handle('!room:test', reaction('$other-human', '@bob:test'));
  await bridge.handle('!other:test', reaction('$other-room'));
  assert.equal(result, undefined);
  await bridge.handle('!room:test', reaction('$accept'));
  await task;
  assert.equal(JSON.parse(result!).status, 'approved');
  assert.ok(replies.includes(result!));
  await assert.rejects(savedHook!({ question: 'Reuse completed turn?' }, new AbortController().signal));
});

test('a busy agent and the human can find and remind about the same outstanding request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pending-bridge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gate = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const shown = gate();
  const finish = gate();
  const delivering = gate();
  const resume = gate();
  const replies: string[] = [], reminders: string[] = [];
  let cards = 0, delay = false;
  let call!: (input: unknown) => Promise<string>;
  const bridge = new Bridge({ botId: '@bot:test', kind: 'codex', since: 0, timeoutMs: 10_000,
    state: new State(join(root, 'state.json')), isAuthorized: () => true, isPrivateRoom: async () => true,
    requestConfirmation, status: () => 'Bot status', report: error => { throw error; },
    confirmation: async (_room, _event, _body, controls) => {
      controls.bind('$card' + ++cards);
      if (cards === 2) shown.resolve();
    },
    confirmationReminder: async (room, event, body, stillPending) => {
      assert.equal(room, '!room:test');
      assert.equal(event.content?.['m.relates_to']?.event_id, '$thread');
      if (delay) { delivering.resolve(); await resume.promise; }
      if (!stillPending()) return false;
      reminders.push(body); return true;
    },
    reply: async (_room, _event, text) => { replies.push(text); },
    run: async (_mode, _prompt, _key, signal, _sender, _attachments, interact, _publish, hooks) => {
      call = input => hooks!.confirmation!(input, signal);
      await Promise.all(['First proposal', 'Second proposal'].map(text => interact!({ text, approve: {}, deny: {} }, signal)));
      await finish.promise;
      return 'Done';
    },
  });
  let seq = 0;
  const send = (body: string, room = '!room:test', thread = '$thread', sender = '@owner:test') =>
    bridge.handle(room, { type: 'm.room.message', event_id: '$event' + ++seq, sender, origin_server_ts: Date.now(),
      content: { body, msgtype: 'm.text', 'm.relates_to': { rel_type: 'm.thread', event_id: thread } } });
  const task = send('Start');
  await shown.promise;
  const [first, second] = JSON.parse(await call({ action: 'pending' }));
  assert.equal(first.link, 'https://matrix.to/#/!room%3Atest/%24card1');
  assert.equal(second.label, 'Second proposal');
  for (const command of ['!pending', '!status']) {
    await send(command);
    for (const item of [first, second]) {
      assert.ok(replies.at(-1)?.includes(item.id));
      assert.ok(replies.at(-1)?.includes(item.link));
    }
  }
  for (const scope of [['!other:test'], ['!room:test', '$other'], ['!room:test', '$thread', '@other:test']]) {
    await send('!pending', ...scope);
    assert.match(replies.at(-1)!, /No pending/);
  }
  const remind = () => call({ action: 'remind', id: first.id }).then(JSON.parse);
  assert.equal((await remind()).reminded, true);
  assert.equal(reminders.length, 1);
  assert.ok(reminders[0].includes(first.link));
  delay = true;
  const race = remind();
  await delivering.promise;
  await send('!approve ' + first.id);
  resume.resolve();
  assert.deepEqual(await race, { id: first.id, reminded: false, status: 'approved' });
  assert.equal(reminders.length, 1);
  assert.deepEqual(JSON.parse(await call({ action: 'pending' })), [second]);
  await send('!deny ' + second.id);
  await send('!pending');
  assert.match(replies.at(-1)!, /No pending/);
  assert.equal(cards, 2);
  finish.resolve();
  await task;
});

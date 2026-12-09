import { PublicError } from '../src/errors.js';
import { routingInstructions } from '../src/routing-instructions.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, realpathSync, symlinkSync, linkSync, readdirSync, readFileSync } from 'node:fs';
import { Attachment } from '@matrix-org/matrix-sdk-crypto-nodejs';
import { MatrixMedia } from '../src/media.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationLinks, isSharedRoomState, MENTION_REPLY_LIMIT, mentionText, PEER_CREDIT } from '../src/conversation-links.js';
import { replyContent, replyRelation } from '../src/message-format.js';
import { State } from '../src/state.js';
import { BackgroundTasks } from '../src/background-tasks.js';
import { linkedRoomMessages, roomMessageDelivery } from '../src/room-messages.js';
import { AGENT_TRIGGER, Bridge, GRANT, NOTICE, REPLY, SERVICE, sessionKey, type MatrixEvent } from '../src/bridge.js';

const human = '@alice:test', bot = '@builder:test', peer = '@reviewer:test';
const home = '!home:test', group = '!group:test';
const message = (body: string, id = '$1', sender = human): MatrixEvent => ({ type: 'm.room.message',
  sender, event_id: id, origin_server_ts: 2000, content: { msgtype: 'm.text', body } });
const canonical = sessionKey(home, message(''));

test('ordinary routing carries only current context and omits unchanged rules and empty observations', t => {
  const f = fixture(t);
  for (const steering of [false, true]) {
    const prompt = f.links.prompt(bot, home, message('Hello'), 'Hello', steering);
    const context = JSON.parse(prompt.split('\n')[1]);
    assert.deepEqual(context, { room: home, visibility: 'private', author: human, trigger: 'human-message' });
    assert.ok(prompt.endsWith('Current human message:\nHello'));
    assert.doesNotMatch(prompt, /Matrix routing rules|matrix-mentions|unreadSharedMessages|remainingMessages/);
    assert.ok(prompt.length < 300);
  }
  // A shared turn in the same session is explicit, even after a private turn or compaction.
  const shared = JSON.parse(f.links.prompt(bot, group, message('Hello'), 'Hello').split('\n')[1]);
  assert.equal(shared.visibility, 'shared');
  assert.equal(shared.room, group);
  assert.deepEqual(shared.participants, [human, bot, peer]);
  assert.equal(shared.peerCredit, 0);
});

test('shared attachment retrieval checks the exact event, producer and live access at every boundary', async t => {
  const f = fixture(t), signal = new AbortController().signal;
  let live = true, reads = 0, downloads = 0, revokeAt = '';
  let target: MatrixEvent | undefined = { ...message('picture.png', '$image', peer), room_id: group,
    content: { msgtype: 'm.image', body: 'picture.png', file: { url: 'mxc://test/image' } as any } };
  const file = { path: '/local/picture.png', name: 'picture.png', size: 1, mimetype: 'image/png', image: true };
  const action = linkedRoomMessages(f.links, bot, { room: home, event: message('Inspect the image'), key: canonical }, {
    allowed: async () => live, stopping: () => false, send: async () => { throw new Error('Retrieval must not send'); },
    read: async () => { reads++; if (revokeAt === 'read') live = false; return target; },
    receive: async (_event, key, _signal, authorize) => {
      assert.equal(key, canonical); downloads++; if (revokeAt === 'download') live = false;
      await authorize(); return file;
    },
  });
  const receive = () => action({ action: 'receive_attachment', room: group, event_id: '$image' }, signal);
  assert.deepEqual(JSON.parse(await receive()), { status: 'received', room: group, event_id: '$image', file });
  const valid = target;
  for (const invalid of [undefined, { ...valid, event_id: '$other' }, { ...valid, room_id: '!other:test' },
    { ...valid, sender: '@outsider:test' }, { ...valid, type: 'm.room.encrypted' },
    { ...valid, content: { msgtype: 'm.image', url: 'mxc://test/plain' } },
    { ...valid, content: { ...valid.content, 'm.relates_to': { rel_type: 'm.replace' } } },
  ]) { target = invalid; await assert.rejects(receive()); }
  assert.equal(downloads, 1);
  target = valid;
  await assert.rejects(action({ action: 'receive_attachment', room: home, event_id: '$image' }, signal));
  await assert.rejects(action({ action: 'receive_attachment', room: '!unlisted:test', event_id: '$image' }, signal));
  live = false; const before = reads; await assert.rejects(receive()); assert.equal(reads, before);
  live = true; revokeAt = 'read'; await assert.rejects(receive()); assert.equal(downloads, 1);
  live = true; revokeAt = 'download'; await assert.rejects(receive()); assert.equal(downloads, 2);
});

test('shared encrypted downloads leave no plaintext when access or cancellation changes before writing', async t => {
  for (const mode of ['revoked', 'cancelled'] as const) await t.test(mode, async t => {
    const f = fixture(t), abort = new AbortController();
    let live = true, downloaded = false;
    const encrypted = Attachment.encrypt(Buffer.from('private attachment'));
    const target: MatrixEvent = { ...message('private.txt', '$file', peer), room_id: group, content: {
      msgtype: 'm.file', body: 'private.txt', file: { ...JSON.parse(encrypted.mediaEncryptionInfo!), url: 'mxc://test/file' },
    } };
    const media = new MatrixMedia({
      mxcToHttp: async () => 'https://matrix.test/download', sendMessage: async () => { throw new Error('No sends expected'); },
    }, {
      workspace: f.dir, homeserver: 'https://matrix.test', accessToken: 'test', maxBytes: 1024, scope: bot,
    }, async () => {
      downloaded = true;
      if (mode === 'revoked') live = false;
      return new Response(new Uint8Array(encrypted.encryptedData));
    });
    const action = linkedRoomMessages(f.links, bot, { room: home, event: message('Get the attachment'), key: canonical }, {
      allowed: async () => { if (downloaded && mode === 'cancelled') { await Promise.resolve(); abort.abort(); } return live; },
      stopping: () => false, send: async () => { throw new Error('No sends expected'); },
      read: async () => target,
      receive: (event, key, signal, authorize) => media.receive(event.content!, key, signal, authorize),
    });
    await assert.rejects(action({ action: 'receive_attachment', room: group, event_id: '$file' }, abort.signal));
    assert.equal(downloaded, true);
    assert.deepEqual(readdirSync(f.dir, { recursive: true }).map(String).filter(name => name.includes('attachment-')), []);
  });
});

test('a completed shared download returns its receipt when access changes after writing', async t => {
  const f = fixture(t), signal = new AbortController().signal;
  let live = true;
  const data = Buffer.from('shared attachment');
  const encrypted = Attachment.encrypt(data);
  const target: MatrixEvent = { ...message('shared.txt', '$file', peer), room_id: group, content: {
    msgtype: 'm.file', body: 'shared.txt', file: { ...JSON.parse(encrypted.mediaEncryptionInfo!), url: 'mxc://test/file' },
  } };
  const media = new MatrixMedia({
    mxcToHttp: async () => 'https://matrix.test/download', sendMessage: async () => { throw new Error('No sends expected'); },
  }, {
    workspace: f.dir, homeserver: 'https://matrix.test', accessToken: 'test', maxBytes: 1024, scope: bot,
  }, async () => new Response(new Uint8Array(encrypted.encryptedData)));
  const action = linkedRoomMessages(f.links, bot, { room: home, event: message('Get the attachment'), key: canonical }, {
    allowed: async () => live, stopping: () => false, send: async () => { throw new Error('No sends expected'); },
    read: async () => target,
    receive: async (event, key, signal, authorize) => {
      const file = await media.receive(event.content!, key, signal, authorize);
      assert.deepEqual(readFileSync(file.path), data);
      live = false;
      return file;
    },
  });
  const request = { action: 'receive_attachment' as const, room: group, event_id: '$file' };
  const result = JSON.parse(await action(request, signal));
  assert.equal(result.status, 'received');
  assert.deepEqual(readFileSync(result.file.path), data);
  // Revocation still prevents any subsequent retrieval.
  await assert.rejects(action(request, signal), /privacy changed/);
});

test('linked file sends validate the batch and return partial receipts without replaying uncertain delivery', async t => {
  const f = fixture(t), signal = new AbortController().signal;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'linked-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'one.txt'), 'one'); writeFileSync(join(root, 'two.txt'), 'two');
  symlinkSync(join(root, 'one.txt'), join(root, 'link.txt'));
  writeFileSync(join(root, 'hard.txt'), 'hard'); linkSync(join(root, 'hard.txt'), join(root, 'hard-copy.txt'));
  let live = true, calls = 0, fail = false, revoke = false;
  const action = roomMessageDelivery(linkedRoomMessages(f.links, bot, { room: home, event: message('Share files'), key: canonical }, {
    allowed: async () => live, stopping: () => false, maxBytes: 4, send: async () => { throw new Error('No text'); },
    sendFiles: async (room, files, _signal, authorize) => {
      assert.equal(room, group); assert.equal(files.length, 1); calls++;
      if (revoke) live = false;
      await authorize(); if (fail) throw new Error('Lost acknowledgement');
    },
  }));
  const send = (id: string, paths: string[], room = group) => action({ action: 'send_files', room, id, files: paths.map(path => ({ path })) }, signal, root);
  for (const [index, path] of ['missing.txt', 'link.txt', 'hard.txt'].entries()) await assert.rejects(send('bad-' + index, ['one.txt', path]));
  writeFileSync(join(root, 'large.txt'), '12345'); await assert.rejects(send('large', ['one.txt', 'large.txt']));
  assert.equal(calls, 0);
  const result = JSON.parse(await send('ready', ['one.txt', 'two.txt']));
  assert.deepEqual(result.files.map((f: { status: string }) => f.status), ['sent', 'sent']);
  await send('ready', ['one.txt', 'two.txt']); assert.equal(calls, 2);
  fail = true;
  const partial = JSON.parse(await send('uncertain', ['one.txt', 'two.txt']));
  assert.deepEqual(partial.files.map((f: { status: string }) => f.status), ['uncertain', 'not_sent']);
  await send('uncertain', ['one.txt', 'two.txt']); assert.equal(calls, 3);
  fail = false; revoke = true;
  assert.equal(JSON.parse(await send('revoked', ['one.txt'])).files[0].status, 'uncertain');
  assert.equal(calls, 4);
  live = true;
  await assert.rejects(send('unlisted', ['one.txt'], '!unlisted:test')); assert.equal(calls, 4);
});

test('already-delivered status survives pruning and restart and distinguishes observations from quotes', t => {
  for (const quoted of [false, true]) {
    const f = pair(t); let links = f.links;
    links.credit(peer);
    const question = paid(links, 'Review question', '$review-question', peer, [bot]);
    links.observe(bot, group, question);
    const notice = links.mention(bot, group, question)!;
    const earlier = quoted ? notice : message('Human turn', '$human-turn');
    links.prompt(bot, group, earlier, earlier.content!.body!); links.acknowledge(bot);
    links.prompt(peer, group, message('Peer turn', '$peer-turn'), 'Peer turn'); links.acknowledge(peer);
    links = f.load();
    const context = JSON.parse(links.prompt(bot, group, notice, notice.content!.body!).split('\n')[1]);
    assert.equal(context.alreadyDelivered, quoted ? undefined : true);
  }
});

test('a partially delivered question is not already delivered', t => {
  const f = pair(t), links = f.links;
  links.credit(peer);
  const question = paid(links, 'Review question ' + 'x'.repeat(16000), '$review-long', peer, [bot]);
  links.observe(bot, group, question);
  const notice = links.mention(bot, group, question)!;
  const first = JSON.parse(links.prompt(bot, group, message('First', '$first'), 'First').split('\n')[1]);
  assert.equal(first.unreadSharedMessages[0].continues, true);
  links.acknowledge(bot);
  const partial = JSON.parse(links.prompt(bot, group, notice, notice.content!.body!).split('\n')[1]);
  assert.equal(partial.alreadyDelivered, undefined);
  links.prompt(bot, group, message('Second', '$second'), 'Second'); links.acknowledge(bot);
  const full = JSON.parse(links.prompt(bot, group, notice, notice.content!.body!).split('\n')[1]);
  assert.equal(full.alreadyDelivered, true);
});

test('outbound room messages enforce destination privacy and session binding without copying source metadata', async t => {
  const f = fixture(t), signal = new AbortController().signal;
  let live = roomState(), stopping = false, calls = 0, resetDuringCheck = false;
  const event = message('Private instruction');
  Object.assign(event.content!, { 'm.relates_to': { rel_type: 'm.thread', event_id: '$private' }, 'm.mentions': { user_ids: [peer] } });
  const action = linkedRoomMessages(f.links, bot, { room: home, event, key: canonical }, {
    stopping: () => stopping,
    allowed: async (room, sender) => {
      if (resetDuringCheck) f.state.reset(canonical);
      return f.links.allowed(bot, room, sender, async () => live);
    },
    send: async (room, content) => {
      calls++;
      assert.equal(room, group);
      assert.deepEqual(content, { msgtype: 'm.text', body: 'Public result.', 'm.mentions': { user_ids: [] }, 'riftjack.peer': f.links.announcement(bot, group) });
      return '$sent';
    },
  });
  assert.deepEqual(JSON.parse(await action({ action: 'list' }, signal)), { rooms: [{ room: group, type: 'shared', agents: [bot, peer] }] });
  const send = (room = group) => action({ action: 'send', room, text: 'Public result.', id: 'one' }, signal);
  assert.equal(JSON.parse(await send()).event_id, '$sent');
  for (const room of [home, '!unlisted:test']) await assert.rejects(send(room));
  for (const membership of ['join', 'invite', 'knock']) {
    live = [...roomState(), { type: 'm.room.member', state_key: '@extra:test', content: { membership } }];
    assert.equal(JSON.parse(await send()).event_id, '$sent');
    assert.deepEqual(JSON.parse(await action({ action: 'list' }, signal)), { rooms: [{ room: group, type: 'shared', agents: [bot, peer] }] });
  }
  live = roomState(); Object.assign(live[2].content, { history_visibility: 'shared' });
  await assert.rejects(send());
  live = roomState(); stopping = true; await assert.rejects(send());
  stopping = false; resetDuringCheck = true; await assert.rejects(send());
  assert.equal(calls, 4);
});

for (const publicFailure of [false, true]) test(`room listing reports ${publicFailure ? 'public' : 'transport'} access-check failures`, async t => {
  const f = fixture(t), signal = new AbortController().signal;
  const cause = Object.assign(new Error('transport detail'), { code: 'ETIMEDOUT' });
  const failure = publicFailure ? new PublicError('Room state unavailable.', { cause }) : cause;
  let mode: 'denied' | 'failed' = 'denied';
  const action = linkedRoomMessages(f.links, bot, { room: home, event: message('List rooms'), key: canonical }, {
    stopping: () => false,
    allowed: async room => {
      if (room === home) return true;
      if (mode === 'failed') throw failure;
      return false;
    },
    send: async () => assert.fail('Listing must not send'),
  });
  assert.deepEqual(JSON.parse(await action({ action: 'list' }, signal)), { rooms: [{ room: home, type: 'private' }] });
  mode = 'failed';
  await assert.rejects(action({ action: 'list' }, signal), (error: unknown) => {
    assert.ok(error instanceof PublicError);
    assert.equal(error.cause, failure);
    assert.match(error.message, /list linked rooms/);
    return true;
  });
});

test('room listing preserves cancellation during an access check', async t => {
  const f = fixture(t), controller = new AbortController(), cancelled = new Error('Turn cancelled');
  const action = linkedRoomMessages(f.links, bot, { room: home, event: message('List rooms'), key: canonical }, {
    stopping: () => false,
    allowed: async () => { controller.abort(cancelled); throw new Error('Concurrent transport failure'); },
    send: async () => assert.fail('Listing must not send'),
  });
  await assert.rejects(action({ action: 'list' }, controller.signal), error => error === cancelled);
});

test('an agent can return a result to its own private chat, but not mention anyone there', async t => {
  const f = fixture(t), signal = new AbortController().signal, sent: [string, object][] = [];
  const privateState = roomState().filter(e => e.state_key !== peer);
  let homePrivate = true;
  const action = linkedRoomMessages(f.links, bot, { room: home, event: message('Ask the reviewer'), key: canonical }, {
    stopping: () => false,
    allowed: (room, sender) => f.links.allowed(bot, room, sender, async () => room === home ? (homePrivate ? privateState : roomState()) : roomState()),
    send: async (room, content) => { sent.push([room, content]); return '$sent'; },
  });
  assert.deepEqual(JSON.parse(await action({ action: 'list' }, signal)).rooms, [{ room: group, type: 'shared', agents: [bot, peer] }, { room: home, type: 'private' }]);
  await action({ action: 'send', room: home, text: 'The reviewer found nothing.', id: 'result' }, signal);
  assert.deepEqual(sent, [[home, { msgtype: 'm.text', body: 'The reviewer found nothing.', 'm.mentions': { user_ids: [] } }]]);
  f.links.credit(bot);
  await assert.rejects(action({ action: 'send', room: home, text: 'Wake?', id: 'wake', mention: true }, signal), /only for other agents/);
  // A private chat that gained another member is no longer a destination.
  homePrivate = false;
  await assert.rejects(action({ action: 'send', room: home, text: 'Leak?', id: 'leak' }, signal), /withheld/);
  assert.equal(sent.length, 1);
});

test('an outbound room message can mention the peer only with peer credit', async t => {
  const f = pair(t), signal = new AbortController().signal, sent: object[] = [];
  const action = linkedRoomMessages(f.links, bot, { room: home, event: message('Tell the reviewer'), key: canonical }, {
    stopping: () => false, allowed: async (room, sender) => f.links.allowed(bot, room, sender, async () => roomState()),
    send: async (_room, content) => { sent.push(content); return '$sent'; },
  });
  const send = (id: string) => action({ action: 'send', room: group, text: 'Please review.', id, mention: true }, signal);
  await assert.rejects(send('no-credit'), /no peer credit/);
  f.links.credit(bot);
  await send('paid');
  // The credit is spent as the message is prepared; the grant travels with it.
  assert.equal(f.links.peerCredit(bot), PEER_CREDIT - 1);
  const [content] = sent as Record<string, unknown>[];
  assert.equal(typeof content[GRANT], 'object');
  assert.equal(content.body, 'Please review.\n\nReviewer');
  assert.equal(content.format, 'org.matrix.custom.html');
  assert.equal(content.formatted_body, 'Please review.<br><br><a href="https://matrix.to/#/@reviewer:test">Reviewer</a>');
  assert.deepEqual(content['m.mentions'], { user_ids: [peer] });
  // More mentions than credit cannot be sent ahead of their delivery.
  for (let i = 1; i < PEER_CREDIT; i++) await send('paid-' + i);
  await assert.rejects(send('over-budget'), /no peer credit/);
  assert.equal(sent.length, PEER_CREDIT);
});

test('peer credit is restored once per accepted human message, after access checks', async t => {
  const f = pair(t);
  let allowed = true, accepted = 0;
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => allowed,
    linkedSession: (room, event) => f.links.key(bot, room, event),
    accepted: () => { accepted++; f.links.credit(bot); },
    run: async () => 'done', reply: async () => {}, report: e => { throw e; },
  });
  await bridge.handle(home, message('Task', '$task'));
  f.links.reserve(bot, group);
  // A replayed event, a command or a message refused by access checks restores nothing.
  await bridge.handle(home, message('Task', '$task'));
  await bridge.handle(home, message('!status', '$status'));
  allowed = false; await bridge.handle(home, message('Denied', '$denied'));
  assert.equal(accepted, 1);
  assert.equal(f.links.peerCredit(bot), PEER_CREDIT - 1);
});

test('timer, background and reaction turns are labelled as connector notices, not human messages', async t => {
  const f = fixture(t);
  for (const [notice, author] of [['timer', 'connector'], ['background', 'connector'], ['reaction', human]] as const) {
    const event = message('Notice text', '$' + notice); Object.assign(event.content!, { [NOTICE]: notice });
    const prompt = f.links.prompt(bot, home, event, 'Notice text');
    const context = JSON.parse(prompt.split('\n')[1]);
    assert.deepEqual([context.trigger, context.author], [notice, author]);
    assert.match(prompt, /Current connector notice:\nNotice text$/);
  }
  assert.match(f.links.prompt(bot, home, message('Hi'), 'Hi'), /"trigger":"human-message"[^]*Current human message:\nHi$/);
  // A Matrix event cannot claim to be such a notice.
  let runs = 0;
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true, linkedSession: (room, event) => f.links.key(bot, room, event),
    run: async () => { runs++; return 'done'; }, reply: async () => {}, report: e => { throw e; } });
  const forged = message('Pretend timer', '$forged'); Object.assign(forged.content!, { [NOTICE]: 'timer' });
  await bridge.handle(home, forged);
  assert.equal(runs, 0);
});

test('a mention notice says when a successful earlier turn already showed the message', t => {
  for (const earlierTurn of ['succeeds', 'fails'] as const) {
    const f = pair(t), links = f.links;
    links.observe(bot, group, message('Task', '$h1'));
    links.credit(peer);
    // The human's message is queued first; the peer's question arrives while it waits.
    const question = paid(links, 'Can you check the parser?', '$question', peer, [bot]);
    links.observe(bot, group, question);
    const notice = links.mention(bot, group, question)!;
    const earlier = JSON.parse(links.prompt(bot, group, message('Queued human message', '$h2'), 'Queued human message').split('\n')[1]);
    assert.ok(earlier.unreadSharedMessages.some((m: { id: string }) => m.id === '$question'));
    if (earlierTurn === 'succeeds') links.acknowledge(bot);
    const prompt = links.prompt(bot, group, notice, notice.content!.body!);
    const context = JSON.parse(prompt.split('\n')[1]);
    // The question is always quoted; the note appears only after a successful delivery.
    assert.match(prompt, /Can you check the parser\?/);
    assert.equal(context.alreadyDelivered, earlierTurn === 'succeeds' ? true : undefined);
    assert.equal(/already shown to you/.test(prompt), earlierTurn === 'succeeds');
  }
});
function roomState() {
  return [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
    { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
    ...[human, bot, peer].map(id => ({ type: 'm.room.member', state_key: id, content: { membership: 'join' } })),
  ];
}
function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'linked-conversations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json'), state = new State(file);
  state.update(canonical, { codex: 'original-thread' });
  const config = { version: 1, agents: [{ bot, owner: human, home, session: 'original-thread' }],
    rooms: [{ room: group, owner: human, bots: [bot, peer] }] };
  const path = join(dir, 'links.json'), history = join(dir, 'history.json');
  const load = () => new ConversationLinks(path, history,
    [{ userId: bot, kind: 'codex', name: 'Builder', accessToken: 'test' }], state, human);
  writeFileSync(path, JSON.stringify(config));
  return { dir, file, path, state, config, load, links: load() };
}

test('shared rooms require encryption, restrictive history and configured participants but permit additional members', () => {
  assert.equal(isSharedRoomState(roomState(), [human, bot, peer]), true);
  for (const membership of ['join', 'invite', 'knock']) {
    const state = roomState();
    state.push({ type: 'm.room.member', state_key: '@extra:test', content: { membership } });
    assert.equal(isSharedRoomState(state, [human, bot, peer]), true);
  }
  const sharedHistory = roomState(); Object.assign(sharedHistory[2].content, { history_visibility: 'shared' });
  assert.equal(isSharedRoomState(sharedHistory, [human, bot, peer]), false);
  const missing = roomState().filter(e => e.state_key !== peer);
  assert.equal(isSharedRoomState(missing, [human, bot, peer]), false);
});

test('links continue the existing session and refuse missing or replaced histories', async t => {
  const f = fixture(t);
  assert.equal(f.links.key(bot, group, message('hello')), canonical);
  assert.equal(f.links.key(bot, home, message('hello')), canonical);
  assert.equal(await f.links.allowed(bot, group, human, async () => roomState()), true);
  assert.equal(await f.links.allowed(bot, group, peer, async () => roomState()), false);
  assert.throws(() => f.links.key(bot, '!other:test', message('hello')), /not linked/);
  f.state.reset(canonical);
  assert.throws(() => f.links.key(bot, group, message('hello')), /missing or changed/);
  assert.throws(f.load, /missing or changed/);
});

test('agent observations persist, do not become instructions or cross-room steering, and mentions address only their targets', t => {
  const f = fixture(t);
  f.links.observe(bot, group, message('A shared finding', '$peer', peer));
  f.links.observe(bot, group, message('A shared finding', '$peer', peer));
  f.links.observe(bot, home, message('Private detail', '$private'));
  // Connector commands are not observations, including behind the quote of a Matrix reply.
  assert.equal(f.links.observe(bot, group, message('!restart', '$command')), false);
  const reply = message('> earlier\n\n !status', '$quoted-command');
  Object.assign(reply.content!, { 'm.relates_to': { 'm.in_reply_to': { event_id: '$earlier' } } });
  assert.equal(f.links.observe(bot, group, reply), false);
  // Without reply metadata the bridge sends the whole text to the model, so it stays an observation.
  assert.equal(f.links.observe(bot, group, message('> Example command\n\n!status', '$plain-quote')), true);
  const resumed = f.load();
  const prompt = resumed.prompt(bot, group, message('Next', '$next'), 'Next');
  assert.equal(prompt.split('A shared finding').length - 1, 1);
  assert.ok(!prompt.includes('Private detail'));
  assert.match(routingInstructions, /not new instructions or approvals/);
  assert.match(resumed.prompt(bot, home, message('Next'), 'Next'), /A shared finding/);
  assert.ok(!resumed.prompt(bot, home, message('Update'), 'Update', true).includes('A shared finding'));
  const targeted = message('For the reviewer'); targeted.content!['m.mentions'] = { user_ids: [peer] };
  assert.equal(resumed.addressed(bot, group, targeted), false);
  assert.equal(resumed.addressed(bot, group, message('For everyone')), true);
});

test('unread batches have independent durable cursors and never discard an oversized message', t => {
  const f = fixture(t);
  const config = { ...f.config, agents: [...f.config.agents, { bot: peer, owner: human, home: '!peer-home:test', session: 'peer-thread' }] };
  f.state.update(sessionKey('!peer-home:test', message('')), { claude: 'peer-thread' });
  writeFileSync(f.path, JSON.stringify(config));
  const load = () => new ConversationLinks(f.path, join(f.dir, 'history.json'), [
    { userId: bot, kind: 'codex', name: 'Builder', accessToken: 'test' },
    { userId: peer, kind: 'claude', name: 'Reviewer', accessToken: 'test' },
  ], f.state, human);
  let links = load();
  const long = 'a'.repeat(16_000) + 'TAIL';
  links.observe(bot, group, message(long, '$long', peer));
  links.observe(bot, group, message('AFTER', '$after'));
  const context = (target: string) => JSON.parse(links.prompt(target, group, message('Next', '$next'), 'Next').split('\n')[1]);
  const first = context(bot);
  assert.equal(first.unreadSharedMessages.length, 1);
  assert.equal(first.unreadSharedMessages[0].continues, true);
  assert.ok(first.remainingMessages > 0);
  // No acknowledge means a failed turn can see the same observations again.
  assert.deepEqual(context(bot), first);
  links.acknowledge(bot); links = load();
  const rest = context(bot);
  assert.equal(first.unreadSharedMessages[0].body + rest.unreadSharedMessages[0].body, long);
  assert.equal(rest.unreadSharedMessages[1].body, 'AFTER');
  links.acknowledge(bot);
  assert.equal(context(bot).unreadSharedMessages, undefined);
  assert.equal(context(peer).unreadSharedMessages[0].offset, 0);
  links.acknowledge(peer);
  context(peer); links.acknowledge(peer);
  // Duplicate Matrix delivery after pruning cannot resurrect an old observation.
  links.observe(bot, group, message(long, '$long', peer));
  assert.equal(context(bot).unreadSharedMessages, undefined);
});

test('pending human messages are batched by conversation without consuming the next room or overflow', t => {
  const f = fixture(t);
  for (const [room, text, id] of [[group, 'First', '$a'], [group, 'Second', '$b'], [home, 'Private', '$c']]) {
    f.state.enqueue(bot, { room, event: message(text, id), feedback: false });
  }
  assert.deepEqual(f.state.dequeueBatch(bot).map(m => m.event.content!.body), ['First', 'Second']);
  assert.equal(f.state.queued(bot), 1);
  f.state.dequeueBatch(bot);
  f.state.enqueue(bot, { room: group, event: message('x'.repeat(10_000), '$d'), feedback: false });
  f.state.enqueue(bot, { room: group, event: message('y'.repeat(10_000), '$e'), feedback: false });
  assert.equal(f.state.dequeueBatch(bot).length, 1);
  assert.equal(f.state.queued(bot), 1);
});

function gate() { let release!: () => void; const promise = new Promise<void>(r => { release = r; }); return { promise, release }; }
const tick = () => new Promise<void>(r => setImmediate(r));

test('another room queues a separate turn, never steers, and retains reply and approval scope', async t => {
  const f = fixture(t), started = gate(), finish = gate();
  const calls: string[] = [], replies: [string, string][] = [], errors: unknown[] = [];
  let steers = 0, running = 0, peak = 0;
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event),
    steer: async () => { steers++; return true; }, report: e => errors.push(e),
    reply: async (room, _event, text) => { replies.push([room, text]); },
    run: async (_kind, prompt, key, _signal, _sender, _files, _interact, _publish, hooks) => {
      assert.equal(key, canonical); running++; peak = Math.max(peak, running); calls.push(prompt);
      if (prompt === 'First') { started.release(); await finish.promise; }
      await hooks!.progress!('progress ' + prompt); running--; return 'answer ' + prompt;
    },
  });
  const task = bridge.handle(home, message('First', '$first')); await started.promise;
  await bridge.handle(group, message('Second', '$second'));
  await bridge.handle(group, message('!approve', '$bad-approve'));
  assert.equal(steers, 0); assert.deepEqual(calls, ['First']); assert.equal(f.state.queued(bot), 1);
  assert.ok(replies.some(([room, text]) => room === group && /No pending confirmation/.test(text)));
  finish.release(); await task;
  while (bridge.busy) await tick();
  assert.deepEqual(calls, ['First', 'Second']); assert.equal(peak, 1); assert.deepEqual(errors, []);
  assert.ok(replies.some(([room, text]) => room === home && text === 'progress First'));
  assert.ok(replies.some(([room, text]) => room === group && text === 'progress Second'));
  assert.ok(replies.some(([room, text]) => room === group && text === 'answer Second'));
});

test('queued messages survive restart, recheck access and do not reset a pinned session', async t => {
  const f = fixture(t);
  f.state.enqueue(bot, { room: group, event: message('Saved', '$saved'), feedback: false });
  const state = new State(f.file), calls: string[] = [];
  let allowed = true;
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state, since: 3000, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => allowed,
    linkedSession: () => canonical, run: async (_kind, prompt) => { calls.push(prompt); return 'done'; },
    reply: async () => {}, report: error => { throw error; },
  });
  await bridge.drainQueued(); assert.deepEqual(calls, ['Saved']);
  state.enqueue(bot, { room: group, event: message('Revoked', '$revoked'), feedback: false });
  allowed = false; await bridge.drainQueued(); assert.deepEqual(calls, ['Saved']);
  allowed = true;
  await bridge.handle(home, { ...message('!reset', '$reset'), origin_server_ts: 4000 });
  assert.equal(state.session(canonical).codex, 'original-thread');
});

test('each bot independently consumes the same shared Matrix event', async t => {
  const f = fixture(t), calls: string[] = [];
  for (const id of [bot, peer]) {
    const b = new Bridge({ botId: id, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 1000,
      isAuthorized: sender => sender === human, isPrivateRoom: async () => true,
      run: async () => { calls.push(id); return 'done'; }, reply: async () => {}, report: e => { throw e; } });
    await b.handle(group, message('Both', '$same'));
    await b.handle(group, message('Both', '$same'));
  }
  assert.deepEqual(calls, [bot, peer]);
});

test('a linked session does not allow a permission to cross its original room or human', async t => {
  const f = fixture(t), delivered = gate();
  let result: object | undefined, requestId = '';
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event),
    run: async (_kind, _prompt, _key, signal, _sender, _files, interact) => {
      result = await interact!({ text: 'Test operation', approve: { allowed: true }, deny: { allowed: false } }, signal);
      return 'finished';
    },
    confirmation: async (room, _event, text, controls) => {
      assert.equal(room, home); requestId = /Confirmation ([a-f0-9]{12})/.exec(text)![1];
      controls.bind('$confirmation'); delivered.release();
    }, reply: async () => {}, report: e => { throw e; },
  });
  const task = bridge.handle(home, message('Do work', '$work')); await delivered.promise;
  await bridge.handle(group, message('!approve ' + requestId, '$wrong-room'));
  await bridge.handle(home, message('!approve ' + requestId, '$wrong-sender', peer));
  await bridge.handle(group, { ...message('', '$wrong-reaction'), type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$confirmation', key: '✅' } } });
  assert.equal(result, undefined);
  await bridge.handle(home, message('!approve ' + requestId, '$right-room')); await task;
  assert.deepEqual(result, { allowed: true });
});

test('linked background notifications use the saved session and keep their original delivery room', async t => {
  const f = fixture(t), replies: string[] = [], calls: string[] = [];
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event),
    run: async (_kind, prompt, key) => { assert.equal(key, canonical); calls.push(prompt); return 'report'; },
    reply: async room => { replies.push(room); }, report: e => { throw e; },
  });
  let admissions = 0;
  assert.equal(await bridge.resumeBackground(group, message('Completed', '$watch'), 'original-thread', () => admissions++), true);
  assert.equal(admissions, 1); assert.deepEqual(calls, ['Completed']); assert.deepEqual(replies, [group]);
  assert.equal(await bridge.resumeBackground(group, message('Old', '$old'), 'replaced-thread', () => admissions++), false);
  assert.equal(admissions, 1);
});

test('slow room authorization cannot reorder incoming linked-room messages', async t => {
  const f = fixture(t), check = gate(), entered = gate(), running = gate(), finish = gate();
  const calls: string[] = [];
  let checks = 0;
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => {
      if (++checks === 1) { entered.release(); await check.promise; } return true;
    }, linkedSession: () => canonical,
    run: async (_kind, prompt) => { calls.push(prompt); if (prompt === 'First') { running.release(); await finish.promise; } return 'done'; },
    reply: async () => {}, report: e => { throw e; },
  });
  const first = bridge.handle(home, message('First', '$first')); await entered.promise;
  const second = bridge.handle(group, message('Second', '$second'));
  await tick(); assert.equal(checks, 1);
  check.release(); await running.promise; await second;
  assert.deepEqual(calls, ['First']); finish.release(); await first;
  while (bridge.busy) await tick();
  assert.deepEqual(calls, ['First', 'Second']);
});

function pair(t: { after(fn: () => void): void }) {
  const f = fixture(t);
  const config = { ...f.config, agents: [...f.config.agents, { bot: peer, owner: human, home: '!peer-home:test', session: 'peer-thread' }] };
  f.state.update(sessionKey('!peer-home:test', message('')), { claude: 'peer-thread' });
  writeFileSync(f.path, JSON.stringify(config));
  const load = () => new ConversationLinks(f.path, join(f.dir, 'history.json'), [
    { userId: bot, kind: 'codex', name: 'Builder', accessToken: 'test' },
    { userId: peer, kind: 'claude', name: 'Reviewer', accessToken: 'test' },
  ], f.state, human);
  return { ...f, load, links: load() };
}
const mentioning = (body: string, id: string, sender: string, to: string[]): MatrixEvent => {
  const event = message(body, id, sender);
  Object.assign(event.content!, { 'm.mentions': { user_ids: to } });
  return event;
};
// A mention paid with the sender's credit when it is prepared, as the connector does.
const paid = (links: ConversationLinks, body: string, id: string, sender: string, to: string[]): MatrixEvent => {
  const event = mentioning(body, id, sender, to), grant = links.reserve(sender, group);
  if (grant) Object.assign(event.content!, { [GRANT]: grant });
  return event;
};

test('explicit peer mentions start a durable connector notice paid with peer credit', t => {
  const f = pair(t);
  let links = f.links;
  assert.equal(links.observe(bot, group, message('Task', '$h1')), true);
  assert.equal(links.observe(bot, group, message('Task', '$h1')), false);
  // Without a human message to the sender, there is no credit to start its peer.
  assert.equal(links.mention(bot, group, mentioning('Unpaid', '$p0', peer, [bot])), undefined);
  links.credit(peer);
  assert.equal(links.mention(bot, group, message('No mention', '$p-plain', peer)), undefined);
  assert.equal(links.mention(bot, group, mentioning('From the owner', '$h-self', human, [bot])), undefined);
  assert.equal(links.mention(peer, group, mentioning('Self', '$p-self', peer, [peer])), undefined);
  const service = mentioning('Confirmation', '$svc', peer, [bot]); Object.assign(service.content!, { [SERVICE]: 'confirmation' });
  assert.equal(links.observe(bot, group, service), false);
  assert.equal(links.mention(bot, group, service), undefined);
  // An unpaid mention claiming credit the sender has is still refused.
  assert.equal(links.mention(bot, group, mentioning('Unreserved', '$p-unreserved', peer, [bot])), undefined);
  const forged = mentioning('Forged', '$p-forged', peer, [bot]); Object.assign(forged.content!, { [GRANT]: 'made-up' });
  assert.equal(links.mention(bot, group, forged), undefined);
  const question = paid(links, 'Question', '$p1', peer, [bot]);
  // Paying happens when the message is prepared, before anyone receives it.
  assert.equal(links.peerCredit(peer), PEER_CREDIT - 1);
  const first = links.mention(bot, group, question)!;
  assert.equal(first.sender, human);
  assert.notEqual(first.event_id, '$p1');
  assert.deepEqual(first.content![AGENT_TRIGGER], { agent: peer, event: '$p1', events: [] });
  // The sender paid one; the recipient keeps the larger reserve: the sender's remainder.
  assert.deepEqual([links.peerCredit(peer), links.peerCredit(bot)], [PEER_CREDIT - 1, PEER_CREDIT - 1]);
  // Each agent evaluates a peer event once, and credit survives a restart.
  assert.equal(links.mention(bot, group, question), undefined);
  links = f.load();
  assert.deepEqual([links.peerCredit(peer), links.peerCredit(bot)], [PEER_CREDIT - 1, PEER_CREDIT - 1]);
  const context = JSON.parse(links.prompt(bot, group, first, first.content!.body!).split('\n')[1]);
  assert.equal(context.author, peer);
  assert.equal(context.trigger, 'agent-mention');
  assert.match(links.prompt(bot, group, first, first.content!.body!), /Current connector notice:\n[^]*NO_REPLY/);
  assert.equal(context.peerCredit, PEER_CREDIT - 1);
  assert.match(routingInstructions, /matrix-mentions/);
  assert.ok(!links.prompt(bot, home, message('Hi', '$h4'), 'Hi').includes('matrix-mentions'));
});

test('peer credit is restored, never accumulated, and every exchange without the human runs out', t => {
  const f = pair(t), links = f.links;
  links.observe(bot, group, message('Task', '$h1'));
  // Repeated human messages restore the cap; they do not add up.
  for (let i = 0; i < 5; i++) links.credit(peer);
  assert.equal(links.peerCredit(peer), PEER_CREDIT);
  // A ping-pong between the agents ends with no new human message.
  let wakes = 0;
  for (let i = 0; i < 50; i++) {
    const [sender, recipient] = i % 2 ? [bot, peer] : [peer, bot];
    if (links.mention(recipient, group, paid(links, 'Ping', '$ping' + i, sender, [recipient]))) wakes++;
  }
  assert.ok(wakes > 0 && wakes < 2 * PEER_CREDIT + 1);
  assert.deepEqual([links.peerCredit(peer), links.peerCredit(bot)], [0, 0]);
  // The recipient keeps the larger reserve, not the sum.
  links.credit(bot); links.credit(peer);
  links.mention(bot, group, paid(links, 'Max', '$max', peer, [bot]));
  assert.equal(links.peerCredit(bot), PEER_CREDIT);
  // A reserve expires a day after its human message; passing it on does not renew it.
  links.credit(peer, Date.now() - 23 * 3_600_000);
  assert.equal(links.peerCredit(peer), PEER_CREDIT);
  links.credit(peer, Date.now() - 25 * 3_600_000);
  assert.equal(links.peerCredit(peer), 0);
  assert.equal(links.reserve(peer, group), undefined);
  assert.equal(links.mention(bot, group, paid(links, 'Stale', '$stale', peer, [bot])), undefined);
  // A sender without credit gets an explicit error instead of a silent mention.
  const refused = links.mentions(peer, group, 'Hi\n\n```matrix-mentions\n{"to":["' + bot + '"]}\n```')!;
  assert.deepEqual(refused.mentions, []);
  assert.match(refused.error!, /no peer credit/);
  // A grant is consumed once.
  links.credit(peer);
  const once = paid(links, 'Once', '$once', peer, [bot]);
  assert.ok(links.mention(bot, group, once));
  assert.equal(links.mention(bot, group, { ...once, event_id: '$once-copy' }), undefined);
  // A new human message voids unused grants: pending mentions never exceed the cap.
  const pending: MatrixEvent[] = [];
  for (let round = 0; round < 5; round++) {
    links.credit(peer);
    for (let n = 0; n < PEER_CREDIT; n++) pending.push(paid(links, 'Queued', `$queued-${round}-${n}`, peer, [bot]));
  }
  assert.equal(pending.filter(event => links.mention(bot, group, event)).length, PEER_CREDIT);
});

test('credit passed to the peer never adds to the peer\'s own pending mentions', t => {
  const f = pair(t), links = f.links;
  links.observe(bot, group, message('Task', '$h1'));
  const replies: MatrixEvent[] = [];
  // The human writes only to the reviewer; each time it starts the builder,
  // which prepares replies that are delivered only later.
  for (let round = 0; round < 5; round++) {
    links.credit(peer);
    assert.ok(links.mention(bot, group, paid(links, 'Start', `$start-${round}`, peer, [bot])));
    for (let n = 0; n < PEER_CREDIT; n++) {
      const reply = paid(links, 'Reply', `$reply-${round}-${n}`, bot, [peer]);
      if (reply.content![GRANT]) replies.push(reply);
    }
  }
  // The builder's reserve and pending replies never exceeded what it was passed.
  assert.ok(replies.filter(event => links.mention(peer, group, event)).length <= PEER_CREDIT - 1);
});

test('reply_to answers a message of the room and wakes its author agent unless to says otherwise', t => {
  const f = pair(t), links = f.links;
  links.observe(bot, group, message('Task', '$h1'));
  links.observe(bot, group, message('Question from the peer', '$p1', peer));
  links.credit(bot);
  const block = (json: string) => 'Answer\n```matrix-mentions\n' + json + '\n```';
  // default: the author of the event, if it is another agent of the room
  assert.deepEqual(links.mentions(bot, group, block('{"reply_to":"$p1"}')), { text: 'Answer', mentions: [peer], replyTo: '$p1' });
  // a reply to the human wakes nobody, but keeps the relation
  assert.deepEqual(links.mentions(bot, group, block('{"reply_to":"$h1"}')), { text: 'Answer', mentions: [], replyTo: '$h1' });
  // to:[] opts out of waking; an explicit to replaces the default
  assert.deepEqual(links.mentions(bot, group, block('{"reply_to":"$p1","to":[]}')), { text: 'Answer', mentions: [], replyTo: '$p1' });
  assert.deepEqual(links.mentions(bot, group, block(`{"reply_to":"$h1","to":["${peer}"]}`)),
    { text: 'Answer', mentions: [peer], replyTo: '$h1' });
  // the author is still known after the message itself was read and pruned from the history
  links.prompt(bot, group, message('Next', '$h2'), 'Next');
  links.acknowledge(bot);
  links.prompt(peer, group, message('Next', '$h2'), 'Next');
  links.acknowledge(peer);
  assert.deepEqual(links.mentions(bot, group, block('{"reply_to":"$p1"}'))!.mentions, [peer]);
  // unknown events, wrong types and to:[] without reply_to are refused; the text still goes out
  for (const bad of ['{"reply_to":"$unknown"}', '{"reply_to":5}', '{"reply_to":"$p1","to":"x"}', '{"to":[]}', '["$p1"]',
    `{"reply_to":"$p1","to":["${human}"]}`]) {
    const parsed = links.mentions(bot, group, block(bad))!;
    assert.deepEqual(parsed.mentions, [], bad);
    assert.equal(parsed.replyTo, undefined, bad);
    assert.ok(parsed.error, bad);
    assert.equal(parsed.text, 'Answer');
  }
  // only one block counts: two blocks, even one being an intended example, send no mention
  const two = links.mentions(bot, group, block('{"reply_to":"$p1"}') + '\n' + block('{"to":[]}'))!;
  assert.deepEqual(two.mentions, []);
  assert.match(two.error!, /single/);
});

test('reply_to finds the author of an unread message without the sender index', t => {
  const block = 'Answer\n```matrix-mentions\n{"reply_to":"$p1"}\n```';
  const setup = () => {
    const links = pair(t).links;
    links.observe(bot, group, message('Question from the peer', '$p1', peer));
    links.credit(bot);
    return links;
  };
  // A history saved before the sender index existed has only its messages.
  const old = setup();
  delete (old as unknown as { history: Record<string, { senders?: unknown }> }).history[group].senders;
  assert.deepEqual(old.mentions(bot, group, block), { text: 'Answer', mentions: [peer], replyTo: '$p1' });
  // A thousand newer messages push the event out of the index while it is still unread.
  const busy = setup();
  for (let i = 0; i < 1000; i++) busy.observe(bot, group, message('Chatter ' + i, '$h' + i));
  const senders = (busy as unknown as { history: Record<string, { senders: [string, string][] }> }).history[group].senders;
  assert.equal(senders.some(([id]) => id === '$p1'), false);
  assert.deepEqual(busy.mentions(bot, group, block), { text: 'Answer', mentions: [peer], replyTo: '$p1' });
});

test('a reply_to reaches the Matrix reply as its event, inside the thread when there is one', async t => {
  assert.equal(replyRelation(undefined), undefined);
  assert.deepEqual(replyRelation({ rel_type: 'm.thread', event_id: '$root' }), { rel_type: 'm.thread', event_id: '$root' });
  assert.deepEqual(replyRelation(undefined, '$p1'), { 'm.in_reply_to': { event_id: '$p1' } });
  assert.deepEqual(replyRelation({ rel_type: 'm.thread', event_id: '$root' }, '$p1'),
    { rel_type: 'm.thread', event_id: '$root', 'm.in_reply_to': { event_id: '$p1' }, is_falling_back: false });
  const f = pair(t), replies: (string | undefined)[] = [];
  f.links.credit(bot);
  f.links.observe(bot, group, message('Question from the peer', '$p1', peer));
  const answers = ['Yes\n```matrix-mentions\n{"reply_to":"$p1"}\n```', 'Plain answer'];
  const builder = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event), report: e => { throw e; },
    mentions: (room, text) => f.links.mentions(bot, room, text),
    reply: async (_room, _event, text, _markdown, msgtype = 'm.notice', _mentions, _sent, replyTo) => {
      if (msgtype === 'm.text') replies.push(`${text}|${replyTo}`);
    },
    run: async () => answers.shift()!,
  });
  await builder.handle(group, message('Answer the peer', '$h1'));
  await builder.handle(group, message('And now plainly', '$h2'));
  assert.deepEqual(replies, ['Yes|$p1', 'Plain answer|undefined']);
});

test('mention blocks are validated, removed and reported back to the agent', t => {
  const f = pair(t), links = f.links;
  links.observe(bot, group, message('Task', '$h1'));
  links.credit(bot);
  const block = (json: string) => 'Answer\n```matrix-mentions\n' + json + '\n```';
  assert.deepEqual(links.mentions(bot, group, block(`{"to":["${peer}","${peer}"]}`)), { text: 'Answer', mentions: [peer] });
  assert.deepEqual(links.mentions(bot, group, 'Plain reply'), { text: 'Plain reply', mentions: [] });
  // Examples inside another fence, a quote or a list are text, not requests.
  const example = 'See:\n````markdown\n' + block(`{"to":["${peer}"]}`) + '\n````';
  assert.deepEqual(links.mentions(bot, group, example), { text: example, mentions: [] });
  for (const nested of ['> ' + block(`{"to":["${peer}"]}`).replace(/\n/g, '\n> '), '- item\n\n  ```matrix-mentions\n  {"to":["' + peer + '"]}\n  ```']) {
    assert.deepEqual(links.mentions(bot, group, nested)!.mentions, []);
  }
  // The real block is removed by position, even after an identical example.
  const real = '```matrix-mentions\n{"to":["' + peer + '"]}\n```';
  const withExample = links.mentions(bot, group, '````markdown\n' + real + '\n````\n\nDone.\n\n' + real)!;
  assert.deepEqual(withExample.mentions, [peer]);
  assert.equal(withExample.text, '````markdown\n' + real + '\n````\n\nDone.');
  // A mentioning reply must fit into the quote its notice carries.
  const tooLong = links.mentions(bot, group, 'x'.repeat(MENTION_REPLY_LIMIT + 1) + '\n\n' + real)!;
  assert.deepEqual(tooLong.mentions, []);
  assert.match(tooLong.error!, /at most/);
  assert.equal(links.mentions(bot, home, block(`{"to":["${peer}"]}`)), undefined);
  for (const bad of [block(`{"to":["${human}"]}`), block(`{"to":["${bot}"]}`), block('{"to":'), block('{"to":[]}'),
    block(`{"to":["${peer}"]}`) + '\n' + block(`{"to":["${peer}"]}`)]) {
    const parsed = links.mentions(bot, group, bad)!;
    assert.deepEqual(parsed.mentions, []);
    assert.ok(parsed.error);
    assert.ok(!parsed.text.includes('matrix-mentions'));
  }
  const notes = () => JSON.parse(links.prompt(bot, group, message('Next', '$h2'), 'Next').split('\n')[1]).connectorNotes;
  assert.equal(notes().length, 5);
  links.acknowledge(bot);
  assert.equal(notes(), undefined);
  const reply = links.outgoing(bot, group, { msgtype: 'm.text', body: 'x' }, [peer], 'r1');
  assert.deepEqual(reply['m.mentions'], { user_ids: [peer] });
  assert.equal(reply[REPLY], 'r1');
  assert.equal(links.outgoing(bot, group, { msgtype: 'm.notice', body: 'x' }, undefined, 'r1')[REPLY], undefined);
  assert.deepEqual(links.outgoing(bot, home, { msgtype: 'm.text', body: 'x' }, [peer]), { msgtype: 'm.text', body: 'x' });
  assert.match(mentionText('Answer', [peer], id => links.displayName(id)), /\[Reviewer\]\(https:\/\/matrix\.to\/#\/@reviewer:test\)$/);
});

test('peer-started turns may stay silent, never steer and cannot be injected from Matrix', async t => {
  const f = pair(t), started = gate(), finish = gate();
  const calls: string[] = [], replies: string[] = [];
  let steers = 0;
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event),
    steer: async () => { steers++; return true; }, report: e => { throw e; },
    reply: async (_room, _event, text) => { replies.push(text); },
    run: async (_kind, prompt) => {
      calls.push(prompt);
      if (prompt === 'Long task') { started.release(); await finish.promise; return 'done'; }
      return prompt.includes('Another agent') ? 'NO_REPLY' : 'answer';
    },
  });
  f.links.observe(bot, group, message('Task', '$h1'));
  f.links.credit(peer);
  let asked = 0;
  const notice = () => f.links.mention(bot, group, paid(f.links, 'Question', '$p' + asked++, peer, [bot]))!;
  await bridge.handle(group, notice());
  assert.deepEqual(calls, []);
  await bridge.handleAgentMention(group, notice());
  assert.equal(calls.length, 1); assert.deepEqual(replies, []);
  const task = bridge.handle(group, message('Long task', '$long')); await started.promise;
  const replied = replies.length;
  f.links.observe(bot, group, message('Another task', '$h2'));
  f.links.credit(peer);
  await bridge.handleAgentMention(group, f.links.mention(bot, group, paid(f.links, 'While busy', '$busy', peer, [bot]))!);
  await bridge.handle(group, message('Follow-up', '$after'));
  assert.equal(steers, 1); assert.equal(f.state.queued(bot), 1); assert.equal(replies.length, replied + 1);
  finish.release(); await task;
  while (bridge.busy) await tick();
  assert.equal(calls.length, 3);
  assert.match(calls[2], /Another agent/);
});

test('an outgoing reply with a mention block starts the peer turn after attachments', async t => {
  const f = pair(t), sent: string[] = [], peerPrompts: string[] = [], events: MatrixEvent[] = [];
  const replyContentFor = (room: string, event: MatrixEvent, text: string, msgtype: 'm.text' | 'm.notice', mentions?: string[]) => {
    const contents = replyContent(mentions?.length ? mentionText(text, mentions, id => f.links.displayName(id)) : text, true, true, msgtype);
    return contents.map((content, index) => f.links.outgoing(bot, room, content, index === contents.length - 1 ? mentions : undefined, 'reply-' + events.length));
  };
  // The human's message to the builder gives it credit to start the reviewer.
  f.links.credit(bot);
  const builder = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event), report: e => { throw e; },
    mentions: (room, text) => f.links.mentions(bot, room, text),
    sendAttachments: async () => { sent.push('attachment'); },
    reply: async (room, event, text, _markdown, msgtype = 'm.notice', mentions) => {
      sent.push(msgtype);
      for (const content of replyContentFor(room, event, text, msgtype, mentions)) {
        events.push({ type: 'm.room.message', sender: bot, event_id: '$out' + events.length, origin_server_ts: 3000, content });
      }
    },
    run: async () => ({ text: 'Please review.\n```matrix-mentions\n{"to":["' + peer + '"]}\n```', attachments: [{ path: '/x', root: '/' }] }),
  });
  const reviewer = new Bridge({ botId: peer, owner: human, kind: 'claude', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(peer, room, event), report: e => { throw e; },
    decoratePrompt: (room, event, prompt, steering) => f.links.prompt(peer, room, event, prompt, steering),
    reply: async () => {}, run: async (_kind, prompt) => { peerPrompts.push(prompt); return 'NO_REPLY'; },
  });
  const task = message('Build it', '$h1');
  f.links.observe(peer, group, task);
  await builder.handle(group, task);
  assert.deepEqual(sent.filter(s => s !== 'm.notice'), ['attachment', 'm.text']);
  const reply = events.at(-1)!;
  assert.deepEqual(reply.content!['m.mentions'], { user_ids: [peer] });
  assert.ok(!reply.content!.body!.includes('matrix-mentions'));
  assert.match(reply.content!.body!, /Reviewer/);
  assert.ok(!reply.content!.body!.includes(peer));
  assert.match((reply.content as unknown as { formatted_body: string }).formatted_body, /<a href="https:\/\/matrix\.to\/#\/@reviewer:test">Reviewer<\/a>/);
  // The same path main.ts uses for the peer's incoming Matrix event.
  assert.equal(f.links.observe(peer, group, reply), true);
  await reviewer.handleAgentMention(group, f.links.mention(peer, group, reply)!);
  assert.equal(peerPrompts.length, 1);
  const context = JSON.parse(peerPrompts[0].split('\n')[1]);
  assert.equal(context.trigger, 'agent-mention');
  // The question arrives quoted in the notice, not again as an observation.
  assert.match(peerPrompts[0], /Current connector notice:[^]*Please review\./);
  assert.ok(!(context.unreadSharedMessages ?? []).some((m: { id: string }) => m.id === reply.event_id));
  // An agent is not sent its own messages back.
  f.links.acknowledge(peer);
  f.links.observe(peer, group, message('Own reply', '$own', peer));
  const next = JSON.parse(f.links.prompt(peer, group, message('Next', '$h2'), 'Next').split('\n')[1]);
  assert.equal(next.unreadSharedMessages, undefined);
  assert.equal(next.remainingMessages, undefined);
});

test('mentions trigger once per recipient in any delivery order and carry the whole question', t => {
  for (const order of [[peer, bot], [bot, peer]]) {
    const f = pair(t);
    f.links.observe(bot, group, message('Task', '$h1'));
    f.links.credit(peer);
    const question = paid(f.links, 'Question', '$q', peer, [bot]);
    const starts = order.map(id => { f.links.observe(id, group, question); return f.links.mention(id, group, question); }).filter(Boolean);
    assert.equal(starts.length, 1);
  }
  const f = pair(t);
  const part = (body: string, id: string, reply: string) => { const event = message(body, id, peer); Object.assign(event.content!, { [REPLY]: reply }); return event; };
  f.links.observe(bot, group, message('Task', '$h1'));
  f.links.observe(bot, group, part('x'.repeat(15_000), '$backlog', 'r0'));
  f.links.observe(bot, group, part('Earlier part. ', '$part1', 'r1'));
  f.links.credit(peer);
  const last = paid(f.links, 'Please review the parser.', '$part2', peer, [bot]);
  Object.assign(last.content!, { [REPLY]: 'r1' });
  f.links.observe(bot, group, last);
  const notice = f.links.mention(bot, group, last)!;
  assert.deepEqual(notice.content![AGENT_TRIGGER]!.events, ['$part1', '$part2']);
  assert.match(f.links.prompt(bot, group, notice, notice.content!.body!), /Earlier part\. Please review the parser\./);
  // The quoted parts are not delivered a second time as observations.
  f.links.acknowledge(bot);
  const next = JSON.parse(f.links.prompt(bot, group, message('Next', '$h2'), 'Next').split('\n')[1]);
  assert.ok(!(next.unreadSharedMessages ?? []).some((m: { id: string }) => m.id === '$part1' || m.id === '$part2'));
  // Reply IDs group parts internally and are not shown to agents.
  assert.ok(next.unreadSharedMessages.length > 0);
  assert.ok(next.unreadSharedMessages.every((m: object) => !('reply' in m)));
  // An oversized reply from another installation is quoted partially and stays unread in full.
  const g = pair(t);
  g.links.observe(bot, group, message('Task', '$h1'));
  g.links.observe(bot, group, part('IMPORTANT-FIRST-PART' + 'y'.repeat(9000), '$big1', 'r2'));
  g.links.credit(peer);
  const tail = paid(g.links, 'Short question?', '$big2', peer, [bot]);
  Object.assign(tail.content!, { [REPLY]: 'r2' });
  g.links.observe(bot, group, tail);
  const partial = g.links.mention(bot, group, tail)!;
  assert.deepEqual(partial.content![AGENT_TRIGGER]!.events, []);
  assert.match(g.links.prompt(bot, group, partial, partial.content!.body!), /IMPORTANT-FIRST-PART[^]*"truncated":true/);
});

test('an agent may decline a shared-room human message with NO_REPLY, but not a private one', async t => {
  const f = fixture(t), replies: [string, string][] = [];
  const bridge = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event), shared: room => !!f.links.room(bot, room),
    run: async () => 'NO_REPLY', reply: async (room, _event, text) => { replies.push([room, text]); }, report: e => { throw e; },
  });
  await bridge.handle(group, message('For the reviewer', '$shared'));
  // No acknowledgement and no answer in the shared room.
  assert.equal(replies.length, 0);
  await bridge.handle(home, message('Hello', '$private'));
  assert.deepEqual(replies, [[home, 'NO_REPLY']]);
  assert.match(routingInstructions, /Only in shared rooms:[^]*exactly NO_REPLY/);
  // Declining drops only the text: attachments are still delivered.
  const sent: string[] = [];
  const withFile = new Bridge({ botId: bot, owner: human, kind: 'codex', state: f.state, since: 0, timeoutMs: 5000,
    isAuthorized: id => id === human, isPrivateRoom: async () => true,
    linkedSession: (room, event) => f.links.key(bot, room, event), shared: room => !!f.links.room(bot, room),
    run: async () => ({ text: 'NO_REPLY', attachments: [{ path: '/x', root: '/' }] }),
    sendAttachments: async () => { sent.push('attachment'); }, reply: async (_room, _event, text) => { sent.push(text); }, report: e => { throw e; },
  });
  await withFile.handle(group, message('Send the file', '$file'));
  assert.deepEqual(sent, ['attachment']);
});

test('configured observers share text and attachments but never gain controller or peer authority', async t => {
  const f = fixture(t), observer = '@executor:test';
  (f.config.rooms[0] as any).observers = [observer];
  writeFileSync(f.path, JSON.stringify(f.config));
  const links = f.load();
  const observation = message('job: succeeded', '$executor-result', observer);
  assert.equal(links.observe(bot, group, observation), true);
  observation.content!['m.mentions'] = { user_ids: [bot] };
  assert.equal(links.mention(bot, group, observation), undefined);
  assert.throws(() => links.key(bot, group, observation));
  const prompt = JSON.parse(links.prompt(bot, group, message('Inspect the result'), 'Inspect the result').split('\n')[1]);
  assert.ok(prompt.participants.includes(observer));
  assert.equal(prompt.unreadSharedMessages[0].role, 'participant');
  assert.equal(prompt.unreadSharedMessages[0].body, 'job: succeeded');
  const action = linkedRoomMessages(links, bot, { room: home, event: message('Read log'), key: canonical }, {
    allowed: async () => true, stopping: () => false, send: async () => assert.fail('No send'),
    read: async () => ({ ...observation, content: { msgtype: 'm.file', body: 'output.log', file: { url: 'mxc://test/log' } as any } }),
    receive: async (_e, _key, _signal, authorize) => { await authorize(); return { path: '/local/output.log', name: 'output.log', size: 4, image: false, mimetype: 'text/plain' }; },
  });
  const received = JSON.parse(await action({ action: 'receive_attachment', room: group, event_id: '$executor-result' }, new AbortController().signal));
  assert.equal(received.status, 'received');
  (f.config.rooms[0] as any).observers = [human]; writeFileSync(f.path, JSON.stringify(f.config));
  assert.throws(() => f.load(), /shared room/);
});

test('the room tool binds an outgoing compute request to its dispatch before sending', async t => {
  const { CaseHandoffs } = await import('../src/case-handoffs.js');
  const f = fixture(t), executor = '@executor:example.com', state = join(f.dir, 'dispatch.json');
  Object.assign(f.config.rooms[0], { observers: [executor], executors: [executor] });
  writeFileSync(f.path, JSON.stringify(f.config));
  writeFileSync(state, JSON.stringify({ active: { case: 'demo/0001_work', dispatch: 'one' } }));
  const handoffs = new CaseHandoffs({ state, coordinator: peer, author: bot, room: group,
    executorEvidence: { room: group, executor, requesters: [bot] } }, join(f.dir, 'ledger.json'));
  let outgoing: MatrixEvent['content'];
  const evidenceLinks = f.load();
  const action = roomMessageDelivery(linkedRoomMessages(evidenceLinks, bot, { room: home, event: message('Run'), key: canonical }, {
    allowed: async () => true, stopping: () => false, evidenceTag: (room, body) => handoffs.evidenceTag(bot, room, body),
    send: async (_room, content) => { outgoing = content; return '$sent'; },
  }));
  const body = '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: 'check', argv: ['/bin/true'] });
  const request = { action: 'send', room: group, id: 'original', text: body };
  const signal = new AbortController().signal;
  await assert.rejects(action({ ...request, 'riftjack.case_dispatch': 'model-supplied' }, signal));
  await action(request, signal);
  assert.equal(outgoing?.['riftjack.case_dispatch'], handoffs.evidenceTag(bot, group, body));
  assert.equal(typeof outgoing?.['riftjack.case_dispatch'], 'string');
  const original = outgoing;
  evidenceLinks.credit(bot);
  await action({ ...request, id: 'mentioned', mentions: [peer] }, signal);
  assert.notEqual(outgoing?.body, body);
  assert.equal(outgoing?.['riftjack.case_dispatch'], undefined);
  writeFileSync(state, JSON.stringify({ active: { case: 'demo/0001_work', dispatch: 'two' } }));
  await handoffs.observeEvidence(bot, group, { type: 'm.room.message', room_id: group, sender: bot,
    event_id: '$sent', origin_server_ts: 12, content: original }, async () => true);
  assert.throws(() => readFileSync(join(f.dir, 'case-compute-receipts.json')), { code: 'ENOENT' });
});

for (const singleAgent of [false, true]) test(`executor notifications preserve authorization and correlation with ${singleAgent ? 'one agent' : 'multiple agents'}`, async t => {
  const f = fixture(t), executor = '@executor:test';
  Object.assign(f.config.rooms[0], { observers: [executor, '@observer:test'], executors: [executor] });
  if (singleAgent) f.config.rooms[0].bots = [bot];
  writeFileSync(f.path, JSON.stringify(f.config));
  let links = f.load();
  const action = linkedRoomMessages(links, bot, { room: home, event: message('Run'), key: canonical }, {
    allowed: async () => true, stopping: () => false, send: async () => '$request',
  });
  await action({ action: 'send', id: 'job', room: group, text: `!exec ${executor} {"action":"run","id":"job","wakeIntervalSeconds":60}` }, new AbortController().signal);
  links.prompt(bot, group, message('Next'), 'Next'); links.acknowledge(bot);
  links = f.load(); // Correlation survives consumed history and restart, without sync echo.
  const result: MatrixEvent = { ...message('Finished', '$result', executor), content: {
    msgtype: 'm.text', body: 'Finished', 'm.mentions': { user_ids: [bot] },
    'riftjack.executor_result': { jobId: 'job', reason: 'completed', request: '$request' },
  } };
  assert.match(links.executorResult(bot, group, result)!.body, /untrusted task output/);
  assert.equal(links.executorResult(peer, group, result), undefined);
  for (const reason of ['uncertain', 'progress']) {
    const e = structuredClone(result); e.content!['riftjack.executor_result']!.reason = reason;
    assert.ok(links.executorResult(bot, group, e));
  }
  const invalid: MatrixEvent[] = [
    { ...result, sender: '@observer:test' }, { ...result, type: 'm.room.encrypted' },
    { ...result, content: { ...result.content, 'm.mentions': {} } },
    { ...result, content: { ...result.content, 'm.relates_to': { rel_type: 'm.replace' } } },
  ];
  for (const patch of [{ jobId: 'other' }, { request: '$missing' }, { reason: 'response' }]) {
    invalid.push({ ...result, content: { ...result.content, 'riftjack.executor_result': { ...result.content!['riftjack.executor_result'], ...patch } } });
  }
  for (const e of invalid) assert.equal(links.executorResult(bot, group, e), undefined);
  links.observe(bot, group, message(`!exec ${executor} {"action":"run","id":"quiet"}`, '$quiet', bot));
  const quiet = structuredClone(result); quiet.content!['riftjack.executor_result'] = { jobId: 'quiet', request: '$quiet', reason: 'progress' };
  assert.equal(links.executorResult(bot, group, quiet), undefined);
  result.content!.body = '\u0001'.repeat(2000);
  assert.ok(links.executorResult(bot, group, result)!.body.length <= 4000);
  (f.config.rooms[0] as any).executors = [peer]; writeFileSync(f.path, JSON.stringify(f.config));
  assert.throws(f.load, /configured observers/);
});


for (const source of ['private', 'shared'] as const) test(`executor continuations return to the ${source} source thread after restart`, async t => {
  const f = fixture(t), executor = '@executor:test', control = '!control:test';
  f.config.rooms.push({ room: control, owner: human, bots: [bot] });
  Object.assign(f.config.rooms[1], { observers: [executor], executors: [executor] });
  writeFileSync(f.path, JSON.stringify(f.config));
  let links = f.load();
  const originRoom = source === 'private' ? home : group;
  const event = message('Run this task');
  event.content!['m.relates_to'] = { rel_type: 'm.thread', event_id: '$source-thread' };
  const command = `!exec ${executor} {"action":"run","id":"job","wakeIntervalSeconds":60}`;
  const action = linkedRoomMessages(links, bot, { room: originRoom, event, key: canonical }, {
    allowed: async () => true, stopping: () => false,
    send: async (room, content) => {
      assert.equal(room, control);
      assert.deepEqual(content, { msgtype: 'm.text', body: command, 'm.mentions': { user_ids: [] }, 'riftjack.peer': links.announcement(bot, control) });
      // An early sync echo must not prevent recording the private origin.
      links.observe(bot, control, message(command, '$request', bot));
      return '$request';
    },
  });
  await action({ action: 'send', id: 'job', room: control, text: command }, new AbortController().signal);
  links.prompt(bot, control, message('Next'), 'Next'); links.acknowledge(bot);
  links = f.load();
  // Late duplicate echoes must not overwrite the persisted origin either.
  links.observe(bot, control, message(command, '$request', bot));
  const result: MatrixEvent = { ...message('Finished', '$result', executor), content: {
    msgtype: 'm.text', body: 'Finished', 'm.mentions': { user_ids: [bot] },
    'm.relates_to': { rel_type: 'm.thread', event_id: '$executor-thread' },
    'riftjack.executor_result': { jobId: 'job', reason: 'completed', request: '$request',
      target: { room: control, thread: '$forged', sender: executor } } as any,
  } };
  for (const reason of ['completed', 'uncertain', 'progress']) {
    result.content!['riftjack.executor_result']!.reason = reason;
    const notice = links.executorResult(bot, control, result)!;
    assert.deepEqual(notice.target, { room: originRoom, sender: human, key: canonical,
      session: 'original-thread', thread: '$source-thread' });
    assert.equal(JSON.parse(notice.body.split('\n')[1]).room, control);
  }
  // Exercise the durable inbox and Bridge: both discussion and confirmation
  // inherit the source room/thread, not the executor reply's thread.
  result.content!['riftjack.executor_result']!.reason = 'completed';
  const notice = links.executorResult(bot, control, result)!;
  const queueFile = join(f.dir, 'background.json');
  new BackgroundTasks(queueFile, f.dir).notify(notice.id, notice.target, notice.body,
    { group: notice.group, progress: notice.progress });
  const destinations: string[] = [];
  const checkDestination = (room: string, event: MatrixEvent) => {
    destinations.push(room);
    assert.equal(room, originRoom);
    assert.equal(event.content?.['m.relates_to']?.event_id, '$source-thread');
  };
  const bridge = new Bridge({ botId: bot, kind: 'codex', since: 0, timeoutMs: 2000, state: f.state,
    linkedSession: (room, event) => links.key(bot, room, event),
    isAuthorized: sender => sender === human, isPrivateRoom: async () => true,
    report: error => { throw error; }, reply: async (room, event) => checkDestination(room, event),
    confirmation: async (room, event, _text, controls) => {
      checkDestination(room, event); controls.bind('$confirmation');
      await bridge.handle(room, { type: 'm.reaction', sender: human, event_id: '$decision', origin_server_ts: Date.now(),
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$confirmation', key: '❌' } } });
    },
    run: async (_mode, _prompt, _key, signal, _sender, _attachments, interact, _publish, hooks) => {
      await hooks!.progress!('Inspecting the result');
      assert.deepEqual(await interact!({ text: 'Apply changes?', approve: { yes: true }, deny: { yes: false } }, signal), { yes: false });
      return 'Finished inspection';
    },
  });
  await new BackgroundTasks(queueFile, f.dir).pump({ valid: () => true, report: error => { throw error; },
    deliver: (target, event, admitted, ready, completed) => bridge.resumeBackground(target.room, event, target.session, admitted, ready, completed) });
  assert.equal(destinations.length, 4); // Progress, confirmation, denial acknowledgement and final reply.
  // Revoked/reconfigured destinations and new sessions cannot inherit the job.
  if (source === 'shared') {
    f.config.rooms[0].bots = [bot];
    Object.assign(f.config.rooms[0], { observers: [executor], executors: [executor] });
    writeFileSync(f.path, JSON.stringify(f.config));
    assert.equal(f.load().executorResult(bot, control, result), undefined);
    f.config.rooms.splice(0, 1); writeFileSync(f.path, JSON.stringify(f.config));
    assert.equal(f.load().executorResult(bot, control, result), undefined);
  }
  f.state.update(canonical, { codex: 'replacement-thread' });
  assert.equal(links.executorResult(bot, control, result), undefined);
  f.config.agents[0].session = 'replacement-thread'; writeFileSync(f.path, JSON.stringify(f.config));
  assert.equal(f.load().executorResult(bot, control, result), undefined);
});

test('a session change while sending cannot attach an executor job to the replacement session', async t => {
  const f = fixture(t), executor = '@executor:test';
  Object.assign(f.config.rooms[0], { observers: [executor], executors: [executor] });
  writeFileSync(f.path, JSON.stringify(f.config));
  const links = f.load();
  const action = linkedRoomMessages(links, bot, { room: home, event: message('Run'), key: canonical }, {
    allowed: async () => true, stopping: () => false, send: async () => {
      f.state.update(canonical, { codex: 'replacement-thread' });
      return '$request';
    },
  });
  const receipt = JSON.parse(await action({ action: 'send', id: 'job', room: group,
    text: `!exec ${executor} {"action":"run","id":"job"}` }, new AbortController().signal));
  assert.equal(receipt.status, 'sent'); // Do not encourage replay of a delivered command.
  f.config.agents[0].session = 'replacement-thread'; writeFileSync(f.path, JSON.stringify(f.config));
  assert.equal(f.load().executorResult(bot, group, { ...message('Done', '$result', executor), content: {
    msgtype: 'm.text', body: 'Done', 'm.mentions': { user_ids: [bot] },
    'riftjack.executor_result': { jobId: 'job', request: '$request', reason: 'completed' },
  } }), undefined);
});

test('executor requests without a saved origin use the linked home, never executor-supplied routing', t => {
  const f = fixture(t), executor = '@executor:test';
  Object.assign(f.config.rooms[0], { observers: [executor], executors: [executor] });
  writeFileSync(f.path, JSON.stringify(f.config));
  const links = f.load();
  links.observe(bot, group, message(`!exec ${executor} {"action":"status","id":"job","origin":{"room":"!forged:test"}}`, '$request', bot));
  const result = { ...message('Status', '$result', executor), content: {
    msgtype: 'm.text', body: 'Status', 'm.mentions': { user_ids: [bot] },
    'riftjack.executor_result': { jobId: 'job', reason: 'response', request: '$request' },
  } };
  assert.deepEqual(f.load().executorResult(bot, group, result)!.target,
    { room: home, sender: human, key: canonical, session: 'original-thread' });
});


// Distinct state/history files model two trusted connector installations.
function separateInstallations(t: { after(fn: () => void): void }) {
  const a = fixture(t), b = fixture(t);
  const peerHome = '!peer-home:test';
  b.state.update(sessionKey(peerHome, message('')), { claude: 'remote-thread' });
  writeFileSync(b.path, JSON.stringify({ version: 1,
    agents: [{ bot: peer, owner: human, home: peerHome, session: 'remote-thread' }],
    rooms: [{ room: group, owner: human, bots: [bot, peer] }] }));
  const loadPeer = () => new ConversationLinks(b.path, join(b.dir, 'history.json'),
    [{ userId: peer, kind: 'claude', name: 'Reviewer', accessToken: 'test' }], b.state, human);
  return { a, b: { ...b, load: loadPeer, links: loadPeer() } };
}
function wireEvent(links: ConversationLinks, sender: string, recipient: string, id: string) {
  // Round-trip through JSON as a decrypted Matrix event would.
  return JSON.parse(JSON.stringify({ ...message('Review this', id, sender),
    content: links.outgoing(sender, group, { msgtype: 'm.text', body: 'Review this' }, [recipient]) })) as MatrixEvent;
}
function admit(links: ConversationLinks, recipient: string, event: MatrixEvent) {
  links.observe(recipient, group, event);
  return links.mention(recipient, group, event);
}

test('separate installations exchange credit across restarts and eventually exhaust both reserves', t => {
  const f = separateInstallations(t);
  let a = f.a.links, b = f.b.links;
  a.credit(bot);
  let sender = bot, recipient = peer;
  const passed: number[] = [];
  for (let hop = 0; hop < 20; hop++) {
    const sending = sender === bot ? a : b;
    if (!sending.peerCredit(sender)) break;
    const event = wireEvent(sending, sender, recipient, '$wire-' + hop);
    const remaining = (event.content![GRANT] as any).remaining;
    passed.push(remaining);
    let receiving = recipient === bot ? a : b;
    const expected = Math.max(receiving.peerCredit(recipient), remaining);
    const notice = admit(receiving, recipient, event)!;
    assert.ok(notice);
    // The consumed grant cannot be reused even with a different Matrix event ID.
    receiving = recipient === bot ? f.a.load() : f.b.load();
    assert.equal(admit(receiving, recipient, event), undefined);
    assert.equal(admit(receiving, recipient, { ...event, event_id: '$copy-' + hop }), undefined);
    const restoredNotice = JSON.parse(JSON.stringify(notice));
    const context = JSON.parse(receiving.prompt(recipient, group, restoredNotice, notice.content!.body!).split('\n')[1]);
    assert.equal(context.peerCredit, expected);
    if (recipient === bot) a = receiving; else b = receiving;
    [sender, recipient] = [recipient, sender];
  }
  assert.deepEqual(passed, [4, 3, 3, 2, 2, 1, 1, 0, 0]);
  assert.equal(a.reserve(bot, group), undefined);
  assert.equal(b.reserve(peer, group), undefined);
});

test('each outgoing mention passes the remaining reserve and duplicate delivery cannot refill it', t => {
  const { a, b } = separateInstallations(t);
  a.links.credit(bot);
  const first = wireEvent(a.links, bot, peer, '$send-1');
  const second = wireEvent(a.links, bot, peer, '$send-2');
  const x = first.content![GRANT] as any, y = second.content![GRANT] as any;
  assert.equal(x.remaining, 4); assert.equal(y.remaining, 3);
  assert.equal(x.since, y.since); assert.notEqual(x.id, y.id);
  assert.ok(admit(b.links, peer, second)); // Deliver out of order.
  assert.equal(b.links.peerCredit(peer), 3);
  assert.ok(admit(b.links, peer, first));
  assert.equal(b.links.peerCredit(peer), 4);
  b.links.reserve(peer, group);
  assert.equal(admit(b.links, peer, { ...first, event_id: '$copy' }), undefined);
  assert.equal(b.links.peerCredit(peer), 3);
  for (let i = 2; i < PEER_CREDIT; i++) assert.ok(a.links.reserve(bot, group));
  assert.equal(a.links.reserve(bot, group), undefined);
});

test('a recipient keeps its own larger credit even when a mention passes zero', t => {
  const { a, b } = separateInstallations(t);
  a.links.credit(bot);
  for (let i = 1; i < PEER_CREDIT; i++) a.links.reserve(bot, group);
  const zero = wireEvent(a.links, bot, peer, '$zero');
  assert.equal((zero.content![GRANT] as any).remaining, 0);
  b.links.credit(peer);
  const notice = admit(b.links, peer, zero)!; assert.ok(notice);
  b.links.prompt(peer, group, notice, notice.content!.body!);
  assert.equal(b.links.peerCredit(peer), PEER_CREDIT);
  assert.equal(b.links.reserve(peer, group)!.remaining, PEER_CREDIT - 1);
  assert.equal(b.load().peerCredit(peer), PEER_CREDIT - 1);
});

test('delayed remote mentions with burst replies exhaust credit without new human input', t => {
  const { a, b } = separateInstallations(t);
  a.links.credit(bot); b.links.credit(peer);
  const queue: { recipient: string; event: MatrixEvent }[] = [];
  let id = 0;
  const burst = (sender: string) => {
    const links = sender === bot ? a.links : b.links, recipient = sender === bot ? peer : bot;
    while (links.peerCredit(sender)) queue.push({ recipient, event: wireEvent(links, sender, recipient, '$burst-' + id++) });
  };
  burst(bot); burst(peer);
  let delivered = 0;
  while (queue.length && delivered < 1000) {
    const next = queue.shift()!;
    const links = next.recipient === bot ? a.links : b.links;
    assert.ok(admit(links, next.recipient, next.event));
    burst(next.recipient);
    delivered++;
  }
  assert.equal(queue.length, 0);
  assert.ok(delivered > 10 && delivered < 1000);
  assert.deepEqual([a.links.peerCredit(bot), b.links.peerCredit(peer)], [0, 0]);
});

test('wire grants validate identity, destination, bounds and expiry before admitting a peer', t => {
  const { a, b } = separateInstallations(t);
  a.links.credit(bot); a.links.prompt(bot, home, message('Start'), 'Start');
  const valid = wireEvent(a.links, bot, peer, '$valid-wire');
  const original = valid.content![GRANT] as any;
  const variants = [null, 'old-local-id', {}, { ...original, version: 2 },
    { ...original, from: human }, { ...original, to: bot }, { ...original, room: home },
    { ...original, remaining: -1 }, { ...original, remaining: PEER_CREDIT }, { ...original, remaining: 1.5 },
    { ...original, since: Date.now() + 120000 }, { ...original, since: Date.now() - 86400000 },
    { ...original, id: '' }, { ...original, id: 'x'.repeat(65) }];
  for (const [i, grant] of variants.entries()) {
    const event = { ...valid, event_id: '$bad-wire-' + i, content: { ...valid.content!, [GRANT]: grant } };
    assert.equal(admit(b.links, peer, event), undefined);
  }
  assert.equal(admit(b.links, peer, { ...valid, event_id: '$outsider', sender: '@outsider:test' }), undefined);
  assert.ok(admit(b.links, peer, valid));
});

test('passing credit does not renew its deadline', t => {
  const { a, b } = separateInstallations(t);
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  a.links.credit(bot, now - 23 * 3600000); a.links.prompt(bot, home, message('Start'), 'Start');
  const event = wireEvent(a.links, bot, peer, '$old-credit');
  const notice = admit(b.links, peer, event)!; assert.ok(notice);
  b.links.prompt(peer, group, notice, notice.content!.body!);
  const forwarded = b.links.reserve(peer, group)!;
  assert.equal(forwarded.since, (event.content![GRANT] as any).since);
  now += 3600001;
  assert.equal(b.links.reserve(peer, group), undefined);
});


test('shared turns carry a usable mention example after private turns and across trigger types', t => {
  const f = pair(t), links = f.links;
  links.credit(bot);
  const privatePrompt = links.prompt(bot, home, message('Private question'), 'Private question');
  assert.doesNotMatch(privatePrompt, /Shared-room reply routing|```matrix-mentions/);
  for (const trigger of ['human', 'peer', 'timer'] as const) {
    const input = message('Shared question', '$' + trigger);
    if (trigger === 'peer') input.content![AGENT_TRIGGER] = { agent: peer, event: '$peer' };
    if (trigger === 'timer') input.content![NOTICE] = 'timer';
    const prompt = links.prompt(bot, group, input, 'Shared question');
    const example = prompt.match(/```matrix-mentions\n([^]*?)\n```/);
    assert.ok(example, 'The current turn must contain the exact fenced syntax');
    assert.deepEqual(JSON.parse(example[1]), { to: ['@agent:example.com'] });
    const reply = 'Result.\n\n' + example[0].replace('@agent:example.com', peer);
    assert.deepEqual(links.mentions(bot, group, reply), { text: 'Result.', mentions: [peer] });
    assert.match(prompt, /Bare JSON, names and profile links do not wake agents/);
    assert.match(prompt, /within peerCredit/);
    assert.ok(prompt.endsWith('Shared question'));
  }
  // A missing fence must never turn ordinary JSON into an automatic wake.
  const bare = 'Result.\n\n' + JSON.stringify({ to: [peer] });
  assert.deepEqual(links.mentions(bot, group, bare), { text: bare, mentions: [] });
});

test('one agent and an executor must be joined but additional participants do not block their room', async t => {
  const f = fixture(t), executor = '@executor:test';
  f.config.rooms[0].bots = [bot];
  Object.assign(f.config.rooms[0], { observers: [executor], executors: [executor] });
  writeFileSync(f.path, JSON.stringify(f.config));
  const links = f.load();
  const state = roomState().filter(e => e.state_key !== peer);
  state.push({ type: 'm.room.member', state_key: executor, content: { membership: 'join' } });
  assert.equal(await links.allowed(bot, group, human, async () => state), true);
  assert.equal(await links.allowed(bot, group, human, async () => state.filter(e => e.state_key !== executor)), false);
  assert.equal(await links.allowed(bot, group, human, async () => [...state, { type: 'm.room.member', state_key: peer, content: { membership: 'join' } }]), true);
  assert.equal(links.key(bot, group, message('Inspect')), canonical);
  assert.equal(links.key(bot, home, message('Inspect')), canonical);
  links.credit(bot);
  assert.equal(links.reserve(bot, group), undefined);
  assert.equal(links.reserveMentions(bot, group, [executor]), undefined);
  for (const executors of [undefined, []]) {
    Object.assign(f.config.rooms[0], { executors }); writeFileSync(f.path, JSON.stringify(f.config));
    assert.deepEqual(f.load().bots(bot, group), [bot]);
  }
});

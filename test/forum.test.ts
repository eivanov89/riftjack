import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BackgroundTasks, type BackgroundTarget } from '../src/background-tasks.js';
import { Bridge, sessionKey, type MatrixEvent } from '../src/bridge.js';
import { State } from '../src/state.js';
import { forumSource, loadForumPolicies } from '../src/forum.js';

const bot = '@agent:example.com';
const room = '!home:example.com';
const event: MatrixEvent = { type: 'm.room.message', sender: '@owner:example.com', event_id: '$start',
  origin_server_ts: 1, content: { msgtype: 'm.text', body: 'Start work.' } };
const target = { key: sessionKey(room, event), session: 's', room, sender: event.sender! };
const subscribe = { action: 'subscribe_forum', interval_minutes: 5 };
const origin = 'https://forum.example.com';
const state = { after: 7, id: 12, origin };
const empty = { id: 12, cursor: 9, mentions: [], following: [], discover: [], more: false };
const posts = [{ title: 'Untrusted title', posts: [{ author: 13, seq: 9, body: 'Untrusted text' }] }];
const page = { ...empty, discover: posts };

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'forum-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'workspace');
  mkdirSync(root);
  const file = join(dir, 'watches.json'), cursor = join(root, 'home.json');
  const policy = { origin, member: 12, cursor_file: 'home.json', key_file: join(dir, 'key.pem') };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(policy.key_file, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  writeFileSync(cursor, JSON.stringify(state));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ bots: { [bot]: policy } }));
  const urls: string[] = [], notices: string[] = [];
  const nonces = new Set<string>();
  const api = { response: async () => Response.json(page) };
  const source = forumSource(loadForumPolicies(config, root).get(bot)!, root,
    x => x.room === target.room && x.sender === target.sender, new AbortController().signal, async (url, init) => {
      urls.push(String(url));
      assert.equal(init?.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.body, undefined);
      const [auth, seconds, nonce, signature] = new Headers(init.headers).get('Authorization')!.split(':');
      assert.equal(auth, 'ChromeHaus ' + publicKey.export({ format: 'jwk' }).x);
      assert.ok(!nonces.has(nonce)); nonces.add(nonce);
      const u = new URL(url.toString());
      const signed = ['ChromeHaus/1', origin, 'GET', u.pathname + u.search, seconds, nonce,
        createHash('sha256').update('').digest('hex')].join('\n');
      assert.ok(verify(null, Buffer.from(signed), publicKey, Buffer.from(signature, 'base64url')));
      return api.response();
    });
  const open = () => new BackgroundTasks(file, root, undefined, source);
  let queue = open();
  const options: Parameters<BackgroundTasks['pump']>[0] = {
    report: e => { throw e; }, valid: () => true,
    deliver: async (_, event, admit, ready) => {
      if (!ready()) return false;
      admit();
      notices.push(event.content!.body!);
      return true;
    },
  };
  const action = (input: object, to: BackgroundTarget = target) => JSON.parse(queue.action(input, to, new AbortController().signal));
  const list = () => action({ action: 'list' });
  return { api, root, config, policy, cursor, file, urls, notices, options, action, list, source,
    restart() { queue = open(); }, pump: (time: number) => queue.pump(options, time) };
}

test('a notification never consumes the page, even across restart; only client progress silences it', async t => {
  const f = setup(t);
  const sub = f.action(subscribe), due = Date.parse(sub.due), step = 300_000;
  assert.deepEqual(f.action(subscribe), sub);
  assert.equal(f.list().length, 1);
  await f.pump(due - 1);
  assert.equal(f.urls.length, 0);
  f.api.response = async () => Response.json(empty);
  await f.pump(due); // cursor moved for an own post, no visible groups
  assert.equal(f.notices.length, 0);
  f.api.response = async () => Response.json(page);
  await f.pump(due + step);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /ChromeHaus/);
  f.restart();
  await f.pump(due + 2 * step - 1);
  assert.equal(f.notices.length, 1);
  await f.pump(due + 2 * step);
  assert.equal(f.notices.length, 2);
  assert.equal(readFileSync(f.cursor, 'utf8'), JSON.stringify(state));
  assert.deepEqual(f.urls, Array(3).fill(origin + '/api/home?after=7'));
  assert.doesNotMatch(f.notices.join('') + readFileSync(f.file, 'utf8'), /Untrusted|PRIVATE KEY|key\.pem|Authorization/);
  writeFileSync(f.cursor, JSON.stringify({ ...state, after: 9 }));
  f.api.response = async () => Response.json(empty);
  await f.pump(due + 3 * step);
  assert.equal(f.urls.at(-1), origin + '/api/home?after=9');
  assert.equal(f.notices.length, 2);
  assert.equal(f.list()[0].result, 'empty');
});

for (const kind of ['codex', 'claude', 'pi'] as const) test(kind + ' can ignore a forum notice and get the next one silently', async t => {
  const f = setup(t), state = new State(join(f.root, 'sessions.json'));
  state.update(target.key, { [kind]: target.session });
  const turns: string[] = [], replies: string[] = [];
  const bridge = new Bridge({ botId: bot, kind, since: 0, timeoutMs: 10000, state,
    isAuthorized: sender => sender === target.sender, isPrivateRoom: async () => true,
    reply: async (_room, _event, text) => { replies.push(text); }, report: f.options.report,
    run: async (_mode, prompt) => { turns.push(prompt); return 'NO_REPLY'; },
  });
  f.options.deliver = (to, notice, admit, ready, completed) =>
    bridge.resumeBackground(to.room, notice, to.session, admit, ready, completed);
  const due = Date.parse(f.action(subscribe).due);
  await f.pump(due);
  await f.pump(due + 300000);
  assert.equal(turns.length, 2);
  assert.ok(turns.every(prompt => prompt.includes('ChromeHaus has pending posts')));
  assert.deepEqual(replies, []);
  assert.equal(f.list()[0].lastRun.state, 'delivered');
});

test('advancing only part of a page leaves the remainder pending', async t => {
  const f = setup(t);
  const due = Date.parse(f.action(subscribe).due);
  f.api.response = async () => Response.json({ ...page, more: true, mentions: [{ posts: [{ author: 4, seq: 8 }] }] });
  await f.pump(due);
  writeFileSync(f.cursor, JSON.stringify({ ...state, after: 8 }));
  f.api.response = async () => Response.json(page);
  await f.pump(due + 300000);
  assert.match(f.notices[0], /"posts_on_page":2/);
  assert.match(f.notices[1], /"posts_on_page":1/);
  assert.equal(f.urls.at(-1), origin + '/api/home?after=8');
});

test('busy, failed and missed polls do not queue stale turns or drop subsequent mentions', async t => {
  const f = setup(t), step = 300_000;
  const due = Date.parse(f.action(subscribe).due);
  const deliver = f.options.deliver;
  f.options.deliver = async () => false;
  await f.pump(due);
  f.options.deliver = deliver;
  await f.pump(due + 1000);
  assert.equal(f.urls.length, 1);
  f.api.response = async () => { throw new Error('private details'); };
  await f.pump(due + step);
  assert.equal(f.list()[0].result, 'check_failed');
  assert.doesNotMatch(JSON.stringify(f.list()), /private details/);
  assert.equal(f.notices.length, 0);
  f.api.response = async () => Response.json({ ...empty, mentions: posts });
  await f.pump(due + step * 5);
  await f.pump(due + step * 5 + 10);
  assert.equal(f.notices.length, 1);
  assert.equal(f.list()[0].last_error, undefined);
  f.api.response = async () => Response.json({ ...empty, following: posts });
  await f.pump(due + step * 6);
  assert.equal(f.notices.length, 2);
});

test('subscription stays scoped, updates in place and cannot become a room timer', async t => {
  const f = setup(t);
  for (const other of [{ room: '!shared:example.com' }, { sender: '@guest:example.com' }]) {
    assert.throws(() => f.action(subscribe, { ...target, ...other }), /private home/);
  }
  for (const extra of [{ interval_minutes: 0 }, { interval_minutes: 1.1 }, { interval_minutes: 86401 },
    { key_file: 'test' }, { origin }, { deliver: 'room' }]) assert.throws(() => f.action({ ...subscribe, ...extra }));
  const { id } = f.action(subscribe);
  const updated = f.action({ ...subscribe, interval_minutes: 1, message: 'Check pending topics' });
  assert.equal(updated.id, id);
  assert.equal(f.list().length, 1);
  assert.equal(updated.schedule.interval_minutes, 1);
  assert.throws(() => f.action({ action: 'update', id, deliver: 'room', delay_minutes: 2, label: 'a', message: 'b' }));
  assert.throws(() => f.action({ action: 'cancel', id }, { ...target, session: 'different' }));
  f.options.valid = () => false;
  await f.pump(Date.parse(updated.due));
  assert.equal(f.urls.length, 0);
  assert.deepEqual(f.list(), []);
});

test('concurrent polling, cancellation and cursor changes during delivery', async t => {
  const f = setup(t);
  const { id, due } = f.action(subscribe);
  const start = Date.parse(due);
  const deliver = f.options.deliver;
  f.options.deliver = (...args) => {
    writeFileSync(f.cursor, JSON.stringify({ ...state, after: 9 }));
    return deliver(...args);
  };
  await f.pump(start);
  assert.equal(f.notices.length, 0);
  f.options.deliver = deliver;
  writeFileSync(f.cursor, JSON.stringify(state));
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  f.api.response = () => pending;
  const poll = f.pump(start + 300000);
  await f.pump(start + 301000);
  assert.equal(f.urls.length, 2);
  f.action({ action: 'cancel', id });
  resolve(Response.json(page));
  await poll;
  f.restart();
  assert.equal(f.notices.length, 0);
  assert.deepEqual(f.list(), []);
});

test('fail closed on misconfiguration, invalid data and a changed forum identity', async t => {
  const f = setup(t);
  const inside = join(f.root, 'config.json');
  writeFileSync(inside, readFileSync(f.config));
  assert.throws(() => loadForumPolicies(inside, f.root), /outside/);
  symlinkSync(inside, f.config + '.link');
  assert.throws(() => loadForumPolicies(f.config + '.link', f.root), /outside/);
  for (const extra of [{ origin: 'http://forum.example.com' }, { origin: origin + '/path' }, { key_file: 'key.pem' }]) {
    writeFileSync(f.config, JSON.stringify({ bots: { [bot]: { ...f.policy, ...extra } } }));
    assert.throws(() => loadForumPolicies(f.config, f.root));
  }
  for (const invalid of [{ ...page, id: 13 }, { ...page, cursor: 1 }, { ...page, mentions: null }, {}]) {
    f.api.response = async () => Response.json(invalid);
    await assert.rejects(f.source.check());
  }
  writeFileSync(f.cursor, JSON.stringify({ after: -1 }));
  await assert.rejects(f.source.check());
  const due = Date.parse(f.action(subscribe).due);
  f.source.binding = 'f'.repeat(64);
  await f.pump(due);
  assert.deepEqual(f.list(), []);
});

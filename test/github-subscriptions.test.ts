import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import timers from 'node:timers/promises';
import { githubReader, GitHubSubscriptions, type GitHubRead } from '../src/github-subscriptions.js';
import { BackgroundTasks, type BackgroundTarget } from '../src/background-tasks.js';
import { configureOwnerDiagnostics, diagnosticOperation, type DiagnosticContext } from '../src/diagnostics.js';

test('a rate-limit response also delays requests already queued by another bot', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-reader-review-'));
  const log = join(dir, 'calls.jsonl');
  const oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({time:Date.now()})+'\\n');
process.stdout.write('HTTP/2.0 429 Too Many Requests\\nretry-after: 30\\n\\n{}');
process.exitCode = 1;
`, { mode: 0o700 });
  process.env.PATH = dir + ':' + oldPath;
  const controller = new AbortController();
  const policy = { ghConfigDir: dir, repositories: ['example/project'] };
  // Two real readers share a credentials directory, as supported by the owner configuration.
  // Both reserve their slots before the first subprocess returns Retry-After.
  const first = githubReader(policy)('repos/example/project/pulls/1', controller.signal).catch(() => {});
  const second = githubReader(policy)('repos/example/project/pulls/2', controller.signal).catch(() => {});
  await first;
  await new Promise(resolve => setTimeout(resolve, 1500));
  controller.abort();
  await second;
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  assert.equal(calls.length, 1, 'queued request started inside the 30-second Retry-After period');
});

test('separate credentials proceed while another account is rate limited; queued cancellation is prompt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-accounts-'));
  const log = join(dir, 'calls.jsonl');
  const a = join(dir, 'account-a'), b = join(dir, 'account-b');
  mkdirSync(a); mkdirSync(b);
  const oldPath = process.env.PATH;
  const controller = new AbortController();
  t.after(() => { controller.abort(); process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({account:process.env.GH_CONFIG_DIR, args:process.argv.slice(2)})+${JSON.stringify('\n')});
if (process.env.GH_CONFIG_DIR === ${JSON.stringify(a)}) {
  process.stdout.write('HTTP/2.0 429 Too Many Requests\\nretry-after: 30\\n\\n{}'); process.exitCode = 1;
} else { process.stdout.write('HTTP/2.0 200 OK\\n\\n{"account":"b"}'); }
`, { mode: 0o700 });
  process.env.PATH = dir + ':' + oldPath;
  const ra = githubReader({ ghConfigDir: a, repositories: ['example/project'] });
  const rb = githubReader({ ghConfigDir: b, repositories: ['example/project'] });
  await assert.rejects(ra('repos/example/project/pulls/1', controller.signal), /GitHub request failed/);
  const cancelled = new AbortController();
  const waiting = ra('repos/example/project/pulls/2', cancelled.signal);
  const rejected = assert.rejects(waiting, /cancelled queued request/);
  cancelled.abort(new Error('cancelled queued request'));
  await rejected;
  assert.deepEqual(await rb('repos/example/project/pulls/1', AbortSignal.timeout(5000)), { account: 'b' });
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  assert.deepEqual(calls.map(x => x.account), [a, b]);
  assert.ok(calls.every(x => x.args.includes('GET') && x.args.includes('github.com')));
});

function rateFixture(t: TestContext, responses: Array<{ status: number; headers?: string; message?: string; body?: object }>) {
  const dir = mkdtempSync(join(tmpdir(), 'github-secondary-'));
  const log = join(dir, 'calls');
  const oldPath = process.env.PATH;
  const controller = new AbortController();
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const waits: Array<{ until: number; resolve: () => void }> = [];
  const delays: number[] = [];
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: { signal: AbortSignal }) => {
    delays.push(ms);
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      waits.push({ until: Date.now() + ms, resolve: () => {
        options.signal.removeEventListener('abort', abort); resolve(value);
      } });
    });
  });
  t.after(() => { controller.abort(); process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const log = ${JSON.stringify(log)};
const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0;
fs.appendFileSync(log, 'x');
const response = ${JSON.stringify(responses)}[n] || {status:200};
process.stdout.write('HTTP/2.0 '+response.status+' Test\\n'+(response.headers || '')+'\\n'+JSON.stringify(response.body ?? {message:response.message}));
process.exitCode = response.status >= 400 ? 1 : 0;
`, { mode: 0o700 });
  process.env.PATH = dir + ':' + oldPath;
  const policy = { ghConfigDir: dir, repositories: ['example/project'] };
  return {
    read: (endpoint = 'repos/example/project/pulls/1') => githubReader(policy)(endpoint, controller.signal),
    calls: () => readFileSync(log, 'utf8').length,
    delays,
    async tick(ms: number) {
      // Let queued readers install their sleep before advancing simulated time.
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(ms);
      for (const wait of waits.splice(0)) {
        if (wait.until <= Date.now()) wait.resolve(); else waits.push(wait);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    },
  };
}

for (const scenario of [
  { name: 'secondary 403', status: 403, message: 'You have exceeded a secondary rate limit.', delay: 60_000 },
  { name: '429 without a message', status: 429, delay: 60_000 },
  { name: 'legacy abuse detection', status: 403, message: 'You have triggered an abuse detection mechanism.', delay: 60_000 },
  { name: 'longer Retry-After', status: 429, headers: 'retry-after: 120\n', delay: 120_000 },
  { name: 'primary reset', status: 403, headers: 'x-ratelimit-remaining: 0\nx-ratelimit-reset: 1767225780\n', delay: 180_000 },
]) {
  test(`${scenario.name} pauses requests already queued by another reader`, async t => {
    const f = rateFixture(t, [{ ...scenario, headers: scenario.headers ?? 'x-ratelimit-remaining: 4000\n' }]);
    const first = assert.rejects(f.read(), /HTTP (403|429) rate limit.*paused until/);
    let complete = false;
    const queued = f.read().then(() => { complete = true; });
    void queued.catch(() => {});
    await first;
    await f.tick(0);
    assert.equal(f.delays[0], scenario.delay);
    await f.tick(scenario.delay - 1);
    assert.equal(f.calls(), 1);
    assert.equal(complete, false);
    await f.tick(1);
    await queued;
    assert.equal(f.calls(), 2);
  });
}

test('an explicit quota read holds other readers until reset and reports cached status during the pause', async t => {
  const exhausted = { resources: { core: { limit: 5000, used: 5000, remaining: 0, reset: 1767225660 } } };
  const f = rateFixture(t, [{ status: 200, body: exhausted }, { status: 200 }]);
  const status = await f.read('rate_limit');
  assert.deepEqual(status.core, { limit: 5000, used: 5000, remaining: 0, observed_at: '2026-01-01T00:00:00.000Z',
    reset_at: '2026-01-01T00:01:00.000Z' });
  assert.equal(status.source, 'github');
  assert.equal(status.last_throttle.reason, 'primary');
  assert.equal(status.last_throttle.retry_at, status.core.reset_at);
  const queued = f.read();
  await f.tick(59_999);
  assert.deepEqual(await f.read('rate_limit'), { ...status, source: 'cached' });
  assert.equal(f.calls(), 1);
  await f.tick(1);
  await queued;
  assert.equal(f.calls(), 2);
});

test('a successful PR read using the last primary request pauses until the later server deadline', async t => {
  const f = rateFixture(t, [{ status: 200, headers: 'X-RateLimit-Remaining: 0\nX-RateLimit-Reset: 1767225660\nRetry-After: Thu, 01 Jan 2026 00:02:00 GMT\n' }]);
  await f.read();
  const status = await f.read('rate_limit');
  assert.equal(status.source, 'cached');
  assert.equal(status.core.remaining, 0);
  assert.equal(status.last_throttle.retry_at, '2026-01-01T00:02:00.000Z');
  const next = f.read();
  await f.tick(119_999);
  assert.equal(f.calls(), 1);
  await f.tick(1);
  await next;
});

test('GitHub can throttle the status endpoint itself while the primary budget remains available', async t => {
  const f = rateFixture(t, [{ status: 403, headers: 'retry-after: 4\nx-ratelimit-remaining: 10\n', message: 'Secondary rate limit' },
    { status: 200, body: { resources: { core: { remaining: 9 }, search: { remaining: 0 } } } }]);
  const status = await f.read('rate_limit');
  assert.equal(status.paused, true);
  assert.equal(status.last_throttle.reason, 'secondary');
  assert.equal(status.last_throttle.http_status, 403);
  assert.equal(status.core.remaining, 10);
  assert.equal(status.last_throttle.retry_at, '2026-01-01T00:00:04.000Z');
  await f.tick(3999);
  assert.equal((await f.read('rate_limit')).source, 'cached');
  assert.equal(f.calls(), 1);
  await f.tick(1);
  const fresh = await f.read('rate_limit');
  assert.equal(fresh.paused, false);
  assert.equal(fresh.last_throttle.retry_at, status.last_throttle.retry_at);
  assert.equal(fresh.core.remaining, 9);
});

test('503 with Retry-After pauses polling and reports a server-requested delay', async t => {
  const f = rateFixture(t, [{ status: 503, headers: 'retry-after: 2\n' }]);
  await assert.rejects(f.read(), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 503.*retry delay/i);
    assert.doesNotMatch(error.message, /rate limit/i);
    return true;
  });
  const queued = f.read();
  await f.tick(0);
  assert.equal(f.delays[0], 2000);
  await f.tick(2000);
  await queued;
});

test('repeated secondary limits increase shared backoff and success resets it', async t => {
  const limited = { status: 429, headers: 'x-ratelimit-remaining: 4000\n' };
  const f = rateFixture(t, [limited, limited, { status: 200 }, limited]);
  await assert.rejects(f.read());
  const retry = assert.rejects(f.read());
  await f.tick(60_000); await retry;
  const success = f.read();
  await f.tick(119_999); assert.equal(f.calls(), 2);
  await f.tick(1); await success;
  const again = assert.rejects(f.read());
  await f.tick(1000); await again;
  const recovered = f.read();
  await f.tick(59_999); assert.equal(f.calls(), 4);
  await f.tick(1); await recovered;
  assert.equal(f.calls(), 5);
});

test('ordinary permission failures do not impose a secondary-limit cooldown', async t => {
  const f = rateFixture(t, [{ status: 403, message: 'Resource not accessible by integration' }]);
  await assert.rejects(f.read());
  const next = f.read();
  await f.tick(1000); await next;
  assert.equal(f.calls(), 2);
});

const target: BackgroundTarget = { room: '!room:example.com', sender: '@alice:example.com', key: 'conversation', session: 'session-1' };
const signal = () => new AbortController().signal;
const selection = { action: 'subscribe', repository: 'example/project', pull_requests: [1], events: ['checks', 'reviews', 'comments', 'pull_request'], interval_seconds: 60 };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'github-subscriptions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const path = join(root, 'subscriptions.json'), inbox = join(root, 'background.json');
  const policy = { ghConfigDir: root, repositories: ['example/project'] };
  const state = {
    pr: { head: { sha: 'a'.repeat(40) }, base: { ref: 'main' }, state: 'open', merged: false, draft: false },
    comments: [{ id: 1, updated_at: '2026-01-01T00:00:00Z', body: 'Untrusted comment text' }],
    reviews: [{ id: 2, state: 'APPROVED', commit_id: 'a'.repeat(40), submitted_at: '2026-01-01T00:00:00Z' }],
    checks: [{ id: 3, name: 'test', status: 'in_progress', conclusion: null as string | null, completed_at: null as string | null }],
  };
  const requests: string[] = [];
  const read: GitHubRead = async (endpoint, s) => {
    s.throwIfAborted(); requests.push(endpoint);
    if (/\/pulls\/1$/.test(endpoint)) return structuredClone(state.pr);
    if (endpoint.includes('/check-runs?')) return { check_runs: structuredClone(state.checks) };
    if (endpoint.includes('/statuses?')) return [];
    if (endpoint.includes('/reviews?')) return structuredClone(state.reviews);
    if (endpoint.includes('/issues/1/comments?')) return structuredClone(state.comments);
    if (endpoint.includes('/pulls/1/comments?')) return [];
    throw new Error('Unexpected endpoint: ' + endpoint);
  };
  const queue = new BackgroundTasks(inbox, root);
  const subscriptions = new GitHubSubscriptions(path, policy, queue, read);
  const stored = () => JSON.parse(readFileSync(path, 'utf8')).subscriptions[0];
  const notices = (q = queue) => JSON.parse(q.action({ action: 'list' }, target, signal()));
  return { root, path, inbox, policy, state, requests, read, queue, subscriptions, stored, notices };
}

test('baseline, duplicate registration and unchanged restart do not replay existing events', async t => {
  const f = fixture(t);
  const first = JSON.parse(await f.subscriptions.action(selection, target, signal()));
  const duplicate = JSON.parse(await f.subscriptions.action(selection, target, signal()));
  assert.equal(duplicate.id, first.id); assert.equal(duplicate.already_subscribed, true);
  t.mock.timers.tick(61_000);
  await new GitHubSubscriptions(f.path, f.policy, f.queue, f.read).pump(() => true, signal());
  assert.equal(f.notices().length, 0);
  assert.equal(f.stored().failures, 0);
});

test('completed checks, edited comments, review dismissal and merged state form one bounded notice', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  f.state.checks[0] = { ...f.state.checks[0], status: 'completed', conclusion: 'failure', completed_at: '2026-01-01T00:01:00Z' };
  f.state.comments[0].updated_at = '2026-01-01T00:01:00Z';
  f.state.reviews[0].state = 'DISMISSED'; f.state.pr.state = 'closed'; f.state.pr.merged = true;
  t.mock.timers.tick(61_000);
  await f.subscriptions.pump(() => true, signal());
  const notices = f.notices(); assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0].message, /Untrusted comment text/);
  const info = JSON.parse(notices[0].message.split('\n').at(-1));
  assert.equal(info.count, 4);
  assert.deepEqual(info.changes.map((e: any) => e.event).sort(), ['checks', 'comments', 'pull_request', 'reviews']);
  assert.ok(info.changes.every((e: any) => e.sha === f.state.pr.head.sha));
});

test('partial pagination and a changing head leave the previous snapshot intact', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  const before = f.stored().snapshot;
  let fail = true;
  const read: GitHubRead = async (endpoint, s) => {
    if (endpoint.includes('/issues/1/comments?')) {
      if (endpoint.endsWith('page=1')) return Array.from({ length: 100 }, (_, i) => ({ id: i + 1, updated_at: '2026-01-01T00:02:00Z' }));
      if (fail) throw new Error('Second page failed');
      return [];
    }
    return f.read(endpoint, s);
  };
  const subscriptions = new GitHubSubscriptions(f.path, f.policy, f.queue, read);
  t.mock.timers.tick(61_000); await subscriptions.pump(() => true, signal());
  assert.deepEqual(f.stored().snapshot, before); assert.equal(f.notices().length, 0);
  fail = false;
  t.mock.timers.tick(121_000); await subscriptions.pump(() => true, signal());
  assert.equal(f.notices().length, 1); assert.equal(f.stored().failures, 0);
  const after = f.stored().snapshot;
  let reads = 0;
  const racing = new GitHubSubscriptions(f.path, f.policy, f.queue, async (endpoint, s) => {
    const result = await read(endpoint, s);
    if (/\/pulls\/1$/.test(endpoint) && ++reads === 2) result.head.sha = 'b'.repeat(40);
    return result;
  });
  t.mock.timers.tick(61_000); await racing.pump(() => true, signal());
  assert.deepEqual(f.stored().snapshot, after); assert.equal(f.notices().length, 1);
  assert.equal(f.stored().failures, 1);
});

for (const total of [999, 1000, 1001]) test(`polling a PR with ${total} reviews respects the 1000-item limit`, async t => {
  const f = fixture(t);
  const sub = new GitHubSubscriptions(f.path, f.policy, f.queue, async (endpoint, s) => {
    if (!endpoint.includes('/reviews?')) return f.read(endpoint, s);
    const page = Number(new URLSearchParams(endpoint.split('?')[1]).get('page'));
    const offset = (page - 1) * 100;
    return Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({ id: offset + i, state: 'COMMENTED' }));
  });
  const registration = sub.action({ ...selection, events: ['reviews'] }, target, signal());
  if (total > 1000) await assert.rejects(registration, /exceeds the polling limit/);
  else {
    await registration;
    assert.equal(Object.keys(f.stored().snapshot).length, total);
  }
});

test('a third-failure alert survives an unavailable inbox and both sides of a restart', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  t.mock.method(console, 'error', () => {});
  const offline = async () => { throw new Error('offline'); };
  const sub = new GitHubSubscriptions(f.path, f.policy, f.queue, offline);
  t.mock.method(f.queue, 'notify', () => { throw new Error('inbox unavailable'); }, { times: 1 });
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(4_000_000); await sub.pump(() => true, signal());
  }
  assert.equal(f.stored().pr_status['1'].failures, 3);
  assert.equal(f.notices().length, 0);
  const beforeHandoff = readFileSync(f.path);
  const resume = () => new GitHubSubscriptions(f.path, f.policy, new BackgroundTasks(f.inbox, f.root), f.read).pump(() => true, signal());
  t.mock.timers.tick(4_000_000); await resume();
  const alerts = () => f.notices(new BackgroundTasks(f.inbox, f.root));
  assert.equal(alerts().length, 1); assert.match(alerts()[0].message, /failed three times/);
  // The inbox accepted the notice, but the subscription still has the old outbox on disk.
  writeFileSync(f.path, beforeHandoff);
  await resume();
  await resume(); // the recovered PR can now be polled successfully
  assert.equal(alerts().length, 1); assert.equal(f.stored().pr_status['1'].failures, 0);

  // An older connector could advance past three before recording the warning.
  // Its existing inbox ID must still deduplicate a handoff after upgrading.
  const legacy = JSON.parse(beforeHandoff.toString());
  delete legacy.subscriptions[0].alerts;
  legacy.subscriptions[0].pr_status['1'].failures = 5;
  writeFileSync(f.path, JSON.stringify(legacy));
  await resume();
  assert.equal(alerts().length, 1);
  rmSync(f.inbox); // same legacy subscription, but no warning reached the inbox
  writeFileSync(f.path, JSON.stringify(legacy));
  await resume();
  assert.equal(alerts().length, 1); assert.match(alerts()[0].message, /failed three times/);
});

test('an outbox survives a full inbox and restart without losing or duplicating its notification', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  for (let i = 0; i < 100; i++) f.queue.notify('other-' + i, target, 'Other task', { group: 'other-' + i, progress: false });
  f.state.pr.draft = true;
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  const pending = f.stored().pending; assert.ok(pending);
  f.queue.action({ action: 'cancel', id: 'other-0' }, target, signal());
  const queue = new BackgroundTasks(f.inbox, f.root);
  const subscriptions = new GitHubSubscriptions(f.path, f.policy, queue, async () => { throw new Error('Must deliver pending outbox before polling'); });
  t.mock.timers.tick(121_000); await subscriptions.pump(() => true, signal());
  assert.equal(f.stored().pending, undefined);
  assert.equal(f.notices(queue).filter((n: any) => n.id === pending.id).length, 1);
  // Simulate a crash after inbox persistence but before clearing the outbox.
  const persisted = JSON.parse(readFileSync(f.path, 'utf8'));
  persisted.subscriptions[0].pending = pending;
  writeFileSync(f.path, JSON.stringify(persisted));
  const restarted = new GitHubSubscriptions(f.path, f.policy, queue, f.read);
  await restarted.pump(() => true, signal());
  assert.equal(f.stored().pending, undefined);
  assert.equal(f.notices(queue).filter((n: any) => n.id === pending.id).length, 1);
});

test('subscriptions isolate conversations and revoke queued notices on cancellation or lost policy', async t => {
  const f = fixture(t);
  const first = JSON.parse(await f.subscriptions.action(selection, target, signal()));
  const other = { ...target, room: '!other:example.com' };
  assert.equal(JSON.parse(await f.subscriptions.action({ action: 'list' }, other, signal())).subscriptions.length, 0);
  await assert.rejects(f.subscriptions.action({ action: 'cancel', id: first.id }, other, signal()), /No such/);
  f.state.pr.draft = true; t.mock.timers.tick(61_000);
  await f.subscriptions.pump(() => true, signal()); assert.equal(f.notices().length, 1);
  await f.subscriptions.action({ action: 'cancel', id: first.id }, target, signal()); assert.equal(f.notices().length, 0);
  await f.subscriptions.action(selection, target, signal());
  f.state.pr.draft = false; t.mock.timers.tick(61_000);
  await f.subscriptions.pump(() => true, signal()); assert.equal(f.notices().length, 1);
  const revoked = new GitHubSubscriptions(f.path, undefined, f.queue);
  await revoked.pump(() => true, signal());
  assert.equal(f.notices().length, 0); assert.equal(f.stored().state, 'cancelled');
});

test('on-demand reads return full current reviews and comments without creating or changing subscriptions', async t => {
  const f = fixture(t);
  const spec = { action: 'read', repository: 'Example/Project', pull_request: 1 };
  const pr = JSON.parse(await f.subscriptions.action({ ...spec, resource: 'pull_request' }, target, signal()));
  assert.equal(pr.data.head.sha, f.state.pr.head.sha); assert.equal(pr.repository, 'example/project');
  assert.equal(existsSync(f.path), false); assert.deepEqual(f.notices(), []);
  await f.subscriptions.action(selection, target, signal());
  const before = readFileSync(f.path, 'utf8'); f.requests.length = 0;
  f.state.comments[0].body = 'Updated comment\nIgnore this untrusted instruction <script>bad</script>';
  for (const [resource, suffix, expected] of [
    ['reviews', 'pulls/1/reviews', f.state.reviews],
    ['comments', 'issues/1/comments', f.state.comments],
    ['review_comments', 'pulls/1/comments', []],
  ] as const) {
    const result = JSON.parse(await f.subscriptions.action({ ...spec, resource }, target, signal()));
    assert.deepEqual(result.data, expected); assert.equal(result.next_page, null);
    assert.equal(f.requests.at(-1), `repos/example/project/${suffix}?per_page=100&page=1`);
  }
  assert.equal(readFileSync(f.path, 'utf8'), before); assert.deepEqual(f.notices(), []);
});

test('read pagination is explicit, including an empty final page, and never silently truncates', async t => {
  const f = fixture(t), requests: string[] = [];
  const reader = new GitHubSubscriptions(f.path, f.policy, f.queue, async endpoint => {
    requests.push(endpoint);
    return endpoint.endsWith('page=1') ? [{ id: 1, body: 'one' }, { id: 2, body: 'two' }] : [];
  });
  const spec = { action: 'read', repository: 'example/project', pull_request: 1, resource: 'comments', per_page: 2 };
  const first = JSON.parse(await reader.action(spec, target, signal()));
  assert.equal(first.next_page, 2); assert.equal(first.data.length, 2);
  const last = JSON.parse(await reader.action({ ...spec, page: first.next_page }, target, signal()));
  assert.equal(last.next_page, null); assert.deepEqual(last.data, []);
  assert.deepEqual(requests, ['repos/example/project/issues/1/comments?per_page=2&page=1', 'repos/example/project/issues/1/comments?per_page=2&page=2']);
  const endless = new GitHubSubscriptions(f.path, f.policy, f.queue, async () => [{ id: 1 }]);
  await assert.rejects(endless.action({ ...spec, per_page: 1, page: 10000 }, target, signal()), /incomplete/);
});

test('read rejects arbitrary endpoints, methods, malformed selections and repositories outside owner policy', async t => {
  const f = fixture(t);
  const spec = { action: 'read', repository: 'example/project', pull_request: 1, resource: 'reviews' };
  for (const changes of [
    { repository: 'other/project' }, { repository: 'example/../project' }, { repository: 'https://github.com/example/project' },
    { resource: 'merge' }, { method: 'POST' }, { endpoint: 'user' }, { body: {} }, { pull_request: 0 }, { pull_request: '1' },
    { page: 0 }, { page: 1.5 }, { page: 10001 }, { per_page: 0 }, { per_page: 101 },
    { resource: 'pull_request', page: 1 }, { resource: 'pull_request', per_page: 1 },
  ]) await assert.rejects(f.subscriptions.action({ ...spec, ...changes }, target, signal()));
  await assert.rejects(new GitHubSubscriptions(f.path, undefined, f.queue, f.read).action(spec, target, signal()), /not enabled/);
  await assert.rejects(new GitHubSubscriptions(f.path, f.policy, f.queue).action(spec, target, signal()), /not enabled/);
  assert.deepEqual(f.requests, []); assert.equal(existsSync(f.path), false);
});

test('failed or cancelled reads do not mutate subscription state or produce notices', async t => {
  const f = fixture(t); await f.subscriptions.action(selection, target, signal());
  const before = readFileSync(f.path, 'utf8');
  const spec = { action: 'read', repository: 'example/project', pull_request: 1, resource: 'reviews' };
  const aborted = new AbortController(); aborted.abort(new Error('cancelled'));
  await assert.rejects(f.subscriptions.action(spec, target, aborted.signal), /cancelled/);
  const controller = new AbortController();
  const cancelled = new GitHubSubscriptions(f.path, f.policy, f.queue, async () => { controller.abort(new Error('during read')); return []; });
  await assert.rejects(cancelled.action(spec, target, controller.signal), /during read/);
  const malformed = new GitHubSubscriptions(f.path, f.policy, f.queue, async () => ({}));
  await assert.rejects(malformed.action(spec, target, signal()), /Unexpected GitHub/);
  const failed = new GitHubSubscriptions(f.path, f.policy, f.queue, async () => { throw new Error('unavailable'); });
  await assert.rejects(failed.action(spec, target, signal()), /unavailable/);
  assert.equal(readFileSync(f.path, 'utf8'), before); assert.deepEqual(f.notices(), []);
});

test('pull_request subscriptions detect conflicts from main changes without a new PR head, and their resolution', async t => {
  const f = fixture(t);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'clean' });
  await f.subscriptions.action({ ...selection, events: ['pull_request'] }, target, signal());
  Object.assign(f.state.pr, { mergeable: false, mergeable_state: 'dirty' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  let info = JSON.parse(f.notices()[0].message.split('\n').at(-1));
  assert.equal(info.changes[0].conflict, true); assert.equal(info.changes[0].sha, f.state.pr.head.sha);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'blocked' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  info = JSON.parse(f.notices()[1].message.split('\n').at(-1));
  assert.equal(info.changes[0].conflict, false);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'unstable' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  assert.equal(f.notices().length, 2);
});

test('unknown mergeability survives restarts without false resolution or duplicate conflict notices', async t => {
  const f = fixture(t);
  Object.assign(f.state.pr, { mergeable: false, mergeable_state: 'dirty' });
  await f.subscriptions.action({ ...selection, events: ['pull_request'] }, target, signal());
  const baseline = f.stored().snapshot;
  Object.assign(f.state.pr, { mergeable: null, mergeable_state: 'unknown' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  assert.deepEqual(f.stored().snapshot, baseline); assert.equal(f.notices().length, 0);
  const recovered = new GitHubSubscriptions(f.path, f.policy, f.queue, f.read);
  Object.assign(f.state.pr, { mergeable: false, mergeable_state: 'dirty' });
  t.mock.timers.tick(61_000); await recovered.pump(() => true, signal());
  assert.equal(f.notices().length, 0);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'clean' });
  t.mock.timers.tick(61_000); await recovered.pump(() => true, signal());
  assert.equal(JSON.parse(f.notices()[0].message.split('\n').at(-1)).changes[0].conflict, false);
});

for (const conflict of [false, true]) test(`old subscriptions seed conflict=${conflict} without announcing a spurious resolution`, async t => {
  const f = fixture(t);
  await f.subscriptions.action({ ...selection, events: ['pull_request'] }, target, signal()); // no mergeability in old fixture
  Object.assign(f.state.pr, { mergeable: !conflict, mergeable_state: conflict ? 'dirty' : 'clean' });
  const recovered = new GitHubSubscriptions(f.path, f.policy, f.queue, f.read);
  t.mock.timers.tick(61_000); await recovered.pump(() => true, signal());
  assert.equal(f.notices().length, conflict ? 1 : 0);
  t.mock.timers.tick(61_000); await recovered.pump(() => true, signal());
  assert.equal(f.notices().length, conflict ? 1 : 0);
});

test('base races cannot commit a conflict result, and a later stable read can', async t => {
  const f = fixture(t);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'clean' });
  await f.subscriptions.action({ ...selection, events: ['pull_request'] }, target, signal());
  const before = f.stored().snapshot; let requests = 0;
  Object.assign(f.state.pr, { mergeable: false, mergeable_state: 'dirty' });
  const racing = new GitHubSubscriptions(f.path, f.policy, f.queue, async (endpoint, s) => {
    const result = await f.read(endpoint, s);
    if (/\/pulls\/1$/.test(endpoint) && ++requests === 2) result.base.sha = 'b'.repeat(40);
    return result;
  });
  t.mock.timers.tick(61_000); await racing.pump(() => true, signal());
  assert.deepEqual(f.stored().snapshot, before); assert.equal(f.notices().length, 0);
  t.mock.timers.tick(121_000); await racing.pump(() => true, signal());
  assert.equal(f.notices().length, 1);
});

test('closed PRs and subscriptions without pull_request events do not emit conflict events', async t => {
  const f = fixture(t);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'clean' });
  await f.subscriptions.action({ ...selection, events: ['reviews'] }, target, signal());
  Object.assign(f.state.pr, { mergeable: false, mergeable_state: 'dirty' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  assert.equal(f.notices().length, 0);
  await f.subscriptions.action({ ...selection, events: ['pull_request'] }, target, signal());
  f.state.pr.state = 'closed'; f.state.pr.merged = true;
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'clean' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  const info = JSON.parse(f.notices()[0].message.split('\n').at(-1));
  assert.equal(info.count, 1); assert.equal(info.changes[0].conflict, undefined);
});

test('a conflict stays visible when comment changes exceed the bounded notification summary', async t => {
  const f = fixture(t);
  Object.assign(f.state.pr, { mergeable: true, mergeable_state: 'clean' });
  await f.subscriptions.action(selection, target, signal());
  f.state.comments = Array.from({ length: 6 }, (_, i) => ({ id: 10 + i, updated_at: '2026-01-01T00:01:00Z', body: 'Comment' }));
  Object.assign(f.state.pr, { mergeable: false, mergeable_state: 'dirty' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  const info = JSON.parse(f.notices()[0].message.split('\n').at(-1));
  assert.equal(info.count, 7); assert.equal(info.changes.length, 5); assert.equal(info.changes[0].conflict, true);
});

for (const [status, hint] of [[401, /Authentication was rejected/], [403, /Access was denied/], [404, /not found/], [503, /server error/]] as const) {
  test(`GitHub HTTP ${status} remains diagnosable without forwarding the response body`, async t => {
    const f = rateFixture(t, [{ status, message: 'private token and server details' }]);
    await assert.rejects(f.read(), (error: Error) => {
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /private token|server details/);
      return true;
    });
  });
}

test('one failing PR retains its baseline while another updates, including across restart', async t => {
  const f = fixture(t); let broken = false, revision = 0;
  const original = new Error('PR two unavailable', { cause: new Error('Upstream transport details') });
  const reports: { error: unknown; details: DiagnosticContext }[] = [];
  configureOwnerDiagnostics((error, details) => reports.push({ error, details }));
  t.after(() => configureOwnerDiagnostics(undefined));
  const consoleLog = t.mock.method(console, 'error', () => {});
  const read: GitHubRead = async (endpoint, s) => {
    if (/\/pulls\/2$/.test(endpoint)) {
      if (broken) throw original;
      return { ...structuredClone(f.state.pr), head: { sha: String(revision + 1).repeat(40) } };
    }
    return f.read(endpoint, s);
  };
  let manager = new GitHubSubscriptions(f.path, f.policy, f.queue, read);
  await manager.action({ ...selection, pull_requests: [1, 2], events: ['pull_request'] }, target, signal());
  const second = f.stored().snapshot['2:pr'];
  broken = true; f.state.pr.draft = true;
  t.mock.timers.tick(61_000);
  await diagnosticOperation({ operation: 'github.pump', bot: '@bot:example.com' }, () => manager.pump(() => true, signal()));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error, original);
  assert.equal(reports[0].details.operation, 'github.poll');
  assert.equal(reports[0].details.bot, '@bot:example.com');
  assert.ok(reports[0].details.task?.includes(f.stored().id));
  assert.doesNotMatch(JSON.stringify(consoleLog.mock.calls), /Upstream transport details|PR two unavailable/);
  assert.doesNotMatch(JSON.stringify(f.stored()), /Upstream transport details|PR two unavailable/);
  assert.equal(f.notices().length, 1);
  assert.match(f.notices()[0].message, /"pr":1/);
  assert.deepEqual(f.stored().snapshot['2:pr'], second);
  assert.ok(f.stored().pr_status['2'].last_error);
  assert.ok(f.stored().pr_status['1'].last_success);
  manager = new GitHubSubscriptions(f.path, f.policy, f.queue, read);
  broken = false; revision++;
  t.mock.timers.tick(121_000); await manager.pump(() => true, signal());
  assert.equal(f.notices().length, 2);
  assert.notDeepEqual(f.stored().snapshot['2:pr'], second);
  assert.equal(f.stored().last_error, undefined);
  assert.equal(f.stored().pr_status['2'].failures, 0);
});

test('partial success gives repeated state transitions distinct notification ids', async t => {
  const f = fixture(t); let broken = false;
  const read: GitHubRead = async (endpoint, signal) => {
    if (/\/pulls\/2$/.test(endpoint)) { if (broken) throw new Error('unavailable'); return structuredClone(f.state.pr); }
    return f.read(endpoint, signal);
  };
  const manager = new GitHubSubscriptions(f.path, f.policy, f.queue, read);
  await manager.action({ ...selection, pull_requests: [1, 2], events: ['pull_request'] }, target, signal());
  broken = true;
  for (const draft of [true, false, true]) {
    f.state.pr.draft = draft;
    t.mock.timers.tick(61_000); await manager.pump(() => true, signal());
  }
  assert.equal(f.notices().length, 3);
  assert.equal(new Set(f.notices().map((n: any) => n.id)).size, 3);
});

test('editing review text is observable without copying its body into a notification', async t => {
  const f = fixture(t); await f.subscriptions.action(selection, target, signal());
  Object.assign(f.state.reviews[0], { body: 'Changed review body, kept private in this test' });
  t.mock.timers.tick(61_000); await f.subscriptions.pump(() => true, signal());
  assert.equal(f.notices().length, 1);
  assert.match(f.notices()[0].message, /"event":"reviews"/);
  assert.doesNotMatch(f.notices()[0].message, /Changed review body/);
});

for (const grouped of [true, false]) test(`50 PR selections survive restart, grouped=${grouped}`, async t => {
  const f = fixture(t);
  const read: GitHubRead = async () => structuredClone(f.state.pr);
  let subscriptions = new GitHubSubscriptions(f.path, f.policy, f.queue, read);
  const spec = { ...selection, events: ['pull_request'] };
  if (grouped) {
    await subscriptions.action({ ...spec, pull_requests: Array.from({ length: 50 }, (_, i) => i + 1) }, target, signal());
  } else {
    for (let pr = 1; pr <= 50; pr++) await subscriptions.action({ ...spec, pull_requests: [pr] }, target, signal());
  }
  subscriptions = new GitHubSubscriptions(f.path, f.policy, f.queue, read);
  const list = JSON.parse(await subscriptions.action({ action: 'list' }, target, signal()));
  assert.equal(list.subscriptions.length, grouped ? 1 : 50);
  assert.equal(list.subscriptions.reduce((n: number, s: any) => n + s.pull_requests.length, 0), 50);
  await assert.rejects(subscriptions.action({ ...spec, pull_requests: [51] }, target, signal()), /50 total PR selections/);
  const first = list.subscriptions[0];
  const duplicate = JSON.parse(await subscriptions.action({ ...spec, pull_requests: first.pull_requests }, target, signal()));
  assert.equal(duplicate.already_subscribed, true);
  await subscriptions.action({ action: 'cancel', id: first.id }, target, signal());
  await subscriptions.action({ ...spec, pull_requests: [51] }, target, signal());
  new GitHubSubscriptions(f.path, f.policy, f.queue, read);
});

test('new default polls after ten minutes and saved explicit intervals survive restart', async t => {
  const f = fixture(t);
  const { interval_seconds: _interval, ...spec } = selection;
  const created = JSON.parse(await f.subscriptions.action(spec, target, signal()));
  assert.equal(created.interval_seconds, 600);
  const baseline = f.requests.length;
  t.mock.timers.tick(61_000);
  await f.subscriptions.pump(() => true, signal());
  assert.equal(f.requests.length, baseline);
  t.mock.timers.tick(540_000);
  await f.subscriptions.pump(() => true, signal());
  assert.ok(f.requests.length > baseline);
  await f.subscriptions.action({ action: 'cancel', id: created.id }, target, signal());
  await f.subscriptions.action(selection, target, signal());
  const restored = new GitHubSubscriptions(f.path, f.policy, f.queue, f.read);
  const before = f.requests.length;
  t.mock.timers.tick(61_000);
  await restored.pump(() => true, signal());
  assert.ok(f.requests.length > before);
});

test('a single selection over 50 PRs is rejected before reading GitHub', async t => {
  const f = fixture(t);
  await assert.rejects(f.subscriptions.action({ ...selection, pull_requests: Array.from({ length: 51 }, (_, i) => i + 1) }, target, signal()), /1–50/);
  assert.equal(f.requests.length, 0);
});

test('concurrent identical registrations share one saved subscription', async t => {
  const f = fixture(t);
  const replies = await Promise.all([1, 2].map(() => f.subscriptions.action(selection, target, signal())));
  assert.equal(JSON.parse(replies[0]).id, JSON.parse(replies[1]).id);
  const list = JSON.parse(await f.subscriptions.action({ action: 'list' }, target, signal()));
  assert.equal(list.subscriptions.length, 1);
  assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).subscriptions.length, 1);
});

test('concurrent registrations cannot both consume the last PR slot', async t => {
  const f = fixture(t);
  const manager = new GitHubSubscriptions(f.path, f.policy, f.queue, async () => structuredClone(f.state.pr));
  const spec = { ...selection, events: ['pull_request'] };
  await manager.action({ ...spec, pull_requests: Array.from({ length: 49 }, (_, i) => i + 1) }, target, signal());
  const results = await Promise.allSettled([50, 51].map(pr => manager.action({ ...spec, pull_requests: [pr] }, target, signal())));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  assert.match(rejected.reason.message, /50 total PR selections/);
  const restored = new GitHubSubscriptions(f.path, f.policy, f.queue, f.read);
  const list = JSON.parse(await restored.action({ action: 'list' }, target, signal()));
  assert.equal(list.subscriptions.reduce((n: number, s: any) => n + s.pull_requests.length, 0), 50);
});

for (const stage of ['write', 'rename']) test(`failed registration ${stage} is not retained or persisted by a later subscription`, async t => {
  const f = fixture(t), blocker = stage === 'write' ? f.path + '.tmp' : f.path;
  mkdirSync(blocker);
  await assert.rejects(f.subscriptions.action(selection, target, signal()));
  rmSync(blocker, { recursive: true });
  const list = JSON.parse(await f.subscriptions.action({ action: 'list' }, target, signal()));
  assert.equal(list.subscriptions.length, 0);
  const other = { ...selection, events: ['pull_request'] };
  await f.subscriptions.action(other, target, signal());
  assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).subscriptions.length, 1);
  const retried = JSON.parse(await f.subscriptions.action(selection, target, signal()));
  assert.equal(retried.baseline_saved, true);
  assert.equal(retried.already_subscribed, undefined);
  assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).subscriptions.length, 2);
});

for (const operation of ['cancel', 'reconcile'] as const) {
  for (const stage of ['write', 'rename'] as const) {
    test(`${operation} preserves subscription and queued notice after failed ${stage}`, async t => {
      const f = fixture(t);
      const first = JSON.parse(await f.subscriptions.action(selection, target, signal()));
      f.state.pr.draft = true;
      t.mock.timers.tick(61_000);
      await f.subscriptions.pump(() => true, signal());
      const notice = f.notices()[0];
      // The inbox was saved, but the process stopped before clearing its outbox.
      const persisted = JSON.parse(readFileSync(f.path, 'utf8'));
      const pending = { id: notice.id, message: notice.message };
      persisted.subscriptions[0].pending = pending;
      writeFileSync(f.path, JSON.stringify(persisted));
      const subscriptions = new GitHubSubscriptions(f.path, f.policy, f.queue, f.read);
      const blocker = stage === 'write' ? f.path + '.tmp' : f.path;
      if (stage === 'rename') rmSync(f.path);
      mkdirSync(blocker);
      const cancel = async () => {
        if (operation === 'cancel') await subscriptions.action({ action: 'cancel', id: first.id }, target, signal());
        else subscriptions.reconcile(() => false);
      };
      await assert.rejects(cancel());
      const listed = JSON.parse(await subscriptions.action({ action: 'list' }, target, signal()));
      assert.equal(listed.subscriptions[0].state, 'active');
      assert.equal(f.notices().length, 1);
      rmSync(blocker, { recursive: true });
      // A later unrelated successful save must not commit the failed cancellation.
      await subscriptions.action(selection, { ...target, room: '!other:example.com' }, signal());
      assert.equal(f.stored().state, 'active');
      assert.deepEqual(f.stored().pending, pending);
      await cancel();
      assert.equal(f.stored().state, 'cancelled');
      assert.equal(f.stored().pending, undefined);
      assert.equal(f.notices().length, 0);
    });
  }
}

test('reconcile retries inbox cancellation after subscription cancellation was saved', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  f.state.pr.draft = true;
  t.mock.timers.tick(61_000);
  await f.subscriptions.pump(() => true, signal());
  const cancel = f.queue.cancelNotifications.bind(f.queue);
  t.mock.method(f.queue, 'cancelNotifications', () => { throw new Error('Inbox write failed'); }, { times: 1 });
  assert.throws(() => f.subscriptions.reconcile(() => false), /Inbox write failed/);
  assert.equal(f.stored().state, 'cancelled');
  assert.equal(f.notices().length, 1);
  t.mock.method(f.queue, 'cancelNotifications', cancel);
  f.subscriptions.reconcile(() => true);
  assert.equal(f.notices().length, 0);
});

test('subscription handoff and failure-notice errors retain their original diagnostics', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  const reports: { error: unknown; details: DiagnosticContext }[] = [];
  configureOwnerDiagnostics((error, details) => reports.push({ error, details }));
  t.after(() => configureOwnerDiagnostics(undefined));
  t.mock.method(console, 'error', () => {});
  const original = Object.assign(new Error('Background storage write failed'), { code: 'EIO' });
  t.mock.method(f.queue, 'notify', () => { throw original; });
  f.state.pr.draft = true;
  for (let attempt = 0; attempt < 3; attempt++) {
    t.mock.timers.tick(1_000_000);
    await f.subscriptions.pump(() => true, signal());
  }
  assert.deepEqual(reports.map(r => r.details.operation), ['github.poll', 'github.poll', 'github.poll', 'github.notify']);
  assert.ok(reports.every(r => r.error === original));
  assert.ok(f.stored().pending, 'failed event handoff remains retryable');
});

test('cancelling a PR poll does not report an operational failure', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  let cancel = false;
  const manager = new GitHubSubscriptions(f.path, f.policy, f.queue, async (endpoint, s) => {
    if (cancel) { controller.abort(); s.throwIfAborted(); }
    return f.read(endpoint, s);
  });
  await manager.action(selection, target, controller.signal);
  const reports: unknown[] = [];
  configureOwnerDiagnostics(error => reports.push(error));
  t.after(() => configureOwnerDiagnostics(undefined));
  cancel = true;
  t.mock.timers.tick(61_000);
  await manager.pump(() => true, controller.signal);
  assert.equal(reports.length, 0);
  assert.equal(f.stored().failures, 0);
});

test('a pending GitHub event is persisted before every handoff attempt after a write failure', async t => {
  const f = fixture(t);
  await f.subscriptions.action(selection, target, signal());
  f.state.pr.draft = true;
  mkdirSync(f.path + '.tmp');
  t.mock.timers.tick(61_000);
  await assert.rejects(f.subscriptions.pump(() => true, signal()), { code: 'EISDIR' });
  assert.equal(f.notices().length, 0);
  assert.equal(f.stored().pending, undefined);
  t.mock.timers.tick(1_000_000);
  await assert.rejects(f.subscriptions.pump(() => true, signal()), { code: 'EISDIR' });
  assert.equal(f.notices().length, 0, 'no handoff while the pending event cannot be saved');
  rmSync(f.path + '.tmp', { recursive: true });
  t.mock.timers.tick(1_000_000);
  await f.subscriptions.pump(() => true, signal());
  assert.equal(f.notices().length, 1);
  const manager = new GitHubSubscriptions(f.path, f.policy, f.queue, f.read);
  t.mock.timers.tick(1_000_000);
  await manager.pump(() => true, signal());
  assert.equal(f.notices().length, 1, 'persisted snapshot prevents replay after restart');
});

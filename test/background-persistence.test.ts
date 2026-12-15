// Notification persistence failures must remain retryable.
// Only temporary fixtures are modified; no Matrix, GitHub, model or real processes.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTasks } from '../src/background-tasks.js';
import { createConfirmationJobs } from '../src/decision-jobs.js';

const target = { room: '!private:test', sender: '@human:test', key: 'linked-key', session: 'session' };
const signal = () => new AbortController().signal;
function fixture(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'riftjack-audit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function failDirectorySync(t: TestContext) {
  const sync = fs.fsyncSync;
  const flush = t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('directory sync failure');
    sync(fd);
  });
  syncBuiltinESMExports();
  return () => { flush.mock.restore(); syncBuiltinESMExports(); };
}

for (const operation of ['remind', 'notify', 'update', 'cancel']) test(`directory sync failure preserves the previous queue for ${operation}`, t => {
  const root = fixture(t), file = join(root, 'background.json');
  const queue = new BackgroundTasks(file, root);
  const action = (input: unknown) => JSON.parse(queue.action(input, target, signal()));
  const reminder = { action: 'remind', label: 'Check', message: 'Inspect results', deliver: 'agent', delay_minutes: 1 };
  const { id } = action(reminder);
  const before = action({ action: 'list' });
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const change = () => operation === 'notify' ? queue.notify('result', target, 'Done', { group: 'job', progress: false })
    : operation === 'cancel' ? action({ action: 'cancel', id })
    : action({ ...reminder, action: operation, label: 'Changed', ...(operation === 'update' && { id }) });
  const restore = failDirectorySync(t);
  try {
    assert.throws(change);
    assert.deepEqual(action({ action: 'list' }), before);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved);
  } finally { restore(); }
  const reopen = () => JSON.parse(new BackgroundTasks(file, root).action({ action: 'list' }, target, signal()));
  assert.deepEqual(reopen(), before);
  change();
  assert.notDeepEqual(action({ action: 'list' }), before);
  assert.deepEqual(reopen(), action({ action: 'list' }));
});

for (const deliver of ['agent', 'room']) test(`failed ${deliver} admission restores the waiting occurrence before returning`, async t => {
  const root = fixture(t), file = join(root, 'background.json'), queue = new BackgroundTasks(file, root);
  const reminder = { action: 'remind', label: 'Check', message: 'Inspect results', deliver, delay_minutes: 1 };
  const { due } = JSON.parse(queue.action(reminder, target, signal()));
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  let observed: unknown;
  const attempt = async (_target: unknown, _message: unknown, admit: () => void) => {
    const restore = failDirectorySync(t);
    try { assert.throws(admit); } finally { restore(); }
    observed = JSON.parse(readFileSync(file, 'utf8'));
    return false;
  };
  await queue.pump({ valid: () => true, deliver: attempt, post: attempt, report: e => { throw e; } }, Date.parse(due));
  assert.deepEqual(observed, saved);
  let deliveries = 0;
  const retry = async (_target: unknown, _message: unknown, admit: () => void) => { admit(); deliveries++; return true; };
  await new BackgroundTasks(file, root).pump({ valid: () => true, deliver: retry, post: retry, report: e => { throw e; } }, Date.parse(due));
  assert.equal(deliveries, 1);
});

test('notification admission retries after failed persistence and survives restart', t => {
  const root = fixture(t), file = join(root, 'background.json');
  const queue = new BackgroundTasks(file, root);
  // Force one deterministic write failure, then restore the writable location.
  mkdirSync(file + '.tmp');
  const notify = () => queue.notify('result-1', target, 'Completed operation', { group: 'operation-1', progress: false });
  assert.throws(notify);
  assert.equal(JSON.parse(queue.action({ action: 'list' }, target, signal())).length, 0);
  rmSync(file + '.tmp', { recursive: true });
  assert.doesNotThrow(notify);
  assert.equal(JSON.parse(queue.action({ action: 'list' }, target, signal())).length, 1);
  assert.equal(JSON.parse(new BackgroundTasks(file, root).action({ action: 'list' }, target, signal())).length, 1);
});

test('approval result is marked notified only after its notification is persisted', t => {
  const root = fixture(t), file = join(root, 'background.json'), jobsFile = join(root, 'jobs.json');
  const queue = new BackgroundTasks(file, root), errors: unknown[] = [];
  writeFileSync(jobsFile, JSON.stringify({ version: 1, jobs: [{
    id: '00000000-0000-0000-0000-000000000001', target, input: { question: 'Test only' },
    state: 'approved', created: Date.now(), expires: Date.now() + 10000,
    result: '{"status":"approved"}', notified: false,
  }] }));
  const options = { timeoutMs: 10000, valid: () => true, authorize: async () => {}, send: async () => {},
    notify: (id: string, scope: typeof target, message: string) => queue.notify(id, scope, message, { group: id, progress: false }),
    report: (error: unknown) => { errors.push(error); } };
  const jobs = createConfirmationJobs(jobsFile, options);
  mkdirSync(file + '.tmp'); jobs.pump(); assert.equal(errors.length, 1);
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].notified, false);
  rmSync(file + '.tmp', { recursive: true }); jobs.pump();
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].notified, true);
  const recovered = new BackgroundTasks(file, root);
  let redeliveries = 0;
  createConfirmationJobs(jobsFile, { ...options, notify: () => { redeliveries++; } }).pump();
  assert.equal(redeliveries, 0);
  assert.equal(JSON.parse(recovered.action({ action: 'list' }, target, signal())).length, 1);
});



test('busy model delivery does not block other observations or room reminders', async t => {
  const root = fixture(t), file = join(root, 'background.json');
  const queue = new BackgroundTasks(file, root);
  queue.notify('agent-result', target, 'Model work', { group: 'model-work', progress: false });
  let release!: () => void, started!: () => void, posts = 0, turns = 0;
  const pending = new Promise<void>(r => { release = r; });
  const entered = new Promise<void>(r => { started = r; });
  const options = { valid: () => true, report: (e: unknown) => { throw e; },
    deliver: async (_target: unknown, _event: unknown, admitted: () => void) => {
      if (turns) return false;
      turns++; admitted(); started(); await pending; return true;
    },
    post: async (_target: unknown, _text: unknown, admitted: () => void) => { admitted(); posts++; return true; } };
  const running = queue.pump(options);
  await entered;
  const reminder = JSON.parse(queue.action({ action: 'remind', label: 'Room reminder', message: 'Due now', deliver: 'room', delay_minutes: 1 }, target, signal()));
  writeFileSync(join(root, 'status.json'), '{"status":"complete"}');
  queue.action({ action: 'watch', label: 'Build', status_file: 'status.json', field: 'status', terminal: ['complete'] }, target, signal());
  await queue.pump(options, Date.parse(reminder.due));
  assert.equal(posts, 1);
  assert.equal(turns, 1, 'ongoing delivery is not duplicated');
  writeFileSync(join(root, 'status.json'), '{"status":"running"}');
  release(); await running;
  const restored = new BackgroundTasks(file, root);
  const delivered: string[] = [];
  await restored.pump({ ...options, deliver: async (_t, message, admit) => {
    delivered.push(message.content!.body!); admit(); return true;
  } });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /"status":"complete"/);
  assert.doesNotMatch(delivered[0], /previous notification turn/, 'unadmitted observations are not interrupted turns');
  assert.equal(posts, 1);
});


for (const change of [{ room: '!other:test' }, { sender: '@other:test' }, { thread: '$other' }]) {
  test(`linked conversation tools isolate ${Object.keys(change)[0]}`, t => {
    const root = fixture(t), queue = new BackgroundTasks(join(root, 'background.json'), root);
    const input = { action: 'remind', label: 'Reminder', message: 'Private body', deliver: 'agent', delay_minutes: 5 };
    const created = JSON.parse(queue.action(input, target, signal()));
    const other = { ...target, ...change };
    assert.equal(JSON.parse(queue.action({ action: 'list' }, other, signal())).length, 0);
    assert.throws(() => queue.action({ action: 'cancel', id: created.id }, other, signal()));
    assert.throws(() => queue.action({ ...input, action: 'update', id: created.id }, other, signal()));
    queue.action({ action: 'cancel', id: created.id }, target, signal());
    assert.equal(JSON.parse(queue.action({ action: 'history' }, other, signal())).total, 0);
    writeFileSync(join(root, 'status.json'), '{"status":"running"}');
    const watch = { action: 'watch', label: 'Build', status_file: 'status.json', field: 'status', terminal: ['done'] };
    const first = JSON.parse(queue.action(watch, target, signal()));
    const second = JSON.parse(queue.action(watch, other, signal()));
    assert.notEqual(first.id, second.id, 'duplicate registration never reuses another conversation');
  });
}

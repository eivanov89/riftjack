import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CaseHandoffs } from '../src/case-handoffs.js';
import { executorPolicy, parseExecutorRequest } from '../src/executor-protocol.js';
import { PublicError } from '../src/errors.js';
import { State } from '../src/state.js';
import type { MatrixEvent } from '../src/bridge.js';

test('completed work binds to the original encrypted request and its dispatch across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const author = '@author:example.com', executor = '@worker:example.com', room = '!jobs:example.com';
  const state = join(dir, 'active.json'), ledger = join(dir, 'case-compute-receipts.json');
  writeFileSync(join(dir, 'case-handoff-ledger.json'), '{}');
  writeFileSync(join(dir, 'case-compute-pending.json'), '{}');
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify({ state, author, coordinator: '@editor:example.com',
    room: '!reports:example.com', executorEvidence: { room, executor, requesters: [author] } }));
  writeFileSync(ledger, JSON.stringify({ '$previous': { case: 'demo/0001_work', dispatch: 'past', job: 'past', argv: ['true'],
    sender: author, started: 1, result: { event: '$past', body: 'Done', ended: 2 } } }));
  const activate = (dispatch: string) => writeFileSync(state, JSON.stringify({ active: { case: 'demo/0001_work', dispatch } }));
  const records = () => JSON.parse(readFileSync(ledger, 'utf8'));
  const load = () => CaseHandoffs.load(dir)!;
  assert.throws(() => load().validateEvidence({ agent: () => undefined, room: () => undefined }), PublicError);
  const previous = records().$previous;
  activate('one');
  const body = '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: 'check', argv: ['/bin/true'] });
  const tag = load().evidenceTag(author, room, body);
  assert.ok(tag);
  const policy = executorPolicy({ workspace: dir, rooms: [room], senders: [author], mode: 'full', sudoActions: { inventory: ['/bin/true'] } });
  const argv = ['/bin/true'];
  const accepted = [{ argv }, { argv, cwd: '.', timeoutSeconds: 30, wakeIntervalSeconds: 10, sudo: false },
    { argv, sudo: true }, { sudoAction: 'inventory' }];
  const rejected = [{ argv, timeoutSeconds: 0 }, { argv, wakeIntervalSeconds: 5 }, { argv, cwd: 42 }, { argv, extra: true },
    { argv, sudoAction: 'inventory' }, { action: 'status' }, { action: 'cancel' }, { action: 'log' }, { argv: [...argv, 'x'.repeat(16000)] }];
  const wire = (fields: object) => '!exec ' + executor + ' ' + JSON.stringify({ action: 'run', id: 'check', ...fields });
  for (const fields of accepted) assert.ok(load().evidenceTag(author, room, wire(fields)));
  for (const fields of rejected) assert.equal(load().evidenceTag(author, room, wire(fields)), undefined);
  const hostDenied = wire({ sudoAction: 'unconfigured' });
  assert.ok(load().evidenceTag(author, room, hostDenied));
  assert.throws(() => parseExecutorRequest(hostDenied, executor, policy), /owner-configured/);
  assert.equal(load().evidenceTag(author, room, body.replace('/bin/true', 'true')), undefined);
  const request: MatrixEvent = { type: 'm.room.message', room_id: room, event_id: '$request', sender: author, origin_server_ts: 10,
    content: { msgtype: 'm.text', body, 'riftjack.case_dispatch': tag } };
  const completion = { reason: 'completed', jobId: 'check', request: '$request' };
  const result: MatrixEvent = { type: 'm.room.message', room_id: room, event_id: '$done', sender: executor, origin_server_ts: 12,
    content: { msgtype: 'm.notice', body: 'Done', 'm.mentions': { user_ids: [author] },
      'm.relates_to': { rel_type: 'm.thread', event_id: '$request' }, 'riftjack.executor_result': completion } };
  const observe = (event: MatrixEvent, source = room) => load().observeEvidence(author, source, event, async () => true);
  await observe(result);
  assert.deepEqual(records(), { $previous: previous });
  await observe({ ...request, sender: '@other:example.com' });
  assert.equal(records().$request, undefined);
  await load().observeEvidence(author, room, request, async () => false);
  assert.equal(records().$request, undefined);
  await observe(request);
  assert.deepEqual(records().$request.argv, ['/bin/true']);
  for (const invalid of [{ ...result, sender: '@other:example.com' }, { ...result, sender: author },
    { ...result, content: { ...result.content, 'm.mentions': { user_ids: [] } } }, { ...result, room_id: '!elsewhere:example.com' },
    { ...result, origin_server_ts: 9 }, ...[
      { 'm.mentions': { user_ids: [executor] } }, { 'm.relates_to': { rel_type: 'm.thread', event_id: '$other' } },
      { 'riftjack.executor_result': { ...completion, request: '$unknown' } },
      { 'riftjack.executor_result': { ...completion, jobId: 'other' } },
    ].map(fields => ({ ...result, content: { ...result.content, ...fields } }))]) await observe(invalid);
  await observe(result, '!other:example.com');
  assert.equal(records().$request.result, undefined);
  writeFileSync(state, JSON.stringify({ active: { case: 'demo/0001_work', dispatch: 'one' }, pause: true }));
  assert.equal(load().evidenceTag(author, room, body), undefined);
  await observe(result);
  assert.equal(records().$request.result, undefined);
  activate('one');
  await observe(result);
  await observe({ ...result, event_id: '$duplicate' });
  assert.deepEqual(records().$request.result, { body: 'Done', ended: 12, event: '$done' });
  await observe({ ...request, event_id: '$unfinished' });
  activate('two');
  await observe({ ...request, event_id: '$delayed' });
  await observe({ ...result, content: { ...result.content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$unfinished' },
    'riftjack.executor_result': { ...completion, request: '$unfinished' } } });
  assert.equal(records().$delayed, undefined);
  assert.equal(records().$unfinished.result, undefined);
  assert.deepEqual(records().$previous, previous);
});

test('offline configuration checks the evidence route before replacing a running connector', t => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-preflight-')), workspace = join(dir, 'workspace');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(workspace);
  const owner = '@owner:example.com', requester = '@requester:example.com', executor = '@executor:example.com';
  const home = '!home:example.com', room = '!compute:example.com', state = join(dir, 'active.json');
  const author = '@author:example.com', coordinator = '@editor:example.com', reports = '!reports:example.com';
  const agents = [requester, author, coordinator].map((bot, i) => ({ bot, owner,
    home: i ? '!home' + i + ':example.com' : home, session: 'session' + i }));
  const accounts = agents.map(({ bot }) => ({ userId: bot,
    kind: bot === requester ? 'grok' as const : 'codex' as const, name: bot, accessToken: 'test' }));
  accounts.push({ userId: '@standalone:example.com', kind: 'codex', name: 'Dedicated', accessToken: 'test' });
  writeFileSync(join(dir, 'accounts.json'), JSON.stringify(accounts));
  const sessions = new State(join(dir, 'sessions.json'));
  for (const [i, agent] of agents.entries()) sessions.update(JSON.stringify([agent.home, owner, null]), { [accounts[i].kind]: agent.session });
  const links = { version: 1, agents, rooms: [
    { room, owner, bots: [requester, author, coordinator], observers: [executor], executors: [executor] },
    { room: reports, owner, bots: [author, coordinator], observers: [], executors: [] },
  ] };
  const linksFile = join(dir, 'conversation-links.json');
  writeFileSync(linksFile, JSON.stringify(links));
  for (const name of ['case-handoff-ledger.json', 'case-compute-receipts.json', 'case-compute-pending.json']) {
    writeFileSync(join(dir, name), '{}');
  }
  const policyFile = join(dir, 'case-handoffs.json'), policy = { state, room: reports,
    author, coordinator, executorEvidence: { room, executor, requesters: [requester] } };
  writeFileSync(policyFile, JSON.stringify(policy));
  const check = (workerPort = '8801', dedicated?: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], {
    encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com',
      MATRIX_OWNER_ID: owner, DATA_DIR: dir, RIFTJACK_WORKSPACE: workspace, WORKER_PORT: workerPort,
      ...(dedicated && { EXECUTOR_CLIENTS_FILE: dedicated }) },
  });
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  const dedicated = join(dir, 'executor-clients.json');
  const route = (bot: string, target: string) => writeFileSync(dedicated, JSON.stringify({ executors: { build: executor },
    bots: { [bot]: { grants: { build: target } } } }));
  route('@standalone:example.com', room);
  const conflict = check('8801', dedicated);
  assert.equal(conflict.status, 78, conflict.stderr);
  assert.match(conflict.stderr, /dedicated/);
  route('@standalone:example.com', '!other:example.com');
  const separate = check('8801', dedicated);
  assert.equal(separate.status, 0, separate.stderr);
  route(author, room);
  const dormant = check('8801', dedicated);
  assert.equal(dormant.status, 0, dormant.stderr);
  writeFileSync(policyFile, JSON.stringify({ ...policy, room, author: requester }));
  const invalidRole = check();
  assert.equal(invalidRole.status, 78, invalidRole.stderr);
  assert.match(invalidRole.stderr, /private notification support/);
  writeFileSync(policyFile, JSON.stringify(policy));
  const disabled = check('0');
  assert.equal(disabled.status, 78, disabled.stderr);
  assert.match(disabled.stderr, /WORKER_PORT/);
  links.rooms[0].executors = [];
  writeFileSync(linksFile, JSON.stringify(links));
  const invalid = check();
  assert.equal(invalid.status, 78, invalid.stderr);
  assert.match(invalid.stderr, /configured executor/);
  links.rooms[0].executors = [executor];
  writeFileSync(linksFile, JSON.stringify(links));
  policy.executorEvidence.requesters = [author];
  writeFileSync(policyFile, JSON.stringify(policy));
  const ordinaryWorker = check('0');
  assert.equal(ordinaryWorker.status, 0, ordinaryWorker.stderr);
});

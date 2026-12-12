import { AppServer } from '../src/app-server.js';
import { routingInstructions } from '../src/routing-instructions.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { createBackend } from '../src/backends.js';
import { loadConfig } from '../src/config.js';
import { State } from '../src/state.js';
import type { BackendReply } from '../src/media.js';
import { Bridge, type MatrixEvent } from '../src/bridge.js';
import { configForWorkspace } from '../src/workspace.js';
import { codexUsage } from '../src/codex-usage.js';
import { approvalInstructions } from '../src/approval-instructions.js';
import { codexModelOptions } from '../src/codex-models.js';
import { CodexCyberPolicyError, ProviderNotice, PublicTimeoutError, UsageLimitError } from '../src/errors.js';
import { hostErrorDetails } from '../src/host-diagnostics.js';

function setup(t: { after(fn: () => void): void }, accountType = 'chatgpt') {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-app-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, 'fake-codex.cjs');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const lock = path.join(__dirname, 'active.lock');
fs.closeSync(fs.openSync(lock, 'wx'));
process.on('exit', () => fs.unlinkSync(lock));
const log = value => fs.appendFileSync(__filename + '.calls', JSON.stringify(value) + '\\n');
log({ args: process.argv.slice(2), cwd: process.cwd(), credentials: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'SYNAPSE_ADMIN_TOKEN', 'SYNAPSE_REGISTRATION_SHARED_SECRET', 'MATRIX_OWNER_ID'].filter(key => process.env[key]) });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const respond = (id, result) => send({ id, result });
const threadId = 'thread_1', turnId = 'turn_1';
let prompt = '', instructions = '', updates = [];
const turnError = () => fs.existsSync(path.join(__dirname, 'turn-error.json'))
  ? JSON.parse(fs.readFileSync(path.join(__dirname, 'turn-error.json'), 'utf8')) : null;
const complete = (text, status = 'completed') => {
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'comment', type: 'agentMessage', text: 'Checking the project.', phase: 'commentary' } } });
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'answer', type: 'agentMessage', text, phase: 'final_answer' } } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items: [], error: turnError() } } });
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line); log(message);
  const { id, method, params: p } = message;
  if (method === 'initialize') return respond(id, {});
  if (method === 'initialized') return;
  if (method === 'config/read') {
    const overrides = process.argv.slice(2).filter(arg => arg.startsWith('features.network_proxy='));
    const proxy = JSON.parse(overrides[0].split('=').slice(1).join('=').replace(/=/g, ':'));
    if (fs.existsSync(path.join(__dirname, 'wide-network'))) proxy.domains['*'] = 'allow';
    return respond(id, {config: {sandbox_mode:'workspace-write', sandbox_workspace_write:{network_access:true}, features:{network_proxy:proxy}}});
  }
  if (method === 'account/read') return respond(id, { account: { type: ${JSON.stringify(accountType)} } });
  if (method === 'model/list') {
    const fixture = path.join(__dirname, 'catalog.json');
    if (fs.existsSync(fixture)) {
      const pages = JSON.parse(fs.readFileSync(fixture, 'utf8'));
      const page = pages[p.cursor || 'first'];
      if (page === 'wait') return;
      if (page === 'error') return send({id, error: {code:-32601, message:'Unsupported model/list'}});
      return respond(id, page);
    }
    const model = name => ({ model: name, isDefault: !p.cursor, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{reasoningEffort:'low'}, {reasoningEffort:'medium'}],
      serviceTiers: [{id:'default'}], defaultServiceTier: 'default' });
    return respond(id, {data: [model(p.cursor ? 'second-model' : 'first-model')], nextCursor: p.cursor ? null : 'page2'});
  }
  if (method === 'account/rateLimits/read') {
    const file = path.join(__dirname, 'quota.json');
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data === 'unavailable') return send({ id, error: { code: -32603, message: 'private service detail' } });
      return respond(id, data);
    }
    return respond(id, { rateLimits: { primary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: Date.now() / 1000 + 86400 } } });
  }
  if (method === 'plugin/read') return respond(id, { plugin: {
    marketplaceName: 'openai-curated-remote', description: 'Test GitHub integration',
    apps: [{ name: 'GitHub' }], mcpServers: ['github'],
    summary: { name: p.pluginName, installed: p.pluginName === 'installed', installPolicy: 'AVAILABLE', availability: 'AVAILABLE' }
  } });
  if (method === 'plugin/install') {
    if (p.pluginName === 'failure') return send({ id, error: { code: -32603, message: 'Secret diagnostic' } });
    return respond(id, { authPolicy: 'ON_USE', appsNeedingAuth: [{ name: 'GitHub', installUrl: 'https://github.test/login' }] });
  }
  if (method === 'thread/resume' && p.threadId === 'busy_thread') return send({ id, error: { code: -32600, message: 'thread busy_thread already has an active writer' } });
  if (method === 'thread/start' || method === 'thread/resume') {
    // Codex validates the transport even for a disabled MCP server.
    for (const [key, server] of Object.entries(p.config || {})) {
      if (key.startsWith('mcp_servers.') && !server.url && !server.command) {
        return send({ id, error: { code: -32600, message: 'failed to load configuration: invalid transport' } });
      }
    }
    if (p.developerInstructions !== undefined) instructions = p.developerInstructions;
    return respond(id, { thread: { id: threadId }, model: 'resolved-model', reasoningEffort: 'medium', serviceTier: 'default', cwd: process.cwd() });
  }
  if (method === 'thread/inject_items') {
    if (fs.existsSync(path.join(__dirname, 'reject-instructions'))) return send({ id, error: { code: -32603, message: 'Test injection failure' } });
    instructions = p.items[0].content[0].text;
    return respond(id, {});
  }
  if (method === 'turn/start') {
    prompt = p.input[0].text;
    if (prompt.includes('[immediate-fail]')) return respond(id, { turn: { id: turnId, status: 'failed', error: turnError() } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });
    const begin = () => {
      respond(id, { turn: { id: turnId, status: 'inProgress', items: [] } });
      if (prompt.includes('[compact]')) {
        const item = { id: 'compact-1', type: 'contextCompaction' };
        send({ method: 'item/started', params: { threadId: 'other-thread', turnId, item } });
        send({ method: 'item/started', params: { threadId, turnId: 'other-turn', item } });
        for (let i = 0; i < 2; i++) send({ method: 'item/started', params: { threadId, turnId, item } });
        if (prompt.includes('[unfinished]')) return complete('', 'failed');
        for (let i = 0; i < 2; i++) send({ method: 'item/completed', params: { threadId, turnId, item } });
      }
      if (prompt.includes('[fail]')) return complete('', 'failed');
      if (prompt.includes('[interrupted]')) return complete('', 'interrupted');
      if (prompt.includes('[wait]')) return;
      if (prompt.includes('[approval]')) return send({ id: 999, method: 'item/commandExecution/requestApproval', params: {} });
      if (prompt.includes('[confirm]')) {
        const params = { threadId: prompt.includes('[wrong-thread]') ? 'other' : threadId, turnId, itemId: 'command', command: 'echo approved', cwd: __dirname, availableDecisions: ['accept', 'decline'], reason: 'Test approval' };
        if (prompt.includes('[remember]') || prompt.includes('[auto-prefix]')) {
          params.proposedExecpolicyAmendment = ['echo', 'approved'];
          params.availableDecisions.push({ acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } });
          if (prompt.includes('[remember]')) params.reason += '\\nRiftjack-Persist: ' + JSON.stringify(params.proposedExecpolicyAmendment);
        }
        send({ id: 'approval-A', method: 'item/commandExecution/requestApproval', params });
        if (prompt.includes('[parallel]')) send({ id: 1001, method: 'item/commandExecution/requestApproval', params: { ...params, command: 'echo second' } });
        return;
      }
      if (prompt.includes('[form]')) return send({ id: 'approval-A', method: 'mcpServer/elicitation/request', params: {
        threadId, turnId: null, serverName: 'github', mode: 'form', message: 'Confirm operation',
        requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'] }
      } });
      if (prompt.includes('[question]')) return send({ id: 'approval-A', method: 'item/tool/requestUserInput', params: {
        threadId, turnId, itemId: 'question', questions: [{ id: 'color', question: 'Which color?', isSecret: false, options: null }]
      } });
      if (prompt.includes('[attachment]')) {
        const root = JSON.parse(instructions.split("conversation's outbox: ")[1].split('. It is emptied')[0]);
        fs.writeFileSync(path.join(root, 'answer.txt'), 'file contents');
        return complete('Here is the file.\\n' + String.fromCharCode(96).repeat(3) + 'matrix-attachments\\n' + JSON.stringify({ files: [{ path: 'answer.txt' }] }) + '\\n' + String.fromCharCode(96).repeat(3));
      }
      complete('done');
    };
    if (prompt.includes('[slow-start]')) setTimeout(begin, 30); else begin();
    return;
  }
  if (id === 999) return complete(message.result?.decision === 'decline' ? 'denied' : 'WRONG');
  if (id === 'approval-A' || id === 1001) {
    updates.push(id + ': ' + JSON.stringify(message.result));
    if (!prompt.includes('[parallel]') || updates.length === 2) complete(updates.join(' | '));
    return;
  }
  if (method === 'turn/steer') {
    const text = p.input[0].text;
    if (text.includes('[withdraw]')) send({ method: 'serverRequest/resolved', params: { threadId, requestId: 'approval-A' } });
    if (text.includes('[transport-failure]')) return process.exit(1);
    if (text.includes('[finish-race]')) {
      complete('finished before update');
      return send({ id, error: { code: -32600, message: 'No active turn' } });
    }
    if (text.includes('[reject]')) return send({ id, error: { code: -32600, message: 'Rejected' } });
    updates.push(text); respond(id, { turnId });
    if (text.includes('[finish]')) complete('steered: ' + updates.join(' | '));
    return;
  }
  if (method === 'turn/interrupt') { respond(id, {}); complete('', 'interrupted'); return; }
});
process.stdin.on('end', () => process.exit(0));
`, { mode: 0o700 });
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: dir, CODEX_PATH: executable });
  const state = new State(join(dir, 'sessions.json'));
  const backend = createBackend(config, state);
  const calls = () => existsSync(executable + '.calls') ? readFileSync(executable + '.calls', 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { dir, state, backend, calls, config };
}
const signal = () => new AbortController().signal;

test('automatic reviewer is explicit on process, thread and turn; changing it refreshes resumed instructions', async t => {
  const f = setup(t);
  for (const reviewer of ['auto_review', 'user'] as const) {
    const backend = createBackend({ ...f.config, codexApprovalsReviewer: reviewer }, f.state);
    await backend('codex', 'hello', 'key', signal(), '@owner:test', [], async () => { throw new Error('Unexpected interaction'); });
    const calls = f.calls();
    const args = calls.filter(c => c.args).at(-1).args;
    assert.ok(args.includes(`approvals_reviewer="${reviewer}"`));
    assert.ok(args.includes('approval_policy="on-request"'));
    assert.ok(args.includes('sandbox_mode="workspace-write"'));
    const thread = calls.filter(c => c.method === 'thread/start' || c.method === 'thread/resume').at(-1);
    assert.equal(thread.params.approvalsReviewer, reviewer);
    assert.equal(thread.method, reviewer === 'auto_review' ? 'thread/start' : 'thread/resume');
    assert.equal(calls.filter(c => c.method === 'turn/start').at(-1).params.approvalsReviewer, reviewer);
  }
  const start = f.calls().find(c => c.method === 'thread/start').params.developerInstructions;
  assert.match(start, /automatic approval review rejects/);
  assert.match(start, /Detached launches require Matrix confirmation unless the owner’s host policy covers the request/);
  assert.match(start, /Publication follows the connector’s grant or confirmation policy/);
  const injection = f.calls().find(c => c.method === 'thread/inject_items');
  assert.ok(injection.params.items[0].content[0].text.includes(approvalInstructions('codex', 'user')));
});

test('automatic review does not enable approvals for noninteractive metadata or never-policy tasks', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, codexApprovalsReviewer: 'auto_review', codexApprovalPolicy: 'never' }, f.state);
  await backend('codex', 'hello', 'key', signal(), '@owner:test', [], async () => { throw new Error('Unexpected interaction'); });
  assert.equal(f.calls().find(c => c.method === 'thread/start').params.approvalPolicy, 'never');
  await backend('codex', 'hello', 'key', signal(), '@owner:test');
  const resumed = f.calls().find(c => c.method === 'thread/resume').params;
  assert.equal(resumed.approvalPolicy, 'never');
  assert.equal(resumed.approvalsReviewer, 'user');
});

test('model discovery follows all catalog pages without a model turn or approval requests', async t => {
  const f = setup(t);
  const text = await codexModelOptions({ ...f.config, codexModel: 'second-model' }, signal());
  assert.match(text, /first-model/);
  assert.match(text, /second-model.*configured/);
  assert.match(text, /reasoning:.*low.*medium/);
  assert.match(text, /default reasoning:.*medium/);
  assert.deepEqual(f.calls().filter(c => c.method === 'model/list').map(c => c.params.cursor), [undefined, 'page2']);
  assert.equal(f.calls().some(c => /^(thread|turn)\//.test(c.method ?? '')), false);
  assert.equal(existsSync(join(f.dir, 'active.lock')), false);
});

test('model discovery rejects unavailable login, malformed catalogs and incomplete pagination', async t => {
  const f = setup(t);
  for (const pages of [
    {first: null}, {first: {data: [null]}}, {first: {data: [], nextCursor: 1}},
    {first: {data: [{}]}}, {first: 'error'},
    {first: {data: [], nextCursor: 'repeat'}, repeat: {data: [], nextCursor: 'repeat'}},
    {first: {data: [], nextCursor: 'last'}, last: 'error'},
  ]) {
    writeFileSync(join(f.dir, 'catalog.json'), JSON.stringify(pages));
    await assert.rejects(codexModelOptions(f.config, signal()));
    assert.equal(existsSync(join(f.dir, 'active.lock')), false);
  }
  const loggedOut = setup(t, 'apiKey');
  await assert.rejects(codexModelOptions(loggedOut.config, signal()), /Sign in.*ChatGPT/);
  assert.equal(loggedOut.calls().some(c => c.method === 'model/list'), false);
});

test('model discovery supports absent tier metadata, empty catalogs and cancellation', async t => {
  const f = setup(t);
  const fixture = join(f.dir, 'catalog.json');
  writeFileSync(fixture, JSON.stringify({first: {data: []}}));
  assert.match(await codexModelOptions(f.config, signal()), /no selectable models/);
  writeFileSync(fixture, JSON.stringify({first: {data: [{model: 'example', defaultReasoningEffort: 'high',
    supportedReasoningEfforts: [{reasoningEffort: 'high'}]}]}}));
  assert.match(await codexModelOptions(f.config, signal()), /tier: not reported/);
  writeFileSync(fixture, JSON.stringify({first: 'wait'}));
  const controller = new AbortController();
  const pending = codexModelOptions(f.config, controller.signal);
  const rejected = assert.rejects(pending);
  const timer = setTimeout(() => controller.abort(), 100);
  try { await rejected; } finally { clearTimeout(timer); }
  assert.equal(existsSync(join(f.dir, 'active.lock')), false);
  assert.equal(f.calls().some(c => /^(thread|turn)\//.test(c.method ?? '')), false);
});

test('Codex starts and resumes with unavailable connector MCP tools explicitly disabled', async t => {
  const f = setup(t);
  for (const prompt of ['First message', 'Continue']) {
    await f.backend('codex', prompt, 'conversation', signal(), '@owner:test');
  }
  const threads = f.calls().filter(c => c.method === 'thread/start' || c.method === 'thread/resume');
  assert.deepEqual(threads.map(c => c.method), ['thread/start', 'thread/resume']);
  assert.equal(threads[1].params.threadId, 'thread_1');
  for (const thread of threads) {
    for (const name of ['riftjack_publish', 'riftjack_tasks', 'riftjack_attachments', 'riftjack_rooms']) {
      const server = thread.params.config['mcp_servers.' + name];
      assert.equal(server.enabled, false);
      assert.ok(server.url || server.command);
      assert.equal(server.http_headers, undefined);
    }
  }
});

test('Codex refuses an unexpected resumed session before starting a turn', async t => {
  const f = setup(t);
  f.state.update('pinned', { codex: 'expected-thread' });
  await assert.rejects(f.backend('codex', 'hello', 'pinned', signal(), '@owner:test'), /different session/);
  assert.equal(f.state.session('pinned').codex, 'expected-thread');
  assert.equal(f.calls().some(call => call.method === 'turn/start'), false);
});

test('Codex model settings trim explicit values and leave blanks inherited', t => {
  const f = setup(t);
  const base = { MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: f.dir };
  for (const empty of [undefined, '', '  ']) {
    const config = loadConfig({ ...base, CODEX_MODEL: empty, CODEX_REASONING_EFFORT: empty, CODEX_SERVICE_TIER: empty });
    assert.equal(config.codexModel, undefined);
    assert.equal(config.codexReasoningEffort, undefined);
    assert.equal(config.codexServiceTier, undefined);
  }
  const config = loadConfig({ ...base, CODEX_MODEL: ' example-model ', CODEX_REASONING_EFFORT: ' high ', CODEX_SERVICE_TIER: ' default ' });
  assert.equal(config.codexModel, 'example-model');
  assert.equal(config.codexReasoningEffort, 'high');
  assert.equal(config.codexServiceTier, 'default');
});

test('Codex pins model, effort and tier for new and resumed conversations', async t => {
  const f = setup(t);
  for (const [model, effort, tier] of [['example-model', 'medium', 'priority'], ['other-model', 'high', 'default']]) {
    const backend = createBackend({ ...f.config, codexModel: model, codexReasoningEffort: effort, codexServiceTier: tier }, f.state);
    await backend('codex', 'hello', 'key', signal(), '@owner:test');
    const thread = f.calls().filter(c => c.method === 'thread/start' || c.method === 'thread/resume').at(-1);
    assert.equal(thread.method, tier === 'priority' ? 'thread/start' : 'thread/resume');
    assert.equal(thread.params.model, model);
    assert.equal(thread.params.serviceTier, tier);
    assert.equal(thread.params.config.model_reasoning_effort, effort);
    if (tier === 'default') assert.equal(thread.params.threadId, 'thread_1');
    const turn = f.calls().filter(c => c.method === 'turn/start').at(-1).params;
    assert.equal(turn.model, model);
    assert.equal(turn.effort, effort);
    assert.equal(turn.serviceTier, tier);
  }
  assert.equal(f.state.session('key').codex, 'thread_1');
});

test('unset Codex model settings omit overrides on new and resumed conversations', async t => {
  const f = setup(t);
  await f.backend('codex', 'hello', 'key', signal(), '@owner:test');
  await f.backend('codex', 'again', 'key', signal(), '@owner:test');
  for (const call of f.calls()) {
    if (call.method === 'thread/start' || call.method === 'thread/resume') {
      assert.equal(Object.hasOwn(call.params, 'model'), false);
      assert.equal(Object.hasOwn(call.params, 'serviceTier'), false);
      assert.equal(Object.hasOwn(call.params.config, 'model_reasoning_effort'), false);
    }
    if (call.method === 'turn/start') {
      for (const key of ['model', 'effort', 'serviceTier']) assert.equal(Object.hasOwn(call.params, key), false);
    }
  }
});

test('Codex usage reads account limits without creating a model turn and closes its process', async t => {
  const f = setup(t);
  assert.match(await codexUsage(f.config, signal()), /82%/);
  assert.deepEqual(f.calls().filter(c => c.method).map(c => c.method),
    ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  assert.deepEqual(f.calls()[0].credentials, []);
  assert.equal(existsSync(join(f.dir, 'active.lock')), false);
});

test('Codex usage refuses non-ChatGPT auth and never starts when already aborted', async t => {
  const f = setup(t, 'apiKey');
  await assert.rejects(codexUsage(f.config, signal()), /ChatGPT/);
  assert.equal(f.calls().some(c => c.method === 'account/rateLimits/read'), false);
  const count = f.calls().length;
  await assert.rejects(codexUsage(f.config, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(f.calls().length, count);
});

test('per-bot Codex workspace reaches the process, thread cwd and attachment outbox', async t => {
  const f = setup(t);
  const project = join(f.dir, 'Other Project'); mkdirSync(project);
  const config = configForWorkspace(f.config, project);
  const backend = createBackend(config, f.state);
  const result = await backend('codex', '[attachment]', 'custom-room', signal(), '@owner:test') as BackendReply;
  assert.equal(f.calls().find(c => c.cwd)?.cwd, realpathSync(project));
  assert.equal(f.calls().find(c => c.method === 'thread/start').params.cwd, realpathSync(project));
  assert.ok(result.attachments[0].path.startsWith(join(realpathSync(project), '.matrix-media')));
  assert.equal(existsSync(join(f.config.workspace, '.matrix-media')), false);
});

test('connector instructions are Codex developer instructions, not part of the user message', async t => {
  const f = setup(t);
  await f.backend('codex', 'hello', 'key', signal(), '@owner:test');
  assert.match(f.calls().find(c => c.method === 'thread/start').params.developerInstructions, /conversation's outbox: ".*outbox"/);
  assert.ok(f.calls().find(c => c.method === 'thread/start').params.developerInstructions.includes(approvalInstructions('codex')));
  assert.ok(f.calls().find(c => c.method === 'thread/start').params.developerInstructions.includes(routingInstructions));
  assert.equal(f.calls().find(c => c.method === 'turn/start').params.input[0].text, 'hello');
  await f.backend('codex', 'continue', 'key', signal(), '@owner:test');
  assert.equal(f.calls().find(c => c.method === 'thread/resume').params.developerInstructions, undefined);
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 0);
});

test('existing Codex sessions receive approval judgment instructions once before the next model turn', async t => {
  const f = setup(t);
  f.state.update('key', { codex: 'thread_1', codexInstructionsHash: 'before-approval-judgment' });
  await f.backend('codex', 'continue', 'key', signal(), '@owner:test');
  const calls = f.calls();
  const injected = calls.findIndex(c => c.method === 'thread/inject_items');
  assert.ok(injected >= 0 && injected < calls.findIndex(c => c.method === 'turn/start'));
  assert.equal(calls[injected].params.items[0].role, 'developer');
  assert.ok(calls[injected].params.items[0].content[0].text.includes(approvalInstructions('codex')));
  assert.ok(calls[injected].params.items[0].content[0].text.includes(routingInstructions));
  assert.equal(calls.find(c => c.method === 'thread/resume').params.threadId, 'thread_1');
  await f.backend('codex', 'again', 'key', signal(), '@owner:test');
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 1);
  for (const call of f.calls().filter(c => c.method === 'thread/resume')) {
    assert.equal(call.params.developerInstructions, undefined);
  }
});

test('resuming a Codex conversation explicitly refreshes the attachment limit', async t => {
  const f = setup(t);
  const first = createBackend({ ...f.config, maxMediaBytes: 20 * 1024 * 1024 }, f.state);
  await first('codex', 'hello', 'key', signal(), '@owner:test');
  const next = createBackend({ ...f.config, maxMediaBytes: 512 * 1024 ** 2 }, f.state);
  await next('codex', '[attachment]', 'key', signal(), '@owner:test');
  const start = f.calls().find(c => c.method === 'thread/start').params;
  const resume = f.calls().find(c => c.method === 'thread/resume').params;
  assert.match(start.developerInstructions, /20971520 bytes each/);
  assert.equal(resume.developerInstructions, undefined);
  assert.equal(resume.threadId, 'thread_1');
  assert.equal(resume.config.developer_instructions, undefined);
  const calls = f.calls();
  const index = calls.findIndex(c => c.method === 'thread/inject_items');
  assert.ok(index > calls.findIndex(c => c.method === 'thread/resume'));
  assert.ok(index < calls.map(c => c.method).lastIndexOf('turn/start'));
  const item = calls[index].params.items[0];
  assert.equal(item.role, 'developer');
  assert.match(item.content[0].text, /536870912 bytes each/);
  assert.doesNotMatch(item.content[0].text, /20971520/);
  assert.ok(f.state.session('key').codexInstructionsHash);
  // A new backend and State instance exercise persistence across connector restarts.
  const reloaded = createBackend({ ...f.config, maxMediaBytes: 512 * 1024 ** 2 }, new State(join(f.dir, 'sessions.json')));
  await reloaded('codex', 'again', 'key', signal(), '@owner:test');
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 1);
});

test('existing Codex histories without an instruction hash receive an update', async t => {
  const f = setup(t);
  f.state.update('key', { codex: 'thread_1' });
  await f.backend('codex', 'hello', 'key', signal(), '@owner:test');
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 1);
});

test('withholding a handoff after a Codex instruction update preserves that update across restart', async t => {
  const f = setup(t);
  f.state.update('key', { codex: 'thread_1', codexInstructionsHash: 'previous' });
  const withheld = new Error('Handoff withdrawn');
  await assert.rejects(f.backend('codex', 'Report', 'key', signal(), '@owner:test', [], undefined, undefined,
    { submittingInput: () => { throw withheld; } }), error => error === withheld);
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 1);
  assert.equal(f.calls().some(c => c.method === 'turn/start'), false);

  const reloaded = createBackend(f.config, new State(join(f.dir, 'sessions.json')));
  await reloaded('codex', 'Next task', 'key', signal(), '@owner:test');
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 1);
  assert.deepEqual(f.calls().filter(c => c.method === 'turn/start').map(c => c.params.input[0].text), ['Next task']);
});

test('Codex quota checks leave changed connector instructions for the next task', async t => {
  const f = setup(t);
  f.state.update('key', { codex: 'thread_1', codexInstructionsHash: 'previous' });
  await f.backend('codex', 'check', 'key', signal(), '@owner:test', [], undefined, undefined, { quotaCheck: true });
  assert.equal(f.calls().some(c => c.method === 'thread/inject_items'), false);
  assert.equal(f.state.session('key').codexInstructionsHash, 'previous');
  await f.backend('codex', 'Next task', 'key', signal(), '@owner:test');
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 1);
});

test('failed instruction updates do not start a turn or mark instructions as current', async t => {
  const f = setup(t);
  f.state.update('key', { codex: 'thread_1', codexInstructionsHash: 'previous' });
  writeFileSync(join(f.dir, 'reject-instructions'), '');
  await assert.rejects(f.backend('codex', 'hello', 'key', signal(), '@owner:test'));
  assert.equal(f.calls().some(c => c.method === 'turn/start'), false);
  assert.equal(f.state.session('key').codexInstructionsHash, 'previous');
  rmSync(join(f.dir, 'reject-instructions'));
  await f.backend('codex', 'retry', 'key', signal(), '@owner:test');
  assert.equal(f.calls().filter(c => c.method === 'thread/inject_items').length, 2);
  assert.notEqual(f.state.session('key').codexInstructionsHash, 'previous');
});

test('Codex uses an independently installed executable from PATH by default', async t => {
  const f = setup(t);
  copyFileSync(f.config.codexPath, join(f.dir, 'codex'));
  const previous = process.env.PATH;
  t.after(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
  process.env.PATH = [f.dir, previous].filter(Boolean).join(delimiter);
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: f.dir });
  const backend = createBackend(config, f.state);
  assert.equal(await backend('codex', 'hello', 'external-codex', signal(), '@owner:test'), 'done');
  assert.equal(f.state.session('external-codex').codex, 'thread_1');
});

test('missing Codex reports installation instructions without leaving a task active', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, codexPath: join(f.dir, 'not-installed') }, f.state);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(backend('codex', 'hello', 'missing-codex', signal(), '@owner:test'), /Install it on the host and set CODEX_PATH/);
  }
  assert.deepEqual(f.state.session('missing-codex'), {});
});

test('App Server preserves ChatGPT-only authentication, sandbox settings and conversation resumption', async t => {
  const f = setup(t);
  const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'SYNAPSE_ADMIN_TOKEN', 'SYNAPSE_REGISTRATION_SHARED_SECRET', 'MATRIX_OWNER_ID'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  for (const key of keys) process.env[key] = 'sentinel-not-a-real-key';
  assert.equal(await f.backend('codex', 'hello', 'conversation', signal(), '@owner:test'), 'done');
  assert.equal(await f.backend('codex', 'follow up', 'conversation', signal(), '@owner:test'), 'done');
  for (const call of f.calls().filter(c => c.args)) {
    assert.deepEqual(call.credentials, []);
    for (const arg of ['app-server', 'stdio://', 'forced_login_method="chatgpt"', 'model_provider="openai"', 'sandbox_mode="workspace-write"', 'approval_policy="never"', 'sandbox_workspace_write.network_access=false', 'web_search="disabled"']) assert.ok(call.args.includes(arg));
  }
  const resumed = f.calls().find(c => c.method === 'thread/resume');
  assert.equal(resumed.params.threadId, 'thread_1');
  assert.equal(resumed.params.approvalPolicy, 'never'); assert.equal(resumed.params.sandbox, 'workspace-write');
  assert.equal(f.state.session('conversation').codex, 'thread_1');
  await assert.rejects(f.backend('codex', '[fail]', 'conversation', signal(), '@owner:test'), /task failed/);
  assert.equal(await f.backend('codex', 'retry', 'conversation', signal(), '@owner:test'), 'done');
});

test('Codex recognizes an exhausted usage limit without copying private provider text', async t => {
  const f = setup(t);
  writeFileSync(join(f.dir, 'turn-error.json'), JSON.stringify({
    codexErrorInfo: 'usageLimitExceeded', message: 'private detail',
  }));
  writeFileSync(join(f.dir, 'quota.json'), JSON.stringify({ rateLimits: { secondary: {
    usedPercent: 100, windowDurationMins: 10080, resetsAt: 4102444800,
  } } }));
  const replies: string[] = [], sharedReplies: string[] = [];
  const bridge = new Bridge({
    botId: '@bot:test', owner: '@owner:test', kind: 'codex', since: 0, timeoutMs: 5000, state: f.state,
    isAuthorized: () => true, isPrivateRoom: async () => true, shared: room => room === '!shared:test', run: f.backend, recoverMessages: true,
    reply: async (room, _event, text) => { (room === '!shared:test' ? sharedReplies : replies).push(text); }, report: () => {},
    ownerDiagnostic: async () => { replies.push('diagnostic attachment'); return true; },
  });
  await bridge.handle('!dm:test', { event_id: '$quota', type: 'm.room.message', sender: '@owner:test', origin_server_ts: 2000,
    content: { msgtype: 'm.text', body: '[fail]' } });
  assert.equal(replies.filter(text => text.includes('Weekly limit resets at 2100-01-01 00:00 UTC') && text.includes('!recover')).length, 1);
  assert.doesNotMatch(replies.join(' '), /diagnostic attachment|private detail/);
  replies.length = 0;
  await bridge.handle('!shared:test', { event_id: '$shared-quota', type: 'm.room.message', sender: '@owner:test', origin_server_ts: 2001,
    content: { msgtype: 'm.text', body: '[fail]' } });
  assert.equal(sharedReplies.length, 1);
  assert.match(sharedReplies[0], /quota.*exhausted.*queued/i);
  assert.doesNotMatch(sharedReplies[0], /UTC|private detail|diagnostic attachment/);
  assert.ok(!replies.includes('diagnostic attachment'));
  assert.equal(f.state.quotaRetryReady('@bot:test', 4102444800 * 1000 - 1), false);
  writeFileSync(join(f.dir, 'quota.json'), JSON.stringify('unavailable'));
  await assert.rejects(f.backend('codex', '[immediate-fail]', 'quota', signal(), '@owner:test', [], undefined, undefined, { accountUsageInReply: true }),
    e => e instanceof UsageLimitError && /Reset time unavailable/.test(e.message) && !e.message.includes('private'));
  await assert.rejects(f.backend('codex', '[fail]', 'guest-quota', signal(), '@guest:test'),
    e => e instanceof UsageLimitError && !/resets at|!usage/.test(e.message));
  assert.equal(f.calls().filter(c => c.method === 'account/rateLimits/read').length, 4);
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 5);
});

test('Codex reports context and temporary capacity failures directly', async t => {
  const f = setup(t);
  for (const [code, explanation] of [['contextWindowExceeded', /context window/], ['serverOverloaded', /overloaded/],
    [{ responseStreamDisconnected: { httpStatusCode: 502 } }, /lost the connection.*HTTP 502/]] as const) {
    writeFileSync(join(f.dir, 'turn-error.json'), JSON.stringify({ codexErrorInfo: code, message: 'private detail' }));
    await assert.rejects(f.backend('codex', '[fail]', 'key', signal(), '@owner:test'),
      e => e instanceof ProviderNotice && explanation.test(e.message) && !e.message.includes('private detail'));
  }
  await assert.rejects(f.backend('codex', '[interrupted]', 'key', signal(), '@owner:test'),
    e => e instanceof ProviderNotice && /stopped/.test(e.message));
});

test('Codex reports structured cyber policy failures without exposing diagnostics or retrying', async t => {
  for (const prompt of ['[fail]', '[immediate-fail]']) {
    const f = setup(t);
    writeFileSync(join(f.dir, 'turn-error.json'), JSON.stringify({
      codexErrorInfo: 'cyberPolicy', message: 'private diagnostic', additionalDetails: 'private details',
    }));
    await assert.rejects(f.backend('codex', prompt, 'conversation', signal(), '@owner:test'), error => {
      assert.match(String(error), /safety filter.*possible cybersecurity risk.*cyberPolicy/);
      assert.doesNotMatch(String(error), /private|retry/i);
      assert.ok(error instanceof CodexCyberPolicyError);
      assert.equal(error.ownerDetails(), 'private diagnostic\n\nprivate details');
      return true;
    });
    assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 1);
    assert.equal(f.state.session('conversation').codex, 'thread_1');
  }
});

test('Codex does not infer a policy category from free text or unknown error values', async t => {
  for (const codexErrorInfo of [null, 'futureCategory-private', { cyberPolicy: 'private' }]) {
    const f = setup(t);
    writeFileSync(join(f.dir, 'turn-error.json'), JSON.stringify({
      codexErrorInfo, message: 'cyberPolicy private diagnostic', additionalDetails: 'private details',
    }));
    await assert.rejects(f.backend('codex', '[fail]', 'conversation', signal(), '@owner:test'),
      { message: 'Codex task failed.' });
  }
});

test('Codex success is not overridden by a policy field on the turn', async t => {
  const f = setup(t);
  writeFileSync(join(f.dir, 'turn-error.json'), JSON.stringify({ codexErrorInfo: 'cyberPolicy' }));
  assert.equal(await f.backend('codex', 'hello', 'conversation', signal(), '@owner:test'), 'done');
});

test('API-key accounts cannot start a model turn', async t => {
  const f = setup(t, 'apiKey');
  await assert.rejects(f.backend('codex', 'hello', 'key', signal(), '@owner:test'), /ChatGPT account/);
  assert.ok(!f.calls().some(c => c.method === 'turn/start'));
});

test('native images and local audio/file metadata survive the App Server transport and attachment reply parsing', async t => {
  const f = setup(t);
  const attachments = [
    { path: join(f.dir, 'image.png'), name: 'image.png', image: true, mimetype: 'image/png', size: 10 },
    { path: join(f.dir, 'audio.ogg'), name: 'audio.ogg', image: false, mimetype: 'audio/ogg', size: 10,
      transcription: { status: 'complete' as const, text: 'Example spoken request.', automatic: true as const } },
    { path: join(f.dir, 'notes.txt'), name: 'notes.txt', image: false, mimetype: 'text/plain', size: 10 },
  ];
  const reply = await f.backend('codex', '[attachment]', 'key', signal(), '@owner:test', attachments) as BackendReply;
  const input = f.calls().find(c => c.method === 'turn/start').params.input;
  assert.deepEqual(input[1], { type: 'localImage', path: attachments[0].path });
  assert.equal(input.length, 2); assert.ok(input[0].text.includes(attachments[1].path)); assert.ok(input[0].text.includes(attachments[2].path));
  assert.ok(input[0].text.includes(JSON.stringify(attachments[1].transcription)));
  assert.equal(reply.text, 'Here is the file.'); assert.equal(readFileSync(reply.attachments[0].path, 'utf8'), 'file contents');
});

test('steering during startup reaches the same active turn with text and images, without restarting', async t => {
  const f = setup(t);
  const run = f.backend('codex', '[wait] [slow-start]', 'key', signal(), '@owner:test');
  const image = { path: '/image.png', name: 'image.png', image: true, mimetype: 'image/png', size: 1 };
  assert.equal(await f.backend.steer('Use this picture', 'key', signal(), '@owner:test', [image]), true);
  assert.equal(await f.backend.steer('Make it blue [finish]', 'key', signal(), '@owner:test'), true);
  assert.match(String(await run), /Use this picture[\s\S]*Make it blue/);
  const calls = f.calls();
  assert.equal(calls.filter(c => c.method === 'turn/start').length, 1);
  assert.equal(calls.filter(c => c.args).length, 1);
  const steers = calls.filter(c => c.method === 'turn/steer');
  assert.equal(steers[0].params.expectedTurnId, 'turn_1'); assert.equal(steers[0].params.threadId, 'thread_1');
  assert.deepEqual(steers[0].params.input[1], { type: 'localImage', path: '/image.png' });
  assert.ok(!calls.some(c => c.method === 'turn/interrupt'));
});

test('other conversations and senders cannot steer; other conversations run in parallel', async t => {
  const f = setup(t);
  const run = f.backend('codex', '[wait]', 'key', signal(), '@owner:test');
  assert.equal(await f.backend.steer('wrong room', 'other-key', signal(), '@owner:test'), false);
  assert.equal(await f.backend.steer('wrong sender', 'key', signal(), '@guest:test'), false);
  await assert.rejects(f.backend('codex', 'duplicate', 'key', signal(), '@owner:test'), /already running in this conversation/);
  assert.equal(await f.backend.steer('[finish]', 'key', signal(), '@owner:test'), true);
  await run;
  assert.equal(f.calls().filter(c => c.method === 'turn/steer').length, 1);
});

test('completion race returns a follow-up result only after an explicit steering rejection', async t => {
  const f = setup(t);
  const run = f.backend('codex', '[wait]', 'key', signal(), '@owner:test');
  assert.equal(await f.backend.steer('[finish-race]', 'key', signal(), '@owner:test'), false);
  assert.equal(await run, 'finished before update');
  assert.equal(await f.backend.steer('late update', 'key', signal(), '@owner:test'), false);
  assert.equal(await f.backend('codex', 'late update', 'key', signal(), '@owner:test'), 'done');
});

test('steering rejection does not kill the original task or silently enqueue duplicate work', async t => {
  const f = setup(t);
  const run = f.backend('codex', '[wait]', 'key', signal(), '@owner:test');
  await assert.rejects(f.backend.steer('[reject]', 'key', signal(), '@owner:test'), /rejected/);
  assert.equal(await f.backend.steer('[finish]', 'key', signal(), '@owner:test'), true);
  assert.equal(await run, 'steered: [finish]');
});

test('transport failure rejects both the task and its unconfirmed steering request', async t => {
  const f = setup(t);
  const run = f.backend('codex', '[wait]', 'key', signal(), '@owner:test');
  const failedRun = assert.rejects(run, /exited/);
  await assert.rejects(f.backend.steer('[transport-failure]', 'key', signal(), '@owner:test'), /exited/);
  await failedRun;
});

test('cancellation interrupts the active turn and waits for child exit before allowing another task', async t => {
  const f = setup(t);
  const controller = new AbortController();
  const run = f.backend('codex', '[wait]', 'key', controller.signal, '@owner:test');
  const stopped = assert.rejects(run);
  await f.backend.steer('update', 'key', controller.signal, '@owner:test');
  controller.abort();
  await stopped;
  assert.ok(f.calls().some(c => c.method === 'turn/interrupt'));
  assert.equal(await f.backend('codex', 'next', 'key', signal(), '@owner:test'), 'done');
});

test('cancellation during server startup does not start a model turn', async t => {
  const f = setup(t);
  const controller = new AbortController();
  const run = f.backend('codex', 'hello', 'key', controller.signal, '@owner:test');
  const stopped = assert.rejects(run);
  controller.abort(); await stopped;
  assert.ok(!f.calls().some(c => c.method === 'turn/start'));
});

test('unsolicited approval requests fail without inventing a user decline', async t => {
  const f = setup(t);
  await assert.rejects(f.backend('codex', '[approval]', 'key', signal(), '@owner:test'), /No user decline was received/);
  assert.equal(f.calls().find(c => c.id === 999).result, undefined);
  assert.equal(f.calls().find(c => c.id === 999).error.code, -32603);
});

test('Matrix bridge and App Server deliver steering end to end without a second model turn', async t => {
  const f = setup(t);
  const replies: string[] = [];
  let running!: () => void;
  const ready = new Promise<void>(resolve => { running = resolve; });
  const bridge = new Bridge({
    botId: '@bot:test', owner: '@owner:test', kind: 'codex', since: 0, timeoutMs: 5000, state: f.state,
    isAuthorized: user => user === '@owner:test', isPrivateRoom: async () => true,
    run: async (...args) => { const result = f.backend(...args); running(); return result; },
    steer: f.backend.steer, reply: async (_room, _event, text) => { replies.push(text); },
    report: () => assert.fail('Unexpected bridge error'),
  });
  const event = (id: string, body: string): MatrixEvent => ({ event_id: id, type: 'm.room.message', sender: '@owner:test', origin_server_ts: 2000, content: { msgtype: 'm.text', body } });
  const task = bridge.handle('!dm:test', event('$first', '[wait]'));
  await ready;
  await bridge.handle('!dm:test', event('$update', 'Use blue [finish]'));
  await task;
  assert.ok(replies.includes('Added your message to the current task.'));
  assert.equal(replies.at(-1), 'steered: Use blue [finish]');
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 1);
  assert.equal(f.calls().filter(c => c.method === 'turn/steer').length, 1);
});

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for fake App Server');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function confirming(t: { after(fn: () => void): void }, afterDelivery?: () => Promise<void>) {
  const f = setup(t);
  const replies: string[] = [], errors: unknown[] = [];
  let allowed = true, privateRoom = true, eventId = 0;
  const bridge = new Bridge({
    botId: '@bot:test', owner: '@owner:test', kind: 'codex', since: 1000, timeoutMs: 5000, state: f.state,
    isAuthorized: () => allowed, isPrivateRoom: async () => privateRoom,
    run: f.backend, steer: f.backend.steer,
    confirmation: async (_room, _event, text, controls, markdown) => {
      assert.match(markdown, /^### Confirmation /);
      replies.push(text); controls.bind('$request-' + replies.length);
      await afterDelivery?.();
    },
    reply: async (_room, _event, text) => { replies.push(text); }, report: error => errors.push(error),
    receive: async () => ({ path: '/file', name: 'caption', size: 1, image: false, mimetype: 'text/plain' }),
  });
  t.after(() => bridge.stop());
  const event = (body: string): MatrixEvent => ({ event_id: '$confirmation-' + ++eventId, type: 'm.room.message', sender: '@owner:test', origin_server_ts: 2000, content: { msgtype: 'm.text', body } });
  const confirmations = () => replies.filter(text => text.startsWith('Confirmation '));
  const id = (index = 0) => /^Confirmation ([a-f0-9]{12})/.exec(confirmations()[index])![1];
  return { ...f, bridge, replies, errors, event, confirmations, id,
    reactionTarget: () => '$request-' + (replies.findIndex(text => text.startsWith('Confirmation ')) + 1),
    revoke: () => { allowed = false; bridge.revoke('@owner:test'); }, publicRoom: () => { privateRoom = false; } };
}

test('confirmation delivery failure reports a safe technical cause, never a user decline', async t => {
  const original = Object.assign(new Error('Bearer secret-token private request body'), { statusCode: 503, code: 'ECONNRESET' });
  const f = confirming(t, async () => { throw original; });
  await f.bridge.handle('!dm:test', f.event('[confirm]'));
  const response = f.calls().find(c => c.id === 'approval-A');
  assert.equal(response.result, undefined);
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /No user decline was received/);
  assert.match(response.error.message, /HTTP 503/);
  assert.match(response.error.message, /ECONNRESET/);
  assert.doesNotMatch(response.error.message, /Bearer|secret-token|private request body/);
  assert.ok(f.replies.some(text => text.includes('No user decline was received') && text.includes('HTTP 503')));
  assert.equal(f.bridge.busy, false);
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 1);
  assert.ok(f.errors.some(error => hostErrorDetails(error).nodes.some(node =>
    node.message === original.message && node.stack === original.stack)),
  'Owner diagnostics must retain the original confirmation delivery exception');
});

test('a checkmark accepted during delivery stays accepted if later delivery work fails', async t => {
  let release!: () => void;
  const delivered = new Promise<void>(resolve => { release = resolve; });
  const f = confirming(t, async () => { await delivered; throw new Error('late delivery failure'); });
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  await f.bridge.handle('!dm:test', { ...f.event(''), type: 'm.reaction', content: {
    'm.relates_to': { rel_type: 'm.annotation', event_id: f.reactionTarget(), key: '✅\uFE0F' },
  } });
  release();
  await task;
  const responses = f.calls().filter(c => c.id === 'approval-A');
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0].result, { decision: 'accept' });
  assert.equal(responses[0].error, undefined);
  assert.deepEqual(f.errors, []);
});

test('ordinary messages in any language steer the task without answering a pending confirmation', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  const updates = ['yes', 'no', 'Подтверждаю', 'нет', 'はい', 'いいえ', 'نعم', 'non', 'Explain the command first.'];
  for (const text of updates) {
    await f.bridge.handle('!dm:test', f.event(text));
    assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  }
  assert.deepEqual(f.calls().filter(c => c.method === 'turn/steer').map(c => c.params.input[0].text), updates);
  await f.bridge.handle('!dm:test', f.event(`!deny ${f.id()}`));
  await task;
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { decision: 'decline' });
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 1);
  assert.deepEqual(f.errors, []);
});

for (const verb of ['approve', 'deny']) for (const withId of [true, false, 'reaction'] as const) test(`Matrix ${verb} ${withId === 'reaction' ? 'reaction' : withId ? 'with ID' : 'without ID'} answers the exact server request without steering and ignores replay`, async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  assert.match(f.confirmations()[0], /echo approved/);
  const answer = withId === 'reaction' ? { ...f.event(''), type: 'm.reaction', content: {
    'm.relates_to': { rel_type: 'm.annotation', event_id: f.reactionTarget(), key: verb === 'approve' ? '✅' : '❌' },
  } } : f.event(`!${verb}${withId ? ' ' + f.id() : ''}`);
  await f.bridge.handle('!dm:test', answer);
  await task;
  await f.bridge.handle('!dm:test', answer);
  await f.bridge.handle('!dm:test', f.event(`!${verb} ${f.id()}`));
  assert.equal(f.calls().filter(c => c.id === 'approval-A').length, 1);
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { decision: verb === 'approve' ? 'accept' : 'decline' });
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 1);
  assert.equal(f.calls().filter(c => c.method === 'turn/steer').length, 0);
  assert.ok(f.calls().find(c => c.args).args.includes('approval_policy="on-request"'));
  assert.equal(f.calls().find(c => c.method === 'thread/start').params.approvalsReviewer, 'user');
  assert.deepEqual(f.errors, []);
});

for (const bookmark of [false, true]) test(`Matrix remember ${bookmark ? 'reaction' : 'command'} sends the exact persistent decision once without steering or accepting foreign answers`, async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm] [remember]'));
  await until(() => f.confirmations().length === 1);
  const text = `!answer ${f.id()} remember`;
  const reaction = () => ({ ...f.event(''), type: 'm.reaction', content: {
    'm.relates_to': { rel_type: 'm.annotation', event_id: f.reactionTarget(), key: '🔖' },
  } });
  await f.bridge.handle('!other:test', reaction());
  await f.bridge.handle('!dm:test', { ...reaction(), sender: '@stranger:test' });
  await f.bridge.handle('!dm:test', { ...reaction(), content: {
    'm.relates_to': { rel_type: 'm.annotation', event_id: '$unrelated', key: '🔖' },
  } });
  await f.bridge.handle('!other:test', f.event(text));
  await f.bridge.handle('!dm:test', { ...f.event(text), sender: '@stranger:test' });
  await f.bridge.handle('!dm:test', { ...f.event(text), content: { msgtype: 'm.text', body: text,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$other-thread' } } });
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  const answer = bookmark ? reaction() : f.event(text);
  await f.bridge.handle('!dm:test', answer);
  await task;
  await f.bridge.handle('!dm:test', answer);
  await f.bridge.handle('!dm:test', reaction());
  await f.bridge.handle('!dm:test', f.event(text));
  assert.deepEqual(f.calls().filter(c => c.id === 'approval-A').map(c => c.result), [
    { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['echo', 'approved'] } } },
  ]);
  assert.equal(f.calls().filter(c => c.method === 'turn/steer').length, 0);
  assert.deepEqual(f.errors, []);
});

test('a server-generated prefix without agent intent cannot be saved by text or reaction', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm] [auto-prefix]'));
  await until(() => f.confirmations().length === 1);
  assert.doesNotMatch(f.confirmations()[0], /🔖|Approve and remember/);
  await f.bridge.handle('!dm:test', f.event(`!answer ${f.id()} remember`));
  await f.bridge.handle('!dm:test', { ...f.event(''), type: 'm.reaction', content: {
    'm.relates_to': { rel_type: 'm.annotation', event_id: f.reactionTarget(), key: '🔖' },
  } });
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  await f.bridge.handle('!dm:test', f.event(`!approve ${f.id()}`));
  await task;
  assert.deepEqual(f.calls().filter(c => c.id === 'approval-A').map(c => c.result), [{ decision: 'accept' }]);
  assert.deepEqual(f.errors, []);
});

test('a guest cannot save shared Codex rules even when the server proposes one', async t => {
  const f = setup(t);
  await f.backend('codex', '[confirm] [remember]', 'guest', signal(), '@guest:test', [], async request => {
    assert.equal(request.answer, undefined);
    assert.deepEqual(request.approve, { decision: 'accept' });
    return request.deny;
  });
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { decision: 'decline' });
});

test('another sender, room, thread, edited event, caption or old event cannot approve', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  const text = `!approve ${f.id()}`;
  await f.bridge.handle('!other:test', f.event(text));
  await f.bridge.handle('!dm:test', { ...f.event(text), sender: '@guest:test' });
  await f.bridge.handle('!dm:test', { ...f.event(text), origin_server_ts: 500 });
  for (const rel_type of ['m.thread', 'm.replace']) {
    await f.bridge.handle('!dm:test', { ...f.event(text), content: { msgtype: 'm.text', body: text, 'm.relates_to': { rel_type, event_id: '$other' } } });
  }
  await f.bridge.handle('!dm:test', { ...f.event(text), content: { msgtype: 'm.notice', body: text } });
  await f.bridge.handle('!dm:test', { ...f.event(text), content: { msgtype: 'm.file', body: text } });
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  // Matrix reply fallbacks must be removed, not sent as instructions to the model.
  await f.bridge.handle('!dm:test', { ...f.event(text), content: { msgtype: 'm.text', body: `> <@bot:test> Confirmation\n> Request text\n\n${text}`, 'm.relates_to': { 'm.in_reply_to': { event_id: '$bot-message' } } } });
  await task;
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { decision: 'accept' });
});

test('parallel confirmation IDs route independently and support string and numeric RPC IDs', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm] [parallel]'));
  await until(() => f.confirmations().length === 2);
  await f.bridge.handle('!dm:test', f.event('!approve'));
  assert.match(f.replies.at(-1)!, /More than one/);
  assert.equal(f.calls().some(c => c.id === 'approval-A' || c.id === 1001), false);
  await f.bridge.handle('!dm:test', f.event(`!deny ${f.id(1)}`));
  await f.bridge.handle('!dm:test', f.event('!approve'));
  await task;
  assert.deepEqual(f.calls().find(c => c.id === 1001).result, { decision: 'decline' });
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { decision: 'accept' });
});

test('MCP form validation keeps the request pending until an explicit valid answer', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[form]'));
  await until(() => f.confirmations().length === 1);
  await f.bridge.handle('!dm:test', f.event(`!approve ${f.id()}`));
  await f.bridge.handle('!dm:test', f.event(`!answer ${f.id()} {"confirm":"yes"}`));
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  await f.bridge.handle('!dm:test', f.event('!answer {"confirm":true}'));
  await task;
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { action: 'accept', content: { confirm: true }, _meta: null });
});

test('agent questions receive structured answers rather than new model messages', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[question]'));
  await until(() => f.confirmations().length === 1);
  await f.bridge.handle('!dm:test', f.event('!answer blue'));
  await task;
  assert.deepEqual(f.calls().find(c => c.id === 'approval-A').result, { answers: { color: { answers: ['blue'] } } });
  assert.equal(f.calls().some(c => c.method === 'turn/steer'), false);
});

test('server withdrawal expires the ID without a second RPC response', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  await f.bridge.handle('!dm:test', f.event('[withdraw]'));
  await f.bridge.handle('!dm:test', f.event(`!approve ${f.id()}`));
  assert.match(f.replies.at(-1)!, /unknown, expired/);
  await f.bridge.handle('!dm:test', f.event('[finish]'));
  await task;
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
});

for (const end of ['cancel', 'revoke', 'finish', 'crash']) test(`${end} expires confirmations and releases the workspace`, async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  if (end === 'revoke') f.revoke();
  else await f.bridge.handle('!dm:test', f.event(end === 'cancel' ? '!cancel' : end === 'crash' ? '[transport-failure]' : '[finish]'));
  await task;
  await f.bridge.handle('!dm:test', f.event(`!approve ${f.id()}`));
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
  assert.equal(f.bridge.busy, false);
});

test('changed room membership prevents an answer reaching the server', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('[confirm]'));
  await until(() => f.confirmations().length === 1);
  f.publicRoom();
  await f.bridge.handle('!dm:test', f.event(`!approve ${f.id()}`));
  f.bridge.stop(); await task;
  assert.equal(f.calls().some(c => c.id === 'approval-A'), false);
});

test('wrong-thread requests and never policy fail without an interactive prompt or a user decline', async t => {
  const f = confirming(t);
  await f.bridge.handle('!dm:test', f.event('[confirm] [wrong-thread]'));
  f.config.codexApprovalPolicy = 'never';
  await f.bridge.handle('!dm:test', f.event('[confirm]'));
  assert.equal(f.confirmations().length, 0);
  const answers = f.calls().filter(c => c.id === 'approval-A');
  assert.equal(answers.length, 2);
  assert.ok(answers.every(c => c.result === undefined && c.error.code === -32603));
  assert.ok(f.replies.some(text => text.includes('No user decline was received')));
});

for (const verb of ['approve', 'deny']) test(`plugin installation ${verb} uses local RPCs and never starts a model turn`, async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('!plugin install github'));
  await until(() => f.confirmations().length === 1);
  assert.match(f.confirmations()[0], /Test GitHub integration/);
  assert.equal(f.calls().some(c => c.method === 'plugin/install'), false);
  await f.bridge.handle('!dm:test', f.event(`!${verb}`));
  await task;
  assert.equal(f.calls().filter(c => c.method === 'plugin/install').length, verb === 'approve' ? 1 : 0);
  assert.equal(f.calls().some(c => c.method === 'thread/start' || c.method === 'turn/start'), false);
  if (verb === 'approve') {
    assert.deepEqual(f.calls().find(c => c.method === 'plugin/install').params, { pluginName: 'github', remoteMarketplaceName: 'openai-curated-remote' });
    assert.match(f.replies.at(-1)!, /Browser authentication is still required/);
    assert.match(f.replies.at(-1)!, /https:\/\/github.test\/login/);
  }
});

test('only owner can install; malformed plugin commands are not prompts; installed plugins are not reinstalled', async t => {
  const f = confirming(t);
  await f.bridge.handle('!dm:test', { ...f.event('!plugin install github'), sender: '@guest:test' });
  await f.bridge.handle('!dm:test', f.event('!plugin install ../../plugin'));
  assert.equal(f.calls().length, 0);
  await f.bridge.handle('!dm:test', f.event('!plugin install installed'));
  assert.equal(f.confirmations().length, 0);
  assert.equal(f.calls().some(c => c.method === 'plugin/install'), false);
  assert.match(f.replies.at(-1)!, /already installed/);
});

test('failed plugin installation reports uncertain state without retrying or claiming success', async t => {
  const f = confirming(t);
  const task = f.bridge.handle('!dm:test', f.event('!plugin install failure'));
  await until(() => f.confirmations().length === 1);
  await f.bridge.handle('!dm:test', f.event(`!approve ${f.id()}`)); await task;
  assert.equal(f.calls().filter(c => c.method === 'plugin/install').length, 1);
  assert.match(f.replies.at(-1)!, /installation was not confirmed/);
  assert.doesNotMatch(f.replies.at(-1)!, /Secret diagnostic/);
});


test('a transient error after plugin approval never starts another consent or install', async t => {
  const f = setup(t);
  const request = AppServer.prototype.request;
  let installs = 0, decisions = 0;
  t.mock.method(AppServer.prototype, 'request', function (this: AppServer, method: string, ...args: unknown[]) {
    if (method !== 'plugin/install') return Reflect.apply(request, this, [method, ...args]);
    installs++;
    return Promise.reject(Object.assign(Error('lost plugin install response'), { code: 'EPIPE' }));
  });
  await assert.rejects(f.backend('codex', '!plugin install github', 'dm', signal(), '@owner:test', [],
    async approval => {
      assert.ok(approval.approve);
      decisions++;
      return approval.approve;
    }), /installation was not confirmed/);
  assert.equal(decisions, 1);
  assert.equal(installs, 1);
  assert.equal(f.calls().filter(call => call.method === 'plugin/read').length, 1);
});

test('a Codex initialization timeout retries before sending input once', async t => {
  const f = setup(t);
  const initialize = AppServer.prototype.initialize;
  let starts = 0;
  t.mock.method(AppServer.prototype, 'initialize', async function (this: AppServer) {
    if (++starts === 1) throw new PublicTimeoutError('Codex initialization timed out');
    await initialize.call(this);
  });
  await f.backend('codex', 'hello', 'dm', signal(), '@owner:test');
  assert.equal(starts, 2);
  assert.equal(f.calls().filter(call => call.method === 'turn/start').length, 1);
});

test('busy Codex conversations explain the conflict without resetting history or starting a turn', async t => {
  const f = setup(t);
  f.state.update('busy-conversation', { codex: 'busy_thread' });
  const { errorMessage } = await import('../src/errors.js');
  await assert.rejects(f.backend('codex', 'hello', 'busy-conversation', signal(), '@owner:test'), error => {
    const message = errorMessage(error);
    assert.match(message, /already open in another Codex process/);
    assert.match(message, /No conversation reset is needed/);
    assert.doesNotMatch(message, /busy_thread/);
    return true;
  });
  assert.equal(f.state.session('busy-conversation').codex, 'busy_thread');
  assert.equal(f.calls().some(call => call.method === 'turn/start' || call.method === 'thread/start'), false);
  assert.equal(existsSync(join(f.dir, 'active.lock')), false);
});

test('Codex RPC diagnostics expose only recognized actionable messages', async () => {
  const { RpcError } = await import('../src/app-server.js');
  const { errorMessage } = await import('../src/errors.js');
  for (const message of ['private server diagnostic', 'thread busy_thread already has an active writer\nprivate secret', null]) {
    assert.equal(errorMessage(new RpcError(-32600, message)), 'Codex App Server rejected request (RPC -32600).');
  }
});

test('Codex status records CLI-reported values, refreshes on resume and stays conversation-scoped', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, codexModel: 'requested-alias', codexReasoningEffort: 'high', codexServiceTier: 'priority' }, f.state);
  await backend('codex', 'hello', 'key', signal(), '@owner:test');
  const report = f.state.session('key').codexReport!;
  assert.equal(report.model, 'resolved-model');
  assert.equal(report.reasoningEffort, 'medium');
  assert.equal(report.serviceTier, 'default');
  assert.equal(report.cwd, realpathSync(f.dir));
  assert.ok(Number.isFinite(Date.parse(report.reportedAt)));
  assert.equal(f.state.session('another-key').codexReport, undefined);
  assert.deepEqual(new State(join(f.dir, 'sessions.json')).session('key').codexReport, report);
  f.state.update('key', { codexReport: { reportedAt: report.reportedAt, model: 'outdated' } });
  await backend('codex', 'again', 'key', signal(), '@owner:test');
  assert.equal(f.state.session('key').codexReport!.model, 'resolved-model');
  f.state.reset('key');
  assert.equal(f.state.session('key').codexReport, undefined);
});


test('Codex forwards completed commentary separately from the final response', async t => {
  const f = setup(t);
  const updates: string[] = [];
  const result = await f.backend('codex', 'hello', 'progress-conversation', signal(), '@owner:test', [], undefined, undefined,
    { progress: async text => { updates.push(text); } });
  assert.deepEqual(updates, ['Checking the project.']);
  assert.doesNotMatch(typeof result === 'string' ? result : result.text, /Checking the project/);
});

test('Codex snapshots dynamic settings per task and refreshes them on resume', async t => {
  const f = setup(t), settings = { ...f.config, codexModel: 'first-model', codexReasoningEffort: 'high', codexServiceTier: 'priority' };
  const backend = createBackend(() => settings, f.state);
  const first = backend('codex', 'hello', 'dynamic', signal(), '@owner:test');
  settings.codexModel = 'second-model'; settings.codexReasoningEffort = 'medium'; settings.codexServiceTier = 'default';
  await first;
  assert.equal(f.calls().filter(c => c.method === 'turn/start').at(-1).params.model, 'first-model');
  await backend('codex', 'hello again', 'dynamic', signal(), '@owner:test');
  const thread = f.calls().filter(c => c.method === 'thread/resume').at(-1).params;
  assert.equal(thread.model, 'second-model');
  const turn = f.calls().filter(c => c.method === 'turn/start').at(-1).params;
  assert.equal(turn.model, 'second-model'); assert.equal(turn.effort, 'medium'); assert.equal(turn.serviceTier, 'default');
  assert.equal(f.state.session('dynamic').codex, 'thread_1');
});

for (const unfinished of [false, true]) test(`Codex compaction notifications, unfinished=${unfinished}`, async t => {
  const f = setup(t), phases: string[] = [];
  const task = f.backend('codex', '[compact]' + (unfinished ? '[unfinished]' : ''), 'key', signal(), '@owner:test', [], undefined, undefined,
    { compaction: async phase => { phases.push(phase); } });
  if (unfinished) await assert.rejects(task, /task failed/); else await task;
  assert.deepEqual(phases, ['started', unfinished ? 'unconfirmed' : 'completed']);
});


test('Codex applies network domains on startup and resume after checking effective config', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, codexNetworkAllow: ['github.com'] }, f.state);
  for (const prompt of ['hello', 'continue']) await backend('codex', prompt, 'network', signal(), '@owner:test');
  const calls = f.calls();
  assert.equal(calls.filter(c => c.method === 'config/read').length, 2);
  for (const thread of calls.filter(c => ['thread/start', 'thread/resume'].includes(c.method))) {
    assert.equal(thread.params.config['sandbox_workspace_write.network_access'], true);
    assert.deepEqual(thread.params.config['features.network_proxy'].domains, { 'github.com': 'allow' });
  }
});

test('Codex refuses a broader inherited network policy before starting a thread', async t => {
  const f = setup(t);
  writeFileSync(join(f.dir, 'wide-network'), '');
  const backend = createBackend({ ...f.config, codexNetworkAllow: ['github.com'] }, f.state);
  await assert.rejects(backend('codex', 'hello', 'network', signal(), '@owner:test'), /could not verify CODEX_NETWORK_ALLOW/);
  assert.equal(f.calls().some(c => ['thread/start', 'turn/start'].includes(c.method)), false);
});

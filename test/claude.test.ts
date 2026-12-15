import { claudeHelp } from './fixtures/claude-help.js';
import { routingInstructions } from '../src/routing-instructions.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createBackend, routeBackends } from '../src/backends.js';
import { ProviderNotice, UsageLimitError } from '../src/errors.js';
import { checkClaude, claudeApprovals, claudeArguments, claudeUsage } from '../src/claude-backend.js';
import type { Interact, Interaction } from '../src/interactions.js';
import { loadConfig } from '../src/config.js';
import { State } from '../src/state.js';
import { Bridge, sessionKey, type Backend, type MatrixEvent } from '../src/bridge.js';
import { provision } from '../src/accounts.js';
import type { BackendReply } from '../src/media.js';
import { configForWorkspace } from '../src/workspace.js';
import { approvalInstructions } from '../src/approval-instructions.js';

function setup(t: { after(fn: () => void): void }, options: { auth?: string; authExit?: number; malformed?: boolean; legacy?: boolean; replay?: boolean; snapshot?: boolean; hangCheck?: string; auto?: boolean; stderr?: string; missingSkillSwitch?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matrix-claude-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, 'claude.cjs');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'hold-output') {
  process.on('SIGTERM', () => {});
  fs.writeFileSync('descendant-ready', String(process.pid));
  const timer = setInterval(() => {
    if (fs.existsSync('hold-output')) return;
    clearInterval(timer);
    if (args[1] !== 'reply') { fs.writeFileSync('post-cancel-write', ''); return; }
    console.log(JSON.stringify({ type: 'control_request', parent_tool_use_id: 'child-task', request_id: 'after-exit',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'marker.txt' } } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'abcdef'.repeat(20000) }));
    process.stderr.write('diagnostic'.repeat(3000));
  }, 10);
  setTimeout(() => clearInterval(timer), 15000).unref();
  return;
}
process.stderr.write(${JSON.stringify(options.stderr ?? '')});
const record = value => fs.appendFileSync(__filename + '.calls', JSON.stringify(value) + '\\n');
// Publishing the call is the readiness handshake used by timeout tests.
// Install the signal handler first so the parent can safely abort immediately.
if (args[0] === ${JSON.stringify(options.hangCheck)}) {
  process.on('SIGTERM', () => { fs.writeFileSync(__filename + '.terminated', 'yes'); process.exit(0); });
}
record({ args, cwd: process.cwd(), user: process.env.USER, logname: process.env.LOGNAME, secrets: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'SYNAPSE_ADMIN_TOKEN', 'MATRIX_OWNER_ID', 'ANTHROPIC_BASE_URL', 'CLAUDECODE'].filter(key => process.env[key]) });
if (args[0] === ${JSON.stringify(options.hangCheck)}) {
  setInterval(() => {}, 1000); return;
}
if (args.includes('--help')) {
  console.log(${JSON.stringify(options.legacy ? '--help' : (options.missingSkillSwitch ? claudeHelp.replace(' --disable-slash-commands', '') : claudeHelp) + (options.auto ? ' choices: "acceptEdits", "auto"' : '') + (options.replay ? ' --replay-user-messages' : '') + (options.snapshot ? ' --system-prompt-snapshot' : ''))}); process.exit(0);
}
if (args[0] === 'auth') {
  console.log(${JSON.stringify(options.malformed ? 'not json' : JSON.stringify({ loggedIn: options.auth !== 'none', authMethod: options.auth || 'claude.ai', apiProvider: 'firstParty' }))}); process.exit(${options.authExit ?? (options.auth === 'none' ? 1 : 0)});
}
if (args[0] === '-p' && args[1] === '/usage') {
  const failure = path.join(__dirname, 'provider-event.json');
  if (fs.existsSync(failure)) { console.log(fs.readFileSync(failure, 'utf8')); process.exit(1); }
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'usage-session' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Current session: 13% used · resets 7:50pm\\n', total_cost_usd: 0 }));
  process.exit(0);
}
const lock = path.join(__dirname, 'active.lock');
fs.closeSync(fs.openSync(lock, 'wx'));
process.on('exit', () => fs.unlinkSync(lock));
const output = value => console.log(JSON.stringify(value));
let started = false, onResponse, onUpdate;
const echo = update => output({ type: 'user', uuid: update.uuid, isReplay: true, message: update.message, session_id: 'claude-session-1' });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (started && message.type === 'user') { record({ update: message }); onUpdate?.(message); return; }
  if (started) { record({ response: message }); onResponse?.(message); return; }
  started = true; record({ input: message });
  const prompt = message.message.content[0].text;
  const child = { parent_tool_use_id: 'child-task', session_id: 'child-session' };
  output({ type: 'system', subtype: 'init', session_id: 'claude-session-1', ...(prompt.includes('[missing-status]') ? {} : { model: 'resolved-claude', cwd: process.cwd(), permissionMode: args[args.indexOf('--permission-mode') + 1], fast_mode_state: 'off', ...(prompt.includes('[fast-') ? { fast_mode_disabled_reason: 'preference' } : {}) }) });
  const finish = result => output({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'claude-session-1' });
  if (prompt.includes('[late-child-permission]')) {
    finish('Parent answer');
    output({ type: 'control_request', ...child, request_id: 'late', request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'marker.txt' } } });
    return;
  }
  if (prompt.includes('[child-output]')) {
    const assistant = (text, extra = {}) => output({ type: 'assistant', session_id: 'claude-session-1',
      message: { model: 'real-model', content: [{ type: 'text', text }] }, ...extra });
    assistant('Parent answer');
    const parent_tool_use_id = 'child-task';
    if (prompt.includes('[child-auth]')) {
      assistant('Child authentication failed', { parent_tool_use_id, error: 'authentication_failed', isApiErrorMessage: true,
        message: { model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in' }] } });
    } else if (prompt.includes('[child-synthetic]')) {
      assistant('Child placeholder', { parent_tool_use_id, message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } });
    } else {
      assistant('Child internal work', { parent_tool_use_id });
      if (prompt.includes('[child-progress]')) {
        assistant('Child final answer', { parent_tool_use_id });
        assistant('Parent final answer');
      }
    }
    if (prompt.includes('[child-lifecycle]')) {
      output({ type: 'system', subtype: 'init', model: 'child-model', ...child });
      output({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-read', content: 'internal' }] }, ...child });
      output({ type: 'system', subtype: 'status', status: 'compacting', ...child });
      output({ type: 'system', subtype: 'compact_boundary', ...child });
      output({ type: 'result', subtype: 'success', result: 'Child result', modelUsage: { 'real-model': { contextWindow: 12345 } }, ...child });
    }
    finish();
    if (prompt.includes('[child-lifecycle]')) output({ type: 'result', subtype: 'error_during_execution', is_error: true, ...child });
    return;
  }
  if (prompt.includes('[fast-')) {
    const fast = prompt.includes('[fast-on]') ? { fast_mode_state: 'on' }
      : { fast_mode_state: 'off', fast_mode_disabled_reason: 'extra_usage_disabled' };
    output({ type: 'result', subtype: prompt.includes('[fast-error]') ? 'error_during_execution' : 'success',
      is_error: prompt.includes('[fast-error]'), result: 'Done', session_id: 'claude-session-1', ...fast }); return;
  }
  if (prompt.includes('[compact]')) {
    output({ type: 'system', subtype: 'compact_boundary', uuid: 'old' });
    output({ type: 'system', subtype: 'status', status: 'compacting', parent_tool_use_id: 'child' });
    output({ type: 'system', subtype: 'status', status: 'compacting' });
    output({ type: 'system', subtype: 'status', status: 'compacting' });
    output({ type: 'system', subtype: 'status', status: null });
    if (!prompt.includes('[unfinished]')) {
      output({ type: 'system', subtype: 'compact_boundary', uuid: 'new' });
      output({ type: 'system', subtype: 'compact_boundary', uuid: 'new' });
      output({ type: 'system', subtype: 'status', status: 'compacting' });
      output({ type: 'system', subtype: 'compact_boundary', uuid: 'next' });
    }
    finish('done'); return;
  }
  if (prompt.includes('[two-results]')) {
    const assistant = text => output({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    assistant('Before permission');
    output({ type: 'control_request', request_id: 'two-results-permission', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'date' } } });
    onResponse = () => {
      assistant('First answer');
      finish(prompt.includes('[fallback]') ? undefined : 'First answer');
      // A background notification can start another turn before this process exits.
      assistant('Second answer');
      finish(prompt.includes('[fallback]') ? undefined : 'Second answer');
    };
    return;
  }
  if (prompt.includes('[permission]')) {
    const delegated = prompt.includes('[child-permission]');
    if (prompt.includes('[exit-during-compaction]')) output({ type: 'system', subtype: 'status', status: 'compacting' });
    output({ type: 'control_request', request_id: 'perm-1', ...(delegated ? child : {}), request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'touch x', description: 'Create x', timeout: 5, dangerouslyDisableSandbox: true }, decision_reason: 'Outside the sandbox' } });
    if (prompt.includes('[exit-during-compaction]')) { process.stdin.destroy(); return; }
    if (prompt.includes('[hold-output-open]')) {
      const waitForCancel = prompt.includes('[wait-for-cancel]');
      onUpdate = update => {
        echo(update);
        const reply = prompt.includes('[drain-output]');
        const hold = require('node:child_process').spawn(process.execPath, [__filename, 'hold-output', reply ? 'reply' : ''],
          { stdio: ['ignore', waitForCancel ? 'ignore' : 'inherit', waitForCancel || reply ? 'inherit' : 'ignore'] });
        hold.once('spawn', () => {
          record({ holdingOutput: true });
          if (!waitForCancel) process.exit(0);
        });
      };
      return;
    }
    onResponse = response => {
      const decision = response.response.response.behavior;
      if (delegated) {
        output({ type: 'assistant', ...child, message: { content: [{ type: 'text', text: 'Child decision: ' + decision }] } });
        output({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: child.parent_tool_use_id, content: decision }] } });
      }
      finish('Permission ' + decision);
    };
    return;
  }
  if (prompt.includes('[withdrawn]')) {
    const scope = prompt.includes('[child-permission]') ? child : {};
    output({ type: 'control_request', request_id: 'perm-2', ...scope, request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '/tmp/x', content: 'a' } } });
    output({ type: 'control_cancel_request', request_id: 'perm-2', ...scope });
    // Keep the turn open until the test observes withdrawal and sends a follow-up.
    onUpdate = update => { echo(update); finish('withdrawn'); };
    return;
  }
  if (prompt.includes('[unknown-control]')) {
    output({ type: 'control_request', request_id: 'x-1', request: { subtype: 'hook_callback' } });
    onResponse = response => finish('Unknown ' + response.response.subtype);
    return;
  }
  // Live updates: echoed while working, echoed only after an early result, or never echoed.
  const updateText = update => update.message.content[0].text;
  if (prompt.includes('[steer]')) {
    output({ type: 'system', subtype: 'task_started' }); record({ waitingUpdate: true });
    onUpdate = update => { echo(update); finish('Claude answer with ' + updateText(update)); };
    return;
  }
  if (prompt.includes('[late]')) {
    record({ waitingUpdate: true });
    onUpdate = update => { finish('First answer'); setTimeout(() => { echo(update); finish('Second answer to ' + updateText(update)); }, 50); };
    return;
  }
  if (prompt.includes('[late-slow]')) {
    record({ waitingUpdate: true });
    let ended = false;
    process.stdin.on('end', () => { ended = true; });
    onUpdate = update => {
      finish('First answer');
      setTimeout(() => echo(update), 50);
      setTimeout(() => { record({ endBeforeSecondResult: ended }); finish('Second answer'); }, 5500);
    };
    return;
  }
  if (prompt.includes('[late-files]')) {
    record({ waitingUpdate: true });
    const manifest = paths => String.fromCharCode(96).repeat(3) + 'matrix-attachments\\n' + JSON.stringify({ files: paths.map(path => ({ path })) }) + '\\n' + String.fromCharCode(96).repeat(3);
    onUpdate = update => {
      finish('First answer\\n' + manifest(Array.from({ length: 10 }, (_, i) => i + '.txt')));
      setTimeout(() => { echo(update); finish('Second answer\\n' + manifest(['./9.txt', '10.txt'])); }, 50);
    };
    return;
  }
  if (prompt.includes('[noecho]')) {
    record({ waitingUpdate: true });
    onUpdate = update => {
      if (prompt.includes('[child-replay]')) output({ ...update, ...child, isReplay: true });
      finish('Answer without echo');
    };
    return;
  }
  if (prompt.includes('[bad-json]')) { console.log('invalid JSON'); return; }
  if (prompt.includes('[wait]')) { record({ waiting: true }); setInterval(() => {}, 1000); return; }
  if (prompt.includes('[approval]')) { output({ type: 'control_request', request: { subtype: 'can_use_tool' } }); setInterval(() => {}, 1000); return; }
  const synthetic = (text, extra = {}) => output({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] }, session_id: 'claude-session-1', ...extra });
  if (prompt.includes('[provider-event]')) {
    const message = JSON.parse(fs.readFileSync(path.join(__dirname, 'provider-event.json'), 'utf8'));
    for (const item of Array.isArray(message) ? message : [message]) output(item);
    finish('Parent response'); return;
  }
  if (prompt.includes('[steering-auth-error]')) {
    record({ waitingUpdate: true });
    onUpdate = update => {
      if (prompt.includes('[confirmed]')) echo(update);
      synthetic('Not logged in · Please run /login', { error: 'authentication_failed', isApiErrorMessage: true });
      finish('Not logged in · Please run /login');
    };
    return;
  }
  if (prompt.includes('[auth-error]')) {
    synthetic(prompt.includes('[auth-http]') ? 'API Error: 401 private-token-secret' : prompt.includes('[auth-unknown]') ? 'private-token-secret' : 'Not logged in · Please run /login', { error: 'authentication_failed', isApiErrorMessage: true });
    finish('Not logged in · Please run /login'); return;
  }
  if (prompt.includes('[synthetic-error]')) {
    synthetic('private diagnostic must not be forwarded', { error: 'unknown', isApiErrorMessage: true });
    finish('private diagnostic must not be forwarded'); return;
  }
  if (prompt.includes('[resume-placeholder]') || prompt.includes('[synthetic-only]') || prompt.includes('[synthetic-fallback]')) {
    synthetic('No response requested.', { isApiErrorMessage: false });
    if (prompt.includes('[synthetic-only]')) { finish('No response requested.'); return; }
    if (prompt.includes('[synthetic-fallback]')) { finish(); return; }
  }
  if (prompt.includes('[quote-placeholder]') || prompt.includes('[quote-auth]')) {
    const text = prompt.includes('[quote-auth]') ? 'Not logged in · Please run /login' : 'No response requested.';
    output({ type: 'assistant', message: { model: 'real-model', content: [{ type: 'text', text }] } });
    finish(text); return;
  }
  if (prompt.includes('[fail]')) { output({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'claude-session-1' }); return; }
  if (prompt.includes('[no-result]')) return;
  if (prompt.includes('[wait-for-delivery]')) {
    const text = 'Checking the source.';
    output({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(__dirname, 'delivered'))) return;
      clearInterval(timer);
      finish(prompt.includes('[changed]') ? 'Checks passed.' : text);
    }, 10);
    return;
  }
  if (prompt.includes('[quiet]') || prompt.includes('[mention]')) {
    const text = prompt.includes('[quiet]') ? 'NO_REPLY' : 'Hello\\n~~~matrix-mentions\\n{"to":["@peer:test"]}\\n~~~';
    output({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    finish(text); return;
  }
  if (prompt.includes('[progress]')) {
    output({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Not user-facing' }, { type: 'text', text: 'Checking the files.' }, { type: 'tool_use', name: 'Read', input: {} }] } });
    output({ type: 'assistant', message: { content: [{ type: 'text', text: 'Running the checks.' }] } });
    output({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });
  }
  let result = 'Claude answer';
  if (prompt.includes('[attachment]')) {
    const instructions = args[args.indexOf('--append-system-prompt') + 1];
    const root = JSON.parse(instructions.split("conversation's outbox: ")[1].split('. It is emptied')[0]);
    fs.writeFileSync(path.join(root, 'answer.txt'), 'Claude file');
    result = 'Here is the file.\\n' + String.fromCharCode(96).repeat(3) + 'matrix-attachments\\n' + JSON.stringify({ files: [{ path: 'answer.txt' }] }) + '\\n' + String.fromCharCode(96).repeat(3);
  }
  output({ type: 'assistant', message: { content: [{ type: 'text', text: result }] }, session_id: 'claude-session-1' });
  output({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'claude-session-1' });
});
process.on('SIGTERM', () => { record({ stopped: true }); process.exit(0); });
`, { mode: 0o700 });
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: dir, DATA_DIR: join(dir, 'data'), CLAUDE_PATH: executable });
  const state = new State(join(dir, 'state.json'));
  const backend = createBackend(config, state);
  // The fixture writes concurrently; only newline-terminated records are complete.
  const calls = () => existsSync(executable + '.calls') ? readFileSync(executable + '.calls', 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
  return { dir, config, state, backend, calls };
}
const signal = () => new AbortController().signal;

test('Claude refuses an unexpected resumed session without overwriting the saved history', async t => {
  const f = setup(t);
  f.state.update('pinned', { claude: 'expected-session' });
  await assert.rejects(f.backend('claude', 'hello', 'pinned', signal(), '@owner:test'), /different session/);
  assert.equal(f.state.session('pinned').claude, 'expected-session');
  const args = f.calls().find(call => call.args?.includes('--resume')).args;
  assert.equal(args[args.indexOf('--resume') + 1], 'expected-session');
});
test('a withdrawn input closes the Claude process before releasing the task', async t => {
  const f = setup(t), controller = new AbortController();
  t.after(() => controller.abort());
  const blocked = new Error('Input withdrawn');
  await assert.rejects(f.backend('claude', 'Report', 'pinned', controller.signal, '@owner:test', [], undefined, undefined,
    { submittingInput: () => { throw blocked; } }), error => error === blocked || (error as Error).cause === blocked);
  const records = readFileSync(join(f.config.dataDir, 'diagnostics/claude/stderr.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const task = records.find(r => r.operation === 'task');
  assert.ok(records.some(r => r.run === task.run && r.event === 'exit'));
  assert.equal(f.state.session('pinned').claude, undefined);
});

test('Claude tasks work when the Codex executable is unavailable', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, codexPath: join(f.dir, 'codex-not-installed') }, f.state);
  assert.equal(await backend('claude', 'Hello', 'claude-only', signal(), '@owner:test'), 'Claude answer');
  assert.equal(f.state.session('claude-only').claude, 'claude-session-1');
  assert.equal(f.state.session('claude-only').codex, undefined);
});

test('per-bot Claude workspace is used for auth, execution and outgoing files', async t => {
  const f = setup(t);
  const project = join(f.dir, 'Other Project'); mkdirSync(project);
  const backend = createBackend(configForWorkspace(f.config, project), f.state);
  const result = await backend('claude', '[attachment]', 'custom-room', signal(), '@owner:test') as BackendReply;
  assert.ok(f.calls().filter(call => call.args).every(call => call.cwd === realpathSync(project)));
  assert.ok(result.attachments[0].path.startsWith(join(realpathSync(project), '.matrix-media')));
  assert.equal(existsSync(join(f.config.workspace, '.matrix-media')), false);
});

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) { if (Date.now() > deadline) throw new Error('Fake Claude did not start'); await new Promise(resolve => setTimeout(resolve, 5)); }
}

test('Claude readiness checks options and login without a model request', async t => {
  const f = setup(t);
  await checkClaude(f.config);
  assert.deepEqual(f.calls().map(call => call.args), [['--help'], ['auth', 'status', '--json']]);
});

test('failed Claude auth keeps stderr on the host and exposes only its diagnostic reference', async t => {
  const privateText = 'Keychain is locked; Authorization: Bearer fixture-secret\n';
  const f = setup(t, { auth: 'none', stderr: privateText });
  await assert.rejects(checkClaude(f.config), (error: any) => {
    assert.match(error.message, /Sign in to Claude Code/);
    assert.match(error.message, /Local Claude diagnostic ID:/);
    assert.doesNotMatch(error.message, /fixture-secret|Keychain is locked/);
    const records = readFileSync(join(f.config.dataDir, 'diagnostics/claude/stderr.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const run = records.find(r => r.operation === 'auth').run;
    assert.ok(error.message.includes(run));
    assert.equal(records.filter(r => r.run === run && r.event === 'stderr').map(r => r.text).join(''), privateText);
    assert.equal(records.find(r => r.run === run && r.event === 'exit').code, 1);
    return true;
  });
});

test('unavailable Claude journal does not stop execution or claim the diagnostic was saved', async t => {
  const f = setup(t, { auth: 'none', stderr: 'private fixture' });
  mkdirSync(f.config.dataDir); writeFileSync(join(f.config.dataDir, 'diagnostics'), 'not a directory');
  await assert.rejects(checkClaude(f.config), (error: any) => {
    assert.match(error.message, /Sign in to Claude Code/);
    assert.match(error.message, /diagnostics could not be saved/);
    assert.doesNotMatch(error.message, /private fixture|diagnostic ID/);
    return true;
  });
  assert.deepEqual(f.calls().map(call => call.args), [['--help'], ['auth', 'status', '--json']]);
});

for (const snapshot of [false, true]) test(`Claude refreshes system instructions on resume with snapshot support=${snapshot}`, async t => {
  const f = setup(t, { snapshot });
  await f.backend('claude', 'hello', 'key', signal(), '@owner:test');
  const backend = createBackend({ ...f.config, maxMediaBytes: 123456 }, new State(join(f.dir, 'state.json')));
  await backend('claude', 'continue', 'key', signal(), '@owner:test');
  const runs = f.calls().filter(call => call.args?.includes('--print'));
  assert.equal(runs.length, 2);
  assert.ok(runs[1].args.includes('--resume'));
  for (const { args } of runs) {
    const at = args.indexOf('--system-prompt-snapshot');
    assert.equal(at >= 0, snapshot);
    if (snapshot) assert.equal(args[at + 1], 'off');
    assert.ok(args[args.indexOf('--append-system-prompt') + 1].includes(routingInstructions));
  }
  assert.match(runs[1].args[runs[1].args.indexOf('--append-system-prompt') + 1], /123456 bytes each/);
});

test('new and resumed writable Claude sessions receive approval and delegation instructions', async t => {
  const f = setup(t);
  f.config.claudeDelegationEnabled = true;
  await f.backend('claude', 'hello', 'key', signal(), '@owner:test');
  await f.backend('claude', 'continue', 'key', signal(), '@owner:test');
  const runs = f.calls().filter(call => call.args?.includes('--append-system-prompt'));
  assert.equal(runs.length, 2);
  for (const { args } of runs) {
    const instructions = args[args.indexOf('--append-system-prompt') + 1];
    assert.ok(instructions.includes(approvalInstructions('claude')));
    assert.ok(instructions.includes(routingInstructions));
    assert.match(instructions, /wait for.*subagent/i);
    assert.match(instructions, /general-purpose/);
    assert.ok(!instructions.includes('omit prefix_rule'));
  }
  assert.ok(runs[1].args.includes('--resume'));
  assert.equal(f.calls().filter(call => call.input).at(-1).input.message.content[0].text, 'continue');
});

test('missing Claude executable fails with setup instructions without affecting Codex configuration', async t => {
  const f = setup(t);
  await assert.rejects(checkClaude({ ...f.config, claudePath: join(f.dir, 'missing') }), /Install it on the host/);
  assert.equal(f.config.sandbox, 'workspace-write');
});

for (const options of [{ auth: 'api_key' }, { auth: 'none' }, { malformed: true }, { legacy: true }]) {
  test('Claude readiness fails closed for ' + JSON.stringify(options), async t => {
    const f = setup(t, options);
    await assert.rejects(f.backend('claude', 'hello', 'conversation', signal(), '@owner:test'));
    assert.ok(!f.calls().some(call => call.args?.includes('--print')));
  });
}

for (const authExit of [0, 1]) test(`Claude logged-out status with exit ${authExit} gives login instructions`, async t => {
  const f = setup(t, { auth: 'none', authExit });
  await assert.rejects(f.backend('claude', 'hello', 'conversation', signal(), '@owner:test'), /claude auth login/);
  assert.ok(!f.calls().some(call => call.args?.includes('--print')));
});

for (const options of [{ authExit: 1 }, { auth: 'none', authExit: 2 }, { malformed: true, authExit: 1 }]) {
  test('Claude failed auth command cannot start a task: ' + JSON.stringify(options), async t => {
    const f = setup(t, options);
    await assert.rejects(f.backend('claude', 'hello', 'conversation', signal(), '@owner:test'),
      options.malformed ? /JSON authentication status/ : options.authExit === 2 ? /exited unsuccessfully/ : /authentication check failed/);
    assert.ok(!f.calls().some(call => call.args?.includes('--print')));
  });
}

test('connector instructions go to the system prompt, not into the user message', async t => {
  const f = setup(t);
  await f.backend('claude', 'hello', 'conversation', signal(), '@owner:test');
  const run = f.calls().find(call => call.args?.includes('--print'));
  assert.match(run.args[run.args.indexOf('--append-system-prompt') + 1], /conversation's outbox: ".*outbox"/);
  assert.equal(f.calls().find(call => call.input).input.message.content[0].text, 'hello');
});

test('Claude uses its own login/session and never inherits connector credentials or API keys', async t => {
  const f = setup(t);
  const keys = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'SYNAPSE_ADMIN_TOKEN', 'MATRIX_OWNER_ID', 'ANTHROPIC_BASE_URL', 'CLAUDECODE'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  for (const key of keys) process.env[key] = 'sentinel';
  f.state.update('conversation', { codex: 'existing-codex-thread' });
  assert.equal(await f.backend('claude', 'hello', 'conversation', signal(), '@owner:test'), 'Claude answer');
  assert.equal(await f.backend('claude', 'follow up', 'conversation', signal(), '@owner:test'), 'Claude answer');
  for (const call of f.calls().filter(call => call.args)) assert.deepEqual(call.secrets, []);
  const runs = f.calls().filter(call => call.args?.includes('--print'));
  assert.equal(runs.length, 2); assert.ok(!runs[0].args.includes('--resume'));
  assert.equal(runs[1].args[runs[1].args.indexOf('--resume') + 1], 'claude-session-1');
  const saved = new State(join(f.dir, 'state.json')).session('conversation');
  assert.equal(saved.codex, 'existing-codex-thread');
  assert.equal(saved.claude, 'claude-session-1');
  f.state.reset('conversation');
  assert.deepEqual(f.state.session('conversation'), {});
});

for (const names of [
  { USER: 'host-user', LOGNAME: 'host-login' },
  { USER: undefined, LOGNAME: undefined },
  { USER: 'host-user', LOGNAME: '' },
  { USER: '', LOGNAME: 'host-login' },
]) test(`Claude supplies host login names for readiness, tasks and usage: ${JSON.stringify(names)}`, async t => {
  const f = setup(t);
  const previous = { USER: process.env.USER, LOGNAME: process.env.LOGNAME };
  const assign = (values: typeof previous) => {
    for (const key of ['USER', 'LOGNAME'] as const) {
      if (values[key] === undefined) delete process.env[key]; else process.env[key] = values[key];
    }
  };
  t.after(() => assign(previous)); assign(names);
  await f.backend('claude', 'hello', 'identity-check', signal(), '@owner:test');
  await claudeUsage(f.config, signal());
  const calls = f.calls().filter(call => call.args);
  assert.equal(calls.length, 4); // --help, auth status, task and /usage
  for (const call of calls) {
    assert.equal(call.user, names.USER || userInfo().username);
    assert.equal(call.logname, names.LOGNAME || userInfo().username);
    assert.deepEqual(call.secrets, []);
  }
});

test('Claude readiness is checked once and re-checked after a failed task', async t => {
  const f = setup(t);
  const checks = () => f.calls().filter(call => call.args?.includes('--help')).length;
  await f.backend('claude', 'first', 'key', signal(), '@owner:test');
  await f.backend('claude', 'second', 'key', signal(), '@owner:test');
  assert.equal(checks(), 1);
  await assert.rejects(f.backend('claude', '[fail]', 'key', signal(), '@owner:test'));
  await f.backend('claude', 'retry', 'key', signal(), '@owner:test');
  assert.equal(checks(), 2);
});

test('Claude usage is read with the local /usage command and no tools', async t => {
  const f = setup(t);
  assert.equal(await claudeUsage(f.config, signal()), 'Current session: 13% used · resets 7:50pm');
  const call = f.calls().find(call => call.args?.includes('/usage'));
  assert.deepEqual(call.args.slice(0, 2), ['-p', '/usage']);
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
  assert.deepEqual(call.secrets, []);
});

for (const kind of ['claude', 'codex'] as const) test(`!usage (${kind}) answers the owner during a task and refuses others and unsupported bots`, async t => {
  const f = setup(t);
  const replies: string[] = [];
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  const make = (usage?: (signal: AbortSignal) => Promise<string>) => new Bridge({
    botId: '@claude:test', kind, since: 0, timeoutMs: 5000, state: f.state, owner: '@owner:test',
    isAuthorized: user => user === '@owner:test' || user === '@guest:test', isPrivateRoom: async () => true,
    run: async () => { await running; return 'done'; }, usage,
    reply: async (_room, _event, text) => { replies.push(text); }, report: () => {},
  });
  let n = 0;
  const event = (sender: string, body: string): MatrixEvent => ({ type: 'm.room.message', event_id: '$' + n++, sender, origin_server_ts: 2000, content: { msgtype: 'm.text', body } });
  const bridge = make(signal => claudeUsage(f.config, signal));
  const task = bridge.handle('!dm:test', event('@owner:test', 'long task'));
  await bridge.handle('!dm:test', event('@owner:test', '!usage'));
  assert.equal(replies.at(-1), 'Current session: 13% used · resets 7:50pm');
  await bridge.handle('!dm:test', event('@guest:test', '!usage'));
  assert.match(replies.at(-1)!, /Only the initial owner/);
  await make().handle('!dm:test', event('@owner:test', '!usage'));
  assert.match(replies.at(-1)!, /not available for this bot/);
  release(); await task;
});

test('Claude permission prompts use stdio only for workspace-write bots with approvals enabled', async t => {
  const f = setup(t);
  assert.ok(!claudeArguments(f.config).includes('--permission-prompt-tool'));
  const args = claudeArguments(f.config, undefined, true);
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.equal(claudeApprovals(f.config), true);
  assert.equal(claudeApprovals({ ...f.config, sandbox: 'read-only' }), false);
  assert.equal(claudeApprovals({ ...f.config, claudeApprovalPolicy: 'never' }), false);
});

for (const [name, decide, expected] of [
  ['approved', async (question: Interaction) => question.approve!, 'Permission allow'],
  ['declined', async (question: Interaction) => question.deny, 'Permission deny'],
] as const) {
  test('Claude permission request is ' + name + ' through Matrix and answered on stdin', async t => {
    const f = setup(t);
    let text = '';
    const interact: Interact = async question => { text = question.text; return decide(question); };
    assert.equal(await f.backend('claude', '[permission]', 'key', signal(), '@owner:test', [], interact), expected);
    assert.match(text, /outside the Claude sandbox/);
    assert.match(text, /use Bash/); assert.match(text, /Reason: Outside the sandbox/);
    assert.match(text, /Command: touch x/); assert.match(text, /Description: Create x/); assert.match(text, /"timeout": 5/);
    const run = f.calls().find(call => call.args?.includes('--print'));
    assert.equal(run.args[run.args.indexOf('--permission-prompt-tool') + 1], 'stdio');
    const { response } = f.calls().find(call => call.response);
    assert.equal(response.type, 'control_response');
    assert.equal(response.response.request_id, 'perm-1');
    assert.equal(response.response.response.behavior, expected === 'Permission allow' ? 'allow' : 'deny');
    if (expected === 'Permission allow') assert.deepEqual(response.response.response.updatedInput, { command: 'touch x', description: 'Create x', timeout: 5, dangerouslyDisableSandbox: true });
  });
}

for (const delegated of [false, true]) test(`a withdrawn ${delegated ? 'child' : 'parent'} permission expires before the turn ends`, async t => {
  const f = setup(t, { replay: true });
  f.state.update('key', { claude: 'claude-session-1' });
  let markExpired!: () => void;
  const expired = new Promise<void>(resolve => { markExpired = resolve; });
  const interact: Interact = (_question, requestSignal) => new Promise((_resolve, reject) => {
    requestSignal.addEventListener('abort', () => { markExpired(); reject(requestSignal.reason); });
  });
  const task = f.backend('claude', delegated ? '[withdrawn] [child-permission]' : '[withdrawn]', 'key', AbortSignal.timeout(10_000), '@owner:test', [], interact);
  await Promise.race([expired, task.then(() => assert.fail('Turn ended before withdrawal'))]);
  assert.equal(await f.backend.steer('continue', 'key', signal(), '@owner:test'), true);
  assert.equal(await task, 'withdrawn');
  assert.ok(!f.calls().some(call => call.response));
});

test('unsupported Claude control requests fail closed without stopping the task', async t => {
  const f = setup(t);
  assert.equal(await f.backend('claude', '[unknown-control]', 'key', signal(), '@owner:test', [], async () => assert.fail('must not ask')), 'Unknown error');
});

for (const decision of ['approve', 'deny']) test('a Matrix user answers a delegated Claude permission with !' + decision, async t => {
  const f = setup(t);
  const replies: string[] = [];
  let confirmation!: (text: string) => void;
  const asked = new Promise<string>(resolve => { confirmation = resolve; });
  const thread = { rel_type: 'm.thread', event_id: '$root' };
  const bridge = new Bridge({
    botId: '@claude:test', kind: 'claude', since: 0, timeoutMs: 5000, state: f.state,
    isAuthorized: user => user === '@owner:test', isPrivateRoom: async () => true,
    run: f.backend, steer: f.backend.steer,
    reply: async (room, event, text) => {
      assert.equal(room, '!dm:test');
      assert.deepEqual(event.content?.['m.relates_to'], thread);
      replies.push(text);
      if (text.startsWith('Confirmation ')) confirmation(text);
    },
    report: () => assert.fail('Unexpected bridge error'),
  });
  const event = (id: string, body: string): MatrixEvent => ({ type: 'm.room.message', event_id: id, sender: '@owner:test', origin_server_ts: 2000, content: { msgtype: 'm.text', body, 'm.relates_to': thread } });
  const task = bridge.handle('!dm:test', event('$task', '[permission] [child-permission]'));
  const confirmationText = await Promise.race([asked, task.then(() => assert.fail('Turn ended before confirmation'))]);
  const id = /^Confirmation ([a-f0-9]{12})/.exec(confirmationText)![1];
  await bridge.handle('!dm:test', event('$decision', '!' + decision + ' ' + id));
  await task;
  const behavior = decision === 'approve' ? 'allow' : 'deny';
  assert.equal(replies[0], confirmationText);
  assert.ok(replies[1].includes(id));
  assert.deepEqual(replies.slice(2), ['Permission ' + behavior]);
  const responses = f.calls().filter(call => call.response).map(call => call.response.response);
  assert.deepEqual(responses.map(r => [r.request_id, r.response.behavior]), [['perm-1', behavior]]);
  await bridge.handle('!dm:test', event('$followup', 'continue'));
  const resumed = f.calls().filter(call => call.args?.includes('--resume'));
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].args[resumed[0].args.indexOf('--resume') + 1], 'claude-session-1');
  assert.equal(replies.at(-1), 'Claude answer');
});

test('Claude skill and delegation settings default off and accept only explicit boolean values', () => {
  const env = { MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: process.cwd() };
  for (const setting of [undefined, '', 'false', ' true ']) {
    assert.equal(loadConfig({ ...env, CLAUDE_DELEGATION_ENABLED: setting }).claudeDelegationEnabled, setting?.trim() === 'true');
    assert.equal(loadConfig({ ...env, CLAUDE_SKILLS_ENABLED: setting }).claudeSkillsEnabled, setting?.trim() === 'true');
  }
  assert.throws(() => loadConfig({ ...env, CLAUDE_DELEGATION_ENABLED: 'yes' }), /CLAUDE_DELEGATION_ENABLED/);
  assert.throws(() => loadConfig({ ...env, CLAUDE_SKILLS_ENABLED: 'yes' }), /CLAUDE_SKILLS_ENABLED/);
});

for (const delegated of [false, true]) for (const enabled of [false, true]) test(`new and resumed Claude sessions expose tools by sandbox with skills=${enabled}, delegation=${delegated}`, t => {
  const f = setup(t);
  const publication = { url: 'http://127.0.0.1:12345/mcp', headers: { Authorization: 'Bearer fixture' } };
  for (const session of [undefined, 'parent-session']) {
    const config = { ...f.config, claudeSkillsEnabled: enabled, claudeDelegationEnabled: delegated };
    const args = claudeArguments(config, session, true, 'routing', publication);
    assert.equal(args[args.indexOf('--append-system-prompt') + 1].includes('subagent'), delegated);
    const writableTools = args[args.indexOf('--tools') + 1].split(',');
    assert.equal(writableTools.includes('Agent'), delegated);
    assert.equal(writableTools.includes('Skill'), enabled);
    assert.equal(args.includes('--disable-slash-commands'), !enabled);
    assert.deepEqual(args[args.indexOf('--allowedTools') + 1].split(','), ['mcp__riftjack_publish__prepare_publish']);
    const readOnly = claudeArguments({ ...config, sandbox: 'read-only' }, session);
    assert.equal(readOnly[readOnly.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.ok(readOnly.includes('--disable-slash-commands'));
  }
});

test('Claude quota checks keep delegation and skills disabled on an opted-in instance', async t => {
  const f = setup(t);
  f.config.claudeDelegationEnabled = true;
  f.config.claudeSkillsEnabled = true;
  await f.backend('claude', 'check', 'quota', signal(), '@owner:test', [], undefined, undefined, { quotaCheck: true });
  const { args } = f.calls().find(call => call.args?.includes('--append-system-prompt'));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.doesNotMatch(args[args.indexOf('--append-system-prompt') + 1], /wait for.*subagent/i);
});

test('Claude requires the skill-disable switch for quota checks even when conversation skills are enabled', async t => {
  const f = setup(t, { missingSkillSwitch: true });
  await assert.rejects(checkClaude(f.config), /--disable-slash-commands/);
  await assert.rejects(checkClaude({ ...f.config, claudeSkillsEnabled: true, sandbox: 'read-only' }), /--disable-slash-commands/);
  await assert.rejects(checkClaude({ ...f.config, claudeSkillsEnabled: true }), /--disable-slash-commands/);
  assert.ok(f.calls().every(call => !call.args.includes('--print')));
});

test('Claude permission arguments enable its sandbox without bypass and limit read-only tools', async t => {
  const f = setup(t);
  const args = claudeArguments({ ...f.config, claudeModel: 'sonnet' });
  assert.ok(!args.some(arg => arg.includes('skip-permissions') || arg.includes('bypassPermissions')));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.sandbox.enabled, true); assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  const readOnly = claudeArguments({ ...f.config, sandbox: 'read-only' });
  assert.equal(readOnly[readOnly.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(readOnly[readOnly.indexOf('--permission-mode') + 1], 'dontAsk');
});

test('unsandboxed retries require on-request policy and a confirmation channel', t => {
  const f = setup(t);
  for (const sandbox of ['workspace-write', 'read-only'] as const) {
    for (const claudeApprovalPolicy of ['on-request', 'never'] as const) {
      for (const interactive of [false, true]) {
        const args = claudeArguments({ ...f.config, sandbox, claudeApprovalPolicy }, undefined, interactive);
        const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
        assert.equal(settings.sandbox.allowUnsandboxedCommands,
          sandbox === 'workspace-write' && claudeApprovalPolicy === 'on-request' && interactive);
        assert.equal(settings.sandbox.autoAllowBashIfSandboxed, true);
        assert.deepEqual(settings.permissions.ask, ['Bash']);
      }
    }
  }
});

test('Claude receives native image content and file/audio paths and can return encrypted-delivery manifests', async t => {
  const f = setup(t);
  const imagePath = join(f.dir, 'image.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  writeFileSync(imagePath, png);
  const attachments = [
    { path: imagePath, name: 'image.png', image: true, mimetype: 'image/png', size: png.length },
    { path: join(f.dir, 'audio.ogg'), name: 'audio.ogg', image: false, mimetype: 'audio/ogg', size: 10,
      transcription: { status: 'complete' as const, text: 'Example spoken request.', automatic: true as const } },
    { path: join(f.dir, 'notes.txt'), name: 'notes.txt', image: false, mimetype: 'text/plain', size: 10 },
  ];
  const reply = await f.backend('claude', '[attachment]', 'conversation', signal(), '@owner:test', attachments) as BackendReply;
  const input = f.calls().find(call => call.input).input;
  assert.equal(input.type, 'user'); assert.equal(input.message.role, 'user');
  assert.deepEqual(input.message.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });
  assert.ok(input.message.content[0].text.includes(attachments[1].path)); assert.ok(input.message.content[0].text.includes(attachments[2].path));
  assert.ok(input.message.content[0].text.includes(JSON.stringify(attachments[1].transcription)));
  assert.equal(reply.text, 'Here is the file.'); assert.equal(readFileSync(reply.attachments[0].path, 'utf8'), 'Claude file');
});

const inlineLimit = 5 * 1024 * 1024;
function imageFile(dir: string, name: string, size: number) {
  const path = join(dir, name);
  const bytes = Buffer.alloc(size);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  writeFileSync(path, bytes);
  return { path, name, image: true, mimetype: 'image/png', size };
}

test('Claude keeps the caption and both inline images around a large local file', async t => {
  const f = setup(t);
  const first = imageFile(f.dir, 'first.png', 12), large = imageFile(f.dir, 'large.png', inlineLimit + 1);
  const last = imageFile(f.dir, 'last.png', 24);
  const original = readFileSync(large.path);
  await f.backend('claude', 'Compare these', 'key', signal(), '@owner:test', [first, { ...large, size: 1 }, last]);
  const content = f.calls().find(call => call.input).input.message.content;
  assert.match(content[0].text, /^Compare these\n/);
  const metadata = JSON.parse(content[0].text.split('\n').at(-1));
  assert.deepEqual(metadata, [first, { ...large, delivery: 'local_file' }, last]);
  assert.deepEqual(content.slice(1).map((block: any) => block.source.data),
    [first, last].map(file => readFileSync(file.path, 'base64')));
  assert.deepEqual(readFileSync(large.path), original);
});

test('Claude accepts a large image as a local file during a running turn', async t => {
  const f = setup(t, { replay: true });
  const large = imageFile(f.dir, 'large.png', inlineLimit + 1);
  const controller = new AbortController();
  const task = f.backend('claude', '[steer]', 'key', controller.signal, '@owner:test');
  try {
    await until(() => f.calls().some(call => call.waitingUpdate));
    assert.equal(await f.backend.steer('New image', 'key', signal(), '@owner:test', [large]), true);
    await task;
  } finally {
    controller.abort();
    await Promise.allSettled([task]);
  }
  const content = f.calls().find(call => call.update).update.message.content;
  assert.equal(content.length, 1);
  assert.match(content[0].text, /^New image\n/);
  assert.deepEqual(JSON.parse(content[0].text.split('\n').at(-1)), [{ ...large, delivery: 'local_file' }]);
});

test('Claude still enforces the configured media limit against the actual file', async t => {
  const f = setup(t);
  const large = imageFile(f.dir, 'large.png', inlineLimit + 1);
  const backend = createBackend({ ...f.config, maxMediaBytes: 1024 }, f.state);
  await assert.rejects(backend('claude', 'image', 'key', signal(), '@owner:test', [{ ...large, size: 1 }]), /limit/);
  assert.ok(!f.calls().some(call => call.args?.includes('--print')));
});

for (const prompt of ['[fail]', '[bad-json]', '[no-result]', '[approval]']) {
  test('Claude fails safely for ' + prompt + ' and permits a later retry', async t => {
    const f = setup(t);
    await assert.rejects(f.backend('claude', prompt, 'key', signal(), '@owner:test'));
    assert.equal(await f.backend('claude', 'retry', 'key', signal(), '@owner:test'), 'Claude answer');
  });
}

test('Claude cancellation waits for the process to exit and releases its conversation', async t => {
  const f = setup(t);
  const abort = new AbortController();
  const task = f.backend('claude', '[wait]', 'key', abort.signal, '@owner:test');
  const stopped = assert.rejects(task);
  await until(() => f.calls().some(call => call.waiting));
  await assert.rejects(f.backend('claude', 'duplicate', 'key', signal(), '@owner:test'), /already running in this conversation/);
  assert.equal(await f.backend.steer('update', 'key', signal(), '@owner:test'), false);
  abort.abort(); await stopped;
  assert.ok(f.calls().some(call => call.stopped));
  assert.equal(await f.backend('claude', 'retry', 'key', signal(), '@owner:test'), 'Claude answer');
});

test('Claude steering writes an update into the running turn and confirms it by its echoed UUID', async t => {
  const f = setup(t, { replay: true });
  const task = f.backend('claude', '[steer]', 'key', signal(), '@owner:test');
  await until(() => f.calls().some(call => call.waitingUpdate));
  // A task_started event or a tool result is not a confirmation; only the echo is.
  assert.equal(await f.backend.steer('make it blue', 'key', signal(), '@owner:test'), true);
  assert.equal(await task, 'Claude answer with make it blue');
  const run = f.calls().find(call => call.args?.includes('--print'));
  assert.ok(run.args.includes('--replay-user-messages'));
  const update = f.calls().find(call => call.update).update;
  assert.equal(typeof update.uuid, 'string');
  assert.equal(update.message.content[0].text, 'make it blue');
  // No running turn: steering falls back to a follow-up.
  assert.equal(await f.backend.steer('later', 'key', signal(), '@owner:test'), false);
});

test('an update echoed after an early result adds the next answer to the same task', async t => {
  const f = setup(t, { replay: true });
  const task = f.backend('claude', '[late]', 'key', signal(), '@owner:test');
  await until(() => f.calls().some(call => call.waitingUpdate));
  assert.equal(await f.backend.steer('one more thing', 'key', signal(), '@owner:test'), true);
  assert.equal(await task, 'First answer\n\nSecond answer to one more thing');
});

test('a confirmed extra turn keeps input and tools open longer than the echo grace', async t => {
  const f = setup(t, { replay: true });
  const task = f.backend('claude', '[late-slow]', 'key', signal(), '@owner:test');
  await until(() => f.calls().some(call => call.waitingUpdate));
  assert.equal(await f.backend.steer('continue', 'key', signal(), '@owner:test'), true);
  assert.equal(await task, 'First answer\n\nSecond answer');
  assert.equal(f.calls().find(call => 'endBeforeSecondResult' in call).endBeforeSecondResult, false);
});

test('Claude counts files per answer and merges repeated paths only once across updates', async t => {
  const f = setup(t, { replay: true });
  const task = f.backend('claude', '[late-files]', 'key', signal(), '@owner:test');
  await until(() => f.calls().some(call => call.waitingUpdate));
  assert.equal(await f.backend.steer('another file', 'key', signal(), '@owner:test'), true);
  const result = await task as BackendReply;
  assert.deepEqual(result.attachments.map(file => file.path.split('/').at(-1)), Array.from({ length: 11 }, (_, i) => i + '.txt'));
  assert.match(result.text, /First answer[^]*Second answer/);
});

for (const scope of ['no echo', 'child replay']) test(`an update without a parent echo is reported as unconfirmed: ${scope}`, async t => {
  const f = setup(t, { replay: true });
  const task = f.backend('claude', scope === 'child replay' ? '[noecho] [child-replay]' : '[noecho]', 'key', signal(), '@owner:test');
  await until(() => f.calls().some(call => call.waitingUpdate));
  await assert.rejects(f.backend.steer('maybe lost', 'key', signal(), '@owner:test'), /before confirming/);
  assert.equal(await task, 'Answer without echo');
  assert.equal(f.calls().filter(call => call.update).length, 1);
});

test('routing runs Claude alongside a running Codex task and isolates steering', async () => {
  let finish!: () => void; const done = new Promise<void>(resolve => { finish = resolve; });
  let codexSteers = 0, claudeRuns = 0;
  const codex = Object.assign((async () => { await done; return 'codex'; }) as Backend, { steer: async () => { codexSteers++; return true; } });
  const claude = Object.assign((async () => { claudeRuns++; return 'claude'; }) as Backend, { steer: async () => false });
  const router = routeBackends({ codex, claude });
  const task = router('codex', 'first', 'codex-room', signal(), '@owner:test');
  assert.equal(await router('claude', 'parallel', 'claude-room', signal(), '@owner:test'), 'claude');
  assert.equal(await router.steer('wrong room', 'claude-room', signal(), '@owner:test'), false);
  assert.equal(await router.steer('wrong sender', 'codex-room', signal(), '@guest:test'), false);
  assert.equal(await router.steer('correct', 'codex-room', signal(), '@owner:test'), true);
  finish(); await task;
  assert.equal(await router('claude', 'second', 'claude-room', signal(), '@owner:test'), 'claude');
  assert.equal(codexSteers, 1); assert.equal(claudeRuns, 2);
});

test('Claude updates during work are queued by Matrix bridge and resumed in the same Claude session', async t => {
  const f = setup(t);
  const replies: string[] = [];
  let release!: () => void, finished!: () => void;
  const firstResult = new Promise<void>(resolve => { finished = resolve; });
  const deliver = new Promise<void>(resolve => { release = resolve; });
  const bridge = new Bridge({
    botId: '@claude:test', kind: 'claude', since: 0, timeoutMs: 5000, state: f.state,
    isAuthorized: user => user === '@owner:test', isPrivateRoom: async () => true,
    run: f.backend, steer: f.backend.steer,
    queuedUpdateMessage: 'Queued for Claude after the current step.',
    reply: async (_room, event, text) => {
      replies.push(text);
      if (event.event_id === '$first' && text === 'Claude answer') { finished(); await deliver; }
    }, report: () => assert.fail('Unexpected bridge error'),
  });
  const event = (id: string, body: string): MatrixEvent => ({ type: 'm.room.message', event_id: id, sender: '@owner:test', origin_server_ts: 2000, content: { msgtype: 'm.text', body } });
  const task = bridge.handle('!dm:test', event('$first', 'first'));
  await firstResult;
  await bridge.handle('!dm:test', event('$update', 'make it blue'));
  release(); await task;
  assert.ok(replies.includes('Queued for Claude after the current step.'));
  assert.equal(replies.filter(text => text === 'Claude answer').length, 2);
  const runs = f.calls().filter(call => call.args?.includes('--print'));
  assert.equal(runs.length, 2); assert.ok(runs[1].args.includes('claude-session-1'));
  assert.equal(f.state.session(sessionKey('!dm:test', event('$first', 'first'))).claude, 'claude-session-1');
});

test('Claude provisioning creates a separate non-admin Matrix bot', async t => {
  const f = setup(t);
  let body: any;
  const fake = (async (url, init) => {
    if (String(url).endsWith('/whoami')) return Response.json({ user_id: '@admin:test' });
    if (init?.method === 'GET') return Response.json({}, { status: 404 });
    if (init?.method === 'PUT') { body = JSON.parse(String(init.body)); assert.match(String(url), /bot_claude_research_/); return Response.json({}); }
    return Response.json({ user_id: '@claude:test', access_token: 'bot-token', device_id: 'device' });
  }) as typeof fetch;
  const bot = await provision({ ...f.config, adminToken: 'test-admin' }, 'claude', 'Research', undefined, fake);
  assert.equal(bot.kind, 'claude'); assert.equal(body.admin, false);
});

test('Claude status uses init metadata, preserves unknowns and clears stale fields on resume', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, claudeModel: 'requested-alias' }, f.state);
  await backend('claude', 'hello', 'key', signal(), '@owner:test');
  const report = f.state.session('key').claudeReport!;
  assert.equal(report.model, 'resolved-claude');
  assert.equal(report.cwd, f.dir);
  assert.equal(report.permissionMode, 'acceptEdits');
  assert.equal(report.fastMode, 'off');
  assert.equal(report.reasoningEffort, undefined);
  assert.equal(report.serviceTier, undefined);
  assert.ok(Number.isFinite(Date.parse(report.reportedAt)));
  assert.equal(f.state.session('another-key').claudeReport, undefined);
  assert.deepEqual(new State(join(f.dir, 'state.json')).session('key').claudeReport, report);
  await backend('claude', '[missing-status]', 'key', signal(), '@owner:test');
  assert.deepEqual(Object.keys(f.state.session('key').claudeReport!), ['reportedAt', 'fastModeRequested']);
  f.state.reset('key');
  assert.equal(f.state.session('key').claudeReport, undefined);
});

test('Claude sends progress around tool use without duplicating final text or exposing thinking', async t => {
  const f = setup(t);
  const updates: string[] = [];
  const result = await f.backend('claude', '[progress]', 'progress-conversation', signal(), '@owner:test', [], undefined, undefined,
    { progress: async text => { updates.push(text); } });
  assert.deepEqual(updates, ['Checking the files.', 'Running the checks.']);
  assert.equal(typeof result === 'string' ? result : result.text, 'Claude answer');
});

for (const changed of [false, true]) {
  test(`Matrix receives plain Claude text before the result (changed=${changed})`, async t => {
    const f = setup(t);
    const replies: string[] = [];
    const bridge = new Bridge({
      botId: '@claude:test', kind: 'claude', since: 0, timeoutMs: 5000, state: f.state,
      isAuthorized: user => user === '@owner:test', isPrivateRoom: async () => true,
      run: f.backend,
      reply: async (_room, _event, text) => {
        replies.push(text);
        if (text === 'Checking the source.') writeFileSync(join(f.dir, 'delivered'), '');
      },
      report: error => assert.fail(String(error)),
    });
    await bridge.handle('!dm:test', { type: 'm.room.message', event_id: '$task', sender: '@owner:test',
      origin_server_ts: 2000, content: { msgtype: 'm.text', body: '[wait-for-delivery]' + (changed ? '[changed]' : '') } });
    assert.deepEqual(replies, changed ? ['Checking the source.', 'Checks passed.'] : ['Checking the source.']);
  });
}

test('Claude leaves quiet replies, mentions and attachments for final routing', async t => {
  const f = setup(t);
  const updates: string[] = [];
  const hooks = { streamAssistantText: true, progress: async (text: string) => { updates.push(text); } };
  const run = (prompt: string) => f.backend('claude', prompt, 'routing', signal(), '@owner:test', [], undefined, undefined, hooks);
  assert.equal(await run('[quiet]'), 'NO_REPLY');
  assert.match(await run('[mention]') as string, /~~~matrix-mentions/);
  const reply = await run('[attachment]') as BackendReply;
  assert.equal(reply.text, 'Here is the file.');
  assert.equal(reply.attachments.length, 1);
  assert.deepEqual(updates, []);
});

test('Claude reports a failed Matrix send even when its result repeats the text', async t => {
  const f = setup(t);
  const failure = new Error('Matrix send failed');
  await assert.rejects(f.backend('claude', 'hello', 'failure', signal(), '@owner:test', [], undefined, undefined,
    { streamAssistantText: true, progress: async () => { throw failure; } }), error => error instanceof Error && error.cause === failure);
});

for (const fallback of [false, true]) {
  test(`Claude does not send a completed answer as progress in the next turn (fallback=${fallback})`, async t => {
    const f = setup(t);
    const progress: string[] = [];
    let approvals = 0;
    const result = await f.backend('claude', '[two-results]' + (fallback ? ' [fallback]' : ''), 'two-results', signal(), '@owner:test', [],
      async () => { approvals++; return { behavior: 'allow', updatedInput: { command: 'date' } }; }, undefined,
      { progress: async text => { progress.push(text); } });
    assert.equal(approvals, 1);
    assert.deepEqual(progress, ['Before permission']);
    assert.equal(typeof result === 'string' ? result : result.text, 'First answer\n\nSecond answer');
  });
}

test('Claude snapshots dynamic model, reasoning and tier settings and refreshes them on resume', async t => {
  const f = setup(t), settings = { ...f.config, claudeModel: 'first-model', claudeReasoningEffort: 'high' as string | undefined, claudeServiceTier: 'fast' as string | undefined };
  const backend = createBackend(() => settings, f.state);
  const first = backend('claude', 'hello', 'dynamic', signal(), '@owner:test');
  settings.claudeModel = 'second-model'; settings.claudeServiceTier = 'default'; settings.claudeReasoningEffort = 'max';
  await first;
  const invocation = () => f.calls().filter(c => c.args?.includes('--model')).at(-1).args as string[];
  assert.equal(invocation()[invocation().indexOf('--model') + 1], 'first-model');
  assert.equal(invocation()[invocation().indexOf('--effort') + 1], 'high');
  assert.equal(JSON.parse(invocation()[invocation().indexOf('--settings') + 1]).fastMode, true);
  await backend('claude', 'hello again', 'dynamic', signal(), '@owner:test');
  const args = invocation();
  assert.equal(args[args.indexOf('--model') + 1], 'second-model');
  assert.equal(args[args.indexOf('--effort') + 1], 'max');
  assert.equal(args[args.indexOf('--resume') + 1], 'claude-session-1');
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).fastMode, false);
  settings.claudeServiceTier = undefined; settings.claudeReasoningEffort = undefined;
  await backend('claude', 'inherited tier', 'dynamic', signal(), '@owner:test');
  const reset = invocation();
  assert.equal(reset.includes('--effort'), false);
  assert.equal(Object.hasOwn(JSON.parse(reset[reset.indexOf('--settings') + 1]), 'fastMode'), false);
  assert.equal(reset[reset.indexOf('--resume') + 1], 'claude-session-1');
});

for (const prompt of ['[auth-error]', '[synthetic-error]', '[synthetic-only]', '[synthetic-fallback]']) {
  test('Claude suppresses synthetic output and reports ' + prompt, async t => {
    const f = setup(t), updates: string[] = [];
    await assert.rejects(f.backend('claude', prompt, 'service', signal(), '@owner:test', [], undefined, undefined,
      { progress: async text => { updates.push(text); } }), prompt === '[auth-error]' ? /could not authenticate/ : /service/);
    assert.deepEqual(updates, []);
    // No implicit retry or extra model invocation; resume remains possible.
    assert.equal(f.calls().filter(call => call.input).length, 1);
    assert.equal(f.state.session('service').claude, 'claude-session-1');
    assert.equal(await f.backend('claude', 'retry', 'service', signal(), '@owner:test'), 'Claude answer');
  });
}

test('Claude distinguishes plan quota failures from model text, child errors and transient limits', async t => {
  const f = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T03:59:00Z') });
  const text = "You've hit your weekly limit · resets 10pm (America/Chicago)";
  const event = { type: 'assistant', error: 'rate_limit', session_id: 'claude-session-1',
    message: { model: '<synthetic>', content: [{ type: 'text', text }] } };
  const run = (value: object) => {
    writeFileSync(join(f.dir, 'provider-event.json'), JSON.stringify(value));
    return f.backend('claude', '[provider-event]', 'service', signal(), '@owner:test');
  };
  await assert.rejects(run(event), e => e instanceof UsageLimitError && e.retryAt === Date.parse('2026-12-06T04:00:00Z') && /weekly limit.*2026-12-06 04:00 UTC \(in 0 days 00 hours 01 minute\)/.test(e.message));
  await assert.rejects(run([{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1924992000 } }, event]),
    e => e instanceof UsageLimitError && e.retryAt === 1924992000000);
  await assert.rejects(run({ ...event, api_error: 'usage_limit_reached',
    api_error_params: { rate_limit_info: { resetsAt: Date.parse('2026-12-07T06:02:00Z') / 1000 } } }),
    e => e instanceof UsageLimitError && e.message.includes('2026-12-07 06:02 UTC (in 1 day 02 hours 03 minutes)'));
  await assert.rejects(run({ type: 'result', is_error: true, subtype: 'success', api_error: 'usage_limit_reached', result: 'private detail' }),
    e => e instanceof UsageLimitError && !e.message.includes('private detail'));
  await assert.rejects(run({ ...event, message: { ...event.message, content: [{ type: 'text', text: 'Too many requests' }] } }),
    e => e instanceof ProviderNotice && !(e instanceof UsageLimitError) && /rate of requests/.test(e.message));
  for (const [value, explanation] of [
    [{ ...event, api_error: 'pdf_password_protected' }, /unlocked copy/],
    [{ ...event, error: 'model_not_found' }, /model is unavailable/],
    [{ type: 'result', is_error: true, subtype: 'error_max_budget_usd', result: 'private detail' }, /spending limit/],
  ] as const) {
    await assert.rejects(run(value), e => e instanceof ProviderNotice && explanation.test(e.message) && !/private detail|diagnostic ID/.test(e.message));
  }
  assert.equal(await run({ type: 'result', parent_tool_use_id: 'child', subtype: 'error_max_budget_usd' }), 'Parent response');
  writeFileSync(join(f.dir, 'provider-event.json'), JSON.stringify({ type: 'result', is_error: true, error: 'overloaded' }));
  await assert.rejects(claudeUsage(f.config, signal()), e => e instanceof ProviderNotice && /temporarily overloaded/.test(e.message));
  assert.equal(await run({ ...event, parent_tool_use_id: 'child' }), 'Parent response');
  assert.equal(await run({ type: 'assistant', message: { ...event.message, model: 'real-model' } }), 'Parent response');
});

test('Claude discards a resume placeholder before real progress and the final reply', async t => {
  const f = setup(t), updates: string[] = [];
  await f.backend('claude', 'first', 'service', signal(), '@owner:test');
  const result = await f.backend('claude', '[resume-placeholder] [progress]', 'service', signal(), '@owner:test', [], undefined, undefined,
    { progress: async text => { updates.push(text); } });
  assert.equal(result, 'Claude answer');
  assert.deepEqual(updates, ['Checking the files.', 'Running the checks.']);
});

test('Claude preserves real model text that quotes a service placeholder', async t => {
  const f = setup(t);
  assert.equal(await f.backend('claude', '[quote-placeholder]', 'service', signal(), '@owner:test'), 'No response requested.');
});

for (const confirmed of [false, true]) {
  test('Claude authentication failure settles steering without retry, confirmed=' + confirmed, async t => {
    const f = setup(t, { replay: true }), updates: string[] = [];
    const task = f.backend('claude', '[steering-auth-error]' + (confirmed ? ' [confirmed]' : ''), 'service', signal(), '@owner:test', [], undefined, undefined,
      { progress: async text => { updates.push(text); } });
    const failed = assert.rejects(task, /could not authenticate/);
    await until(() => f.calls().some(call => call.waitingUpdate));
    const steering = f.backend.steer('continue', 'service', signal(), '@owner:test');
    if (confirmed) assert.equal(await steering, true);
    else await assert.rejects(steering, /before confirming/);
    await failed;
    assert.deepEqual(updates, []);
    assert.equal(f.calls().filter(call => call.input).length, 1);
    assert.equal(f.calls().filter(call => call.update).length, 1);
    assert.equal(await f.backend.steer('later', 'service', signal(), '@owner:test'), false);
  });
}

for (const unfinished of [false, true]) test(`Claude compaction notifications, unfinished=${unfinished}`, async t => {
  const f = setup(t), phases: string[] = [];
  await f.backend('claude', '[compact]' + (unfinished ? '[unfinished]' : ''), 'key', signal(), '@owner:test', [], undefined, undefined,
    { compaction: async phase => { phases.push(phase); } });
  assert.deepEqual(phases, unfinished ? ['started', 'unconfirmed'] : ['started', 'completed', 'started', 'completed']);
});

for (const [suffix, reason] of [['', 'not-logged-in'], [' [auth-http]', 'http-unauthorized'], [' [auth-unknown]', 'unclassified']]) {
  test('Claude auth diagnostics retain only an allowed category: ' + reason, async t => {
    const f = setup(t), updates: string[] = [];
    await assert.rejects(f.backend('claude', '[auth-error]' + suffix, 'auth-diagnostic', signal(), '@owner:test', [], undefined, undefined,
      { progress: async text => { updates.push(text); } }), error => {
      assert.match(String(error), new RegExp('Diagnostic: ' + reason));
      assert.doesNotMatch(String(error), /private-token-secret/);
      return true;
    });
    assert.deepEqual(updates, []);
    assert.equal(f.calls().filter(call => call.input).length, 1);
  });
}

test('Claude model text quoting an auth diagnostic remains ordinary output', async t => {
  const f = setup(t);
  assert.equal(await f.backend('claude', '[quote-auth]', 'quote-auth', signal(), '@owner:test'), 'Not logged in · Please run /login');
});


test('Claude tier overrides preserve sandbox, permission and checkpoint settings', t => {
  const f = setup(t);
  for (const tier of [undefined, 'fast', 'default']) {
    for (const sandbox of ['workspace-write', 'read-only'] as const) {
      const args = claudeArguments({ ...f.config, sandbox, claudeServiceTier: tier });
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.equal(settings.fastMode, tier === undefined ? undefined : tier === 'fast');
      assert.equal(Object.hasOwn(settings, 'fastMode'), tier !== undefined);
      assert.equal(settings.sandbox.enabled, true);
      assert.deepEqual(settings.permissions.ask, ['Bash']);
      assert.ok(settings.hooks.SessionStart);
    }
  }
});


test('Claude final fast-mode reason survives errors and restart, and later on or legacy metadata clears stale causes', async t => {
  const f = setup(t);
  const backend = createBackend({ ...f.config, claudeServiceTier: 'fast' }, f.state);
  await assert.rejects(backend('claude', '[fast-error]', 'key', signal(), '@owner:test'), /could not complete/);
  let report = new State(join(f.dir, 'state.json')).session('key').claudeReport!;
  assert.equal(report.fastModeRequested, 'on');
  assert.equal(report.model, 'resolved-claude');
  assert.equal(report.fastMode, 'off');
  assert.equal(report.fastModeDisabledReason, 'extra_usage_disabled');
  await backend('claude', '[fast-on]', 'key', signal(), '@owner:test');
  report = f.state.session('key').claudeReport!;
  assert.equal(report.fastMode, 'on');
  assert.equal(report.fastModeDisabledReason, undefined);
  await backend('claude', 'legacy metadata', 'key', signal(), '@owner:test');
  report = f.state.session('key').claudeReport!;
  assert.equal(report.fastMode, 'off');
  assert.equal(report.fastModeDisabledReason, undefined);
});


test('Claude auto setting accepts only supported modes', () => {
  const env = { MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: process.cwd() };
  assert.equal(loadConfig(env).claudePermissionMode, 'acceptEdits');
  assert.equal(loadConfig({ ...env, CLAUDE_PERMISSION_MODE: 'auto' }).claudePermissionMode, 'auto');
  assert.throws(() => loadConfig({ ...env, CLAUDE_PERMISSION_MODE: 'bypassPermissions' }), /CLAUDE_PERMISSION_MODE/);
});

test('Claude auto mode preserves restrictive policies and human fallback', t => {
  const f = setup(t);
  for (const sandbox of ['workspace-write', 'read-only'] as const) {
    for (const claudeApprovalPolicy of ['on-request', 'never'] as const) {
      for (const interactive of [false, true]) {
        const config = { ...f.config, sandbox, claudeApprovalPolicy, claudePermissionMode: 'auto' as const };
        const args = claudeArguments(config, 'existing-session', interactive);
        const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
        const enabled = sandbox === 'workspace-write' && claudeApprovalPolicy === 'on-request' && interactive;
        assert.equal(args[args.indexOf('--permission-mode') + 1], sandbox === 'read-only' ? 'dontAsk' : enabled ? 'auto' : 'acceptEdits');
        assert.equal(settings.sandbox.enabled, true);
        assert.equal(settings.sandbox.allowUnsandboxedCommands, enabled);
        assert.deepEqual(settings.permissions, enabled ? undefined : { ask: ['Bash'] });
        assert.equal(args.includes('--permission-prompt-tool'), interactive);
        assert.equal(args[args.indexOf('--resume') + 1], 'existing-session');
        assert.ok(!args.some(arg => /skip-permissions|bypassPermissions/.test(arg)));
      }
    }
  }
});

test('Claude auto preflight rejects unsupported CLI without starting a model', async t => {
  const f = setup(t);
  await assert.rejects(checkClaude({ ...f.config, claudePermissionMode: 'auto' }), /does not advertise auto/);
  assert.equal(f.calls().length, 1);
});

test('Claude auto sessions retain Matrix decisions for remaining prompts', async t => {
  const f = setup(t, { auto: true });
  const backend = createBackend({ ...f.config, claudePermissionMode: 'auto' }, f.state);
  let requested = false;
  const interact: Interact = async request => { requested = true; return request.deny; };
  await backend('claude', '[permission]', 'auto-key', signal(), '@owner:test', [], interact);
  assert.ok(requested);
  const run = f.calls().find(call => call.args?.includes('--print'));
  assert.equal(run.args[run.args.indexOf('--permission-mode') + 1], 'auto');
  assert.match(run.args[run.args.indexOf('--append-system-prompt') + 1], /classifier/);
  assert.match(run.args[run.args.indexOf('--append-system-prompt') + 1], /do not bypass/);
  const response = f.calls().find(call => call.response?.response?.response?.behavior);
  assert.equal(response.response.response.response.behavior, 'deny');
});

for (const command of ['--help', 'auth']) test(`Claude readiness timeout identifies ${command} and reaps the child`, async t => {
  const f = setup(t, { hangCheck: command });
  const deadlines: { limit: number; controller: AbortController }[] = [];
  t.mock.method(AbortSignal, 'timeout', (limit: number) => {
    const controller = new AbortController(); deadlines.push({ limit, controller }); return controller.signal;
  });
  const pending = checkClaude(f.config);
  const rejected = assert.rejects(pending, error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /startup check failed during/);
    assert.ok(error.message.includes(command === 'auth' ? 'auth status --json' : '--help'));
    assert.match(error.message, /after \d+ ms.*stage limit 60000 ms/);
    assert.match(error.message, /No model turn was started/);
    return true;
  });
  await until(() => f.calls().some(call => call.args[0] === command));
  assert.ok(deadlines.every(d => d.limit === 60_000));
  deadlines.at(-1)!.controller.abort(new DOMException('private timeout details', 'TimeoutError'));
  await rejected;
  assert.equal(existsSync(join(f.dir, 'claude.cjs.terminated')), true);
  assert.ok(f.calls().every(call => !call.args.includes('--print')));
});

test('readiness stages have separate budgets and preserve caller cancellation', async t => {
  const f = setup(t, { hangCheck: 'auth' });
  const deadlines: AbortController[] = [];
  t.mock.method(AbortSignal, 'timeout', () => {
    const controller = new AbortController(); deadlines.push(controller); return controller.signal;
  });
  const caller = new AbortController();
  const reason = new DOMException('caller deadline', 'TimeoutError');
  let settled = false;
  const pending = checkClaude(f.config, caller.signal).finally(() => { settled = true; });
  const rejected = assert.rejects(pending, error => error === reason);
  await until(() => f.calls().some(call => call.args[0] === 'auth'));
  assert.equal(deadlines.length, 2);
  deadlines[0].abort(new DOMException('old deadline', 'TimeoutError'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false);
  caller.abort(reason);
  await rejected;
});

test('unexpected Claude failures identify their stage without exposing exception text', async t => {
  const f = setup(t);
  t.mock.method(f.state, 'session', () => { throw new DOMException('private token', 'TimeoutError'); });
  await assert.rejects(f.backend('claude', 'hello', 'key', signal(), '@owner:test'), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /input preparation after \d+ ms/);
    assert.doesNotMatch(error.message, /private token/);
    assert.ok(error.cause instanceof DOMException);
    return true;
  });
  assert.ok(f.calls().every(call => !call.args?.includes('--print')));
});

for (const mode of ['fallback', 'progress', 'auth', 'synthetic', 'lifecycle']) {
  test(`Claude child assistant output does not replace parent output: ${mode}`, async t => {
    const f = setup(t), updates: string[] = [];
    f.state.update('parent', { claude: 'claude-session-1' });
    const result = await f.backend('claude', `[child-output] [child-${mode}]`, 'parent', signal(), '@owner:test', [], undefined, undefined,
      { progress: async text => { updates.push(text); } });
    assert.equal(result, mode === 'progress' ? 'Parent final answer' : 'Parent answer');
    assert.deepEqual(updates, mode === 'progress' ? ['Parent answer'] : []);
    assert.equal(f.state.session('parent').claude, 'claude-session-1');
    assert.equal(f.state.session('parent').claudeReport?.model, 'resolved-claude');
    const checkpoint = f.state.session('parent').claudeCheckpoint!;
    assert.equal(checkpoint.generation, 0);
    assert.equal(checkpoint.claudeWindow, undefined);
    assert.equal(f.calls().filter(call => call.input).length, 1);
  });
}

test('Claude child control requests still require permission', async t => {
  const f = setup(t);
  let requests = 0;
  const result = await f.backend('claude', '[permission] [child-permission]', 'child-permission', signal(), '@owner:test', [], async question => {
    requests++;
    assert.equal(f.state.session('child-permission').claude, 'claude-session-1');
    assert.match(question.text, /Command: touch x/);
    return question.deny;
  });
  assert.equal(requests, 1);
  assert.equal(result, 'Permission deny');
});

test('a late child request cannot open a confirmation after the parent closes input', async t => {
  const f = setup(t);
  const requests: string[] = [];
  const result = await f.backend('claude', '[late-child-permission]', 'late-child', signal(), '@owner:test', [], async question => {
    requests.push(question.text);
    return question.deny;
  });
  assert.equal(result, 'Parent answer');
  assert.deepEqual(requests, []);
});

test('a pending child confirmation expires before Matrix reports an incomplete Claude run', async t => {
  const f = setup(t);
  let pending: AbortSignal | undefined;
  let expiredAtNotice: boolean | undefined;
  const interact: Interact = (_request, requestSignal) => {
    pending = requestSignal;
    return new Promise((_resolve, reject) => requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true }));
  };
  await assert.rejects(f.backend('claude', '[permission] [child-permission] [exit-during-compaction]', 'exit', signal(), '@owner:test', [], interact, undefined, {
    compaction: async phase => { if (phase === 'unconfirmed') expiredAtNotice = pending?.aborted; },
  }), /without a complete result/);
  assert.equal(expiredAtNotice, true);
});

for (const cancelFirst of [false, true]) test(`Claude cancellation releases the conversation with inherited output open (cancel before exit: ${cancelFirst})`, async t => {
  const f = setup(t, { replay: true });
  const held = join(f.dir, 'hold-output');
  writeFileSync(held, '');
  const controller = new AbortController();
  const reason = new Error('cancel with inherited output open');
  const prompt = '[permission] [child-permission] [hold-output-open]' + (cancelFirst ? ' [wait-for-cancel]' : '');
  let pending: AbortSignal | undefined;
  const task = f.backend('claude', prompt, 'held-output', controller.signal, '@owner:test', [],
    (_question, requestSignal) => new Promise((_resolve, reject) => {
      pending = requestSignal;
      requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
    }));
  let settled = false;
  const rejected = assert.rejects(task, error => error === reason).then(() => { settled = true; });
  try {
    await until(() => !!pending, 30_000);
    assert.equal(await f.backend.steer('continue', 'held-output', signal(), '@owner:test'), true);
    await until(() => f.calls().some(call => call.holdingOutput));
    await until(() => existsSync(join(f.dir, 'descendant-ready')));
    if (cancelFirst) assert.equal(pending?.aborted, false);
    else await until(() => !!pending?.aborted);
    controller.abort(reason);
    await until(() => settled);
    assert.equal(await f.backend('claude', 'retry', 'held-output', signal(), '@owner:test'), 'Claude answer');
    rmSync(held);
    const pid = Number(readFileSync(join(f.dir, 'descendant-ready'), 'utf8'));
    const marker = join(f.dir, 'post-cancel-write');
    await until(() => {
      if (existsSync(marker)) return true;
      try { process.kill(pid, 0); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; throw error; }
    });
    assert.equal(existsSync(marker), false);
  } finally {
    controller.abort(reason);
    rmSync(held, { force: true });
    await rejected;
  }
});

test('Claude drains inherited output on success and ignores new confirmations after stdin closes', async t => {
  const f = setup(t, { replay: true });
  const held = join(f.dir, 'hold-output');
  writeFileSync(held, '');
  const requests: AbortSignal[] = [];
  const task = f.backend('claude', '[permission] [child-permission] [hold-output-open] [drain-output]', 'drain', AbortSignal.timeout(30_000),
    '@owner:test', [], (_question, requestSignal) => new Promise((_resolve, reject) => {
      requests.push(requestSignal);
      requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
    }));
  async function releaseAfterInputCloses() {
    try {
      await until(() => requests.length === 1, 30_000);
      assert.equal(await f.backend.steer('continue', 'drain', signal(), '@owner:test'), true);
      await until(() => requests[0].aborted);
    } finally {
      rmSync(held, { force: true });
    }
  }
  const [reply] = await Promise.all([task, releaseAfterInputCloses()]);
  assert.equal(reply, 'abcdef'.repeat(20000));
  assert.equal(requests.length, 1);
  const journal = readFileSync(join(f.config.dataDir, 'diagnostics/claude/stderr.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(journal.filter(entry => entry.event === 'stderr').map(entry => entry.text).join(''), 'diagnostic'.repeat(3000));
});

test('Claude confirmation transport failure is not a human decline and releases the conversation', async t => {
  const f = setup(t);
  const cause = Object.assign(new Error('private Matrix details'), { code: 'ETIMEDOUT' });
  let requests = 0;
  await assert.rejects(f.backend('claude', '[permission]', 'confirmation-failure', signal(), '@owner:test', [], async () => {
    requests++;
    throw cause;
  }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /confirmation failed/i);
    assert.doesNotMatch(error.message, /user declined/i);
    assert.doesNotMatch(error.message, /private Matrix details/);
    assert.equal(error.cause, cause);
    return true;
  });
  assert.equal(requests, 1);
  assert.ok(!f.calls().some(call => call.response));
  assert.equal(f.calls().filter(call => call.input).length, 1);
  assert.equal(await f.backend('claude', 'retry', 'confirmation-failure', signal(), '@owner:test'), 'Claude answer');
});

test('Claude cancellation while awaiting a child confirmation preserves cancellation and the parent session', async t => {
  const f = setup(t), controller = new AbortController();
  let shown!: () => void;
  const ready = new Promise<void>(resolve => { shown = resolve; });
  const reason = new Error('caller cancelled');
  const task = f.backend('claude', '[permission] [child-permission]', 'cancel-confirmation', controller.signal, '@owner:test', [], (_question, requestSignal) =>
    new Promise((_resolve, reject) => {
      requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
      shown();
    }));
  const rejected = assert.rejects(task, error => error === reason);
  await ready;
  controller.abort(reason);
  await rejected;
  assert.ok(!f.calls().some(call => call.response));
  assert.equal(f.state.session('cancel-confirmation').claude, 'claude-session-1');
  assert.equal(await f.backend('claude', 'continue', 'cancel-confirmation', signal(), '@owner:test'), 'Claude answer');
});

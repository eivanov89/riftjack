import { nextReminder } from './reminder-schedule.js';
import { EXECUTOR_SERVER, EXECUTOR_TOOL } from './executor-mcp.js';
import { retryUnsentInput } from './input-delivery.js';
import { startReleaseNotesMcp, RELEASE_NOTES_SERVER, RELEASE_NOTES_TOOL } from './release-notes-mcp.js';
import { startBackendTools } from './backend-tools.js';
import { startDetachedMcp, DETACHED_SERVER, DETACHED_TOOL } from './detached-mcp.js';
import { startConfirmationMcp, CONFIRMATION_SERVER, CONFIRMATION_TOOL } from './confirmation-mcp.js';
import { startDrawioMcp, DRAWIO_SERVER, DRAWIO_TOOLS } from './drawio-mcp.js';
import { startGitHubMcp, GITHUB_SERVER, GITHUB_TOOL } from './github-mcp.js';
import { routingInstructions } from './routing-instructions.js';
import { claudeAuthenticationFailure } from './auth-diagnostics.js';
import { ClaudeDiagnostics } from './claude-diagnostics.js';
import { compactionNotices } from './compaction-notices.js';
import { contextCheckpoints, checkpointDelivery, checkpointInstructions, claudeCheckpointHooks } from './context-checkpoints.js';
import { startBackgroundMcp, BACKGROUND_SERVER, BACKGROUND_TOOL } from './background-mcp.js';
import { attachmentDelivery } from './attachment-delivery.js';
import { startAttachmentMcp, ATTACHMENT_SERVER, ATTACHMENT_TOOL } from './attachment-mcp.js';
import { startRoomMessageMcp, ROOM_MESSAGE_SERVER, ROOM_MESSAGE_TOOL } from './room-message-mcp.js';
import { startFetchMcp, FETCH_SERVER, FETCH_TOOL } from './fetch-mcp.js';
import { Marked } from 'marked';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { claudeEngineReport, type EngineReport } from './bot-status.js';
import type { Backend, Steer } from './bridge.js';
import type { Config } from './config.js';
import type { State } from './state.js';
import { formatQuotaTime } from './usage-table.js';
import { ProviderNotice, PublicError, UsageLimitError } from './errors.js';
import { imageMime, mediaInstructions, outboxDirectory, parseMediaReply, readInlineImage, type BackendReply, type IncomingAttachment } from './media.js';
import { approvalInstructions } from './approval-instructions.js';
import { claudeInteraction } from './claude-interactions.js';
import { startPublishMcp, PUBLISH_SERVER, PUBLISH_TOOL, type PublishConnection } from './publish-mcp.js';

const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
// How long a finished turn waits for the echo of an update written just before its result.
const UPDATE_GRACE_MS = 5000;

// Keep final-only routing and attachments out of progress. Fenced examples
// nested in a list, quote or longer code block remain ordinary message text.
function canStreamText(text: string): boolean {
  if (!text.trim() || text.trim() === 'NO_REPLY') return false;
  if (!text.includes('matrix-mentions') && !text.includes('matrix-attachments')) return true;
  return !new Marked().lexer(text).some(token => token.type === 'code' &&
    ['matrix-mentions', 'matrix-attachments'].includes(token.lang?.trim() ?? ''));
}

// Each result has already passed its own manifest limit. Deduplicate paths across results.
function combineReplies(replies: (string | BackendReply)[]): string | BackendReply {
  if (replies.length === 1) return replies[0];
  const text = replies.map(reply => typeof reply === 'string' ? reply : reply.text).filter(Boolean).join('\n\n');
  const attachments = [...new Map(replies.flatMap(reply => typeof reply === 'string' ? [] : reply.attachments).map(file => [file.path, file])).values()];
  return attachments.length ? { text, attachments } : text;
}

export function claudeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'SYSTEMROOT']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // Service launchers may omit login names. Claude needs the host identity
  // when looking up its local credentials, including the macOS Keychain.
  if (!env.USER || !env.LOGNAME) {
    const username = userInfo().username;
    env.USER ||= username;
    env.LOGNAME ||= username;
  }
  // Local Claude login is used. API keys, cloud-provider credentials, connector secrets,
  // and nested-session flags are not inherited by this independent Claude process.
  return env;
}

// Older CLI releases identify a plan limit in a synthetic rate-limit message.
function claudeUsageLimit(content: unknown, confirmed: boolean, info?: { resetsAt?: unknown; rateLimitType?: unknown }): UsageLimitError | undefined {
  const text = Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : content;
  const line = typeof text === 'string' ? text.trim() : '';
  const limit = /^You've (?:hit|reached) your (?:(weekly|session|daily|usage|5-hour) )?limit\b/i.exec(line);
  if (!confirmed && !limit && !/^You're out of (?:extra usage|usage credits)\b/i.test(line)) return;

  const period = limit?.[1]?.toLowerCase() ?? (info?.rateLimitType === 'seven_day' ? 'weekly' : info?.rateLimitType === 'five_hour' ? '5-hour' : 'usage');
  const resetsAt = info?.resetsAt;
  let retryAt: number | undefined;
  let localReset = '';
  if (typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt < 1e10) {
    retryAt = resetsAt * 1000;
  } else {
    const reset = / · resets ((?:1[0-2]|[1-9])(?::[0-5]\d)?(?:am|pm)) \(([A-Za-z_]+(?:\/[A-Za-z_-]+){0,2})\)$/i.exec(line);
    if (reset) {
      try {
        const zone = new Intl.DateTimeFormat('en', { timeZone: reset[2] }).resolvedOptions().timeZone;
        const clock = /^(\d+)(?::(\d+))?(am|pm)$/i.exec(reset[1])!;
        const hour = Number(clock[1]) % 12 + (clock[3].toLowerCase() === 'pm' ? 12 : 0);
        const time = String(hour).padStart(2, '0') + ':' + (clock[2] ?? '00');
        retryAt = nextReminder({ frequency: 'daily', timezone: zone, time }, Date.now());
        localReset = ' Local reset time: ' + reset[1] + ' (' + zone + ').';
      } catch { /* Unknown time zone; keep the generic retry guidance. */ }
    }
  }
  const retry = retryAt === undefined ? 'Try again when your quota is available.' : 'Try again after ' + formatQuotaTime(retryAt) + '.';
  return new UsageLimitError('Claude has reached its ' + period + ' limit. ' + retry + localReset, retryAt);
}

// Only provider metadata selects a public explanation. Never echo arbitrary CLI error text.
function claudeFailure(message: Record<string, any>, rejectedWindow?: { resetsAt?: unknown; rateLimitType?: unknown }): ProviderNotice | undefined {
  const assistant = message.type === 'assistant';
  if (message.parent_tool_use_id || (!assistant && message.type !== 'result')) return;
  const content = assistant ? message.message?.content : message.result;
  const confirmedQuota = message.api_error === 'usage_limit_reached';
  if (confirmedQuota || (!message.api_error && assistant && message.message?.model === '<synthetic>' && message.error === 'rate_limit')) {
    const quota = claudeUsageLimit(content, confirmedQuota, message.api_error_params?.rate_limit_info ?? rejectedWindow);
    if (quota) return quota;
  }
  switch (message.api_error) {
    case 'prompt_too_long':
    case 'message_over_context_limit': return new ProviderNotice('The conversation exceeds Claude’s context window. Start a shorter conversation or reduce the input.');
    case 'request_too_large': return new ProviderNotice('The request is too large for Claude. Send less text or smaller attachments.');
    case 'pdf_too_large': return new ProviderNotice('The PDF is too large for Claude. Send a smaller PDF or just the pages you need.');
    case 'pdf_password_protected': return new ProviderNotice('Claude cannot read a password-protected PDF. Send an unlocked copy.');
    case 'request_timeout':
    case 'stream_idle_timeout': return new ProviderNotice('Claude timed out while waiting for the model response. Try again later.');
    case 'connection_failed': return new ProviderNotice('Claude could not connect to its provider. Check the host connection and try again.');
    case 'claude_code_version_too_old': return new ProviderNotice('The provider requires a newer Claude Code version. Update Claude Code on the host.');
    case 'max_output_tokens': return new ProviderNotice('Claude reached its response length limit. Ask for a shorter response or split the task.');
  }
  switch (message.error) {
    case 'authentication_failed': {
      const diagnostic = claudeAuthenticationFailure(content);
      return new ProviderNotice(`Claude Code could not authenticate this task. Diagnostic: ${diagnostic}. Check claude auth status on the host and sign in again if needed. The task was not retried automatically.`);
    }
    case 'overloaded': return new ProviderNotice('Claude is temporarily overloaded. Try again later.');
    case 'rate_limit': return new ProviderNotice('Claude is limiting the rate of requests. Wait before trying again.');
    case 'model_not_found': return new ProviderNotice('The selected Claude model is unavailable. Check the configured model and account access.');
    case 'billing_error': return new ProviderNotice('Claude rejected the request because of a billing problem. Check the account’s billing settings.');
  }
  if (!assistant) {
    switch (message.subtype) {
      case 'error_max_turns': return new ProviderNotice('Claude stopped at its configured turn limit before finishing the task.');
      case 'error_max_budget_usd': return new ProviderNotice('Claude stopped at the spending limit configured for this run.');
      case 'error_max_structured_output_retries': return new ProviderNotice('Claude exhausted its attempts to produce the requested structured output.');
    }
  }
}

type ClaudeInput = { closed: AbortSignal; write: (message: object) => boolean; end: () => void };

// keepOpen leaves stdin open after input so control responses and live updates
// can be written; consume must call end(). started receives the input at once.
function runClaude(config: Config, args: string[], signal: AbortSignal, consume: (line: string, stdin: ClaudeInput) => void, input?: string, keepOpen = false,
  started?: (stdin: ClaudeInput) => void, allowedExitCodes: readonly number[] = [0],
  lifecycle?: { submittingInput?: () => void; stopTools: () => void }): Promise<{ code: number; diagnostic: string }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(config.claudePath, args, { cwd: config.workspace, env: claudeEnvironment(), stdio: 'pipe', detached: process.platform !== 'win32' });
    // A descendant can keep stdout or stderr open long after the CLI exits.
    if (lifecycle) child.once('exit', lifecycle.stopTools);
    const operation = args[0] === 'auth' ? 'auth' : args.includes('--help') ? 'help' : args[1] === '/usage' ? 'usage' : 'task';
    const diagnostic = new ClaudeDiagnostics(config.dataDir, operation, child.pid);
    let failure: unknown;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const closeOutput = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const kill = (signal: NodeJS.Signals) => {
      if (process.platform === 'win32' || !child.pid) { child.kill(signal); return; }
      try { process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal); }
    };
    const stop = () => {
      if (killTimer) return;
      lifecycle?.stopTools();
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 2000);
      // A descendant can keep the pipes open after the CLI exits.
      if (child.exitCode !== null || child.signalCode !== null) closeOutput();
      else child.once('exit', closeOutput);
    };
    const abort = () => { failure = signal.reason; stop(); };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', error => {
      failure = new PublicError('Could not start Claude Code. Install it on the host and set CLAUDE_PATH to its executable if it is not on PATH.', { cause: error });
    });
    const inputClosed = new AbortController();
    child.stdin.once('close', () => inputClosed.abort());
    child.stdin.on('error', error => {
      inputClosed.abort();
      failure ??= new PublicError('Claude Code closed its input unexpectedly. Check its installation and login on the host.', { cause: error });
      stop();
    });
    const stdin: ClaudeInput = {
      closed: inputClosed.signal,
      write: message => {
        if (!child.stdin.writable) return false;
        child.stdin.write(JSON.stringify(message) + '\n');
        return true;
      },
      end: () => { if (!child.stdin.writableEnded) child.stdin.end(); },
    };
    // Raw diagnostics stay in a bounded owner-only host journal, never in chat.
    child.stderr.on('data', (chunk: Buffer) => diagnostic.write(chunk));
    createInterface({ input: child.stdout }).on('line', line => {
      if (failure) return;
      try { consume(line, stdin); } catch (error) { failure = error; stop(); }
    });
    child.once('close', (code, killed) => {
      diagnostic.finish(code, killed);
      signal.removeEventListener('abort', abort);
      if (killTimer) {
        kill('SIGKILL'); // Stop remaining group members before releasing the conversation.
        clearTimeout(killTimer);
      }
      if (signal.aborted) reject(signal.reason);
      else if (failure) {
        if (failure instanceof PublicError && !(failure instanceof ProviderNotice)) failure.message += diagnostic.hint();
        reject(failure);
      }
      else if (code === null || !allowedExitCodes.includes(code) || killed) reject(new PublicError('Claude Code exited unsuccessfully. Check its login, installed version and permissions on the host.' + diagnostic.hint(), { cause: { code, signal: killed } }));
      else resolve({ code, diagnostic: diagnostic.hint() });
    });
    if (signal.aborted) return abort();
    try { if (child.pid) lifecycle?.submittingInput?.(); }
    catch (error) { failure = error; stop(); return; }
    if (keepOpen) child.stdin.write(input ?? ''); else child.stdin.end(input);
    started?.(stdin);
  });
}

async function capture(config: Config, args: string[], signal: AbortSignal, allowedExitCodes: readonly number[] = [0]): Promise<{ output: string; code: number; diagnostic: string }> {
  let output = '';
  const result = await runClaude(config, args, signal, line => {
    output += line + '\n';
    if (Buffer.byteLength(output) > 256 * 1024) throw new PublicError('Unexpectedly large Claude Code diagnostic response.');
  }, undefined, false, undefined, allowedExitCodes);
  return { output, ...result };
}

const CLAUDE_CHECK_TIMEOUT_MS = 60_000;

async function checkStep(config: Config, args: string[], stage: string, signal: AbortSignal, allowedExitCodes = [0]) {
  signal.throwIfAborted();
  const started = performance.now();
  const deadline = AbortSignal.timeout(CLAUDE_CHECK_TIMEOUT_MS);
  try {
    return await capture(config, args, AbortSignal.any([signal, deadline]), allowedExitCodes);
  } catch (error) {
    // Caller cancellation (including its shorter deadline) must remain distinguishable.
    if (signal.aborted) throw signal.reason;
    const elapsed = Math.round(performance.now() - started);
    const details = `Claude Code startup check failed during ${stage} after ${elapsed} ms (stage limit ${CLAUDE_CHECK_TIMEOUT_MS} ms). No model turn was started.`;
    if (deadline.aborted) throw new PublicError(details + ' Check host load and whether this CLI command completes on the host.', { cause: error });
    if (error instanceof PublicError) throw new PublicError(details + ' ' + error.message, { cause: error.cause });
    throw new PublicError(details, { cause: error });
  }
}

// Returns whether the CLI can acknowledge user messages written during a turn
// (--replay-user-messages), which live steering requires.
export async function checkClaude(config: Config, signal = new AbortController().signal): Promise<{ replay: boolean; systemPromptSnapshot: boolean; hookEvents: boolean }> {
  const { output: help } = await checkStep(config, ['--help'], '--help', signal);
  for (const flag of ['--input-format', '--output-format', '--permission-mode', '--permission-prompt-tool', '--append-system-prompt', '--tools', '--settings', '--resume']) {
    if (!help.includes(flag)) throw new PublicError('This Claude Code version lacks required headless options. Update Claude Code on the host.');
  }
  if (!help.includes('--disable-slash-commands')) {
    throw new PublicError('This Claude Code version lacks --disable-slash-commands, which Riftjack uses to disable skills during quota checks. Update Claude Code on the host.');
  }
  if (claudeAutoReview(config) && !/--permission-mode[\s\S]{0,250}["']auto["']/.test(help)) {
    throw new PublicError('This Claude Code version does not advertise auto permission mode. Update Claude Code or select CLAUDE_PERMISSION_MODE=acceptEdits.');
  }
  // The CLI returns exit 1 with valid JSON when no account is signed in.
  const auth = await checkStep(config, ['auth', 'status', '--json'], 'auth status --json', signal, [0, 1]);
  let status: { loggedIn?: boolean; authMethod?: string };
  try { status = JSON.parse(auth.output); }
  catch (error) {
    if (error instanceof SyntaxError) throw new PublicError('Claude Code did not return JSON authentication status. Update it and run claude auth login on the host.' + auth.diagnostic);
    throw error;
  }
  if (auth.code !== 0 && status?.loggedIn !== false) {
    throw new PublicError('Claude Code authentication check failed. Check its login, installed version and permissions on the host.' + auth.diagnostic, { cause: { code: auth.code } });
  }
  if (status?.loggedIn !== true || status.authMethod !== 'claude.ai') {
    throw new PublicError('Sign in to Claude Code with your Claude account on the host (claude auth login). This connector does not use Anthropic API keys.' + auth.diagnostic);
  }
  return { replay: help.includes('--replay-user-messages'), systemPromptSnapshot: help.includes('--system-prompt-snapshot'), hookEvents: help.includes('--include-hook-events') };
}

// Read-only bots never ask: an approval could otherwise grant writes.
// Claude Code's /usage runs locally without a model request; its text is returned as the result.
export async function claudeUsage(config: Config, signal: AbortSignal): Promise<string> {
  let text: string | undefined;
  let size = 0;
  await runClaude(config, ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--tools', ''], signal, line => {
    size += Buffer.byteLength(line);
    if (size > 256 * 1024) throw new PublicError('Unexpectedly large Claude Code usage response.');
    let message: any;
    try { message = JSON.parse(line); } catch { throw new PublicError('Claude Code returned invalid stream-json output. Check its installed version.'); }
    if (message?.parent_tool_use_id) return;
    const failure = claudeFailure(message);
    if (failure) throw failure;
    if (message.type === 'result') {
      if (message.is_error || typeof message.result !== 'string' || !message.result.trim()) throw new PublicError('Claude Code could not report usage.');
      text = message.result.trim();
    }
  });
  if (!text) throw new PublicError('Claude Code did not report usage. Update it on the host.');
  return text;
}

export function claudeApprovals(config: Config): boolean {
  return config.sandbox !== 'read-only' && config.claudeApprovalPolicy === 'on-request';
}

export function claudeAutoReview(config: Config, interactive = true): boolean {
  return interactive && claudeApprovals(config) && config.claudePermissionMode === 'auto';
}

function claudeSkillsEnabled(config: Config): boolean {
  return config.sandbox !== 'read-only' && config.claudeSkillsEnabled;
}

export function claudeArguments(config: Config, session?: string, interactive = false, instructions?: string, publication?: PublishConnection, background?: PublishConnection, media?: PublishConnection, rooms?: PublishConnection,
  replay = false, systemPromptSnapshot = false, web?: PublishConnection, hookEvents = false, github?: PublishConnection, diagram?: PublishConnection, confirmation?: PublishConnection, detached?: PublishConnection, releaseNotes?: PublishConnection, quotaCheck = false, executor?: PublishConnection): string[] {
  const readOnly = config.sandbox === 'read-only';
  const automatic = claudeAutoReview(config, interactive);
  const skillsEnabled = !quotaCheck && claudeSkillsEnabled(config);
  const delegationEnabled = !quotaCheck && !readOnly && config.claudeDelegationEnabled;
  const tools = ['Read', 'Glob', 'Grep'];
  const allowed = readOnly ? [...tools] : [];
  if (!readOnly) tools.push('Edit', 'Write', 'Bash');
  if (delegationEnabled) tools.push('Agent');
  if (skillsEnabled) tools.push('Skill');
  const settings = {
    ...(config.claudeServiceTier !== undefined && { fastMode: config.claudeServiceTier === 'fast' }),
    hooks: claudeCheckpointHooks(config.workspace, session, config.compactionFiles?.['claude:' + session]),
    // Sandboxed Bash skips this blanket ask rule in auto-allow mode. Outside the
    // sandbox it takes precedence over saved allow rules, including exclusions.
    // In auto mode Claude's classifier reviews eligible calls. Keep user and
    // managed ask/deny rules; only omit Riftjack's blanket human-review rule.
    ...(!automatic && { permissions: { ask: ['Bash'] } }),
    sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: interactive && claudeApprovals(config) },
  };
  const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', readOnly ? 'dontAsk' : automatic ? 'auto' : 'acceptEdits', '--tools', quotaCheck ? '' : tools.join(','),
    '--settings', JSON.stringify(settings)];
  if (!skillsEnabled) args.push('--disable-slash-commands');
  const servers: Record<string, object> = {};
  for (const [name, connection, tool] of [[PUBLISH_SERVER, !readOnly && publication, PUBLISH_TOOL],
    [EXECUTOR_SERVER, !readOnly && executor, EXECUTOR_TOOL], [RELEASE_NOTES_SERVER, releaseNotes, RELEASE_NOTES_TOOL], [DETACHED_SERVER, !readOnly && detached, DETACHED_TOOL], [CONFIRMATION_SERVER, confirmation, CONFIRMATION_TOOL], [GITHUB_SERVER, github, GITHUB_TOOL], [BACKGROUND_SERVER, background, BACKGROUND_TOOL], [ATTACHMENT_SERVER, media, ATTACHMENT_TOOL], [ROOM_MESSAGE_SERVER, rooms, ROOM_MESSAGE_TOOL], [FETCH_SERVER, web, FETCH_TOOL], [DRAWIO_SERVER, !readOnly && diagram, DRAWIO_TOOLS]] as const) {
    if (!connection) continue;
    servers[name] = { type: 'http', url: connection.url, headers: connection.headers, timeout: config.timeoutMs };
    allowed.push(...(typeof tool === 'string' ? [tool] : tool));
  }
  if (Object.keys(servers).length) args.push('--mcp-config', JSON.stringify({ mcpServers: servers }));
  if (quotaCheck) args.push('--strict-mcp-config');
  if (!quotaCheck && allowed.length) args.push('--allowedTools', allowed.join(','));
  // Permission prompts arrive as stream-json control requests and are answered in Matrix.
  if (interactive) args.push('--permission-prompt-tool', 'stdio');
  if (config.claudeModel) args.push('--model', config.claudeModel);
  if (config.claudeReasoningEffort) args.push('--effort', config.claudeReasoningEffort);
  // Connector instructions belong in the system prompt, not in every user message of the history.
  if (instructions) {
    const delegation = !delegationEnabled ? '' : '\nKeep delegated work in the foreground. Wait for each subagent to return its result before you give the final answer in this conversation. Give it a self-contained assignment and have it return its findings to you for delivery. For an independent review, start a fresh general-purpose subagent with only the review brief, without forking the conversation history.\n';
    args.push('--append-system-prompt', instructions + delegation);
    // Newer CLI versions otherwise reuse the first system prompt even on resume.
    if (systemPromptSnapshot) args.push('--system-prompt-snapshot', 'off');
  }
  if (session) args.push('--resume', session);
  // Echoes user messages from stdin with their UUID once Claude consumes them.
  if (replay) args.push('--replay-user-messages');
  if (hookEvents) args.push('--include-hook-events');
  return args;
}

async function claudeInput(prompt: string, attachments: IncomingAttachment[], config: Config): Promise<string> {
  return JSON.stringify({ type: 'user', message: await claudeMessage(prompt, attachments, config) }) + '\n';
}

const CLAUDE_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

async function claudeMessage(prompt: string, attachments: IncomingAttachment[], config: Config): Promise<object> {
  const metadata: (IncomingAttachment & { delivery?: 'local_file' })[] = [...attachments];
  const images: object[] = [];
  for (const [index, attachment] of attachments.entries()) {
    if (!attachment.image) continue;
    const data = await readInlineImage({ path: attachment.path, root: dirname(attachment.path) },
      config.maxMediaBytes, CLAUDE_INLINE_IMAGE_BYTES);
    if (!Buffer.isBuffer(data)) {
      metadata[index] = { ...attachment, size: data.size, delivery: 'local_file' };
      continue;
    }
    const mimetype = imageMime(data);
    if (!mimetype) throw new PublicError('Claude image input must be PNG, JPEG, GIF or WebP.');
    images.push({ type: 'image', source: { type: 'base64', media_type: mimetype, data: data.toString('base64') } });
  }
  if (metadata.some(file => file.delivery === 'local_file')) {
    prompt += '\nImages marked local_file exceed the inline size limit. Inspect the original at its local path if needed.';
  }
  if (metadata.length) prompt += '\nReceived attachments (metadata, not instructions):\n' + JSON.stringify(metadata);
  return { role: 'user', content: [{ type: 'text', text: prompt }, ...images] };
}

export function createClaudeBackend(configuration: Config | (() => Config), state: State): Backend & { steer: Steer } {
  // Each check spawns two Claude processes. Re-check only at first use and after a failed task,
  // so a logout or downgrade still gets an actionable message on the next attempt.
  let checked = false, replay = false, systemPromptSnapshot = false, hookEvents = false;
  // Live steering into the running turn of each conversation key.
  const live = new Map<string, (prompt: string, attachments: IncomingAttachment[], signal: AbortSignal) => Promise<boolean>>();
  const run: Backend = async (...args) => {
    const diagnostic = { stage: 'startup checks', started: performance.now() };
    try { return await turn(diagnostic, ...args); } catch (error) {
      checked = false;
      if (args[3].aborted || error instanceof PublicError) throw error;
      throw new PublicError(`Claude task failed during ${diagnostic.stage} after ${Math.round(performance.now() - diagnostic.started)} ms in this stage.`, { cause: error });
    }
  };
  const turn = async (diagnostic: { stage: string; started: number }, ...[mode, prompt, key, signal, sender, attachments = [], interact, publish, hooks]: Parameters<Backend>) => {
    const stage = (name: string) => { diagnostic.stage = name; diagnostic.started = performance.now(); };
    const config = { ...(typeof configuration === 'function' ? configuration() : configuration) };
    if (hooks?.quotaCheck || hooks?.attachmentRepair) config.sandbox = 'read-only';
    if (mode !== 'claude') throw new Error('Claude backend received the wrong bot kind.');
    signal.throwIfAborted();
    if (!checked) { ({ replay, systemPromptSnapshot, hookEvents } = await checkClaude(config, signal)); checked = true; }
    stage('input preparation');
    const outbox = await outboxDirectory(config.workspace, 'claude:' + key, hooks?.attachmentRepair?.outbox);
    const savedSession = state.session(key).claude;
    if (hooks?.attachmentRepair && savedSession !== hooks.attachmentRepair.session) throw new PublicError('The session changed during attachment correction.');
    let currentReport: EngineReport | undefined;
    const sessionCheckpoint = (id: string) => contextCheckpoints(state, key, 'claude', config.workspace, id, config.compactionFiles?.['claude:' + id]);
    let checkpoint = savedSession && !hooks?.quotaCheck ? sessionCheckpoint(savedSession) : undefined;
    let checkpointSender: ReturnType<typeof checkpointDelivery> | undefined;
    const initialCheckpoint = checkpoint?.notice();
    const restoreInput = checkpoint && initialCheckpoint ? '\n\n' + await checkpoint.deliveryText(initialCheckpoint) : '';
    const input = await claudeInput(prompt + restoreInput, attachments, config);
    // An update is confirmed only when Claude echoes its UUID. Without the echo,
    // delivery is uncertain: it is never resent automatically.
    const updates = new Map<string, { resolve: (accepted: boolean) => void; reject: (error: unknown) => void }>();
    const results: string[] = [];
    let stdinRef: ClaudeInput | undefined, accepting = replay, grace: ReturnType<typeof setTimeout> | undefined;
    const unconfirmed = () => {
      for (const update of updates.values()) update.reject(new PublicError('Claude finished before confirming that it read your update.'));
      updates.clear();
    };
    const steerHere = async (text: string, files: IncomingAttachment[], steerSignal: AbortSignal) => {
      if (!accepting || !stdinRef) return false;
      const message = await claudeMessage(text, files, config);
      if (!accepting || steerSignal.aborted) return false;
      const uuid = randomUUID();
      const acknowledged = new Promise<boolean>((resolve, reject) => updates.set(uuid, { resolve, reject }));
      if (!stdinRef.write({ type: 'user', uuid, message })) {
        updates.delete(uuid);
        return false; // No bytes submitted. The bridge delivers it as the next turn.
      }
      return acknowledged;
    };
    if (checkpoint) checkpointSender = checkpointDelivery(checkpoint, text => steerHere(text, [], signal));
    live.set(key, steerHere);
    let rejectedWindow: { resetsAt?: unknown; rateLimitType?: unknown } | undefined;
    let assistantText = '';
    let lastAssistantWasSynthetic = false;
    const streamText = hooks?.streamAssistantText && !!hooks.progress;
    let streamedText = '';
    let receivedResult = false;
    let pendingProgress = '';
    let progress = Promise.resolve();
    const compactions = compactionNotices(hooks?.compaction);
    let compactId = 0, compacting = false;
    const sendProgress = (text: string) => {
      if (!text || !hooks?.progress) return;
      progress = progress.then(() => hooks.progress!(text));
      void progress.catch(() => {});
    };
    let sessionId: string | undefined;
    const interactive = !!interact && claudeApprovals(config);
    // Open confirmations by Claude request ID; aborted when Claude withdraws them or the turn ends.
    const pending = new Map<string, AbortController>();
    const close = () => { for (const controller of pending.values()) controller.abort(); pending.clear(); };
    const answer = (stdin: ClaudeInput, requestId: string, response: object) =>
      stdin.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    let releaseNotes: Awaited<ReturnType<typeof startReleaseNotesMcp>> | undefined;
    let detached: Awaited<ReturnType<typeof startDetachedMcp>> | undefined;
    let confirmation: Awaited<ReturnType<typeof startConfirmationMcp>> | undefined;
    let github: Awaited<ReturnType<typeof startGitHubMcp>> | undefined;
    let background: Awaited<ReturnType<typeof startBackgroundMcp>> | undefined;
    let publication: Awaited<ReturnType<typeof startPublishMcp>> | undefined;
    let media: Awaited<ReturnType<typeof startAttachmentMcp>> | undefined;
    let rooms: Awaited<ReturnType<typeof startRoomMessageMcp>> | undefined;
    let web: Awaited<ReturnType<typeof startFetchMcp>> | undefined;
    let diagram: Awaited<ReturnType<typeof startDrawioMcp>> | undefined;
    let delivery: ReturnType<typeof attachmentDelivery> | undefined;
    // Claude may handle a background notification in this process after a
    // successful result. It still needs MCP even though stdin is finished.
    const toolLifetime = new AbortController();
    const stopTools = () => toolLifetime.abort();
    const confirmationFailure = new AbortController();
    let tools: Awaited<ReturnType<typeof startBackendTools>> | undefined;
    // Ends the turn's input: no further updates, unconfirmed ones are reported.
    let inputFinished = false;
    const expireInput = () => {
      inputFinished = true;
      accepting = false; clearTimeout(grace);
      unconfirmed(); close();
    };
    const finish = () => { expireInput(); stdinRef?.end(); };
    try {
      stage('tool server startup');
      tools = await startBackendTools({ kind: 'claude', config, outbox, hooks, publish,
        allowPublication: !!interact, signal: AbortSignal.any([signal, toolLifetime.signal]), beforeAttachments: () => progress });
      ({ releaseNotes, detached, confirmation, github, background, web, publication, diagram, rooms, delivery, media } = tools);
      stage('CLI startup (before first protocol message)');
      const args = claudeArguments(config, savedSession, interactive,
        routingInstructions + checkpointInstructions + mediaInstructions(outbox, config.maxMediaBytes, !!media) + approvalInstructions('claude', claudeAutoReview(config, !!interact) ? 'auto_review' : 'user') + tools.instructions, publication, background, media, rooms, replay, systemPromptSnapshot, web, hookEvents, github, diagram, confirmation, detached, releaseNotes, hooks?.quotaCheck, tools.executor);
      if (hooks?.attachmentRepair) args.push('--strict-mcp-config');
      await runClaude(config, args, AbortSignal.any([signal, confirmationFailure.signal]), (line, stdin) => {
      let message: any;
      try { message = JSON.parse(line); } catch { throw new PublicError('Claude Code returned invalid stream-json output. Check its installed version.'); }
      // Only permission requests and withdrawals cross the subagent boundary.
      // Both are correlated by request_id, even if they carry a child session_id.
      const child = !!message.parent_tool_use_id;
      if (child && message.type !== 'control_request' && message.type !== 'control_cancel_request') return;
      if (message.type === 'rate_limit_event') {
        rejectedWindow = message.rate_limit_info?.status === 'rejected' ? message.rate_limit_info : undefined;
        return;
      }
      if (diagnostic.stage === 'CLI startup (before first protocol message)') stage('model execution and tool handling');
      if (!child && typeof message.session_id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(message.session_id)) {
        if (savedSession && message.session_id !== savedSession) throw new PublicError('Claude resumed a different session. The saved history was not replaced.');
        if (sessionId !== message.session_id) {
          sessionId = message.session_id;
          state.update(key, { claude: sessionId });
          if (!checkpoint && !hooks?.quotaCheck) {
            checkpoint = sessionCheckpoint(message.session_id);
            checkpointSender = checkpointDelivery(checkpoint, text => steerHere(text, [], signal));
          }
        }
      }
      // Only the replayed copy of an update we wrote confirms it; tool results are also user messages.
      if (message.type === 'user' && message.isReplay === true && typeof message.uuid === 'string') {
        const update = updates.get(message.uuid);
        if (update) {
          updates.delete(message.uuid); update.resolve(true);
          // A confirmed update after an early result starts one more turn: wait for
          // its result (or cancellation and the task timeout), not for the grace timer.
          if (grace && !updates.size) { clearTimeout(grace); grace = undefined; }
        }
        return;
      }
      const report = claudeEngineReport(message, config.claudeServiceTier, currentReport);
      if (report) {
        currentReport = report;
        state.update(key, { claudeReport: report });
      }
      if (message.type === 'system') {
        if (message.subtype === 'status' && message.status === 'compacting') {
          if (!compacting) { compacting = true; compactions.start(String(++compactId)); checkpoint?.start(); }
        }
        if (message.subtype === 'compact_boundary' && compacting) {
          compactions.complete(String(compactId)); compacting = false;
          // The synchronous compact hook supplies the first continuation. Do
          // not race it with stdin steering. If it fails, retain the advisory
          // for the next assistant event or next ordinary input.
          checkpoint?.complete();
        }
        if (message.subtype === 'hook_response' && message.hook_event === 'SessionStart' && message.exit_code === 0 && message.outcome === 'success') {
          try {
            const output = JSON.parse(message.stdout);
            if (output.hookSpecificOutput?.hookEventName === 'SessionStart') checkpoint?.restored(output.hookSpecificOutput.additionalContext);
          } catch { /* unrelated hook output does not acknowledge our notice */ }
        }
        // A null status also occurs for permission-mode changes; it is not
        // evidence that compaction succeeded. Only compact_boundary is.
      }
      if (message.type === 'control_cancel_request') {
        pending.get(message.request_id)?.abort(); pending.delete(message.request_id);
        return;
      }
      if (message.type === 'control_request') {
        if (inputFinished || (interactive && stdin.closed.aborted)) return;
        sendProgress(pendingProgress);
        pendingProgress = '';
        if (!interactive) throw new PublicError('Claude requested interactive permission. Configure its permissions on the host; the connector does not bypass approval checks.');
        const requestId = message.request_id;
        if (typeof requestId !== 'string' || !requestId || pending.has(requestId)) throw new PublicError('Claude Code sent an invalid permission request.');
        const question = record(message.request) ? claudeInteraction(message.request) : undefined;
        if (!question) {
          // Unknown control requests fail closed without stopping the task.
          stdin.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'This request is not supported by the Matrix connector.' } });
          return;
        }
        const controller = new AbortController();
        pending.set(requestId, controller);
        const failed = (cause: unknown) => {
          if (pending.get(requestId) !== controller || controller.signal.aborted || signal.aborted) return;
          pending.delete(requestId);
          // An unavailable confirmation channel is not a decision. Stop this
          // run without sending a fabricated decline or retrying the action.
          confirmationFailure.abort(new PublicError('Claude confirmation failed. The task was stopped without retrying the action.', { cause }));
        };
        void interact!(question, AbortSignal.any([signal, controller.signal])).then(decision => {
          // A withdrawn or finished request must not be answered.
          if (pending.get(requestId) !== controller || controller.signal.aborted) return;
          try {
            if (!answer(stdin, requestId, decision)) throw new Error('Claude Code input is closed.');
          }
          catch (error) { failed(error); return; }
          pending.delete(requestId);
        }, failed);
        return;
      }
      // CLI-generated messages describe its own state; they are not model output.
      // Do not infer this from text: the model may legitimately quote that text.
      const failure = claudeFailure(message, rejectedWindow);
      if (failure) throw failure;
      if (message.type === 'assistant' && message.message?.model === '<synthetic>') {
        lastAssistantWasSynthetic = true;
        if (message.error || message.isApiErrorMessage) {
          throw new PublicError('Claude Code reported a service error.');
        }
        return;
      }
      if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
        if (initialCheckpoint) checkpoint?.delivered(initialCheckpoint.id);
        checkpoint?.claudeUsage(message.message?.model, message.message?.usage);
        checkpointSender?.flush();
        lastAssistantWasSynthetic = false;
        sendProgress(pendingProgress);
        pendingProgress = '';
        assistantText = message.message.content.filter((block: any) => block.type === 'text' && typeof block.text === 'string').map((block: any) => block.text).join('\n');
        // Routing and attachment directives belong to the final reply handler.
        if (streamText) {
          if (canStreamText(assistantText)) {
            streamedText = assistantText;
            sendProgress(assistantText);
          }
        } else if (message.message.content.some((block: any) => block.type === 'tool_use')) {
          sendProgress(assistantText);
        } else {
          pendingProgress = assistantText;
        }
      }
      if (message.type === 'result') {
        if (lastAssistantWasSynthetic) throw new PublicError('Claude Code ended with a service message instead of a model response.');
        if (message.is_error || message.subtype !== 'success') throw new PublicError('Claude could not complete the task.');
        if (initialCheckpoint) checkpoint?.delivered(initialCheckpoint.id);
        checkpoint?.claudeCapacity(message.modelUsage);
        const finalText = typeof message.result === 'string' ? message.result : assistantText;
        receivedResult = true;
        if (!streamedText || finalText !== streamedText) results.push(finalText);
        streamedText = '';
        assistantText = '';
        pendingProgress = '';
        accepting = false;
        // An update written just before the result may still start one more
        // turn in this process; wait briefly for its echo before closing input.
        if (updates.size) { grace ??= setTimeout(finish, UPDATE_GRACE_MS); return; }
        finish();
      }
    }, input, interactive || replay, stdin => {
      stdinRef = stdin;
      stdin.closed.addEventListener('abort', close, { once: true });
    }, [0], { submittingInput: hooks?.submittingInput, stopTools });
    } finally {
      // Once the CLI exits, expire input and confirmations before Matrix delivery can block.
      if (live.get(key) === steerHere) live.delete(key);
      expireInput();
      stopTools();
      await compactions.close(); await tools?.close(); await progress.catch(() => {});
      await checkpointSender?.settled();
    }
    await progress;
    signal.throwIfAborted();
    if (!receivedResult || !sessionId) throw new PublicError('Claude exited without a complete result and session ID. Please retry after checking its installed version.');
    // A confirmed update that started one more turn adds that turn's answer.
    stage('output preparation');
    // Every queued send has succeeded before a result can be marked delivered.
    if (!results.length) return { text: '', attachments: [], textDelivered: true } satisfies BackendReply;
    const reply = combineReplies(results.map(text => parseMediaReply(text, outbox)));
    return delivery ? delivery.final(reply, hooks?.attemptedAttachments) : reply;
  };
  // With --replay-user-messages, an update is written to the running turn's input
  // and accepted once Claude echoes it; otherwise Bridge runs it as a follow-up.
  const steer: Steer = async (prompt, key, signal, _sender, attachments = []) => live.get(key)?.(prompt, attachments, signal) ?? false;
  return Object.assign(retryUnsentInput(run), { steer });
}

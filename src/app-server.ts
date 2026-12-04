import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Config } from './config.js';
import { deniedRequest } from './codex-interactions.js';
import { PublicError, PublicTimeoutError, OwnerDiagnosticError, errorMessage } from './errors.js';
import { codexAccountFailure } from './auth-diagnostics.js';
import { codexNetworkArgs, verifyCodexNetwork } from './codex-network.js';

export type AgentMessage = { type: string; id: string; text?: string; phase?: string | null };
export type Turn = { id: string; status: string; items?: AgentMessage[]; error?: { codexErrorInfo?: unknown; message?: unknown; additionalDetails?: unknown } | null };
export type Notification = { method: string; params: { threadId?: string; turnId?: string; turn?: Turn; item?: AgentMessage; requestId?: string | number; tokenUsage?: { last?: { totalTokens?: number }; modelContextWindow?: number | null } } };
export type ServerRequest = { id: string | number; method: string; params: Record<string, any> };
export type RequestHandler = (request: ServerRequest, signal: AbortSignal) => Promise<object | undefined>;
export type CodexInput = { type: 'text'; text: string; text_elements: [] } | { type: 'localImage'; path: string };

// Only connector-owned operation names may appear in diagnostics, never RPC parameters.
const operations = new Set(['initialize', 'account/read', 'account/rateLimits/read', 'model/list', 'thread/start',
  'thread/resume', 'thread/inject_items', 'turn/start', 'turn/steer', 'turn/interrupt', 'plugin/read', 'plugin/install']);
const operationName = (method: string) => operations.has(method) ? method : 'request';

export class RpcError extends OwnerDiagnosticError {
  constructor(readonly code: number, message?: unknown, method = 'request') {
    // Public replies classify known errors; the owner-only route retains the original text.
    const busy = code === -32600 && typeof message === 'string' &&
      /^thread [a-zA-Z0-9_-]+ already has an active writer$/.test(message);
    const detail = code === -32603 && method === 'account/read'
      ? ` Diagnostic: ${codexAccountFailure(message)}.` : '';
    super(busy
      ? 'This conversation is already open in another Codex process. Close it in the Codex app or finish the other active session, then retry in Matrix. No conversation reset is needed.'
      : `Codex App Server rejected ${operationName(method)}${Number.isSafeInteger(code) ? ` (RPC ${code})` : ''}.${detail}`,
      typeof message === 'string' ? message : '');
  }
}

// JSONL over private stdio pipes; no HTTP listener and no connector credentials in the child.
export class AppServer {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<number, { method: string; resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private failure?: Error;
  private closing = false;
  private closed: Promise<void>;
  private incoming = new Map<string | number, { request: ServerRequest; controller: AbortController }>();

  constructor(private config: Config, onNotification: (message: Notification) => void, onFailure: (error: Error) => void, onRequest?: RequestHandler) {
    const env: Record<string, string> = {};
    for (const name of ['PATH', 'HOME', 'CODEX_HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'SYSTEMROOT']) {
      if (process.env[name]) env[name] = process.env[name]!;
    }
    const args = ['app-server', '--listen', 'stdio://',
      '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
      '-c', `approval_policy="${onRequest ? config.codexApprovalPolicy : 'never'}"`, '-c', `sandbox_mode="${config.sandbox}"`,
      '-c', `approvals_reviewer="${onRequest ? config.codexApprovalsReviewer : 'user'}"`,
      ...codexNetworkArgs(config.codexNetworkAllow), '-c', 'web_search="disabled"'];
    this.child = spawn(config.codexPath, args, { cwd: config.workspace, env, stdio: 'pipe' });
    const fail = (error: Error) => {
      if (this.failure) return;
      this.failure = error;
      this.cancelIncoming();
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
      this.pending.clear();
      onFailure(error);
    };
    this.closed = new Promise(resolve => this.child.once('close', (code, signal) => {
      fail(new PublicError(`Codex App Server exited${signal ? ` (${signal})` : code !== null ? ` (code ${code})` : ''}.`)); resolve();
    }));
    this.child.once('error', cause => fail(new PublicError('Could not start Codex CLI. Install it on the host and set CODEX_PATH to its executable if it is not on PATH.', { cause })));
    this.child.stdin.on('error', cause => fail(new PublicError('Codex App Server input pipe failed.', { cause })));
    // Diagnostics from Codex may contain sensitive data. Do not forward them verbatim.
    this.child.stderr.resume();
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.method && message.id !== undefined) {
          if ((typeof message.id !== 'string' && typeof message.id !== 'number') || !message.params || typeof message.params !== 'object' || this.incoming.has(message.id)) throw new Error('Invalid server request.');
          const entry = { request: message as ServerRequest, controller: new AbortController() };
          this.incoming.set(message.id, entry);
          // Do not block the JSONL reader: answers, cancellation and other requests keep flowing.
          void (async () => {
            let result: object | undefined;
            let failure: PublicError | undefined;
            try {
              if (this.incoming.size > 10) throw new PublicError('Too many pending confirmation requests.');
              result = await onRequest?.(entry.request, entry.controller.signal);
              if (result === undefined && deniedRequest(message.method) !== undefined) {
                throw new PublicError('The confirmation request could not be handled in the active conversation or approval policy.');
              }
            } catch (error) {
              failure = new PublicError('Codex confirmation failed before a decision could be delivered. '
                + 'No user decline was received. ' + errorMessage(error, 'Confirmation handling failed'), { cause: error });
            }
            if (entry.controller.signal.aborted || this.closing || this.failure) return;
            this.incoming.delete(message.id);
            if (failure) {
              // A transport/handler failure is not a human decision. Report it
              // over RPC and end the turn with the sanitized diagnostic, rather
              // than letting the model infer a human decision from a failed RPC.
              this.write({ id: message.id, error: { code: -32603, message: failure.message } });
              fail(failure);
              return;
            }
            this.write(result !== undefined ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: 'This interactive request is not supported by this connector.' } });
          })().catch(cause => fail(new PublicError('Could not answer Codex App Server request.', { cause })));
        } else if (message.method) {
          if (message.method === 'serverRequest/resolved') {
            const entry = this.incoming.get(message.params?.requestId);
            if (entry?.request.params.threadId === message.params.threadId) {
              this.incoming.delete(message.params.requestId); entry?.controller.abort();
            }
          }
          if (message.method === 'turn/completed') this.cancelIncoming(message.params?.threadId, message.params?.turn?.id);
          onNotification(message);
        } else {
          const request = this.pending.get(message.id);
          if (!request) return;
          this.pending.delete(message.id); clearTimeout(request.timer);
          if (message.error) request.reject(new RpcError(message.error.code, message.error.message, request.method));
          else request.resolve(message.result);
        }
      } catch (cause) { fail(new PublicError('Could not process a Codex App Server response. Check the installed Codex version.', { cause })); }
    });
  }

  private write(value: object): void { this.child.stdin.write(JSON.stringify(value) + '\n'); }

  private cancelIncoming(threadId?: string, turnId?: string): void {
    for (const [id, entry] of this.incoming) {
      if (!threadId || (entry.request.params.threadId === threadId && (!entry.request.params.turnId || entry.request.params.turnId === turnId))) {
        this.incoming.delete(id); entry.controller.abort();
      }
    }
  }

  request<T>(method: string, params: object, timeoutMs = 30_000): Promise<T> {
    if (this.failure || this.closing) return Promise.reject(this.failure || new PublicError('Codex App Server is closing.'));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PublicTimeoutError(`Codex App Server timed out waiting for ${operationName(method)} after ${Math.ceil(timeoutMs / 1000)} seconds. Check the task state before retrying an uncertain operation.`));
      }, timeoutMs);
      this.pending.set(id, { method: operationName(method), resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'matrix_connector', title: 'Matrix Connector', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.write({ method: 'initialized', params: {} });
    if (this.config.codexNetworkAllow.length) {
      const result = await this.request<{ config: unknown }>('config/read', { cwd: this.config.workspace, includeLayers: false });
      verifyCodexNetwork(result.config, this.config.codexNetworkAllow);
    }
  }

  async close(): Promise<void> {
    if (this.closing) return this.closed;
    this.closing = true;
    this.cancelIncoming();
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 250);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 2000);
    try { await this.closed; } finally { clearTimeout(terminate); clearTimeout(kill); }
  }
}

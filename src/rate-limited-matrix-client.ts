import { MatrixClient, MatrixError } from '@vector-im/matrix-bot-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { diagnosticOperation, matrixEndpoint, type reportDiagnostic } from './diagnostics.js';
import { PublicError } from './errors.js';

export type SendGuard = { authorize: () => Promise<void | boolean>; stillPending: () => boolean };
const skippedSend = Symbol('skipped Matrix send');

const disconnectCodes = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE']);

type RequestFailure = { code?: string; cause?: unknown };
function hasCause(error: unknown, matches: (failure: RequestFailure) => boolean): error is object {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const failure = error as RequestFailure;
    if (matches(failure)) return true;
    error = failure.cause;
  }
  return false;
}

export function matrixDisconnected(error: unknown): error is object {
  return hasCause(error, failure => disconnectCodes.has(failure.code ?? ''));
}

// Retry at the HTTP boundary: retrying sendMessage/sendRawEvent would allocate
// a new transaction ID (and may encrypt again). Never retry ambiguous failures.
export class RateLimitedMatrixClient extends MatrixClient {
  diagnosticBot?: string;
  syncSucceeded?: () => void;
  diagnosticReport?: typeof reportDiagnostic;
  private readonly retryController = new AbortController();
  private readonly sendGuards = new WeakMap<object, SendGuard>();
  private readonly retryableReads = new WeakMap<object, number>();

  private sends: Promise<unknown> = Promise.resolve();

  protected get syncStopped() { return this.retryController.signal.aborted; }

  protected retryableReadDelay(error: unknown) {
    // Admission may wrap the SDK error. Storage can return ETIMEDOUT too,
    // so only failures observed by this client's request layer are recoverable.
    let delay: number | undefined;
    hasCause(error, cause => {
      delay = this.retryableReads.get(cause);
      return delay !== undefined;
    });
    return delay;
  }

  async sendGuardedEncryptedMessage(room: string, content: object, guard: SendGuard): Promise<boolean> {
    if (!guard.stillPending()) return false;
    if (await guard.authorize() === false || !guard.stillPending()) return false;
    if (!this.crypto) throw new PublicError('Protected message requires Matrix encryption.');
    const encrypted = await this.crypto.encryptRoomEvent(room, 'm.room.message', content);
    // Encryption may make its own requests. Only the final event uses this guard.
    const sent = await this.withSendGuard(encrypted, guard, () => this.sendRawEvent(room, 'm.room.encrypted', encrypted));
    return sent !== false;
  }

  sendEncryptedTransaction(room: string, txn: string, ciphertext: unknown, guard: SendGuard): Promise<string | false> {
    if (!ciphertext || typeof ciphertext !== 'object') throw new Error('Invalid saved Matrix ciphertext.');
    const endpoint = '/_matrix/client/v3/rooms/' + encodeURIComponent(room) + '/send/m.room.encrypted/' + encodeURIComponent(txn);
    return this.withSendGuard(ciphertext, guard, async () => (await this.doRequest('PUT', endpoint, null, ciphertext)).event_id);
  }

  private async withSendGuard<T>(encrypted: object, guard: SendGuard, send: () => Promise<T>): Promise<T | false> {
    this.sendGuards.set(encrypted, guard);
    try {
      return await send();
    } catch (error) {
      if (error === skippedSend) return false;
      throw error;
    } finally {
      this.sendGuards.delete(encrypted);
    }
  }

  override doRequest(...args: Parameters<MatrixClient['doRequest']>): ReturnType<MatrixClient['doRequest']> {
    const [method, endpoint] = args;
    const sync = method === 'GET' && endpoint === '/_matrix/client/v3/sync';
    if (sync) {
      // The homeserver may legitimately wait for the entire requested long poll.
      const pollTimeout = Math.max(0, Number(args[2]?.timeout ?? this.syncingTimeout) || 0);
      // Keep the SDK's longer allowance for the initial full sync.
      args[4] = Math.max(args[4] ?? 0, pollTimeout + 15_000);
    } else {
      args[4] ??= 15_000;
    }
    if (/\/typing\/[^/]+$/.test(endpoint)) return this.requestAttempt(args, 1);
    if (method === 'PUT' && /\/rooms\/[^/]+\/(send|redact)\//.test(endpoint)) {
      const guard = this.sendGuards.get(args[3]);
      // Hold the event lane through a cooldown so later messages/reactions do
      // not consume the same account's quota while the first request retries.
      // Reads stay independent, including authorization of manual approvals.
      const result = this.sends.then(() => this.retryRequest(args, false, guard));
      this.sends = result.catch(() => {});
      return result;
    }
    return this.retryRequest(args, sync);
  }

  protected requestOnce(...args: Parameters<MatrixClient['doRequest']>): ReturnType<MatrixClient['doRequest']> {
    return super.doRequest(...args);
  }

  private async requestAttempt(args: Parameters<MatrixClient['doRequest']>, attempt: number, disconnects = 0) {
    try {
      return await diagnosticOperation({ operation: 'matrix.request', bot: this.diagnosticBot,
        reportsMatrixErrors: !!this.diagnosticReport, freshMatrixConnection: disconnects > 0,
        method: args[0], endpoint: matrixEndpoint(args[1]), destination: 'homeserver', attempt }, () => this.requestOnce(...args));
    } catch (error) {
      // The SDK reads optional m.direct data at startup and handles its absence
      // as an empty DM map. Let that caller handle the original rejection without
      // first reporting a failed task. Other account data and errors stay visible.
      const missingDirect = args[0] === 'GET'
        && /^\/_matrix\/client\/v3\/user\/[^/]+\/account_data\/m\.direct$/.test(args[1])
        && error instanceof MatrixError && error.statusCode === 404 && error.errcode === 'M_NOT_FOUND';
      const quietRetry = args[0] === 'GET' && matrixDisconnected(error) && disconnects < 2;
      if (!missingDirect && !quietRetry) {
        try { this.diagnosticReport?.(error, { operation: 'matrix.request' }); } catch { /* Keep the request failure. */ }
      }
      throw error;
    }
  }

  protected async waitForRetry(ms: number): Promise<void> {
    // Node's timers accept signed 32-bit delays. Preserve longer Retry-After values.
    const options = {signal:this.retryController.signal};
    while (ms > 2_147_483_647) {
      await delay(2_147_483_647, undefined, options);
      ms -= 2_147_483_647;
    }
    await delay(ms, undefined, options);
  }

  private async retryRequest(args: Parameters<MatrixClient['doRequest']>, sync: boolean, guard?: SendGuard): Promise<any> {
    let waited = 0, disconnects = 0;
    for (let attempt = 0; ; attempt++) {
      this.retryController.signal.throwIfAborted();
      if (guard) {
        if (!guard.stillPending()) throw skippedSend;
        if (await guard.authorize() === false) throw skippedSend;
        this.retryController.signal.throwIfAborted();
        if (!guard.stillPending()) throw skippedSend;
      }
      try {
        const result = await this.requestAttempt(args, attempt + 1, disconnects);
        if (sync) {
          try { this.syncSucceeded?.(); } catch { /* Diagnostic observers must not interrupt sync. */ }
        }
        return result;
      }
      catch (error) {
        if (args[0] === 'GET' && matrixDisconnected(error)) {
          if (++disconnects >= 3) {
            this.retryableReads.set(error, 0);
            throw error;
          }
          await this.waitForRetry(1000 * disconnects);
          continue;
        }
        disconnects = 0;
        if (sync) throw error;
        const ms = matrixRetryDelay(error, attempt);
        // A broken server must not retain confirmations indefinitely. Do not
        // shorten a server-requested delay to fit the budget; fail explicitly.
        if (ms === undefined || attempt >= 5 || waited + ms > 60_000) {
          if (args[0] === 'GET' && /\/(?:rooms\/[^/]+\/(?:state|context\/[^/]+)|joined_rooms)$/.test(args[1]) && error && typeof error === 'object') {
            this.retryableReads.set(error, ms ?? 0);
          }
          throw error;
        }
        waited += ms;
        await this.waitForRetry(ms);
      }
    }
  }

  override stop(): void {
    this.retryController.abort();
    super.stop();
  }
}

export function matrixRetryDelay(error: unknown, attempt: number): number | undefined {
  if (!error || typeof error !== 'object') return;
  const e = error as { statusCode?: unknown; status?: unknown; retryAfterMs?: unknown;
    body?: { retry_after_ms?: unknown }; headers?: Record<string, unknown> };
  if (e.statusCode !== 429 && e.status !== 429) return;
  // SDK MatrixError exposes retryAfterMs (Retry-After takes precedence over
  // retry_after_ms). Plain HTTP errors expose headers instead.
  const header = e.headers?.['retry-after'];
  const fromHeader = typeof header === 'string'
    ? (/^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()) : undefined;
  const ms = [e.retryAfterMs, fromHeader, e.body?.retry_after_ms]
    .find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return Math.max(250, typeof ms === 'number' ? ms : 1000 * 2 ** attempt);
}

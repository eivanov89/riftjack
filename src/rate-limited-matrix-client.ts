import { MatrixClient, MatrixError } from '@vector-im/matrix-bot-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { diagnosticOperation, matrixEndpoint, type reportDiagnostic } from './diagnostics.js';
import { PublicError } from './errors.js';

type SendGuard = { authorize: () => Promise<void>; stillPending: () => boolean };
const skippedSend = Symbol('skipped Matrix send');

// Retry at the HTTP boundary: retrying sendMessage/sendRawEvent would allocate
// a new transaction ID (and may encrypt again). Never retry ambiguous failures.
export class RateLimitedMatrixClient extends MatrixClient {
  diagnosticBot?: string;
  diagnosticReport?: typeof reportDiagnostic;
  private readonly retryController = new AbortController();
  private readonly sendGuards = new WeakMap<object, SendGuard>();
  private sends: Promise<unknown> = Promise.resolve();

  async sendGuardedEncryptedMessage(room: string, content: object, guard: SendGuard): Promise<boolean> {
    if (!guard.stillPending()) return false;
    await guard.authorize();
    if (!guard.stillPending()) return false;
    if (!this.crypto) throw new PublicError('Protected message requires Matrix encryption.');
    const encrypted = await this.crypto.encryptRoomEvent(room, 'm.room.message', content);
    // Encryption may make its own requests. Only the final event uses this guard.
    this.sendGuards.set(encrypted, guard);
    try {
      await this.sendRawEvent(room, 'm.room.encrypted', encrypted);
      return true;
    } catch (error) {
      if (error === skippedSend) return false;
      throw error;
    } finally {
      this.sendGuards.delete(encrypted);
    }
  }

  override doRequest(...args: Parameters<MatrixClient['doRequest']>): ReturnType<MatrixClient['doRequest']> {
    const [method, endpoint] = args;
    // /sync already has SDK backoff. Typing is ephemeral: a delayed update can
    // resurrect the indicator after a turn ends; its owner handles renewal.
    if (/\/(sync|typing\/[^/]+)$/.test(endpoint)) return this.requestAttempt(args, 1);
    if (method === 'PUT' && /\/rooms\/[^/]+\/(send|redact)\//.test(endpoint)) {
      const guard = this.sendGuards.get(args[3]);
      // Hold the event lane through a cooldown so later messages/reactions do
      // not consume the same account's quota while the first request retries.
      // Reads stay independent, including authorization of manual approvals.
      const result = this.sends.then(() => this.retryRequest(args, guard));
      this.sends = result.catch(() => {});
      return result;
    }
    return this.retryRequest(args);
  }

  protected requestOnce(...args: Parameters<MatrixClient['doRequest']>): ReturnType<MatrixClient['doRequest']> {
    return super.doRequest(...args);
  }

  private async requestAttempt(args: Parameters<MatrixClient['doRequest']>, attempt: number) {
    try {
      return await diagnosticOperation({ operation: 'matrix.request', bot: this.diagnosticBot,
        reportsMatrixErrors: !!this.diagnosticReport,
        method: args[0], endpoint: matrixEndpoint(args[1]), destination: 'homeserver', attempt }, () => this.requestOnce(...args));
    } catch (error) {
      // The SDK reads optional m.direct data at startup and handles its absence
      // as an empty DM map. Let that caller handle the original rejection without
      // first reporting a failed task. Other account data and errors stay visible.
      const missingDirect = args[0] === 'GET'
        && /^\/_matrix\/client\/v3\/user\/[^/]+\/account_data\/m\.direct$/.test(args[1])
        && error instanceof MatrixError && error.statusCode === 404 && error.errcode === 'M_NOT_FOUND';
      if (!missingDirect) {
        try { this.diagnosticReport?.(error, { operation: 'matrix.request' }); } catch { /* Keep the request failure. */ }
      }
      throw error;
    }
  }

  protected waitForRetry(ms: number): Promise<void> {
    return delay(ms, undefined, { signal: this.retryController.signal });
  }

  private async retryRequest(args: Parameters<MatrixClient['doRequest']>, guard?: SendGuard): Promise<any> {
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      this.retryController.signal.throwIfAborted();
      if (guard) {
        if (!guard.stillPending()) throw skippedSend;
        await guard.authorize();
        this.retryController.signal.throwIfAborted();
        if (!guard.stillPending()) throw skippedSend;
      }
      try { return await this.requestAttempt(args, attempt + 1); }
      catch (error) {
        const ms = matrixRetryDelay(error, attempt);
        // A broken server must not retain confirmations indefinitely. Do not
        // shorten a server-requested delay to fit the budget; fail explicitly.
        if (ms === undefined || attempt >= 5 || waited + ms > 60_000) throw error;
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

import { MatrixClient, MatrixError, MembershipEvent, type Membership } from '@vector-im/matrix-bot-sdk';
import { SyncedRoomAccess, type AccessSync } from './synced-room-access.js';
import { setTimeout as delay } from 'node:timers/promises';
import { diagnosticOperation, matrixEndpoint, type reportDiagnostic } from './diagnostics.js';
import { PublicError } from './errors.js';

type SendGuard = { authorize: () => Promise<void>; stillPending: () => boolean };
type RequestGuard = SendGuard & { checkBeforeAuthorization?: boolean };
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
  private accessSnapshot = new SyncedRoomAccess();
  useSyncedRoomAccess = true;

  async getRoomAccessState(room: string): ReturnType<MatrixClient['getRoomState']> {
    if (!this.useSyncedRoomAccess) return super.getRoomState(room);
    const view = this.accessSnapshot;
    const cached = view.read(room);
    if (cached) return cached;
    const fresh = await super.getRoomState(room);
    this.retryController.signal.throwIfAborted();
    if (view !== this.accessSnapshot) return this.getRoomAccessState(room);
    return view.read(room) ?? fresh;
  }

  // The encryption SDK asks for current recipients before every send. Keep
  // historical membership lookups on their original token-specific endpoint.
  override async getRoomMembersByMembership(room: string, membership: Membership, atToken?: string): Promise<MembershipEvent[]> {
    if (!this.useSyncedRoomAccess || atToken) return super.getRoomMembersByMembership(room, membership, atToken);
    const view = this.accessSnapshot;
    let state = view.read(room);
    if (!state) {
      const fresh = await super.getRoomMembersByMembership(room, membership);
      this.retryController.signal.throwIfAborted();
      if (view !== this.accessSnapshot) return this.getRoomMembersByMembership(room, membership);
      state = view.read(room);
      if (!state) return fresh;
    }
    return state.filter(e => e.type === 'm.room.member' && e.content.membership === membership)
      .map(e => new MembershipEvent(e));
  }

  // A completed local membership write can overtake an already outstanding sync.
  // Detach that sync's view and request a fresh snapshot on the next poll.
  override async inviteUser(user: string, room: string) {
    try { return await super.inviteUser(user, room); }
    finally { this.accessSnapshot = new SyncedRoomAccess(); }
  }

  override async joinRoom(roomOrAlias: string, via?: string[]) {
    try { return await super.joinRoom(roomOrAlias, via); }
    finally { this.accessSnapshot = new SyncedRoomAccess(); }
  }

  private async syncRoomAccess(args: Parameters<MatrixClient['doRequest']>, attempt: number, disconnects: number) {
    const view = this.accessSnapshot;
    const query = args[2];
    if (!this.useSyncedRoomAccess || query?.filter != null) {
      view.reset();
      return this.requestAttempt(args, attempt, disconnects);
    }
    const full = query?.full_state === true || view.fullSyncNeeded(query?.since);
    if (full) view.reset();
    args[2] = { ...query, use_state_after: true, ...(full && { full_state: true, timeout: 0 }) };
    try {
      const result = await this.requestAttempt(args, attempt, disconnects);
      if (!this.retryController.signal.aborted) {
        view.apply(result as AccessSync, full, this.syncingTimeout + 10_000);
      }
      return result;
    } catch (error) {
      view.reset();
      throw error;
    }
  }

  private readonly sendGuards = new WeakMap<object, RequestGuard>();
  private readonly disconnectedReads = new WeakSet<object>();

  private sends: Promise<unknown> = Promise.resolve();

  protected get syncStopped() { return this.retryController.signal.aborted; }

  protected isDisconnectedRead(error: unknown) {
    // Admission may wrap the SDK error. Storage can return ETIMEDOUT too,
    // so only failures observed by this client's request layer are recoverable.
    return hasCause(error, cause => this.disconnectedReads.has(cause));
  }

  async sendHandoffTransaction(room: string, content: object, id: string, authorize: () => Promise<void>,
    stillPending: () => boolean): Promise<string | undefined> {
    await authorize();
    if (!stillPending()) return;
    if (!await this.crypto?.isRoomEncrypted(room)) throw new PublicError('Linked handoffs require encryption.');
    const encrypted = await this.crypto.encryptRoomEvent(room, 'm.room.message', content);
    // Even a recovered handoff receipt requires current access to both rooms.
    this.sendGuards.set(encrypted, { authorize, stillPending, checkBeforeAuthorization: false });
    try {
      const result = await this.doRequest('PUT', '/_matrix/client/v3/rooms/' + encodeURIComponent(room)
        + '/send/m.room.encrypted/' + encodeURIComponent(id), null, encrypted);
      return result.event_id;
    } catch (error) {
      if (error === skippedSend) return;
      throw error;
    } finally { this.sendGuards.delete(encrypted); }
  }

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

  protected waitForRetry(ms: number): Promise<void> {
    return delay(ms, undefined, { signal: this.retryController.signal });
  }

  private async retryRequest(args: Parameters<MatrixClient['doRequest']>, sync: boolean, guard?: RequestGuard): Promise<any> {
    let waited = 0, disconnects = 0;
    for (let attempt = 0; ; attempt++) {
      this.retryController.signal.throwIfAborted();
      if (guard) {
        if (guard.checkBeforeAuthorization !== false && !guard.stillPending()) throw skippedSend;
        await guard.authorize();
        this.retryController.signal.throwIfAborted();
        if (!guard.stillPending()) throw skippedSend;
      }
      try {
        const result = sync
          ? await this.syncRoomAccess([...args], attempt + 1, disconnects)
          : await this.requestAttempt(args, attempt + 1, disconnects);
        if (sync) {
          try { this.syncSucceeded?.(); } catch { /* Diagnostic observers must not interrupt sync. */ }
        }
        return result;
      }
      catch (error) {
        if (args[0] === 'GET' && matrixDisconnected(error)) {
          if (++disconnects >= 3) {
            this.disconnectedReads.add(error);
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
        if (ms === undefined || attempt >= 5 || waited + ms > 60_000) throw error;
        waited += ms;
        await this.waitForRetry(ms);
      }
    }
  }

  override stop(): void {
    this.accessSnapshot.reset();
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

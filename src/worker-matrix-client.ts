import { waitForSpace } from './disk-ballast.js';
import { StaleRoomAccessError } from './errors.js';
import { EncryptedRoomEvent } from '@vector-im/matrix-bot-sdk';
import { RateLimitedMatrixClient } from './rate-limited-matrix-client.js';

export type FailedDecryption = { room: string; event: string };
const FAILED_DECRYPTIONS = 'riftjack.worker.failed_decryptions.v1';
const MAX_FAILED_DECRYPTIONS = 1000;
const RETRY_BATCH_SIZE = 50;
class DecryptionJournalFull extends Error {}

// Unlike model tasks, durable inbox writes must finish before saving /sync's
// next_batch. Failures keep the previous checkpoint on disk for restart replay.
export class WorkerMatrixClient extends RateLimitedMatrixClient {
  inbox?: (room: string, event: any) => Promise<void>;
  protocol?: (room: string, event: any) => Promise<void>;
  // An executor can rule out some events from the envelope alone. This
  // filter must never confer admission or replace verified decryption.
  retryDecryption?: (room: string, event: { event_id: string; sender?: string; origin_server_ts?: number }) => boolean;
  decryptionBacklog?: {
    load(limit: number): unknown;
    has(room: string, event: string): boolean;
    save(entries: FailedDecryption[], processed: FailedDecryption[]): void;
  };
  private retryBacklogNext = true;
  private decrypted = new WeakSet<object>();
  private failures?: FailedDecryption[];

  private async failedDecryptions() {
    if (this.failures) return this.failures;
    const saved = await Promise.resolve(this.storageProvider.readValue(FAILED_DECRYPTIONS));
    return this.failures = this.validateFailures(saved ? JSON.parse(saved) : [], MAX_FAILED_DECRYPTIONS);
  }

  private validateFailures(parsed: unknown, limit: number): FailedDecryption[] {
    if (!Array.isArray(parsed) || parsed.length > limit ||
        parsed.some(item => !item || typeof item !== 'object' ||
          typeof item.room !== 'string' || !item.room.startsWith('!') ||
          typeof item.event !== 'string' || !item.event.startsWith('$'))) {
      throw new Error('Invalid failed-decryption journal; restore Matrix storage instead of discarding it.');
    }
    return parsed;
  }

  private async saveFailedDecryptions(failures: FailedDecryption[]) {
    await Promise.resolve(this.storageProvider.storeValue(FAILED_DECRYPTIONS, JSON.stringify(failures)));
    this.failures = failures;
  }

  private async rememberFailedDecryption(room: string, event: any, retry: () => Promise<void>,
    spill: (room: string, event: string) => boolean) {
    if (!room.startsWith('!') || typeof event?.event_id !== 'string' || !event.event_id.startsWith('$')) return;
    if (this.retryDecryption && !this.retryDecryption(room, event)) return;
    let failures = await this.failedDecryptions();
    if (failures.some(item => item.room === room && item.event === event.event_id)) return;
    if (failures.length === MAX_FAILED_DECRYPTIONS) {
      // The SDK has imported this sync's keys. Give older entries a chance
      // to reach the inbox before a new failure stops the sync at capacity.
      await retry();
      failures = await this.failedDecryptions();
      if (failures.length === MAX_FAILED_DECRYPTIONS) {
        if (spill(room, event.event_id)) return;
        throw new DecryptionJournalFull('Failed-decryption journal is full; restore room keys before resuming sync.');
      }
    }
    await this.saveFailedDecryptions([...failures, { room, event: event.event_id }]);
  }

  private async retryFailedDecryptions(failures: FailedDecryption[], emit: (type: string, ...args: any[]) => Promise<any>) {
    const pending: FailedDecryption[] = [];
    let attempted = 0;
    for (const item of failures.slice(0, RETRY_BATCH_SIZE)) {
      let encrypted: any;
      attempted++;
      if (this.retryDecryption && !this.retryDecryption(item.room, { event_id: item.event })) continue;
      try {
        encrypted = await this.getRawEvent(item.room, item.event);
        if (encrypted?.type !== 'm.room.encrypted' || encrypted.event_id !== item.event) { pending.push(item); continue; }
        if (this.retryDecryption && !this.retryDecryption(item.room, encrypted)) continue;
        if (!this.crypto || !await this.crypto.isRoomEncrypted(item.room)) { pending.push(item); continue; }
      } catch {
        // A transport cooldown applies to the batch, not fifty independent
        // requests. Preserve unattempted entries and retry on a later sync.
        pending.push(item); break;
      }
      let event: any;
      try {
        // Never treat a server-provided plaintext fallback as verified E2EE.
        // The executor relies on decrypted_event as proof of real decryption.
        event = (await this.crypto.decryptRoomEvent(new EncryptedRoomEvent(encrypted), item.room)).raw;
      } catch {
        // Missing keys remain durable for retry after a later key delivery.
        pending.push(item); continue;
      }
      // Use the ordinary admission path, including peer discovery before inbox.
      // Admission failures must escape, retaining the journal and sync token.
      await emit('room.decrypted_event', item.room, event);
      if (event.type === 'm.room.message') await emit('room.message', item.room, event);
      await emit('room.event', item.room, event);
    }
    // Rotate unavailable entries so one missing key cannot starve later events.
    if (pending.length !== attempted || failures.length > attempted) {
      return [...failures.slice(attempted), ...pending];
    }
    return failures;
  }

  protected override async processSync(raw: any, emitFn?: (type: string, ...args: any[]) => Promise<any>) {
    const emit = emitFn ?? (async (type: string, ...args: any[]) => { this.emit(type, ...args); });
    const pendingBefore = (await this.failedDecryptions()).length;
    const store = this.retryDecryption && this.decryptionBacklog;
    const backlog = store ? this.validateFailures(store.load(RETRY_BATCH_SIZE), RETRY_BATCH_SIZE) : [];
    let processed: FailedDecryption[] = [];
    const additions: FailedDecryption[] = [];
    const key = (room: string, event: string) => JSON.stringify([room, event]);
    const known = new Set<string>();
    const spill = (room: string, event: string) => {
      if (!store) return false;
      additions.push({ room, event });
      known.add(key(room, event));
      return true;
    };
    let retried = false;
    const retry = async () => {
      if (retried) return;
      retried = true;
      // Share the existing request budget between both rotating lists.
      if (backlog.length && (this.retryBacklogNext || !pendingBefore)) {
        this.retryBacklogNext = false;
        additions.push(...await this.retryFailedDecryptions(backlog, emit));
        processed = backlog;
      } else {
        this.retryBacklogNext = true;
        const failures = await this.failedDecryptions();
        const next = await this.retryFailedDecryptions(failures, emit);
        if (next !== failures) await this.saveFailedDecryptions(next);
      }
    };
    let overflow: DecryptionJournalFull | undefined;
    await super.processSync(raw, async (type, ...args) => {
      const id = args[1]?.event_id;
      if (type === 'room.failed_decryption' && !overflow && typeof id === 'string' &&
          !known.has(key(args[0], id)) && !store?.has(args[0], id)) {
        try {
          await this.rememberFailedDecryption(args[0], args[1], retry, spill);
        } catch (error) {
          if (!this.retryDecryption || !(error instanceof DecryptionJournalFull)) throw error;
          // Only the executor deduplicates admitted commands by event ID.
          // Finish this timeline so an old missing key cannot block a live
          // command. Keep both the room heads and sync token for replay.
          overflow = error;
        }
      }
      await emit(type, ...args);
    });
    // The SDK processes to-device room keys before room timelines. Also retry
    // on the first sync after restart, when the key may already be stored.
    if (pendingBefore || backlog.length || raw?.to_device?.events?.length) await retry();
    // Persist before MessageMatrixClient advances the room heads or sync token.
    if (store && (processed.length || additions.length)) store.save(additions, processed);
    if (overflow) throw overflow;
  }

  protected override async startSyncInternal() {
    // The SDK advances its in-memory token before processing the timeline. Keep
    // our cursor at the last durable batch until admission and checkpointing finish.
    void this.syncInbox().catch(error => {
      if (this.syncStopped && (error as Error)?.name === 'AbortError') return;
      this.stop();
      this.emit('worker.inbox_failure', error);
    });
  }

  private async syncInbox() {
    let token = await this.storageProvider.getSyncToken();
    while (!this.syncStopped) {
      let batch;
      try {
        batch = await this.doSync(token ?? '');
      } catch {
        // Request diagnostics are emitted at the HTTP boundary. A failed poll
        // supplied no events. Preserve the SDK's backoff for server errors too.
        if (this.syncStopped) return;
        await this.waitForRetry(5000 + Math.random() * 10000);
        continue;
      }
      if (this.syncStopped) return;
      try {
        await this.processSync(batch, (type, ...args) => this.admit(type, ...args));
      } catch (error) {
        if (await waitForSpace(error, () => this.syncStopped, ms => this.waitForRetry(ms))) continue;
        if (this.retryDecryption && error instanceof DecryptionJournalFull) {
          // Keep the sync token. The next pass rotates to another batch of
          // old references, even when the first batch could not free a slot.
          this.diagnosticReport?.(error, { operation: 'executor.decryption_capacity' });
        } else if (!(error instanceof StaleRoomAccessError) && !this.isDisconnectedRead(error)) throw error;
        if (this.syncStopped) return;
        await this.waitForRetry(5000 + Math.random() * 10000);
        continue;
      }
      // Admission already finished. Retry just the checkpoint, never the
      // admitted actions, when space runs out at this boundary.
      for (;;) {
        try { await this.storageProvider.setSyncToken(batch.next_batch); break; }
        catch (error) {
          if (!await waitForSpace(error, () => this.syncStopped, ms => this.waitForRetry(ms))) throw error;
          if (this.syncStopped) return;
        }
      }
      this.syncCommitted();
      token = batch.next_batch;
    }
  }

  protected syncCommitted() {}

  protected awaitingDecryption(room: string, id: string) {
    // A key can arrive before either a journal retry or a second timeline delivery.
    return !!this.failures?.some(item => item.room === room && item.event === id);
  }

  private async admit(type: string, ...args: any[]) {
    if (type === 'room.decrypted_event' && args[1] && typeof args[1] === 'object') this.decrypted.add(args[1]);
    if (type === 'room.message' || (type === 'room.event' && args[1]?.type !== 'm.room.message')) {
      if (this.decrypted.has(args[1])) await this.protocol?.(args[0], args[1]);
      if (type === 'room.message' || args[1]?.type === 'm.reaction') await this.inbox?.(args[0], args[1]);
    }
    this.emit(type, ...args);
  }
}

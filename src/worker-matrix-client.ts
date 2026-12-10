import { EncryptedRoomEvent } from '@vector-im/matrix-bot-sdk';
import { RateLimitedMatrixClient } from './rate-limited-matrix-client.js';

type FailedDecryption = { room: string; event: string };
const FAILED_DECRYPTIONS = 'riftjack.worker.failed_decryptions.v1';
const MAX_FAILED_DECRYPTIONS = 1000;
const RETRY_BATCH_SIZE = 50;

// Unlike model tasks, durable inbox writes must finish before saving /sync's
// next_batch. Failures keep the previous checkpoint on disk for restart replay.
export class WorkerMatrixClient extends RateLimitedMatrixClient {
  inbox?: (room: string, event: any) => Promise<void>;
  protocol?: (room: string, event: any) => Promise<void>;
  evidence?: {
    room: string;
    loadSettled: (limit: number) => Set<string>;
    saveSettled: (events: string[]) => void;
    observe: (event: any, awaiting: (request: string) => boolean) => Promise<boolean>;
  };
  private decrypted = new WeakSet<object>();
  private failures?: FailedDecryption[];
  private settledOriginals?: Set<string>;

  private awaitingEvidence(room: string, id: string) {
    return !this.settledOriginals?.has(id) && !!this.failures?.some(item => item.room === room && item.event === id);
  }

  private async checkpointEvidenceLookup(settled?: string) {
    if (!this.evidence || !this.settledOriginals) return;
    const room = this.evidence.room;
    // Persist only settled IDs the ordinary journal still has to retry. Update
    // in-memory authority after the write so a failed admission can be replayed.
    const events = (await this.failedDecryptions()).filter(item => item.room === room &&
      (item.event === settled || this.settledOriginals!.has(item.event))).map(item => item.event);
    if (events.length === this.settledOriginals.size && events.every(id => this.settledOriginals!.has(id))) return;
    this.evidence.saveSettled(events);
    this.settledOriginals = new Set(events);
  }

  private async failedDecryptions() {
    if (this.failures) return this.failures;
    const saved = await Promise.resolve(this.storageProvider.readValue(FAILED_DECRYPTIONS));
    const parsed: unknown = saved ? JSON.parse(saved) : [];
    if (!Array.isArray(parsed) || parsed.length > MAX_FAILED_DECRYPTIONS ||
        parsed.some(item => !item || typeof item !== 'object' ||
          typeof item.room !== 'string' || !item.room.startsWith('!') ||
          typeof item.event !== 'string' || !item.event.startsWith('$'))) {
      throw new Error('Invalid failed-decryption journal; restore Matrix storage instead of discarding it.');
    }
    return this.failures = parsed as FailedDecryption[];
  }

  private async saveFailedDecryptions(failures: FailedDecryption[]) {
    await Promise.resolve(this.storageProvider.storeValue(FAILED_DECRYPTIONS, JSON.stringify(failures)));
    this.failures = failures;
  }

  private async rememberFailedDecryption(room: string, event: any, retry: () => Promise<void>) {
    if (!room.startsWith('!') || typeof event?.event_id !== 'string' || !event.event_id.startsWith('$')) return;
    let failures = await this.failedDecryptions();
    if (failures.some(item => item.room === room && item.event === event.event_id)) return;
    if (failures.length === MAX_FAILED_DECRYPTIONS) {
      // The SDK has imported this sync's keys. Give older entries a chance
      // to reach the inbox before a new failure stops the sync at capacity.
      await retry();
      failures = await this.failedDecryptions();
      if (failures.length === MAX_FAILED_DECRYPTIONS) {
        throw new Error('Failed-decryption journal is full; restore room keys before resuming sync.');
      }
    }
    await this.saveFailedDecryptions([...failures, { room, event: event.event_id }]);
  }

  private async retryFailedDecryptions(emit: (type: string, ...args: any[]) => Promise<any>) {
    const failures = await this.failedDecryptions();
    const pending: FailedDecryption[] = [];
    let attempted = 0;
    for (const item of failures.slice(0, RETRY_BATCH_SIZE)) {
      let encrypted: any;
      attempted++;
      try {
        encrypted = await this.getRawEvent(item.room, item.event);
        if (!this.crypto || !await this.crypto.isRoomEncrypted(item.room)) { pending.push(item); continue; }
      } catch {
        // A transport cooldown applies to the batch, not fifty independent
        // requests. Preserve unattempted entries and retry on a later sync.
        pending.push(item); break;
      }
      if (encrypted?.type !== 'm.room.encrypted' || encrypted.event_id !== item.event) { pending.push(item); continue; }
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
      await this.saveFailedDecryptions([...failures.slice(attempted), ...pending]);
    }
  }

  protected override async processSync(raw: any, emitFn?: (type: string, ...args: any[]) => Promise<any>) {
    const emit = emitFn ?? (async (type: string, ...args: any[]) => { this.emit(type, ...args); });
    const pendingBefore = (await this.failedDecryptions()).length;
    this.settledOriginals ??= this.evidence?.loadSettled(MAX_FAILED_DECRYPTIONS);
    let retried = false;
    const retry = async () => {
      if (retried) return;
      retried = true;
      await this.retryFailedDecryptions(emit);
    };
    await super.processSync(raw, async (type, ...args) => {
      if (type === 'room.failed_decryption') await this.rememberFailedDecryption(args[0], args[1], retry);
      await emit(type, ...args);
    });
    // The SDK processes to-device room keys before room timelines. Also retry
    // on the first sync after restart, when the key may already be stored.
    if (pendingBefore || raw?.to_device?.events?.length) await retry();
    await this.checkpointEvidenceLookup();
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
        if (!this.isDisconnectedRead(error)) throw error;
        if (this.syncStopped) return;
        await this.waitForRetry(5000 + Math.random() * 10000);
        continue;
      }
      await this.storageProvider.setSyncToken(batch.next_batch);
      token = batch.next_batch;
    }
  }

  private async admit(type: string, ...args: any[]) {
    if (type === 'room.decrypted_event' && args[1] && typeof args[1] === 'object') this.decrypted.add(args[1]);
    if (type === 'room.message' || (type === 'room.event' && args[1]?.type !== 'm.room.message')) {
      if (this.decrypted.has(args[1])) {
        if (this.evidence && args[0] === this.evidence.room) {
          const room = args[0], id = args[1].event_id;
          const settled = await this.evidence.observe(args[1], request => this.awaitingEvidence(room, request));
          if (settled && this.awaitingEvidence(room, id)) await this.checkpointEvidenceLookup(id);
        }
        await this.protocol?.(args[0], args[1]);
      }
      if (type === 'room.message' || args[1]?.type === 'm.reaction') await this.inbox?.(args[0], args[1]);
    }
    this.emit(type, ...args);
  }
}

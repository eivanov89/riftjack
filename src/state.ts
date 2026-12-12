import { botStoreFile, type BotStoreFile } from './bot-store-file.js';
import { syncDirectory } from '../scripts/executor-storage.mjs';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EngineReport } from './bot-status.js';
import type { CheckpointState } from './context-checkpoints.js';
import { AGENT_TRIGGER, NOTICE, type MatrixEvent } from './bridge.js';

export type Session = { codex?: string; codexInstructionsHash?: string; pi?: string; piReport?: EngineReport; claude?: string; grok?: string; codexReport?: EngineReport; claudeReport?: EngineReport; codexCheckpoint?: CheckpointState; claudeCheckpoint?: CheckpointState };
export type Pending = { room: string; event: MatrixEvent; feedback: boolean };
export type QuotaScope = { key: string; session?: string };
type Recoverable = Pending & { attempted: boolean; admitted?: boolean; quota?: QuotaScope; requestedQuotaCheck?: true };
type TurnReactionState = { room: string; eventId: string };
type Data = { uncheckpointedControls?: Record<string, string[]>; quotaRetryAt?: Record<string, number>; turnReactions?: Record<string, TurnReactionState | TurnReactionState[]>; homeReplies?: Record<string, TurnReactionState>; version: 1; sessions: Record<string, Session>; seen: string[]; pending?: Record<string, Pending[]>; messages?: Record<string, Recoverable[]>; messageSince?: Record<string, number>; roomHeads?: Record<string, Record<string, string>> };

export class State {
  private data: Data;
  private committed: string;
  private readonly file: string;
  constructor(source: BotStoreFile) {
    const {path:file, exists} = botStoreFile(source);
    this.file = file;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.data = exists ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1, sessions: {}, seen: [] };
    if (this.data.version !== 1 || !this.data.sessions || !Array.isArray(this.data.seen)) {
      throw new Error('Invalid state file. Restore it from a backup before restarting.');
    }
    const pending = this.data.uncheckpointedControls;
    if (pending !== undefined && (!pending || typeof pending !== 'object' || Array.isArray(pending) ||
        Object.values(pending).some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== 'string')))) {
      throw new Error('Invalid owner-control receipts. Restore the state file before restarting.');
    }
    this.committed = JSON.stringify(this.data);
  }
  turnReactions(bot: string): TurnReactionState[] {
    const markers = this.data.turnReactions?.[bot];
    return (Array.isArray(markers) ? markers : markers ? [markers] : []).map(marker => ({ ...marker }));
  }
  saveTurnReactions(bot: string, markers: TurnReactionState[]) {
    if (markers.length) (this.data.turnReactions ??= {})[bot] = markers;
    else if (this.data.turnReactions) delete this.data.turnReactions[bot];
    this.save();
  }
  homeReply(bot: string): TurnReactionState | undefined {
    const reply = this.data.homeReplies?.[bot];
    return reply && { ...reply };
  }
  saveHomeReply(bot: string, reply: TurnReactionState) {
    (this.data.homeReplies ??= {})[bot] = { ...reply }; this.save();
  }
  messageSince(bot: string, now: number): number {
    const since = (this.data.messageSince ??= {})[bot] ??= now;
    this.save(); return since;
  }
  roomHeads(bot: string): Record<string, string> { return { ...this.data.roomHeads?.[bot] }; }
  saveRoomHeads(bot: string, heads: Record<string, string>) {
    (this.data.roomHeads ??= {})[bot] = heads; this.save();
  }
  rememberMessage(bot: string, message: Pending): void {
    const id = message.event.event_id;
    if (!id || this.data.seen.includes(JSON.stringify([bot, id]))) return;
    const messages = (this.data.messages ??= {})[bot] ??= [];
    if (messages.some(m => m.event.event_id === id)) return;
    messages.push({ ...message, attempted: false }); this.save();
  }
  recoverable(bot: string): Recoverable[] { return [...this.data.messages?.[bot] ?? []]; }
  nextQuotaCheckAt(bot: string): number | undefined { return this.data.quotaRetryAt?.[bot]; }
  quotaExhausted(bot: string): boolean { return this.nextQuotaCheckAt(bot) !== undefined; }
  quotaRetryReady(bot: string, now = Date.now()): boolean { return (this.nextQuotaCheckAt(bot) ?? 0) <= now; }
  private scheduleQuotaCheck(bot: string, retryAt?: number) {
    const now = Date.now(), previous = this.data.quotaRetryAt?.[bot];
    const fallback = previous && previous > now ? previous : now + 15 * 60_000;
    (this.data.quotaRetryAt ??= {})[bot] = retryAt && retryAt > now ? retryAt : fallback;
  }
  postponeQuotaCheck(bot: string, retryAt?: number) {
    this.scheduleQuotaCheck(bot, retryAt);
    this.save();
  }
  queueForQuota(bot: string, scope: QuotaScope, inputs: Pending[], requestCheck = false) {
    const messages = (this.data.messages ??= {})[bot] ??= [];
    for (const input of inputs) {
      let saved = messages.find(m => m.event.event_id === input.event.event_id);
      if (!saved) {
        saved = { ...input, attempted: false };
        messages.push(saved);
      }
      saved.quota = scope;
      if (requestCheck) saved.requestedQuotaCheck = true;
    }
    this.save();
  }
  holdForQuota(bot: string, scope: QuotaScope, ids: string[], origin?: Pending, retryAt?: number) {
    this.scheduleQuotaCheck(bot, retryAt);
    const messages = (this.data.messages ??= {})[bot] ??= [];
    if (origin && !messages.some(m => m.event.event_id === origin.event.event_id)) {
      messages.push({ ...origin, attempted: true });
    }
    for (const message of messages) {
      if (message.attempted && ids.includes(message.event.event_id!)) message.quota = scope;
    }
    this.save();
  }
  clearQuota(bot: string) {
    if (!this.quotaExhausted(bot)) return;
    delete this.data.quotaRetryAt![bot];
    this.save();
  }
  finishRequestedChecks(bot: string): Pending[] {
    const waiting = this.data.messages?.[bot]?.filter(message => message.requestedQuotaCheck) ?? [];
    for (const message of waiting) delete message.requestedQuotaCheck;
    if (waiting.length) this.save();
    return waiting;
  }
  nextQuotaMessage(bot: string) {
    const messages = this.data.messages?.[bot];
    if (this.quotaRetryReady(bot)) return messages?.find(message => message.quota);
    return messages?.find(message => message.quota && message.requestedQuotaCheck);
  }
  setAttempted(bot: string, ids: string[], attempted: boolean) {
    for (const message of this.data.messages?.[bot] ?? []) if (ids.includes(message.event.event_id!)) {
      message.attempted = attempted;
      delete message.quota;
      delete message.requestedQuotaCheck;
    }
    this.save();
  }
  admittedMessage(bot: string, id: string): boolean {
    const saved = this.data.messages?.[bot]?.find(message => message.event.event_id === id);
    // Older journals recorded admission in the seen cache and pending queue.
    return !!(saved && (saved.admitted || saved.attempted || saved.quota ||
      this.data.seen.includes(JSON.stringify([bot, id])) ||
      this.data.pending?.[bot]?.some(message => message.event.event_id === id)));
  }
  roomEventReceipts(bot: string) {
    // Capture the pre-sync receipts while an old checkpoint can still be replayed.
    const retained = this.data.uncheckpointedControls?.[bot] ?? [];
    const seen = this.data.seen;
    return function* () {
      yield* retained;
      for (const receipt of seen) {
        if (!receipt.startsWith('[')) continue;
        let key: unknown;
        try { key = JSON.parse(receipt); } catch { continue; }
        if (Array.isArray(key) && key.length === 2 && key[0] === bot && typeof key[1] === 'string' && key[1].startsWith('$')) yield key[1];
      }
    };
  }
  seenMessage(bot: string, id: string) {
    return this.data.seen.includes(JSON.stringify([bot, id])) || !!this.data.uncheckpointedControls?.[bot]?.includes(id);
  }
  claimMessage(bot: string, id: string): boolean {
    const key = JSON.stringify([bot, id]);
    if (this.seenMessage(bot, id) || this.admittedMessage(bot, id)) return false;
    const saved = this.data.messages?.[bot]?.find(message => message.event.event_id === id);
    if (saved) saved.admitted = true;
    return this.claim(key);
  }
  discardUnroutedMessage(bot: string, id: string): void {
    if (this.admittedMessage(bot, id)) return;
    this.completeMessages(bot, [id]);
  }
  retainSeenControl(bot: string, id: string) {
    if (this.data.uncheckpointedControls?.[bot]?.includes(id)) return;
    if (this.seenMessage(bot, id)) this.completeMessages(bot, [id], true);
  }
  finishControlBatch(bot: string) {
    if (!this.data.uncheckpointedControls?.[bot]?.length) return;
    delete this.data.uncheckpointedControls[bot];
    this.save();
  }
  completeMessages(bot: string, ids: string[], ownerControl = false) {
    if (ownerControl) {
      const receipts = (this.data.uncheckpointedControls ??= {})[bot] ??= [];
      for (const id of ids) if (!receipts.includes(id)) receipts.push(id);
    }
    if (this.data.messages?.[bot]) this.data.messages[bot] = this.data.messages[bot].filter(m => !ids.includes(m.event.event_id!));
    if (this.data.pending?.[bot]) this.data.pending[bot] = this.data.pending[bot].filter(m => !ids.includes(m.event.event_id!));
    for (const id of ids) {
      const key = JSON.stringify([bot, id]);
      if (!this.data.seen.includes(key)) this.data.seen.push(key);
    }
    this.data.seen = this.data.seen.slice(-10_000); this.save();
  }
  removePending(bot: string, ids: string[]) {
    const queue = this.data.pending?.[bot];
    const removed = queue?.filter(message => ids.includes(message.event.event_id!));
    if (!queue || !removed?.length) return;
    this.rememberPendingAdmission(bot, removed);
    this.data.pending![bot] = queue.filter(message => !ids.includes(message.event.event_id!));
    this.save();
  }
  private rememberPendingAdmission(bot: string, pending: Pending[]) {
    // Upgrade older records before removing their queue entry.
    const ids = new Set(pending.map(message => message.event.event_id));
    for (const message of this.data.messages?.[bot] ?? []) {
      if (ids.has(message.event.event_id)) message.admitted = true;
    }
  }
  cancelMessages(bot: string, room: string, sender: string, thread: string | null) {
    const ids = this.recoverable(bot).filter(m => {
      const relation = m.event.content?.['m.relates_to'];
      return m.room === room && m.event.sender === sender &&
        (relation?.rel_type === 'm.thread' ? relation.event_id ?? null : null) === thread;
    }).map(m => m.event.event_id!);
    this.completeMessages(bot, ids); return ids.length;
  }
  session(key: string): Session { return { ...this.data.sessions[key] }; }
  update(key: string, value: Session) {
    this.data.sessions[key] = { ...this.session(key), ...value };
    this.save();
  }
  reset(key: string) { delete this.data.sessions[key]; this.save(); }
  enqueue(bot: string, message: Pending): boolean {
    const queue = (this.data.pending ??= {})[bot] ??= [];
    if (queue.length >= 20) return false;
    queue.push(message); this.save(); return true;
  }
  requeueUnsent(bot: string, ids: string[]) {
    // Live updates were already admitted while the failed turn was running.
    // Keep their place ahead of work waiting for that turn to finish.
    const updates = this.recoverable(bot).filter(m => !m.attempted && ids.includes(m.event.event_id!));
    if (!updates.length) return;
    const pending = this.data.pending ??= {};
    pending[bot] = [...updates, ...(pending[bot] ?? []).filter(m => !ids.includes(m.event.event_id!))];
    this.save();
  }
  dequeueBatch(bot: string): Pending[] {
    const queue = this.data.pending?.[bot];
    if (!queue?.length) return [];
    const first = queue[0];
    // Peer mentions and other connector notices are never merged with human text.
    const scope = (m: Pending) => JSON.stringify([m.room, m.event.sender,
      m.event.content?.['m.relates_to']?.rel_type === 'm.thread' ? m.event.content['m.relates_to'].event_id : null,
      m.event.content?.[AGENT_TRIGGER] || m.event.content?.[NOTICE] ? m.event.event_id : null]);
    const batch: Pending[] = [];
    let size = 0;
    // Preserve admission order across rooms. Only adjacent messages in the
    // selected conversation are combined, up to one prompt's input budget.
    while (queue.length && scope(queue[0]) === scope(first)) {
      const nextSize = queue[0].event.content?.body?.length ?? 0;
      if (batch.length && size + nextSize > 12_000) break;
      batch.push(queue.shift()!); size += nextSize;
    }
    this.rememberPendingAdmission(bot, batch);
    this.save(); return batch;
  }
  queued(bot: string): number { return this.data.pending?.[bot]?.length ?? 0; }
  cancelQueued(bot: string, room: string, sender: string, thread: string | null): number {
    const queue = this.data.pending?.[bot];
    if (!queue) return 0;
    const keep = queue.filter(m => {
      const relation = m.event.content?.['m.relates_to'];
      const targetThread = relation?.rel_type === 'm.thread' ? relation.event_id : null;
      return m.room !== room || m.event.sender !== sender || targetThread !== thread;
    });
    this.data.pending![bot] = keep; this.save(); return queue.length - keep.length;
  }
  claim(id: string) {
    if (this.data.seen.includes(id)) return false;
    this.data.seen.push(id);
    this.data.seen = this.data.seen.slice(-10_000);
    this.save();
    return true;
  }
  private save() {
    try {
      const serialized = JSON.stringify(this.data);
      const durable = Object.keys(this.data.uncheckpointedControls ?? {}).length > 0;
      writeFileSync(`${this.file}.tmp`, serialized, {mode:0o600, flush:durable});
      renameSync(`${this.file}.tmp`, this.file);
      if (durable) syncDirectory(dirname(this.file));
      this.committed = serialized;
    } catch (error) {
      // Failed claims/dequeues must remain retryable. A later successful save
      // must not silently commit changes from an operation that threw.
      this.data = JSON.parse(this.committed);
      throw error;
    }
  }
}

import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync, statSync, unlinkSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { syncDirectory } from '../scripts/executor-storage.mjs';
import type { Account } from './accounts.js';
import type { MatrixEvent } from './bridge.js';
import type { ConversationLinks } from './conversation-links.js';
import { criticalWrite } from './disk-ballast.js';
import { deliveryId } from './delivery-receipts.js';
import { PublicError, safeErrorSummary, StaleRoomAccessError } from './errors.js';
import { reportDiagnostic, withoutOwnerDiagnostics } from './diagnostics.js';
import { isExecutorOutcome, parseExecutorWire, validId, type ExecutorOutcome, type ExecutorRunOptions } from './executor-protocol.js';
import { readHandoffSnapshot, replaceHandoffSnapshot } from './handoff-storage.js';
import type { Active } from './linked-handoffs.js';
import { operatorFileOutsideWorkspace } from './operator-file.js';

export type EvidencePolicy = { room: string; executor: string; requesters: string[] };
type Selection = { room: string; executor: string; sender: string; message: string; job: string; text: string; requestedRevision?: string };
export type EvidenceMatch = (request: Selection, dispatch: string) => boolean;
type Binding = Active & { request: Selection; tag: string; event?: string };
type Result = { event: string; ended: number; outcome?: ExecutorOutcome };
type Run = { job: string } & ExecutorRunOptions;
type Receipt = Omit<Selection, 'text'> & Run & { dispatch: string; started: number; result?: Result };
type Ledger = {
  active?: Binding; retired: string[];
  requests: Record<string, Receipt>; pending: Record<string, Result>;
};
type Facts = { tag: string; pending: Ledger['pending']; event?: string; started?: number; result?: Result };
type Snapshot = { revision?: string; data: Ledger };
type Change = { path: string } & (
  { kind: 'primary'; snapshot: Snapshot } | { kind: 'pending'; facts: Facts } |
  { kind: 'remove'; snapshot: Snapshot; unlinked: boolean }
);
type Candidate = { time: number } & (
  { kind: 'request'; tag: string; run: Run; body: string } |
  { kind: 'completion'; request: string; job: string; outcome?: ExecutorOutcome }
);

const MAX_PENDING = 1000;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const userId = (v: unknown): v is string => typeof v === 'string' && /^@[^\s:]+:[^\s]+$/.test(v);
const roomId = (v: unknown): v is string => typeof v === 'string' && /^![^\s:]+:[^\s]+$/.test(v);
const eventId = (v: unknown): v is string => typeof v === 'string' && /^\$\S+$/.test(v);
const time = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const version = (s: BigIntStats) => [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size].join(':');
const validTag = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

function parseRun(body: string, executor: string, requestedRevision?: unknown): Run | undefined {
  try {
    const wire = parseExecutorWire(body, executor);
    if (wire?.action !== 'run') return;
    if (requestedRevision !== undefined && (typeof requestedRevision !== 'string'
      || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(requestedRevision) || !wire.argv?.includes(requestedRevision))) return;
    const { action, id, ...options } = wire;
    // JSON snapshots serialize a signed zero as 0. Compare the same value after restart.
    if (Object.is(options.wakeIntervalSeconds, -0)) options.wakeIntervalSeconds = 0;
    return { job: id, ...options };
  } catch { return; }
}

// Admission and restart must agree on every field of the selected request.
function receipt(active: Binding, run: Run, started: number): Receipt {
  const { text, ...identity } = active.request;
  return { dispatch: active.dispatch, ...identity, ...run, started };
}

const validResult = (r: unknown): r is Result => object(r) && eventId(r.event) && time(r.ended)
  && (r.outcome === undefined || isExecutorOutcome(r.outcome))
  && Object.keys(r).every(key => ['event', 'ended', 'outcome'].includes(key));
const validPending = (pending: unknown): pending is Ledger['pending'] => object(pending) && Object.keys(pending).length <= MAX_PENDING &&
  Object.entries(pending).every(([id, result]) => eventId(id) && validResult(result) && result.event !== id);

// A completion belongs to one thread and cannot also be a request. During
// recovery the same thread can appear on both sides of an interrupted write.
function consistentEvents(data: Pick<Ledger, 'requests' | 'pending' | 'active'>, facts?: Facts) {
  const owners = new Map<string, string>();
  const claim = (request: string, result?: Result) => {
    if (!result) return true;
    const id = result.event;
    if (data.requests[id] || data.pending[id] || facts?.event === id || facts?.pending[id]) return false;
    if (owners.has(id)) return owners.get(id) === request;
    owners.set(id, request);
    return true;
  };
  return Object.entries(data.requests).every(([id, row]) => claim(id, row.result))
    && Object.entries(data.pending).every(([id, result]) => !data.requests[id] && claim(id, result))
    && (!facts || (facts.event ? claim(facts.event, facts.result) : Object.entries(facts.pending).every(([id, result]) =>
      (!data.requests[id] || data.active?.event === id) && claim(id, result))));
}

function validLedger(v: unknown): v is Ledger {
  const validJob = (r: unknown): r is Record<string, unknown> & Omit<Selection, 'text'> => object(r)
    && deliveryId(r.message) && roomId(r.room) && validId(r.job) && userId(r.executor) && userId(r.sender) && r.executor !== r.sender;
  if (!object(v) || !object(v.requests) || !object(v.pending) || !Array.isArray(v.retired) || !v.retired.every(deliveryId)) return false;
  const validBinding = (a: unknown): a is Binding => object(a) && deliveryId(a.dispatch) && roomId(a.room)
    && userId(a.from) && userId(a.to) && a.from !== a.to && (a.phase === undefined || deliveryId(a.phase))
    && validTag(a.tag) && (a.event === undefined || eventId(a.event))
    && validJob(a.request) && typeof a.request.text === 'string'
    && parseRun(a.request.text, a.request.executor, a.request.requestedRevision)?.job === a.request.job;
  const active = v.active, retired = new Set(v.retired);
  if (active !== undefined && (!validBinding(active) || retired.has(active.dispatch))) return false;
  if (active?.event && !v.requests[active.event]) return false;
  return Object.entries(v.requests).every(([id, row]) => {
    if (!eventId(id) || !validJob(row) || !deliveryId(row.dispatch) || !time(row.started)) return false;
    const { result, ...request } = row;
    if (result !== undefined && (!validResult(result) || result.event === id)) return false;
    if (active?.dispatch === row.dispatch || active?.event === id) {
      const run = parseRun(active.request.text, active.request.executor);
      return active.event === id && !!run && isDeepStrictEqual(request, receipt(active, run, row.started));
    }
    const { dispatch, sender, room, executor, message, job, started, requestedRevision, ...options } = request;
    // Each retired dispatch can have at most one original.
    return retired.delete(row.dispatch) && !!parseRun('!exec ' + executor + ' ' + JSON.stringify({ ...options, action: 'run', id: job }), executor, requestedRevision);
  }) && (!Object.keys(v.pending).length || (!!active && !active.event && validPending(v.pending)))
    && consistentEvents(v as Ledger);
}

// JSON.parse may quote private command arguments in its error message.
function readEvidenceSnapshot(file: string) {
  try { return readHandoffSnapshot(file); }
  catch (error) {
    if (error instanceof SyntaxError) throw new SyntaxError('Invalid dispatch evidence JSON.');
    throw error;
  }
}

// A bounded snapshot of the verified facts for one tag. It has no command,
// message body, room destination or authority to create a binding.
function readFacts(file: string): Facts | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw Error('Expected a private dispatch facts file.');
  const v = readEvidenceSnapshot(file).value;
  if (object(v) && validTag(v.tag) && Object.keys(v).every(k => ['tag', 'pending', 'event', 'started', 'result'].includes(k))
      && validPending(v.pending) && (v.event === undefined ? v.started === undefined && v.result === undefined
        && consistentEvents({ requests: {}, pending: v.pending })
        : eventId(v.event) && time(v.started) && !Object.keys(v.pending).length
          && (v.result === undefined || (validResult(v.result) && v.result.event !== v.event)))) return v as Facts;
  throw Error('Invalid dispatch evidence facts.');
}

function combineResult(primary?: Result, local?: Result) {
  if (primary && local && (primary.event !== local.event || primary.ended !== local.ended || primary.outcome !== local.outcome)) {
    throw Error('Conflicting dispatch completion.');
  }
  return primary ?? local;
}

function restore(data: Ledger, facts?: Facts): Ledger {
  const active = data.active;
  if (!facts || !active || active.tag !== facts.tag) return data;
  if (!consistentEvents(data, facts)) throw Error('Conflicting dispatch event.');
  if (facts.event && (active.event ? active.event !== facts.event || data.requests[active.event].started !== facts.started
    : data.requests[facts.event])) throw Error('Conflicting dispatch event.');
  const event = active.event ?? facts.event;
  if (!event) {
    for (const [id, result] of Object.entries(facts.pending)) combineResult(data.pending[id], result);
    return { ...data, pending: facts.pending };
  }
  // An interrupted fold can leave the same completion provisional in one copy.
  const current = data.requests[event];
  const result = combineResult(current?.result ?? data.pending[event], facts.result ?? facts.pending[event]);
  if (current && current.result === result) return data;
  const row = current ?? receipt(active, parseRun(active.request.text, active.request.executor)!, facts.started!);
  return { ...data, active: { ...active, event }, pending: {}, requests: { ...data.requests, [event]: { ...row, result } } };
}

// Preflight can race the previous connector committing and removing the
// optional file. Reopen both sides before judging the new pair.
function readPair(file: string, primary: () => Ledger | undefined) {
  for (let attempt = 0; ; attempt++) {
    const data = primary();
    if (!data) return;
    let facts;
    try { facts = readFacts(file + '.pending'); }
    catch (error) {
      if (attempt < 2 && object(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    restore(data, facts); // Validate without publishing a suspended or withdrawn binding.
    return { file, data, facts };
  }
}

// Startup can follow an interrupted primary rename or fallback removal.
// Confirm both directories even when the pending file is already gone.
function confirmDirectories(file: string, path = realpathSync.native(file)) {
  const directory = dirname(path);
  syncDirectory(directory);
  if (dirname(file) !== directory) syncDirectory(dirname(file));
}

// Operator-side history lookup. Never forward a ledger row to a coordinator.
export function dispatchOutcome(snapshot: unknown, dispatch: string) {
  if (!validLedger(snapshot)) throw Error('Invalid dispatch evidence ledger.');
  const row = Object.values(snapshot.requests).find(request => request.dispatch === dispatch);
  if (row?.requestedRevision && row.result) {
    return { dispatch, requestedRevision: row.requestedRevision, outcome: row.result.outcome ?? 'unknown' } as const;
  }
}

function retire(data: Ledger, dispatch: string) {
  if (data.retired.includes(dispatch)) return data;
  const next = { ...data, retired: [...data.retired, dispatch] };
  if (next.active?.dispatch === dispatch) { delete next.active; next.pending = {}; }
  return next;
}

function candidate(bot: string, event: MatrixEvent, executor: string): Candidate | undefined {
  const { content, event_id: id, origin_server_ts: stamp } = event;
  if (event.type !== 'm.room.message' || !eventId(id) || !time(stamp) || typeof content?.body !== 'string') return;
  const relation = content['m.relates_to'], body = content.body;
  if (event.sender === bot) {
    const tag = content['riftjack.dispatch'], mentions = content['m.mentions'];
    if (content.msgtype !== 'm.text' || relation || !validTag(tag) || mentions?.room ||
        (mentions?.user_ids !== undefined && (!Array.isArray(mentions.user_ids) || mentions.user_ids.length))) return;
    const run = parseRun(body, executor);
    if (run) return { kind: 'request', time: stamp, tag, body, run };
  } else if (event.sender === executor) {
    const result = content['riftjack.executor_result'], mentions = content['m.mentions']?.user_ids;
    if ((content.msgtype === 'm.text' || content.msgtype === 'm.notice' || content.msgtype === 'm.file')
        && result?.reason === 'completed' && validId(result.jobId) && eventId(result.request) && result.request !== id
        && relation?.rel_type === 'm.thread' && relation.event_id === result.request
        && !content['m.mentions']?.room && Array.isArray(mentions) && mentions.length === 1 && mentions[0] === bot) {
      return { kind: 'completion', time: stamp, request: result.request, job: result.jobId,
        outcome: isExecutorOutcome(result.state) ? result.state : undefined };
    }
  }
}

export class DispatchEvidence {
  private started = false;
  private unflushed?: Change;
  private storageWarning = false;
  private retiring = new Set<string>();
  private snapshot?: Snapshot;
  private facts?: Facts;
  private disproved = new Set<string>();

  constructor(private policy: EvidencePolicy, readonly file: string, private live: (match?: EvidenceMatch) => Active | undefined,
    private guardRoom: (owner: string, room: string) => () => boolean) {
    if (!object(policy) || Object.keys(policy).some(key => !['room', 'executor', 'requesters'].includes(key))
      || !roomId(policy.room) || !userId(policy.executor) || !Array.isArray(policy.requesters) || !policy.requesters.length
      || !policy.requesters.every(userId) || policy.requesters.includes(policy.executor)
      || new Set(policy.requesters).size !== policy.requesters.length) throw Error('Invalid executor evidence policy.');
  }

  validate(links: ConversationLinks, accounts: Pick<Account, 'kind' | 'userId'>[], runtime?: { executionRooms: Set<string>; workerPort: number }) {
    const { room, executor, requesters } = this.policy;
    if (runtime?.executionRooms.has(room)) throw new PublicError('A shared executor evidence room cannot also be a dedicated execution room.');
    if (!requesters.every(bot => links.agent(bot) && links.room(bot, room)?.executors?.includes(executor))) {
      throw new PublicError('Executor evidence requires linked requesters and a configured executor in their room.');
    }
    if (runtime && !runtime.workerPort && accounts.some(a => a.kind === 'grok' && requesters.includes(a.userId))) {
      throw new PublicError('Set WORKER_PORT to enable configured Grok executor evidence requesters.');
    }
  }

  // A retired ledger still contains private commands and arguments.
  static retained(dataDir: string) {
    const file = join(dataDir, 'dispatch-evidence.json');
    return readPair(file, () => {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) return;
      let data;
      try { data = readHandoffSnapshot(file).value; }
      catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      if (validLedger(data) && (data.active || data.retired.length)) return data;
    });
  }

  // The entire handoff configuration can be removed between starts.
  static retireDisabled(dataDir: string, workspaces: Iterable<string> = []) {
    const retained = this.retained(dataDir);
    if (!retained) return;
    const { file, data, facts } = retained;
    for (const workspace of workspaces) DispatchEvidence.checkFiles(file, workspace);
    const path = realpathSync.native(file);
    if (data.active) {
      const next = retire(data, data.active.dispatch);
      criticalWrite(() => replaceHandoffSnapshot(path, next));
    }
    criticalWrite(() => confirmDirectories(file, path));
    if (facts) {
      unlinkSync(file + '.pending');
      criticalWrite(() => syncDirectory(dirname(file)));
    }
  }

  static checkFiles(file: string, workspace: string) {
    for (const path of [file, file + '.pending']) operatorFileOutsideWorkspace(path, workspace, 'Dispatch evidence');
  }

  inspect() { readPair(this.file, () => this.load()); }

  private removeFacts(snapshot: Snapshot) {
    this.confirmFlush({ kind: 'remove', path: this.file + '.pending', snapshot, unlinked: false });
  }

  // Keep the previous binding visible to replay until both retirement and
  // fallback cleanup are durable. An unrelated job still skips this work.
  private confirmFlush(change?: Change): void {
    if (change) this.unflushed = change;
    const pending = this.unflushed;
    if (!pending) return;
    if (pending.kind === 'remove' && !pending.unlinked) {
      criticalWrite(() => unlinkSync(pending.path));
      pending.unlinked = true;
    }
    criticalWrite(() => syncDirectory(dirname(pending.path)));
    this.unflushed = undefined;
    if (pending.kind === 'pending') {
      this.facts = pending.facts;
      return;
    }
    const { snapshot } = pending;
    if (pending.kind === 'primary') {
      // A retry cannot associate current file metadata with an earlier rename.
      if (change) {
        try { snapshot.revision = version(statSync(pending.path, { bigint: true })); }
        catch { /* Already committed. Reopen the ledger on the next read. */ }
      }
      if (this.facts) return this.removeFacts(snapshot);
    }
    this.facts = undefined;
    this.snapshot = snapshot;
    for (const id of this.retiring) if (snapshot.data.retired.includes(id)) this.retiring.delete(id);
    if (!this.retiring.size) this.storageWarning = false;
  }

  private current(dispatch: string | undefined) {
    this.confirmFlush();
    const snapshot = this.snapshot!;
    // Confirmation can finish an optional retirement or rule out this send.
    if (!this.retiring.size && !this.facts && (!dispatch || snapshot.data.retired.includes(dispatch))) return snapshot.data;
    if (snapshot.revision !== undefined && snapshot.revision === version(statSync(this.file, { bigint: true }))) return snapshot.data;
    return this.load();
  }

  private load() {
    const { value, stat } = readEvidenceSnapshot(this.file);
    if (!validLedger(value)) throw Error('Invalid dispatch evidence ledger.');
    this.snapshot = { revision: version(stat), data: value };
    return value;
  }

  start(routeValid: (active: Active) => boolean) {
    // Always reopen after acquiring the instance lock.
    const { data: { active }, facts } = readPair(this.file, () => this.load())!;
    this.facts = facts;
    confirmDirectories(this.file);
    this.started = true;
    // A missing dispatch file only suspends an otherwise valid route.
    if (active && (!routeValid(active) || !this.configured(active.request))) this.reconcile(undefined, () => true, true);
  }

  private warnStorage(error: unknown) {
    if (this.storageWarning) return;
    this.storageWarning = true;
    const action = this.retiring.size ? 'retirement' : 'recording';
    // Raw parse errors can include the private command. Never retain their cause.
    const warning = new PublicError(`Dispatch evidence ${action} delayed (${safeErrorSummary(error)}). `
      + 'Restore ledger access and restart the connector.');
    withoutOwnerDiagnostics(() => reportDiagnostic(warning, { operation: 'dispatch.evidence' }));
  }

  private save(ledger: Ledger, allowFallback = false) {
    if (this.facts && this.snapshot?.data === ledger) {
      this.removeFacts(this.snapshot);
      return;
    }
    let path: string;
    try {
      path = realpathSync.native(this.file);
      criticalWrite(() => replaceHandoffSnapshot(path, ledger));
    } catch (error) {
      if (!allowFallback) throw error;
      return { error };
    }
    // Never fall back after a visible rename with an uncertain directory flush.
    this.confirmFlush({ kind: 'primary', path, snapshot: { data: ledger } });
  }

  private configured({ room, executor, sender }: Pick<Selection, 'room' | 'executor' | 'sender'>) {
    return room === this.policy.room && executor === this.policy.executor && this.policy.requesters.includes(sender);
  }

  selection(value: unknown): Selection | undefined {
    const { executor } = this.policy;
    if (!object(value) || Object.keys(value).some(key => !['room', 'sender', 'id', 'text', 'requestedRevision'].includes(key))
        || typeof value.room !== 'string' || typeof value.sender !== 'string' || !deliveryId(value.id) || typeof value.text !== 'string') return;
    const { room, requestedRevision } = value;
    if (!this.configured({ room, executor, sender: value.sender })) return;
    const run = parseRun(value.text, executor, requestedRevision);
    if (run) return { room, executor, sender: value.sender, message: value.id, job: run.job, text: value.text,
      ...(typeof requestedRevision === 'string' && { requestedRevision }) };
  }

  // A missing dispatch file suspends selection, but a cancelled reservation
  // still withdraws its own binding. Never infer cancellation from absence.
  reconcile(live: { active?: Active; request?: Selection; paused: boolean } | undefined,
    cancelled: (dispatch: string) => boolean, required: boolean) {
    if (!this.started) throw Error('Dispatch evidence has not started.');
    const withdraw = (previous?: Binding) => {
      if (!previous) return;
      const active = live?.active;
      const changed = live && (previous.dispatch !== active?.dispatch || previous.phase !== active.phase ||
        previous.from !== active.from || previous.to !== active.to || previous.room !== active.room ||
        !isDeepStrictEqual(previous.request, live.request));
      if (changed || cancelled(previous.dispatch)) this.retiring.add(previous.dispatch);
    };
    // A visible tag can be withdrawn before its directory sync succeeds.
    withdraw(this.snapshot?.data.active);
    if (this.unflushed && this.unflushed.kind !== 'pending') withdraw(this.unflushed.snapshot.data.active);
    // A selector is editable until the first matching send reserves its tag.
    if (!required && !this.retiring.size) return;
    try {
      const saved = this.current(required ? live?.active?.dispatch : undefined);
      withdraw(saved.active);
      let data = saved;
      for (const id of this.retiring) data = retire(data, id);
      // A verified snapshot can wait through another failed primary write.
      // Retirements must be committed before any new send can reserve a tag.
      const matching = this.facts?.tag === data.active?.tag;
      if (this.facts && (!matching || live?.paused === false)) {
        const deferred = this.save(restore(data, this.facts), matching && data === saved);
        if (deferred) this.warnStorage(deferred.error);
      } else if (data !== saved) this.save(data);
      // A retry can confirm a visible retirement without another write.
      if (this.retiring.size && !this.facts) this.storageWarning = false;
      this.retiring.clear();
    } catch (error) {
      // Unrelated sends and handoffs can proceed. Keep the retirement and
      // any uncertain directory flush for the next evidence operation.
      if (required) throw error;
      this.warnStorage(error);
    }
  }

  bind(bot: string, owner: string, allowed: (room: string, owner: string) => Promise<boolean>) {
    if (!this.policy.requesters.includes(bot)) return;
    return {
      tag: (room: string, body: string, id: string) => this.tag(bot, room, body, id),
      observe: (room: string, event: MatrixEvent) => this.observe(bot, room, event, () => allowed(room, owner), owner),
    };
  }

  tag(sender: string, room: string, body: string, id: string) {
    if (!this.started) throw Error('Dispatch evidence has not started.');
    if (!this.configured({ room, executor: this.policy.executor, sender }) || !parseRun(body, this.policy.executor)) return;
    let selected: Selection | undefined;
    const active = this.live((request, dispatch) => {
      if (request.sender !== sender || request.message !== id || request.text !== body) return false;
      // A pending flush for another dispatch cannot undo a confirmed retirement.
      if (!this.retiring.has(dispatch) && this.snapshot!.data.retired.includes(dispatch)) return false;
      selected = request;
      return true;
    });
    if (!active || !selected) return;
    // A matching live() has just reconciled the ledger synchronously.
    const saved = this.snapshot!.data;
    if (saved.active || saved.retired.includes(active.dispatch)) return;
    const tag = randomBytes(32).toString('hex');
    this.save({ ...saved, active: { ...active, request: selected, tag } });
    this.disproved.clear();
    return tag;
  }

  async observe(sender: string, room: string, event: MatrixEvent, allowed: () => Promise<boolean>, owner?: string) {
    if (!this.started) throw Error('Dispatch evidence has not started.');
    const { executor } = this.policy;
    if (!this.configured({ room, executor, sender }) || (event.room_id !== undefined && event.room_id !== room)) return;
    const data = this.snapshot!.data, known = data.active, id = event.event_id;
    if (!known || known.request.sender !== sender || !eventId(id)) return;
    const facts = this.facts?.tag === known.tag ? this.facts : undefined;
    const original = known.event ?? facts?.event, pending = facts?.pending ?? data.pending;
    const observed = candidate(sender, event, executor);
    const relevant = observed?.kind === 'completion'
      ? observed.job === known.request.job && (original ? observed.request === original
        : !data.requests[observed.request] && !this.disproved.has(observed.request))
      : observed?.tag === known.tag && observed.body === known.request.text;
    if (!relevant && !original && (pending[id] || (event.sender === sender && event.content?.body === known.request.text))) {
      if (this.disproved.size >= MAX_PENDING) this.disproved.delete(this.disproved.values().next().value!);
      this.disproved.add(id);
    }
    if (!relevant && !pending[id]) return;

    const retained = () => {
      const active = this.snapshot!.data.active;
      return active?.dispatch === known.dispatch && active.tag === known.tag;
    };
    // Always observe withdrawal after the room check, including denial or
    // disconnection. Never carry a successful access check across another await.
    let live;
    for (let attempt = 0; ; attempt++) {
      const current = owner && this.guardRoom(owner, room);
      try { if (!await allowed()) return; }
      finally {
        if (retained()) {
          live = this.live();
          this.confirmFlush();
        } else {
          // A stale event observes withdrawals like an unrelated send.
          this.live(() => false);
        }
      }
      if (!retained()) return;
      if (!current || current()) break;
      if (attempt) throw new StaleRoomAccessError('Room access changed repeatedly while recording executor evidence.');
    }
    if (this.retiring.has(known.dispatch) || ((relevant || this.facts) && live?.dispatch !== known.dispatch)) return;
    this.record(known, id, relevant ? observed : undefined, !!live);
  }

  private record(known: Binding, id: string, observed: Candidate | undefined, live: boolean) {
    // A failed read can be a harmless replay. Warn only for outstanding facts.
    let saved = this.snapshot!.data, deferred: { error: unknown } | undefined;
    try { saved = this.current(known.dispatch); }
    catch (error) {
      if (this.unflushed) throw error;
      deferred = { error };
    }
    const active = saved.active;
    if (!active || active.tag !== known.tag || active.dispatch !== known.dispatch || !isDeepStrictEqual(active.request, known.request)) return;
    const previous = restore(saved, this.facts);
    // Finish publishing the saved facts before a new observation can advance
    // them. Either side of an interrupted cleanup then describes the same events.
    if (this.facts) {
      deferred ??= this.save(previous, true);
      if (deferred) this.warnStorage(deferred.error);
    }
    const next = observeEvent(previous, id, observed);
    if (next === previous) return;
    const event = next.active!.event, row = event && next.requests[event];
    const facts = { tag: active.tag, pending: next.pending, ...(row && { event, started: row.started, result: row.result }) };
    if (!consistentEvents(previous, facts)) return;
    deferred ??= this.save(next, true);
    if (!deferred || !live || (previous !== saved && !consistentEvents(saved, facts))) return;
    const path = this.file + '.pending';
    criticalWrite(() => replaceHandoffSnapshot(path, facts));
    this.confirmFlush({ kind: 'pending', path, facts });
    this.warnStorage(deferred.error);
  }
}

// Reduce only verified events. Replaying a fact cannot replace a result.
function observeEvent(saved: Ledger, id: string, observed?: Candidate): Ledger {
  const active = saved.active!;
  if (observed?.kind === 'request' && !active.event && !saved.requests[id]) {
    // The verified thread identifies the request. Homeserver clocks can differ.
    const result = saved.pending[id];
    const row = { ...receipt(active, observed.run, observed.time), result };
    return { ...saved, active: { ...active, event: id }, requests: { ...saved.requests, [id]: row }, pending: {} };
  }
  if (saved.pending[id]) {
    const pending = { ...saved.pending };
    delete pending[id];
    saved = { ...saved, pending };
  }
  if (observed?.kind !== 'completion') return saved;
  const { request } = observed;
  const result = { event: id, ended: observed.time, outcome: observed.outcome };
  if (active.event) {
    if (active.event !== request) return saved;
    const row = saved.requests[request];
    if (row.result) return saved;
    return { ...saved, requests: { ...saved.requests, [request]: { ...row, result } } };
  }
  if (saved.pending[request] || Object.keys(saved.pending).length >= MAX_PENDING) return saved;
  return { ...saved, pending: { ...saved.pending, [request]: result } };
}

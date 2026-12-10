import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { syncDirectory } from '../scripts/executor-storage.mjs';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { NotificationQueueFullError, type BackgroundTasks, type BackgroundTarget } from './background-tasks.js';
import type { MatrixEvent } from './bridge.js';
import type { ConversationLinks } from './conversation-links.js';
import type { MessageMatrixClient } from './message-matrix-client.js';
import { PublicError } from './errors.js';
import { parseExecutorWire, validId, type ExecutorRunOptions } from './executor-protocol.js';

export const CASE_HANDOFF = 'riftjack.case_handoff';
export const phasePattern = '^[a-z][a-z0-9-]{0,47}$';
const phaseName = new RegExp(phasePattern);
type Phase = string;
export type Handoff = { case: string; phase: Phase; revision: string; round?: 2 };
class CasePaused extends PublicError {}
type Grant = Handoff & { id: string };
type Receipt = { grant: Grant; from: string; room: string; to: string; textHash: string; event?: string | null; notified?: boolean; deliveredTo?: BackgroundTarget;
  pending?: { target: BackgroundTarget; body: string } };
type PhaseRule = {
  phase: string; from: string; to: string; room: string;
  requires?: string; sameRevisionAs?: string; dispatchRevision?: string;
};
type EvidencePolicy = { room: string; executor: string; requesters: string[] };
type EvidenceRun = { job: string } & ExecutorRunOptions;
type EvidenceCandidate = { id: string; time: number } & (
  { kind: 'request'; tag: string; run: EvidenceRun } | { kind: 'completion'; request: string; job: string; body: string }
);
type EvidenceScope = { case: string; dispatch: string; room: string; executor: string; sender: string };
type ComputeResult = { event: string; body: string; ended: number };
type ComputeReceipt = EvidenceRun & EvidenceScope & { started: number; result?: ComputeResult };
type PendingCompletion = EvidenceScope & { job: string; result: ComputeResult };
const MAX_PENDING_REQUESTS = 1000, MAX_PENDING_COMPLETIONS = 8;
const MAX_COMPLETION_BODY = 4000;
const EVIDENCE_TEMP = '.case-compute-write.tmp';
type Policy = { executorEvidence?: EvidencePolicy; coordinator: string; author: string; room: string; state: string; phases?: PhaseRule[]; reportRequires?: string };

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function isEventId(value: unknown): value is string {
  return typeof value === 'string' && /^\$\S+$/.test(value);
}
function sameEvidenceScope(a: EvidenceScope, b: EvidenceScope) {
  return a.case === b.case && a.dispatch === b.dispatch && a.room === b.room && a.executor === b.executor && a.sender === b.sender;
}
function dispatchTag(active: { case: string; dispatch: string }) {
  return hash(JSON.stringify([active.case, active.dispatch]));
}
function readSnapshot(file: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink > 1n) throw new Error('Case handoff data requires a single-link regular file.');
      // An atomic replacement can unlink the open inode before inspection.
      if (stat.nlink === 0n) continue;
      return { value: JSON.parse(readFileSync(fd, 'utf8')), stat };
    } finally { closeSync(fd); }
  }
  throw new Error('Case handoff data changed repeatedly while being opened.');
}
function read(file: string) { return readSnapshot(file).value; }

function fileVersion(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
}

function readOptional(file: string) {
  try { return read(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
function writeLedger(file: string, records: unknown, durable = false) {
  const temp = durable ? join(dirname(file), EVIDENCE_TEMP) : file + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(records));
      if (durable) fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
    if (durable) syncDirectory(dirname(file));
  } finally { rmSync(temp, { force: true }); }
}

function evidenceRun(body: string, executor: string): EvidenceRun | undefined {
  try {
    const wire = parseExecutorWire(body, executor);
    if (wire?.action !== 'run') return;
    const { action, id, ...options } = wire;
    return { job: id, ...options };
  } catch { return; }
}
const slot = (dispatch: string, phase: Phase, round?: 2) => 'case-' + hash(JSON.stringify(round === 2 ? [dispatch, phase, 2] : [dispatch, phase]));
export const revisionPattern = '^[0-9a-f]{40}$';
const sha = new RegExp(revisionPattern);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function isHandoff(v: unknown): v is Handoff {
  return object(v) && Object.keys(v).every(k => ['case', 'phase', 'revision', 'round'].includes(k))
    && typeof v.case === 'string' && /^[a-z][a-z0-9_]{0,47}\/[0-9]{4}_[a-z][a-z0-9_]{0,63}$/.test(v.case)
    && (!Object.hasOwn(v, 'round') || (v.round === 2 && (v.phase === 'correction' || v.phase === 'revised-report')))
    && typeof v.phase === 'string' && phaseName.test(v.phase) && typeof v.revision === 'string' && sha.test(v.revision);
}

export class CaseHandoffs {
  private readonly routes = new Map<string, PhaseRule>();
  private pendingRecipients?: Map<string, Set<string>>;
  private reconciledRoutes = false;
  private pendingEvidenceIds = new Set<string>();
  private pendingVersion?: string;
  constructor(private policy: Policy, private ledger: string) {
    if (!object(policy) || Object.keys(policy).some(key => !['state', 'coordinator', 'author', 'room', 'phases', 'reportRequires', 'executorEvidence'].includes(key))
      || ![policy.coordinator, policy.author].every(id => typeof id === 'string' && /^@[^\s:]+:[^\s]+$/.test(id))
      || policy.coordinator === policy.author || typeof policy.room !== 'string' || !/^![^\s:]+:[^\s]+$/.test(policy.room)
      || typeof policy.state !== 'string' || !isAbsolute(policy.state)) throw new Error('Invalid case handoff configuration.');
    const evidence = policy.executorEvidence;
    if (evidence !== undefined && (!object(evidence) || Object.keys(evidence).some(key => !['room', 'executor', 'requesters'].includes(key))
      || typeof evidence.room !== 'string' || !/^![^\s:]+:[^\s]+$/.test(evidence.room)
      || !Array.isArray(evidence.requesters) || !evidence.requesters.length || evidence.requesters.includes(evidence.executor)
      || ![evidence.executor, ...evidence.requesters].every(id => typeof id === 'string' && /^@[^\s:]+:[^\s]+$/.test(id)))) {
      throw Error('Invalid executor evidence policy.');
    }
    const rules = policy.phases === undefined ? [] : policy.phases;
    const builtInPhases = ['report', 'correction', 'revised-report'];
    if (!Array.isArray(rules)) throw Error('Expected an ordered list of handoff phases.');
    for (const rule of rules) {
      if (!object(rule) || Object.keys(rule).some(k => !['phase', 'from', 'to', 'room', 'requires', 'sameRevisionAs', 'dispatchRevision'].includes(k))
        || typeof rule.phase !== 'string' || !phaseName.test(rule.phase) || this.routes.has(rule.phase)
        || builtInPhases.includes(rule.phase)
        || ![rule.from, rule.to].every(id => typeof id === 'string' && /^@[^\s:]+:[^\s]+$/.test(id)) || rule.from === rule.to
        || typeof rule.room !== 'string' || !/^![^\s:]+:[^\s]+$/.test(rule.room)
        || [rule.requires, rule.sameRevisionAs].some(p => p !== undefined && !this.routes.has(p))
        || (rule.dispatchRevision !== undefined && (typeof rule.dispatchRevision !== 'string' || !/^[a-z][a-zA-Z0-9_]*$/.test(rule.dispatchRevision)))) {
        throw Error('Invalid handoff phase or predecessor.');
      }
      this.routes.set(rule.phase, rule);
    }
    if (policy.reportRequires !== undefined && !this.routes.has(policy.reportRequires)) throw Error('Invalid initial report predecessor.');
    for (const phase of builtInPhases) {
      const correction = phase === 'correction';
      this.routes.set(phase, { phase, from: correction ? policy.coordinator : policy.author,
        to: correction ? policy.author : policy.coordinator, room: policy.room,
        ...(phase === 'report' && { requires: policy.reportRequires }) });
    }
  }

  static load(dataDir: string) {
    const policy = readOptional(join(dataDir, 'case-handoffs.json'));
    if (policy === undefined) return;
    const registry = new CaseHandoffs(policy, join(dataDir, 'case-handoff-ledger.json'));
    registry.receipts();
    if (policy.executorEvidence) {
      registry.evidenceDispatch();
      registry.computeReceipts();
      registry.pendingCompletions();
    }
    return registry;
  }

  assertOutsideWorkspace(workspace: string) {
    const policy = this.policy.executorEvidence;
    const evidence = policy ? [this.computeFile, this.pendingFile, ...policy.requesters.map(bot => this.verifiedFile(bot))] : [];
    for (const file of [this.policy.state, this.ledger, ...evidence, join(dirname(this.ledger), 'case-handoffs.json')]) {
      operatorFileOutsideWorkspace(file, workspace, 'Case handoff files');
    }
  }

  get room() { return this.policy.room; }
  get evidenceEnabled() { return !!this.policy.executorEvidence; }
  private verifiedFile(bot: string) { return join(dirname(this.ledger), 'case-compute-verified-' + hash(bot) + '.json'); }

  evidenceRoute(bot: string) {
    const policy = this.policy.executorEvidence;
    if (!policy?.requesters.includes(bot)) return;
    const { room, executor } = policy, file = this.verifiedFile(bot);
    return {
      room,
      loadSettled(limit: number): Set<string> {
        // Missing or malformed hints allow provisional buffering until the
        // original is verified. Receipt authority stays in the compute ledger.
        let saved;
        try { saved = readOptional(file); }
        catch (error) {
          if (error instanceof SyntaxError) return new Set();
          throw error;
        }
        if (saved?.room !== room || saved.executor !== executor || !Array.isArray(saved.events) || saved.events.length > limit ||
            !saved.events.every(isEventId)) return new Set();
        return new Set(saved.events);
      },
      saveSettled(events: string[]) { writeLedger(file, { room, executor, events }, true); },
    };
  }

  bindEvidence(client: MessageMatrixClient, bot: string, owner: string, allowed: (room: string, owner: string) => Promise<boolean>) {
    const route = this.evidenceRoute(bot);
    if (!route) return;
    client.evidence = { ...route, observe: (event, awaiting) =>
      this.observeEvidence(bot, route.room, event, () => allowed(route.room, owner), awaiting) };
    return (room: string, body: string) => this.evidenceTag(bot, room, body);
  }

  validateEvidence(links: Pick<ConversationLinks, 'agent' | 'room'>, runtime?: { disabledWorkers: string[]; executionRooms: Set<string> }) {
    const policy = this.policy.executorEvidence;
    if (!policy) return;
    if (runtime?.executionRooms.has(policy.room)) throw new PublicError('A shared executor evidence room cannot also be a dedicated execution room.');
    if (!policy.requesters.every(bot => links.agent(bot) && links.room(bot, policy.room)?.executors?.includes(policy.executor))) {
      throw new PublicError('Executor evidence requires linked requesters and a configured executor in their room.');
    }
    if (runtime?.disabledWorkers.some(bot => policy.requesters.includes(bot))) {
      throw new PublicError('Set WORKER_PORT to enable configured Grok executor evidence requesters.');
    }
  }

  validateParticipants(linked: (id: string, room: string) => boolean) {
    for (const r of this.routes.values()) {
      if (!linked(r.from, r.room) || !linked(r.to, r.room)) throw new PublicError('Both handoff participants must be local linked agents with private notification support in their configured room.');
    }
  }

  // Refresh after the connector acquires the instance lock, before admitting live events.
  startEvidence() {
    if (!this.policy.executorEvidence) return;
    this.computeReceipts();
    this.pendingCompletions();
    // Evidence writes share one staging file under the instance lock.
    rmSync(join(dirname(this.ledger), EVIDENCE_TEMP), { force: true });
    // A previous writer may have renamed a file after configuration inspection
    // and exited before flushing its directory. It has released the lock now.
    syncDirectory(dirname(this.ledger));
  }

  private matchingRoute(phase: string, from: string, room: string, to: string) {
    const route = this.routes.get(phase);
    if (route && route.from === from && route.room === room && route.to === to) return route;
  }

  private receipts(): Record<string, Receipt> {
    const records = read(this.ledger);
    if (!object(records)) throw new Error('Invalid case handoff ledger.');
    return records as Record<string, Receipt>;
  }
  private indexPending(records: Record<string, Receipt>) {
    const recipients = new Map<string, Set<string>>();
    for (const entry of Object.values(records)) if (entry.pending) {
      const rooms = recipients.get(entry.to) ?? new Set<string>();
      rooms.add(entry.room);
      recipients.set(entry.to, rooms);
    }
    this.pendingRecipients = recipients;
  }
  pendingRoom(to: string, room = this.room) {
    // Configuration is inspected before the connector takes the instance lock.
    // Read the live journal on the first pump, after the previous writer has exited.
    if (!this.pendingRecipients) this.indexPending(this.receipts());
    return this.pendingRecipients!.get(to)?.has(room) ? room : undefined;
  }

  private save(records: Record<string, Receipt>) {
    writeLedger(this.ledger, records);
    this.indexPending(records);
  }

  private get computeFile() { return join(dirname(this.ledger), 'case-compute-receipts.json'); }

  private get pendingFile() { return join(dirname(this.ledger), 'case-compute-pending.json'); }

  private pendingCompletions() {
    const { value: raw, stat } = readSnapshot(this.pendingFile);
    if (!object(raw) || Object.keys(raw).length > MAX_PENDING_REQUESTS || !Object.entries(raw).every(([request, entries]) =>
      isEventId(request) && Array.isArray(entries) && entries.length <= MAX_PENDING_COMPLETIONS && entries.every(entry =>
        object(entry) && [entry.case, entry.dispatch, entry.room, entry.executor, entry.sender].every(v => typeof v === 'string' && v.length) &&
        validId(entry.job) && object(entry.result) && isEventId(entry.result.event) &&
        typeof entry.result.body === 'string' && entry.result.body.length <= MAX_COMPLETION_BODY &&
        typeof entry.result.ended === 'number' && Number.isSafeInteger(entry.result.ended) && entry.result.ended > 0))) {
      throw Error('Invalid pending compute ledger.');
    }
    this.pendingEvidenceIds = new Set(Object.keys(raw));
    this.pendingVersion = fileVersion(stat);
    return raw as Record<string, PendingCompletion[]>;
  }

  private hasPending(request: string, required: boolean) {
    // A readable replacement can introduce a candidate for an ID previously
    // absent. A failed optional probe leaves the last validated index intact.
    try {
      if (this.pendingVersion !== fileVersion(statSync(this.pendingFile, { bigint: true }))) this.pendingCompletions();
    } catch (error) {
      if (required) throw error;
    }
    return this.pendingEvidenceIds.has(request);
  }

  private savePendingCompletions(pending: Record<string, PendingCompletion[]>) {
    writeLedger(this.pendingFile, pending, true);
    const version = fileVersion(statSync(this.pendingFile, { bigint: true }));
    this.pendingEvidenceIds = new Set(Object.keys(pending));
    this.pendingVersion = version;
  }

  private computeReceipts() {
    const raw = read(this.computeFile);
    if (!object(raw)) throw Error('Invalid compute receipt ledger.');
    return raw as Record<string, ComputeReceipt>;
  }

  private evidenceDispatch() {
    const state = readOptional(this.policy.state);
    const active = state?.active;
    if (!state?.pause && typeof active?.case === 'string' && active.case && typeof active.dispatch === 'string' && active.dispatch.trim()) {
      return { case: active.case as string, dispatch: active.dispatch as string };
    }
  }

  evidenceTag(bot: string, room: string, body: string) {
    const policy = this.policy.executorEvidence;
    if (!policy || policy.room !== room || !policy.requesters.includes(bot) || !evidenceRun(body, policy.executor)) return;
    const dispatch = this.evidenceDispatch();
    if (dispatch) return dispatchTag(dispatch);
  }

  private evidenceCandidate(bot: string, event: MatrixEvent, executor: string): EvidenceCandidate | undefined {
    const { content, event_id: id, origin_server_ts: time } = event;
    if (event.type !== 'm.room.message' || !isEventId(id)
      || typeof time !== 'number' || !Number.isSafeInteger(time) || time <= 0 || typeof content?.body !== 'string') return;
    const relation = content['m.relates_to'];
    if (event.sender === bot) {
      const tag = content['riftjack.case_dispatch'];
      if (content.msgtype !== 'm.text' || relation?.rel_type === 'm.replace' || typeof tag !== 'string' || !/^[a-f0-9]{64}$/.test(tag)) return;
      const run = evidenceRun(content.body, executor);
      if (run) return { kind: 'request', id, time, tag, run };
    } else if (event.sender === executor) {
      const result = content['riftjack.executor_result'], mentions = content['m.mentions']?.user_ids;
      if (result?.reason === 'completed' && validId(result.jobId) && isEventId(result.request)
        && result.request !== id && relation?.rel_type === 'm.thread' && relation.event_id === result.request && Array.isArray(mentions) && mentions.includes(bot)) {
        return { kind: 'completion', id, time, request: result.request, job: result.jobId, body: content.body };
      }
    }
  }

  private rememberCompletion(request: string, completion: PendingCompletion, pending: Record<string, PendingCompletion[]>, policy: EvidencePolicy) {
    // Reclaim superseded dispatches. At either capacity limit, make space
    // occupied by an old route available to every currently allowed requester.
    const groups = Object.entries(pending);
    const count = pending[request]?.length ?? 0;
    const atLimit = count >= MAX_PENDING_COMPLETIONS || (!count && groups.length >= MAX_PENDING_REQUESTS);
    for (const [id, entries] of groups) {
      const current = entries.filter(entry => entry.case === completion.case && entry.dispatch === completion.dispatch &&
        (!atLimit || (entry.room === policy.room && entry.executor === policy.executor && policy.requesters.includes(entry.sender))));
      if (current.length) pending[id] = current;
      else delete pending[id];
    }
    const entries = pending[request] ?? [];
    if (entries.some(entry => entry.sender === completion.sender && entry.result.event === completion.result.event) ||
        entries.length >= MAX_PENDING_COMPLETIONS || (!entries.length && Object.keys(pending).length >= MAX_PENDING_REQUESTS)) return false;
    pending[request] = [...entries, completion];
    return true;
  }

  // True settles this event as a possible original. A policy hold leaves a
  // well-formed tagged request eligible for a later verified observation.
  async observeEvidence(bot: string, room: string, event: MatrixEvent, allowed: () => Promise<boolean>, awaiting?: (request: string) => boolean) {
    const policy = this.policy.executorEvidence;
    if (!policy || policy.room !== room || !policy.requesters.includes(bot) || (event.room_id !== undefined && event.room_id !== room)) return false;
    const candidate = this.evidenceCandidate(bot, event, policy.executor);
    const id = event.event_id;
    const knownOriginal = isEventId(id) && this.hasPending(id, false);
    if (!candidate && !knownOriginal) return true;
    if (!await allowed()) return false;
    let pending: Record<string, PendingCompletion[]> | undefined;
    let pendingChanged = false;
    const finish = (settled: boolean) => {
      if (pending && pendingChanged) this.savePendingCompletions(pending);
      return settled;
    };
    if (knownOriginal) {
      // The verified original can disprove a candidate even when its run is
      // untagged or stale. Keep compatible candidates through a temporary pause.
      pending = this.pendingCompletions();
      const entries = pending[id] ?? [];
      const keep = entries.filter(entry => {
        if (entry.room !== room || entry.sender !== bot) return true;
        const original = entry.executor === policy.executor ? candidate : this.evidenceCandidate(bot, event, entry.executor);
        return original?.kind === 'request' && original.tag === dispatchTag(entry) &&
          original.run.job === entry.job && original.time <= entry.result.ended;
      });
      if (keep.length !== entries.length) {
        if (keep.length) pending[id] = keep;
        else delete pending[id];
        pendingChanged = true;
      }
    }
    if (!candidate) return finish(true);
    const active = this.evidenceDispatch();
    if (!active) return finish(candidate.kind !== 'request');
    if (candidate.kind === 'request' && candidate.tag !== dispatchTag(active)) return finish(true);
    const scope = { ...active, room, executor: policy.executor, sender: bot };
    const request = candidate.kind === 'request' ? candidate.id : candidate.request;
    const records = this.computeReceipts();
    if (!pending && this.hasPending(request, true)) pending = this.pendingCompletions();
    const completion: PendingCompletion | undefined = candidate.kind === 'completion' ? { ...scope, job: candidate.job,
      result: { event: candidate.id, body: candidate.body.slice(0, MAX_COMPLETION_BODY), ended: candidate.time } } : undefined;
    const row = records[request] ?? (candidate.kind === 'request' ? { ...scope, started: candidate.time, ...candidate.run } : undefined);
    if (!row) {
      if (completion && (awaiting?.(request) || pending?.[request]?.some(entry => sameEvidenceScope(scope, entry)))) {
        pending ??= this.pendingCompletions();
        if (this.rememberCompletion(request, completion, pending, policy)) pendingChanged = true;
      }
      return finish(true);
    }
    if (!sameEvidenceScope(row, scope)) return finish(true);
    // Candidates are authenticated on arrival. Recheck their binding against
    // the actual request and current authority before exposing any result.
    const candidates = pending?.[request] ?? [];
    if (completion) candidates.push(completion);
    const first = !row.result && candidates.find(entry => sameEvidenceScope(row, entry) && row.job === entry.job &&
      Number.isSafeInteger(row.started) && row.started > 0 && entry.result.ended >= row.started);
    if (first) row.result = first.result;
    if (first || !Object.hasOwn(records, request)) {
      records[request] = row;
      writeLedger(this.computeFile, records, true);
    }
    // A restart between these writes sees the durable receipt and finishes cleanup.
    if (pending && Object.hasOwn(pending, request)) {
      delete pending[request];
      pendingChanged = true;
    }
    return finish(true);
  }

  private check(from: string, room: string, to: string, request: Handoff, records: Record<string, Receipt>) {
    const route = this.matchingRoute(request.phase, from, room, to);
    if (!route) throw new PublicError('Unauthorized case handoff route.');
    const current = read(this.policy.state);
    const active = current?.active;
    if (!active || active.case !== request.case || typeof active.dispatch !== 'string' || !active.dispatch.trim()) {
      throw new PublicError('No matching unpaused case dispatch.');
    }
    const revision = (phase: Phase, round?: 2) => {
      const id = slot(active.dispatch, phase, round), r = records[id];
      if (r && this.matchingRoute(phase, r.from, r.room, r.to) && (typeof r.event === 'string' || (round === undefined && r.event === undefined))
        && r.grant.id === id && r.grant.case === active.case && r.grant.phase === phase && r.grant.round === round && sha.test(r.grant.revision)) return r.grant.revision;
    };
    if ((route.requires && !revision(route.requires)) || (route.sameRevisionAs && revision(route.sameRevisionAs) !== request.revision)) {
      throw new PublicError('Handoff requires a confirmed predecessor in this dispatch with the configured revision.');
    }
    if (route.dispatchRevision && (!Object.hasOwn(active, route.dispatchRevision) || active[route.dispatchRevision] !== request.revision)) {
      throw new PublicError('Handoff revision differs from the active dispatch.');
    }
    if (request.round === 2 && (!active.followup || active.followup !== revision('revised-report'))) {
      throw new PublicError('The active dispatch must request follow-up on the first revised report.');
    }
    if (request.phase === 'correction' && request.revision !== (request.round === 2 ? active.followup : revision('report'))) throw new PublicError('Correction requires the submitted report revision.');
    if (request.phase === 'revised-report' && (!revision('correction', request.round) || request.revision === revision('report')
      || (request.round === 2 && request.revision === active.followup))) {
      throw new PublicError('A revised report requires a delivered correction and a new revision.');
    }
    if (current.pause) throw new CasePaused('Case dispatch is paused.');
    return slot(active.dispatch, request.phase, request.round);
  }

  private matches(r: Receipt, from: string, room: string, to: string, grant: Grant, textHash: string) {
    return r.from === from && r.room === room && r.to === to && r.textHash === textHash
      && r.grant.id === grant.id && r.grant.case === grant.case && r.grant.phase === grant.phase && r.grant.round === grant.round && r.grant.revision === grant.revision;
  }

  private entry(records: Record<string, Receipt>, from: string, room: string, to: string, request: Handoff,
    text: string, expectedId?: string): Receipt {
    if (!isHandoff(request)) throw new PublicError('Invalid report handoff.');
    const id = this.check(from, room, to, request, records);
    if (expectedId !== undefined && expectedId !== id) throw new PublicError('Case dispatch changed.');
    const grant = { ...request, id }, existing = records[id];
    if (existing) {
      if (!this.matches(existing, from, room, to, grant, hash(text))) throw new PublicError('Handoff already reserved with different content or revision.');
      return existing;
    }
    return { grant, from, room, to, textHash: hash(text), event: null };
  }

  prepare(from: string, room: string, to: string, request: Handoff, text: string) {
    return this.entry(this.receipts(), from, room, to, request, text);
  }

  reserve(from: string, room: string, to: string, request: Handoff, text: string, expectedId?: string) {
    const records = this.receipts(), entry = this.entry(records, from, room, to, request, text, expectedId);
    if (!records[entry.grant.id]) { records[entry.grant.id] = entry; this.save(records); }
    return entry;
  }

  recheck(entry: Receipt) {
    const records = this.receipts(), saved = records[entry.grant.id];
    if (!saved || !this.matches(saved, entry.from, entry.room, entry.to, entry.grant, entry.textHash)) {
      throw new PublicError('Case handoff reservation changed.');
    }
    if (this.check(entry.from, entry.room, entry.to, entry.grant, records) !== entry.grant.id) {
      throw new PublicError('Case dispatch changed.');
    }
  }

  confirm(id: string, event: string) {
    const records = this.receipts(), entry = records[id];
    if (!entry || !isEventId(event) || (entry.event && entry.event !== event)) {
      throw new Error('Invalid Matrix handoff confirmation.');
    }
    if (entry.event !== event) { entry.event = event; this.save(records); }
  }

  // Journal a decrypted, ledger-bound echo before sync checkpoints. Current authority
  // and access to both rooms are checked separately before exposing the notice.
  receive(room: string, to: string, event: MatrixEvent, target: BackgroundTarget) {
    const c = event.content, value = c?.[CASE_HANDOFF], mentions = c?.['m.mentions']?.user_ids;
    if (!object(value) || !c || event.type !== 'm.room.message' || !event.sender || !event.event_id
      || (event.room_id !== undefined && event.room_id !== room) || c.msgtype !== 'm.text' || typeof c.body !== 'string'
      || c['m.relates_to'] || c['m.mentions']?.room || !Array.isArray(mentions) || mentions.length !== 1 || mentions[0] !== to) return;
    const { id, ...request } = value;
    if (typeof id !== 'string' || !isHandoff(request)) return;
    const records = this.receipts();
    const entry = Object.hasOwn(records, id) ? records[id] : undefined;
    if (!entry || !this.matches(entry, event.sender, room, to, { ...request, id }, hash(c.body))
      || (entry.event && entry.event !== event.event_id) || entry.notified || entry.pending) return;
    // A matching echo confirms the historical transaction even after a route change.
    const activeRoute = this.matchingRoute(request.phase, event.sender, room, to);
    if (!activeRoute && entry.event) return;
    entry.event = event.event_id;
    if (activeRoute) entry.pending = { target, body: c.body };
    this.save(records);
  }

  private current(entry: Receipt, records: Record<string, Receipt>) {
    try { return this.check(entry.from, entry.room, entry.to, entry.grant, records) === entry.grant.id; }
    catch (error) { return error instanceof PublicError && !(error instanceof CasePaused) ? false : 'hold' as const; }
  }

  pendingRooms(to: string) {
    // The configuration is fixed for this process. An online pump visits
    // orphaned routes once, then only recipients with pending work read disk.
    if (this.reconciledRoutes && !this.pendingRecipients?.has(to)) return [];
    const records = this.receipts();
    const rooms = new Set<string>();
    let changed = false;
    for (const entry of Object.values(records)) {
      if (!entry.pending || (this.reconciledRoutes && entry.to !== to)) continue;
      const current = this.current(entry, records);
      if (current === false) {
        delete entry.pending;
        changed = true;
      } else if (current === true && entry.to === to) rooms.add(entry.room);
    }
    if (changed) this.save(records);
    else if (!this.pendingRecipients) this.indexPending(records);
    this.reconciledRoutes = true;
    return [...rooms];
  }

  publicationBaseline() { return Object.keys(this.receipts()); }
  publicationCoordinator() { return this.policy.coordinator; }
  publicationEvidence(to: string, id: string, target: BackgroundTarget) {
    const records = this.receipts(), entry = records[id], saved = entry?.deliveredTo;
    if (!saved || !entry.notified || !isEventId(entry.event) || entry.to !== to || this.current(entry, records) !== true ||
      !(['room','sender','thread','key','session'] as const).every(k => saved[k] === target[k])) return;
    const state = read(this.policy.state);
    if (state.pause || !state.active || state.active.case !== entry.grant.case || !sha.test(state.active.source)) return;
    return {...entry.grant, from:entry.from, to, room:entry.room, dispatch:String(state.active.dispatch), source:String(state.active.source)};
  }
  noticeRoom(to: string, id: string) {
    const entry = this.receipts()[id];
    if (entry?.to === to) return this.matchingRoute(entry.grant.phase, entry.from, entry.room, to)?.room;
  }

  validNotice(to: string, id: string) {
    try {
      const records: Record<string, Receipt> = read(this.ledger), entry = records[id];
      return !!entry && entry.to === to && this.current(entry, records);
    } catch { return 'hold' as const; }
  }

  // Called after checking live access to both rooms. No asynchronous work between
  // loading this snapshot and recording the idempotent background admission.
  deliverPending(to: string, target: BackgroundTarget, notify: (id: string, message: string) => void, room = this.room) {
    if (!this.pendingRoom(to, room)) return;
    const records = this.receipts();
    for (const entry of Object.values(records)) {
      if (entry.to !== to || entry.room !== room || !entry.pending) continue;
      const { target: saved, body } = entry.pending;
      const current = this.current(entry, records);
      if (current === 'hold') continue;
      if (current && saved.room === target.room && saved.sender === target.sender && saved.key === target.key &&
          saved.session === target.session && saved.thread === target.thread) {
        const message = 'Authenticated report handoff from ' + entry.from + ' in ' + entry.room + '\n' + JSON.stringify(entry.grant) + '\n' + body;
        try { notify(entry.grant.id, message); }
        catch (error) { if (error instanceof NotificationQueueFullError) return; throw error; }
        entry.deliveredTo = {...target};
        entry.notified = true;
      }
      delete entry.pending;
      this.save(records);
    }
  }
}

export function bindCaseNotices(client: MessageMatrixClient, registry: CaseHandoffs | undefined, links: ConversationLinks,
  bot: string, background: BackgroundTasks | undefined, allowed: (room: string, owner: string) => Promise<boolean>) {
  const agent = links.agent(bot);
  if (!registry || !agent || !background) return;
  const target = { room: agent.home, sender: agent.owner, session: agent.session,
    key: links.key(bot, agent.home, { sender: agent.owner }), ...(agent.thread && { thread: agent.thread }) };
  const notices = linkedCaseNotices(registry, bot, target, allowed,
    (id, text) => background.notify(id, target, text, { group: id, progress: false }, 'Report handoff'));
  const previous = client.protocol;
  client.protocol = async (room, event) => {
    if (event.content?.[CASE_HANDOFF] !== undefined) notices.receive(room, event);
    else return previous?.(room, event);
  };
  return notices;
}

// The sync path journals evidence; only the delivery path exposes it in the
// recipient's pinned home session. A transient access failure cannot lose an echo.
export function linkedCaseNotices(registry: CaseHandoffs, bot: string, target: BackgroundTarget,
  allowed: (room: string, owner: string) => Promise<boolean>, notify: (id: string, text: string) => void) {
  let flushing = false;
  return {
    receive(room: string, event: MatrixEvent) {
      registry.receive(room, bot, event, target);
    },
    async flush() {
      if (flushing) return;
      flushing = true;
      try {
        const checks = await Promise.allSettled(registry.pendingRooms(bot).map(async room => {
          if (await allowed(room, target.sender) && await allowed(target.room, target.sender)) {
            registry.deliverPending(bot, target, notify, room);
          }
        }));
        for (const check of checks) if (check.status === 'rejected') throw check.reason;
      } finally { flushing = false; }
    },
    valid: (id: string) => registry.validNotice(bot, id),
    sharedRoomAllowed: async (id: string) => {
      const room = registry.noticeRoom(bot, id);
      return !!room && await allowed(room, target.sender);
    },
  };
}

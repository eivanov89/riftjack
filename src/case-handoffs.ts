import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { NotificationQueueFullError, type BackgroundTasks, type BackgroundTarget } from './background-tasks.js';
import type { MatrixEvent } from './bridge.js';
import type { ConversationLinks } from './conversation-links.js';
import type { MessageMatrixClient } from './message-matrix-client.js';
import { PublicError } from './errors.js';

export const CASE_HANDOFF = 'riftjack.case_handoff';
export const phasePattern = '^[a-z][a-z0-9-]{0,47}$';
const phaseName = new RegExp(phasePattern);
type Phase = string;
export type Handoff = { case: string; phase: Phase; revision: string; round?: 2 };
class CasePaused extends PublicError {}
type Grant = Handoff & { id: string };
type Receipt = { grant: Grant; from: string; room: string; to: string; textHash: string; event?: string | null; notified?: boolean;
  pending?: { target: BackgroundTarget; body: string } };
type PhaseRule = {
  phase: string; from: string; to: string; room: string;
  requires?: string; sameRevisionAs?: string; dispatchRevision?: string;
};
type Policy = { coordinator: string; author: string; room: string; state: string; phases?: PhaseRule[]; reportRequires?: string };

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function read(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Case handoff data requires a single-link regular file.');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}
function readOptional(file: string) {
  try { return read(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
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
  constructor(private policy: Policy, private ledger: string) {
    if (!object(policy) || Object.keys(policy).some(key => !['state', 'coordinator', 'author', 'room', 'phases', 'reportRequires'].includes(key))
      || ![policy.coordinator, policy.author].every(id => typeof id === 'string' && /^@[^\s:]+:[^\s]+$/.test(id))
      || policy.coordinator === policy.author || typeof policy.room !== 'string' || !/^![^\s:]+:[^\s]+$/.test(policy.room)
      || typeof policy.state !== 'string' || !isAbsolute(policy.state)) throw new Error('Invalid case handoff configuration.');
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
    return registry;
  }

  assertOutsideWorkspace(workspace: string) {
    for (const file of [this.policy.state, this.ledger, join(dirname(this.ledger), 'case-handoffs.json')]) {
      operatorFileOutsideWorkspace(file, workspace, 'Case handoff files');
    }
  }

  get room() { return this.policy.room; }

  validateParticipants(linked: (id: string, room: string) => boolean) {
    for (const r of this.routes.values()) {
      if (!linked(r.from, r.room) || !linked(r.to, r.room)) throw new PublicError('Both handoff participants must be local linked agents with private notification support in their configured room.');
    }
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
    const temp = this.ledger + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(records), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, this.ledger); } finally { rmSync(temp, { force: true }); }
    this.indexPending(records);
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
    if (!entry || typeof event !== 'string' || !/^\$\S+$/.test(event) || (entry.event && entry.event !== event)) {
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

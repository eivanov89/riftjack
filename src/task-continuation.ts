import { botStoreFile, type BotStoreFile } from './bot-store-file.js';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { saveJson } from '../scripts/executor-storage.mjs';
import { PublicError } from './errors.js';
import type { BackgroundTarget } from './background-tasks.js';

export type TaskScope = Pick<BackgroundTarget, 'room' | 'sender' | 'key' | 'session' | 'thread'> & { bot: string; membership?: string };
export type Stage = { after: string; action: string; argv?: string[]; executor?: string; room?: string; recipient?: string; timeoutSeconds?: number };
export type TaskProfile = { stages: Stage[]; incarnation?: string };
export type Receipt = { scope: TaskScope; task: string; source: string; revision: string; outcome: string };
type Task = { id: string; scope: TaskScope; profile: string; authorization: string; branch: string;
  revision: string; source: string; cursor: number; revoked: boolean; failure?: string; noticeId?: string };
export type MembershipRecovery = {
  receipts: () => Iterable<string>;
  verify: (task: Pick<Task, 'scope' | 'profile' | 'branch' | 'revision'>, event: string) => Promise<string | undefined>;
};
export type TaskAction = Stage & Pick<Task, 'revision' | 'branch' | 'scope'> & { id: string; task: string; source: string };
export type AdmittedStage = Pick<TaskAction, 'id' | 'source' | 'revision'>;
export const maxTaskBranchLength = 200;
export const exactRevision = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
function validFeatureBranch(branch: string) {
  return branch.length <= maxTaskBranchLength && /^[a-zA-Z0-9][a-zA-Z0-9/_.-]*$/.test(branch) &&
    !branch.startsWith('refs/') && !['main','master','HEAD'].includes(branch) &&
    !branch.includes('..') && !branch.endsWith('.') &&
    branch.split('/').every(part => !!part && !part.startsWith('.') && !part.endsWith('.lock'));
}
export const sameTaskScope = (a: TaskScope, b: TaskScope) =>
  (['bot','room','sender','key','session','thread'] as const).every(k => a[k] === b[k]);
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const taskStageId = (id: string, cursor: number) => hash([id, cursor]);

function rememberAuthorization(authorizations: Map<string, TaskProfile>, profile: TaskProfile) {
  const id = hash([profile]);
  if (!authorizations.has(id)) authorizations.set(id, structuredClone(profile));
  return id;
}

export function readContinuationJournal(source: BotStoreFile, bot: string) {
  const {path, exists} = botStoreFile(source);
  const file = exists ? realpathSync(path) : path;
  const data = exists ? JSON.parse(readFileSync(file, 'utf8')) : {version:2, authorizations:{}, tasks:[]};
  return {file, exists, ...decodeContinuationJournal(data, bot)};
}

// The offline inventory reads from an already-verified file descriptor and
// needs the same v1 authorization normalization as the running connector.
export function decodeContinuationJournal(data: {
  version:number; tasks?:unknown; authorizations?:Record<string, TaskProfile>; generation?:string;
}, bot?: string) {
  const authorizations = new Map<string, TaskProfile>();
  let tasks: Task[];
  const invalid = () => new Error('Invalid continuation journal. Restore it before startup.');
  if (!Array.isArray(data?.tasks) || data.tasks.length > 1000) throw invalid();
  if (data.version === 1) {
    tasks = data.tasks.map((t: Omit<Task,'authorization'> & {authorization:TaskProfile}) => {
      if (!Array.isArray(t?.authorization?.stages)) throw invalid();
      return {...t, scope:{...t.scope, membership:undefined}, authorization:rememberAuthorization(authorizations, t.authorization)};
    });
  } else {
    if (data.version !== 2 || !data.authorizations || typeof data.authorizations !== 'object' ||
        Array.isArray(data.authorizations) || Object.keys(data.authorizations).length > data.tasks.length) throw invalid();
    for (const [id, profile] of Object.entries(data.authorizations as Record<string,TaskProfile>)) {
      if (!Array.isArray(profile?.stages) || hash([profile]) !== id) throw invalid();
      authorizations.set(id, profile);
    }
    tasks = data.tasks;
  }
  if (tasks.some(t => !t || typeof t.scope?.bot !== 'string' || (bot !== undefined && t.scope.bot !== bot) || !authorizations.has(t.authorization) ||
      !exactRevision(t.revision) || !Number.isSafeInteger(t.cursor) || t.cursor < 0 || t.cursor > authorizations.get(t.authorization)!.stages.length ||
      (t.scope.membership !== undefined && (typeof t.scope.membership !== 'string' || !t.scope.membership.startsWith('$') || t.scope.membership.length < 2)) ||
      typeof t.revoked !== 'boolean' || (t.noticeId !== undefined && (!t.revoked || typeof t.failure !== 'string' ||
        t.noticeId !== 'task-capacity:' + taskStageId(t.id, t.cursor))))) throw invalid();
  return {version:data.version, generation:data.generation, tasks, authorizations};
}

// One writer per bot, like the executor journal. Effects must journal the supplied
// operation ID before sending anything and reconcile identical retries by that ID.
export class ContinuationTasks {
  private tasks: Task[];
  private authorizations: Map<string, TaskProfile>;
  private storageError?: Error;
  private restoringMembership = false;
  private running = new Map<string, AbortController>();
  private file: string;
  constructor(file: BotStoreFile, private bot: string, private owner: string,
    private policy: (name: string) => TaskProfile | undefined, private checkStartCapacity?: () => void, private generation?: string, adoptLegacy = false) {
    const journal = readContinuationJournal(file, bot);
    this.file = journal.file;
    this.authorizations = journal.authorizations;
    this.tasks = journal.tasks;
    // Only the first enrolling launch may stamp an existing legacy journal.
    // The usual owner and profile checks still apply to every task it contains.
    const adopting = adoptLegacy && this.generation !== undefined && journal.generation === undefined;
    const withdrawn = !adopting && this.generation !== undefined && this.generation !== journal.generation;
    this.generation ??= journal.generation;
    if (journal.exists && (adopting || withdrawn || journal.version === 1 || this.tasks.some(t => !t.revoked && !this.authorized(t))))
      this.save(this.tasks.map(t => t.revoked || (!withdrawn && this.authorized(t)) ? t : {...t, revoked:true}));
  }
  private snapshot(task: Task) { return this.authorizations.get(task.authorization)!; }
  private save(tasks: Task[]) {
    if (this.storageError) throw this.storageError;
    try { saveJson(this.file, {version:2, generation:this.generation, authorizations:Object.fromEntries(this.authorizations), tasks}); }
    catch (cause) {
      this.storageError = new Error('Task journal write failed. Inspect storage and restart.', {cause});
      for (const controller of this.running.values()) controller.abort();
      throw this.storageError;
    }
    this.tasks = tasks;
  }
  // The final job can still be queued after the cursor reaches the end. Both
  // dispatch and receipt admission must retain the original owner's live grant.
  private authorized(t: Task) {
    return !this.storageError && !t.revoked && t.scope.sender === this.owner &&
      typeof t.branch === 'string' && validFeatureBranch(t.branch) && isDeepStrictEqual(this.snapshot(t), this.policy(t.profile));
  }
  private current(t: Task) {
    return !!t.scope.membership && t.cursor < this.snapshot(t).stages.length && this.authorized(t);
  }
  waiting() {
    return this.tasks.filter(t => this.current(t)).map(({id,scope,source,revision,cursor}) =>
      ({id,scope,source,revision,cursor}));
  }
  start(scope: TaskScope, event: string, profile: string, revision: string, branch: string, source: string) {
    const authorization = this.policy(profile);
    if (!authorization || scope.bot !== this.bot || scope.sender !== this.owner || !scope.room || !scope.session || !scope.key ||
      !event || !source || !exactRevision(revision) || !validFeatureBranch(branch)) {
      throw new PublicError('Expected an enabled task profile, owner session, feature branch and full revision.');
    }
    if (!scope.membership?.startsWith('$') || scope.membership.length < 2)
      throw new PublicError('Send a fresh task start in the current room membership.');
    const id = hash([this.bot, event]);
    const prior = this.tasks.find(t => t.id === id);
    if (prior) return id;
    this.revokeMatching(t => t.scope.room === scope.room && t.scope.membership !== scope.membership &&
      (!!t.scope.membership || sameTaskScope(t.scope, scope)));
    if (this.tasks.length >= 1000) throw new PublicError('Task journal is full.');
    if (this.tasks.some(t => sameTaskScope(t.scope, scope) && !t.revoked && t.cursor < this.snapshot(t).stages.length))
      throw new PublicError('Close the existing continuation task in this conversation first.');
    this.checkStartCapacity?.();
    this.save([...this.tasks, {id, scope, profile, authorization:rememberAuthorization(this.authorizations, authorization), branch, revision, source, cursor:0, revoked:false}]);
    return id;
  }
  // Starts append to the journal. Completion and revocation update records
  // in place, so one task ID bounds the history even after a restart.
  lastTaskInRoom(room: string) {
    for (let i = this.tasks.length - 1; i >= 0; --i) {
      const task = this.tasks[i];
      if (task.scope.room === room && !task.revoked) return task.id;
    }
  }
  revoke(scope: TaskScope, throughTask?: string) {
    const last = throughTask === undefined ? this.tasks.length - 1 :
      this.tasks.findIndex(t => t.id === throughTask && t.scope.room === scope.room);
    return this.revokeMatching((t, i) => i <= last && sameTaskScope(t.scope, scope));
  }
  revokeRooms(rooms: ReadonlySet<string>) {
    return this.revokeMatching(t => rooms.has(t.scope.room));
  }
  private revokeMatching(match: (task: Task, index: number) => boolean) {
    const matches = new Set(this.tasks.filter((t, i) => !t.revoked && match(t, i)));
    if (!matches.size) return false;
    this.save(this.tasks.map(t => matches.has(t) ? {...t, revoked:true} : t));
    for (const t of matches) this.running.get(t.id)?.abort();
    return true;
  }
  drainFailureNotices(deliver: (id: string, target: TaskScope, text: string) => boolean) {
    if (this.storageError) throw this.storageError;
    let firstError: unknown;
    for (const task of this.tasks) {
      if (!task.noticeId) continue;
      try {
        if (task.scope.sender === this.owner &&
            !deliver(task.noticeId, task.scope, 'Task ' + task.id + ' stopped. ' + task.failure)) continue;
      } catch (error) { firstError ??= error; continue; }
      this.save(this.tasks.map(t => t === task ? {...t, noticeId:undefined} : t));
    }
    if (firstError) throw firstError;
  }
  permitsJob(id: string, scope: TaskScope, stage?: AdmittedStage) {
    const task = this.tasks.find(t => t.id === id);
    if (!task?.scope.membership || !sameTaskScope(task.scope, scope) || !this.authorized(task)) return false;
    // Admission writes the executor job first. Until the cursor commits its
    // source, only the workflow may recover that job by its stable request ID.
    return !stage || (task.cursor > 0 && task.source === stage.source && task.revision === stage.revision &&
      stage.id === taskStageId(id, task.cursor - 1));
  }
  confirmMembership(id: string, scope: TaskScope, membership: string | undefined) {
    if (!membership || !this.permitsJob(id, scope)) return false;
    const task = this.tasks.find(t => t.id === id)!;
    if (task.scope.membership === membership) return true;
    this.revokeMatching(t => t === task);
    return false;
  }
  async restoreMemberships({receipts, verify}: MembershipRecovery) {
    if (this.restoringMembership) return;
    const unbound = this.tasks.filter(t => !t.scope.membership && this.authorized(t));
    if (!unbound.length) return;
    this.restoringMembership = true;
    try {
      const originals = new Map(Array.from(receipts(), event => [hash([this.bot, event]), event]));
      let firstError: unknown;
      for (const task of unbound) {
        try {
          const event = task.source.startsWith('$') && hash([this.bot, task.source]) === task.id ? task.source : originals.get(task.id);
          const membership = event ? await verify(task, event) : undefined;
          // A close or a new owner start may have retired this task during the read.
          if (!this.tasks.includes(task) || !this.authorized(task)) continue;
          this.save(this.tasks.map(t => t !== task ? t : membership ? {...t, scope:{...t.scope, membership}} : {...t, revoked:true}));
        } catch (error) { firstError ??= error; }
      }
      if (firstError) throw firstError;
    } finally { this.restoringMembership = false; }
  }
  async advance(scope: TaskScope, id: string, source: string, verify: (source: string) => Receipt | undefined,
    perform: (request: TaskAction, signal: AbortSignal) => Promise<{source: string; revision: string} | {failure: string}>,
    roomAllowed?: () => Promise<boolean>) {
    const task = this.tasks.find(t => t.id === id);
    if (!task || !this.current(task) || this.running.has(id) || task.source !== source || !sameTaskScope(task.scope, scope)) return false;
    const stage = this.snapshot(task).stages[task.cursor];
    const receipt = verify(source);
    if (!receipt || receipt.source !== source || receipt.task !== id || receipt.outcome !== stage.after ||
      receipt.revision !== task.revision || !sameTaskScope(receipt.scope, scope)) return false;
    const controller = new AbortController();
    this.running.set(id, controller);
    try {
      // Only a matching receipt needs a live room check. Reserve the stage so
      // timer ticks share that decision while the homeserver is responding.
      if (roomAllowed && (!await roomAllowed() || controller.signal.aborted || !this.current(task))) return false;
      const stageId = taskStageId(id, task.cursor);
      const result = await perform({...stage, scope: task.scope, task:id, id:stageId, branch:task.branch,
        revision:task.revision, source}, controller.signal);
      if (controller.signal.aborted || !this.current(task)) return false;
      if ('failure' in result) {
        this.save(this.tasks.map(t => t === task ? {...t, revoked:true, failure:result.failure, noticeId:'task-capacity:' + stageId} : t));
        return false;
      }
      if (!result.source || !exactRevision(result.revision)) throw Error('Invalid continuation action result.');
      if (stage.action === 'supervised_run' && result.revision !== task.revision)
        throw new Error('A supervised executor job must retain the authorized revision.');
      this.save(this.tasks.map(t => t === task ? {...t, ...result, cursor:t.cursor + 1} : t));
      return true;
    } finally { this.running.delete(id); }
  }
}

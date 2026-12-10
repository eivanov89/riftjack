import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { saveJson } from '../scripts/executor-storage.mjs';
import { PublicError } from './errors.js';
import type { BackgroundTarget } from './background-tasks.js';

export type TaskScope = Pick<BackgroundTarget, 'room' | 'sender' | 'key' | 'session' | 'thread'> & { bot: string };
export type TaskDestination = { repository: string; remote: string; url: string; branch: string; base: string };
export type Stage = { destination?: TaskDestination; after: string; action: string; argv?: string[]; executor?: string; room?: string; recipient?: string; timeoutSeconds?: number };
export type TaskProfile = { stages: Stage[] };
export type Receipt = { scope: TaskScope; task: string; source: string; revision: string; outcome: string; delivery?: string };
type Task = { id: string; scope: TaskScope; profile: string; authorization: TaskProfile; branch: string;
  revision: string; source: string; outcome?: string; cursor: number; revoked: boolean };
export type TaskAction = Stage & Pick<Task, 'revision' | 'branch' | 'scope'> & { id: string; task: string; source: string };
export const exactRevision = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
export const sameTaskScope = (a: TaskScope, b: TaskScope) =>
  (['bot','room','sender','key','session','thread'] as const).every(k => a[k] === b[k]);
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// One writer per bot, like the executor journal. Effects must journal the supplied
// operation ID before sending anything and reconcile identical retries by that ID.
export class ContinuationTasks {
  private tasks: Task[];
  private storageError?: Error;
  private running = new Map<string, AbortController>();
  constructor(private file: string, private bot: string, private owner: string,
    private policy: (name: string) => TaskProfile | undefined) {
    const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {version:1, tasks:[]};
    if (data.version !== 1 || !Array.isArray(data.tasks) || data.tasks.length > 1000 ||
      data.tasks.some((t: Task) => !t || t.scope?.bot !== bot || !Array.isArray(t.authorization?.stages) ||
        !exactRevision(t.revision) || !Number.isSafeInteger(t.cursor) || t.cursor < 0 || t.cursor > t.authorization.stages.length ||
        typeof t.revoked !== 'boolean')) throw Error('Invalid continuation journal. Restore it before startup.');
    this.tasks = data.tasks;
    if (this.tasks.some(t => !t.revoked && !isDeepStrictEqual(t.authorization, this.policy(t.profile))))
      this.save(this.tasks.map(t => isDeepStrictEqual(t.authorization, this.policy(t.profile)) ? t : {...t, revoked:true}));
  }
  private save(tasks: Task[]) {
    if (this.storageError) throw this.storageError;
    try { saveJson(this.file, {version:1, tasks}); }
    catch (cause) {
      this.storageError = new PublicError('Task journal write failed. Inspect storage and restart.', {cause});
      for (const controller of this.running.values()) controller.abort();
      throw this.storageError;
    }
    this.tasks = tasks;
  }
  private current(t: Task) {
    return !this.storageError && !t.revoked && t.cursor < t.authorization.stages.length && t.scope.sender === this.owner &&
      isDeepStrictEqual(t.authorization, this.policy(t.profile));
  }
  waiting() {
    return this.tasks.filter(t => this.current(t)).map(t => ({id:t.id,scope:t.scope,source:t.source,revision:t.revision,cursor:t.cursor,
      action:t.authorization.stages[t.cursor].action, outcome:t.outcome}));
  }
  start(scope: TaskScope, event: string, profile: string, revision: string, branch: string, source: string) {
    const authorization = this.policy(profile);
    if (!authorization || scope.bot !== this.bot || scope.sender !== this.owner || !scope.room || !scope.session || !scope.key ||
      !event || !source || !exactRevision(revision) || !/^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,199}$/.test(branch) ||
      branch.includes('..') || branch.startsWith('refs/') || ['main','master','HEAD'].includes(branch)) {
      throw new PublicError('Expected an enabled task profile, owner session, feature branch and full revision.');
    }
    const id = hash([this.bot, event]);
    const prior = this.tasks.find(t => t.id === id);
    if (prior) return id;
    if (this.tasks.length >= 1000) throw new PublicError('Task journal is full.');
    if (this.tasks.some(t => sameTaskScope(t.scope, scope) && !t.revoked && t.cursor < t.authorization.stages.length))
      throw new PublicError('Close the existing continuation task in this conversation first.');
    const previous = this.tasks.map(t => sameTaskScope(t.scope, scope) ? {...t, revoked:true} : t);
    this.save([...previous, {id, scope, profile, authorization:structuredClone(authorization), branch, revision, source, cursor:0, revoked:false}]);
    return id;
  }
  revoke(scope: TaskScope) {
    const matches = this.tasks.filter(t => sameTaskScope(t.scope, scope) && !t.revoked);
    if (!matches.length) return false;
    this.save(this.tasks.map(t => matches.includes(t) ? {...t, revoked:true} : t));
    for (const t of matches) this.running.get(t.id)?.abort();
    return true;
  }
  permitsJob(id: string) {
    const task = this.tasks.find(t => t.id === id);
    return !this.storageError && !!task && !task.revoked && task.scope.sender === this.owner && isDeepStrictEqual(task.authorization, this.policy(task.profile));
  }
  async advance(scope: TaskScope, id: string, source: string, verify: (source: string) => Receipt | undefined,
    perform: (request: TaskAction, signal: AbortSignal) => Promise<{source: string; revision: string; outcome?: string}>) {
    const task = this.tasks.find(t => t.id === id);
    if (!task || !this.current(task) || this.running.has(id) || task.source !== source || !sameTaskScope(task.scope, scope)) return false;
    const stage = task.authorization.stages[task.cursor];
    const receipt = verify(source);
    if (!receipt || receipt.source !== source || receipt.task !== id || receipt.outcome !== stage.after ||
      receipt.revision !== task.revision || !sameTaskScope(receipt.scope, scope)) return false;
    const controller = new AbortController();
    this.running.set(id, controller);
    try {
      const result = await perform({...stage, scope: task.scope, task:id, id:hash([id,task.cursor]), branch:task.branch,
        revision:task.revision, source}, controller.signal);
      if (controller.signal.aborted || !this.current(task)) return false;
      if (!result.source || !exactRevision(result.revision)) throw Error('Invalid continuation action result.');
      this.save(this.tasks.map(t => t === task ? {...t, ...result, outcome:result.outcome, cursor:t.cursor + 1} : t));
      return true;
    } finally { this.running.delete(id); }
  }
}

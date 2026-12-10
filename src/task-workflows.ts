import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { saveJson } from '../scripts/executor-storage.mjs';
import type { TaskPublication } from './publish.js';
import type { BackgroundTarget } from './background-tasks.js';
import { PublicError } from './errors.js';
import type { ExecutorClientPolicy } from './executor-clients.js';
import type { ExecutorJobs } from './executor-jobs.js';
import { ContinuationTasks, type TaskProfile, type TaskScope } from './task-continuation.js';

export class TaskWorkflows {
  private intents: string;
  private journal: ContinuationTasks;
  constructor(file: string, private bot: string, owner: string, private profiles: Map<string, TaskProfile>,
    policy: ExecutorClientPolicy | undefined, private sessionValid: (target: BackgroundTarget) => boolean,
    private publish?: (request:TaskPublication, scope:TaskScope, signal:AbortSignal, recovery:{prepared():boolean; record():void},
      authorize:() => Promise<void>) => Promise<void>) {
    this.intents = join(dirname(file),'task-publications');
    this.journal = new ContinuationTasks(file, bot, owner, name => {
      const profile = profiles.get(name);
      if (!profile) return;
      const stages = [];
      for (const stage of profile.stages) {
        if (stage.action === 'audited_publish' && !this.publish) return;
        if (stage.action !== 'supervised_run') { stages.push(stage); continue; }
        const route = policy?.routes.get(stage.executor!);
        if (!route) return;
        stages.push({...stage, room:route.room, recipient:route.recipient});
      }
      return {stages};
    });
  }
  permitsJob(id: string, target: BackgroundTarget) {
    return this.sessionValid(target) && this.journal.permitsJob(id);
  }
  private scope(target: BackgroundTarget): TaskScope {
    const {room,sender,thread,key,session} = target;
    return {bot:this.bot, room, sender, ...(thread && {thread}), key, session};
  }
  revoke(target: BackgroundTarget) { return this.journal.revoke(this.scope(target)); }
  command(prompt: string, target: BackgroundTarget, event: string) {
    if (!this.sessionValid(target)) throw new PublicError('Task session has expired.');
    if (prompt === '!task profiles') return JSON.stringify(Object.fromEntries(this.profiles), null, 2);
    if (['!task pause','!task close'].includes(prompt)) return this.revoke(target) ? 'Task continuation revoked.' : 'No task to revoke.';
    const match = /^!task start (\S+) (\S+) ([a-f0-9]+)$/.exec(prompt);
    if (!match) throw new PublicError('Use !task profiles, !task start PROFILE BRANCH FULL_SHA, !task pause or !task close.');
    const [, profile, branch, revision] = match;
    const id = this.journal.start(this.scope(target), event, profile, revision, branch, event);
    return 'Started task ' + id + ' with profile ' + profile + ' at ' + revision + '.';
  }
  async branch(jobs: ExecutorJobs, input: unknown, target: BackgroundTarget, delivery: string, signal: AbortSignal,
    publish: (expectedTip: string, signal: AbortSignal) => Promise<string>) {
    const {action, branch, head} = (input ?? {}) as Record<string, unknown>;
    let result: string | undefined;
    for (const t of this.journal.waiting()) {
      if (action !== t.action || !this.sessionValid(target)) continue;
      const used = await this.journal.advance(this.scope(target), t.id, t.source, source => {
        const receipt = jobs.taskReceipt(source);
        return receipt?.delivery === delivery ? receipt : undefined;
      }, async (request, revoked) => {
        if (branch !== request.branch || typeof head !== 'string' || (action === 'finish_task_branch' && head !== request.revision))
          throw new PublicError('Task branch or revision differs from the authorized operation.');
        const lifetime = AbortSignal.any([signal, revoked]);
        lifetime.throwIfAborted();
        result = await publish(request.revision, lifetime);
        return {source:request.id, revision:head, outcome:'branch_updated'};
      });
      if (used && result !== undefined) return result;
    }
    throw new PublicError('No verified task receipt authorizes this branch operation.');
  }
  async pump(jobs: ExecutorJobs) {
    for (const t of this.journal.waiting()) {
      if (!this.sessionValid(t.scope)) { this.journal.revoke(t.scope); continue; }
      if (t.action === 'publish_task_branch' || t.action === 'finish_task_branch') continue;
      await this.journal.advance(t.scope, t.id, t.source, source => t.cursor === 0 || t.outcome === 'branch_updated' ?
        {scope:t.scope, task:t.id, source, revision:t.revision, outcome:t.outcome ?? 'owner'} : jobs.taskReceipt(source),
        async (request,signal) => {
          if (request.action === 'supervised_run') return {source:jobs.taskRun(request), revision:request.revision};
          const dest = request.destination;
          if (!dest || !this.publish || request.action !== 'audited_publish') throw new PublicError('Unknown task action.');
          const publication = {...dest, branch:dest.branch === '{branch}' ? request.branch : dest.branch, head:request.revision};
          const file = join(this.intents, request.id + '.json');
          const authorize = async () => {
            signal.throwIfAborted();
            if (!this.permitsJob(t.id,t.scope) || !jobs.taskReceipt(t.source)) throw new PublicError('Publication receipt expired.');
          };
          try {
            await this.publish(publication,t.scope,signal,{
              prepared:() => existsSync(file) && readFileSync(file,'utf8') === JSON.stringify(publication),
              record:() => { mkdirSync(this.intents,{recursive:true, mode:0o700}); saveJson(file,publication); },
            }, authorize);
          } catch (error) {
            this.revoke(t.scope);
            throw error;
          }
          return {source:request.id, revision:request.revision};
        });
    }
  }
}

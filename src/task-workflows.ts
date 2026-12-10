import type { BackgroundTarget } from './background-tasks.js';
import { PublicError } from './errors.js';
import type { ExecutorClientPolicy } from './executor-clients.js';
import type { ExecutorJobs } from './executor-jobs.js';
import { ContinuationTasks, type TaskProfile, type TaskScope } from './task-continuation.js';

export class TaskWorkflows {
  private journal: ContinuationTasks;
  constructor(file: string, private bot: string, owner: string, private profiles: Map<string, TaskProfile>,
    policy: ExecutorClientPolicy | undefined, private sessionValid: (target: BackgroundTarget) => boolean) {
    this.journal = new ContinuationTasks(file, bot, owner, name => {
      const profile = profiles.get(name);
      if (!profile) return;
      const stages = [];
      for (const stage of profile.stages) {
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
  async pump(jobs: ExecutorJobs) {
    for (const t of this.journal.waiting()) {
      if (!this.sessionValid(t.scope)) { this.journal.revoke(t.scope); continue; }
      await this.journal.advance(t.scope, t.id, t.source, source => t.cursor === 0 ?
        {scope:t.scope, task:t.id, source, revision:t.revision, outcome:'owner'} : jobs.taskReceipt(source),
        async request => ({source:jobs.taskRun(request), revision:request.revision}));
    }
  }
}

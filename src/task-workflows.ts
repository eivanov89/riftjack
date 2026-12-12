import type { BotStoreFile } from './bot-store-file.js';
import type { BackgroundTarget } from './background-tasks.js';
import { PublicError } from './errors.js';
import type { ExecutorJobs } from './executor-jobs.js';
import { ContinuationTasks, type AdmittedStage, type MembershipRecovery, type TaskProfile, type TaskScope } from './task-continuation.js';

export function closesTask(prompt: string) {
  return prompt === '!task pause' || prompt === '!task close';
}

export class TaskWorkflows {
  private journal: ContinuationTasks;
  constructor(file: BotStoreFile, private bot: string, owner: string, private profiles: Map<string, TaskProfile>,
    private sessionValid: (target: BackgroundTarget) => boolean, checkStartCapacity?: () => void, generation?: string,
    grantCurrent: () => boolean = () => true) {
    this.journal = new ContinuationTasks(file, bot, owner, name => grantCurrent() ? profiles.get(name) : undefined, checkStartCapacity, generation);
  }
  permitsJob(id: string, target: BackgroundTarget, stage?: AdmittedStage) {
    return this.sessionValid(target) && this.journal.permitsJob(id, this.scope(target), stage);
  }
  confirmMembership(id: string, target: BackgroundTarget, membership: string | undefined) {
    return this.sessionValid(target) && this.journal.confirmMembership(id, this.scope(target), membership);
  }
  private scope(target: BackgroundTarget & {membership?: string}): TaskScope {
    const {room,sender,thread,key,session} = target;
    return {bot:this.bot, room, sender, ...(thread && {thread}), key, session, ...(target.membership && {membership:target.membership})};
  }
  lastTaskInRoom(room: string) { return this.journal.lastTaskInRoom(room); }
  revoke(target: BackgroundTarget, throughTask?: string) { return this.journal.revoke(this.scope(target), throughTask); }
  revokeRooms(rooms: ReadonlySet<string>) { this.journal.revokeRooms(rooms); }
  private listProfiles(page: number) {
    const text = JSON.stringify(Object.fromEntries(Array.from(this.profiles, ([name, {stages}]) => [name, {stages}])), null, 2);
    // Bound each chat response below the text formatter limit, including surrogate pairs.
    const points = Array.from(text);
    const pageSize = 24_000;
    const pages = Math.ceil(points.length / pageSize);
    if (!Number.isSafeInteger(page) || page < 1 || page > pages) {
      throw new PublicError('Choose a task profile page from 1 to ' + pages + '.');
    }
    const start = (page - 1) * pageSize;
    const content = points.slice(start, start + pageSize).join('');
    return page === pages ? content : content + '\n\nContinue with !task profiles ' + (page + 1);
  }
  command(prompt: string, target: BackgroundTarget & {membership?: string}, event: string) {
    if (!this.sessionValid(target)) throw new PublicError('Task session has expired.');
    const listing = /^!task profiles(?: ([1-9]\d*))?$/.exec(prompt);
    if (listing) return this.listProfiles(Number(listing[1] ?? 1));
    if (closesTask(prompt)) return this.revoke(target) ? 'Task continuation revoked.' : 'No task to revoke.';
    const match = /^!task start (\S+) (\S+) ([a-f0-9]+)$/.exec(prompt);
    if (!match) throw new PublicError('Use !task profiles [PAGE], !task start PROFILE BRANCH FULL_SHA, !task pause or !task close.');
    const [, profile, branch, revision] = match;
    const id = this.journal.start(this.scope(target), event, profile, revision, branch, event);
    return 'Started task ' + id + ' with profile ' + profile + ' at ' + revision + '.';
  }
  async pump(jobs: ExecutorJobs, controlsSynced = () => true, recovery?: MembershipRecovery) {
    let firstFailure: unknown;
    if (controlsSynced() && recovery) {
      try { await this.journal.restoreMemberships(recovery); } catch (error) { firstFailure = error; }
    }
    for (const t of this.journal.waiting()) {
      try {
        if (!this.sessionValid(t.scope)) { this.journal.revoke(t.scope); continue; }
        if (!controlsSynced()) continue;
        const receipt = t.cursor === 0 ? {scope:t.scope, task:t.id, source:t.source, revision:t.revision, outcome:'owner'} : jobs.taskReceipt(t.source);
        await this.journal.advance(t.scope, t.id, t.source, () => receipt, async request => jobs.taskRun(request),
          async () => await jobs.taskRoomAllowed(t.id, t.scope) && controlsSynced());
      } catch (error) {
        firstFailure ??= error;
      }
    }
    this.journal.drainFailureNotices((id, scope, text) =>
      !this.sessionValid(scope) || jobs.tryNotify(id, {...scope, taskNotice:true}, text));
    if (firstFailure) throw firstFailure;
  }
}

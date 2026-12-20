import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { criticalWrite } from './disk-ballast.js';
import { PublicError } from './errors.js';
import type { ExecutorJobs } from './executor-jobs.js';
import { taskBranchBuilds, type TaskBuildGrant } from './task-branch-build.js';
import { InvalidTaskRevision, PushNotStarted, TaskBranchConflict, taskBranchGit } from './task-branch-git.js';

export type TaskBranchGrant = TaskBuildGrant & {
  repository: string; destination: string; branch: string; base: string; initial: string;
  expiresAt: number; maxFixes: number;
};
type Assignments = {
  // Host-verified connector identity, unavailable without caller isolation.
  isolatedBot(): string | undefined;
  current(task: string): TaskBranchGrant | undefined;
  suspend(task: string): void;
};
export type TaskBranchHost = Assignments & { jobs: ExecutorJobs };
type Build = { head: string; jobId: string };
type Prepare = (failedHead: string) => Promise<string>;

// The trusted host supplies both the original assignment and a live lookup.
// Neither a chat message nor an executor receipt can construct a grant here.
export function openTaskBranch(directory: string, grant: TaskBranchGrant, host: TaskBranchHost) {
  const snapshot = { ...grant }, jobs = host.jobs;
  // A handle tied to a retired in-memory journal must not publish or admit work.
  return new TaskBranch(directory, snapshot, {
    isolatedBot: () => host.isolatedBot(),
    current: task => host.jobs === jobs ? host.current(task) : undefined,
    suspend: task => host.suspend(task),
  }, taskBranchGit(snapshot.repository, snapshot.destination), taskBranchBuilds(jobs, snapshot));
}

type Revision = { head: string; expected: string | null; fixes: number; requestId: string; trigger?: string };
type Step = Revision & (
  | { phase: 'prepared' | 'pushing' | 'confirming' }
  | { phase: 'blocked'; jobId?: string }
  | { phase: 'closed'; jobId?: string; finalTip: string | null }
  | { phase: 'building' | 'preparing'; jobId: string }
);
type Save = (step: Step) => void;

export class TaskBranchBusyError extends PublicError {
  override readonly name = 'TaskBranchBusyError';
}

function binding(grant: TaskBranchGrant) {
  // A missing thread and an explicitly undefined thread describe the same DM.
  const { thread, ...rest } = grant;
  return thread === undefined ? rest : { ...rest, thread };
}

// One trusted store per host. Retain the SQLite writer lock across awaits
// while committing each intent separately, before the corresponding effect.
type Operation<T> = (step: Step | undefined, save: Save) => Promise<T>;
async function withBinding<T>(directory: string, grant: TaskBranchGrant, run: Operation<T>): Promise<T> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'task-branches.sqlite'));
  try {
    try {
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;');
    } catch (cause) {
      const code = (cause as { errcode?: number }).errcode;
      if (code === 5 || code === 6) throw new TaskBranchBusyError('Task writer busy. Retry after it exits.', { cause });
      throw cause;
    }
    db.exec(`CREATE TABLE IF NOT EXISTS branches (
        task TEXT PRIMARY KEY, destination TEXT NOT NULL, branch TEXT NOT NULL,
        binding TEXT NOT NULL, step TEXT NOT NULL, UNIQUE(destination, branch)
      );
      COMMIT;`);
    const { task, destination, branch } = grant;
    const row = db.prepare('SELECT binding, step FROM branches WHERE task = ?').get(task);
    if (row && !isDeepStrictEqual(JSON.parse(String(row.binding)), grant)) {
      throw new PublicError('The recorded task belongs to a different assignment.');
    }
    const save = db.prepare(`INSERT INTO branches VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task) DO UPDATE SET step = excluded.step`);
    return await run(row && JSON.parse(String(row.step)), step => {
      save.run(task, destination, branch, JSON.stringify(grant), JSON.stringify(step));
    });
  } finally { db.close(); }
}

// Private host maintenance after the operator has reconciled outstanding work.
// This entry point needs neither a live session nor an executor route.
export async function closeAbandonedTaskBranch(directory: string, original: TaskBranchGrant, observed: string | null) {
  const grant = binding(original);
  return withBinding(directory, grant, async (step, save) => {
    if (!step || step.phase === 'closed') throw new PublicError('Expected an open binding.');
    const git = taskBranchGit(grant.repository, grant.destination);
    if (await git.tip('refs/heads/' + grant.branch) !== observed) throw new PublicError('Reconcile the remote tip first.');
    save({ ...step, phase: 'closed', finalTip: observed });
  });
}

export class TaskBranch {
  private readonly grant: TaskBranchGrant;
  private readonly ref: string;

  constructor(private directory: string, grant: TaskBranchGrant, private assignments: Assignments,
    private git: ReturnType<typeof taskBranchGit>, private builds: ReturnType<typeof taskBranchBuilds>) {
    if (!grant.task || !grant.session || !grant.owner || !grant.bot || !grant.room ||
        !Number.isSafeInteger(grant.maxFixes) || grant.maxFixes < 0 || !Number.isSafeInteger(grant.expiresAt) ||
        !/^build\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(grant.branch)) {
      throw new PublicError('Expected one task, session, expiry, fix limit and exact build branch.');
    }
    this.grant = binding(grant);
    this.ref = 'refs/heads/' + grant.branch;
  }

  private check = () => {
    if (this.assignments.isolatedBot() !== this.grant.bot) {
      throw new PublicError('Task publication requires an isolated caller for the assigned bot.');
    }
    const current = this.assignments.current(this.grant.task);
    if (!current || !isDeepStrictEqual(this.grant, binding(current)) || Date.now() >= this.grant.expiresAt) {
      throw new PublicError('Task assignment expired, paused or changed. Ask the owner before continuing.');
    }
  };

  private async locked<T>(run: Operation<T>) {
    this.check();
    return withBinding(this.directory, this.grant, (step, save) => {
      let bound = !!step;
      return run(step, next => {
        try {
          criticalWrite(() => save(next));
          bound = true;
        } catch (cause) {
          if (!bound) throw cause; // Initial binding failed before any effect.
          // An old intent may now omit a known outcome. Stop retries at the
          // independent assignment source while still holding the writer lock.
          this.assignments.suspend(this.grant.task);
          throw new PublicError('Task storage failed. Reconcile with the operator before continuing.', { cause });
        }
      });
    });
  }

  private conflict(step: Step, save: Save): never {
    save({ ...step, phase: 'blocked' });
    throw new PublicError('Unexpected task branch tip. Reconcile with the owner before further publication.');
  }

  // Check again after the synchronous journal write. A denial here is
  // definitive: the effect has not started, so restore the last known fact.
  private begin(previous: Step, intent: Step, save: Save) {
    this.check();
    save(intent);
    try { this.check(); }
    catch (error) { save(previous); throw error; }
  }

  private async publish(step: Step, save: Save): Promise<Build> {
    this.check();
    try {
      await this.git.push(this.ref, step.expected, step.head,
        () => this.begin(step, { ...step, phase: 'pushing' }, save));
    } catch (error) {
      if (error instanceof InvalidTaskRevision) save({ ...step, phase: 'blocked' });
      if (error instanceof PushNotStarted) save(step);
      if (!(error instanceof TaskBranchConflict)) throw error;
      // Only a previously dispatched update can still be landing during a retry.
      if (step.phase !== 'pushing' || !error.atTarget) this.conflict(step, save);
    }
    // A positive acknowledgement rules out another push, even if the
    // confirmation read fails or the owner subsequently restores the old tip.
    const acknowledged: Step = { ...step, phase: 'confirming' };
    save(acknowledged);
    return this.recover(acknowledged, save);
  }

  private receipt(step: Step) {
    const job = this.builds.find(step.requestId, step.head);
    if (step.phase === 'building' && job?.id !== step.jobId) {
      throw new PublicError('Missing or changed build receipt. Reconcile with the operator.');
    }
    return job;
  }

  private async recover(step: Step, save: Save): Promise<Build> {
    if (step.phase === 'prepared') return this.publish(step, save);
    if (step.phase !== 'pushing' && step.phase !== 'confirming' && step.phase !== 'building') {
      throw new PublicError('Task closed or interrupted. Inspect the saved state before continuing.');
    }
    const { head, requestId } = step;
    const tip = await this.git.tip(this.ref);
    if (tip !== head) {
      // Only an uncertain update can retry. An absent branch after initial
      // creation could mean the owner deleted it.
      if (step.phase === 'pushing' && step.expected && tip === step.expected) return this.publish(step, save);
      this.conflict(step, save);
    }
    // Never forget a positive observation, even if the assignment changed.
    if (step.phase === 'pushing') {
      step = { ...step, phase: 'confirming' };
      save(step);
    }
    this.check();
    if (step.phase === 'building') {
      this.receipt(step);
      return { head, jobId: step.jobId };
    }
    // The retained executor journal decides admission. Replay exactly this
    // request until its job ID is saved, including after a crash during save.
    const jobId = this.builds.submit(requestId, head, this.check);
    save({ ...step, phase: 'building', jobId });
    return { head, jobId };
  }

  private prepared(revision: Revision, save: Save) {
    const step: Step = { ...revision, phase: 'prepared' };
    save(step);
    return this.publish(step, save);
  }

  start() {
    return this.locked(async (step, save) => {
      if (step) throw new PublicError('Task already recorded. Inspect or resume it.');
      await this.git.verify(this.grant.base, this.grant.initial);
      this.check();
      return this.prepared({ head: this.grant.initial, expected: null, requestId: randomUUID(), fixes: 0 }, save);
    });
  }

  resume() {
    return this.locked(async (step, save) => {
      if (!step) throw new PublicError('Unknown task branch.');
      return this.recover(step, save);
    });
  }

  onFailure(jobId: string, prepare: Prepare) {
    return this.locked(async (step, save) => {
      if (!step || !jobId) return;
      switch (step.phase) {
        case 'prepared':
        case 'pushing':
          return step.trigger === jobId ? this.recover(step, save) : undefined;
        case 'confirming':
          if (step.trigger === jobId) return this.recover(step, save);
          break;
        case 'building':
          if (step.jobId !== jobId) return;
          break;
        case 'preparing':
        case 'blocked':
        case 'closed':
          if (step.jobId === jobId) throw new PublicError('This task cannot start another fix.');
          return;
      }
      // A failure can arrive before resume has saved the job ID.
      const receipt = this.receipt(step);
      if (receipt?.id !== jobId) return;
      if (receipt.state !== 'failed') {
        if (receipt.state && ['timed_out', 'output_limit', 'cancelled', 'rejected', 'uncertain'].includes(receipt.state)) {
          throw new PublicError('Build state ' + receipt.state + ' requires inspection before further work.');
        }
        return;
      }
      if (step.phase === 'confirming') {
        step = { ...step, phase: 'building', jobId };
        save(step);
      }
      if (step.fixes >= this.grant.maxFixes) throw new PublicError('The assignment does not cover another fix.');
      if (await this.git.tip(this.ref) !== step.head) this.conflict(step, save);
      // Do not automatically start preparation again after a crash or a failed edit.
      const fixes = step.fixes + 1;
      this.begin(step, { ...step, phase: 'preparing', jobId, fixes }, save);
      const head = await prepare(step.head);
      if (head === step.head) throw new PublicError('The fix must advance the task branch.');
      return this.prepared({ head, expected: step.head, requestId: randomUUID(),
        trigger: jobId, fixes }, save);
    });
  }

  finish(head: string) {
    return this.locked(async (step, save) => {
      if (!step || step.phase !== 'building' || head !== step.head) throw new PublicError('Expected the current build revision.');
      if (await this.git.tip(this.ref) !== head) this.conflict(step, save);
      this.receipt(step);
      this.check();
      save({ ...step, phase: 'closed', finalTip: head });
    });
  }
}

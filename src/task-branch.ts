import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { PublicError } from './errors.js';
import type { ExecutorJobs } from './executor-jobs.js';
import { taskBranchBuilds, type TaskBuildGrant } from './task-branch-build.js';
import { TaskBranchConflict, taskBranchGit } from './task-branch-git.js';

export type TaskBranchGrant = TaskBuildGrant & {
  repository: string; destination: string; branch: string; base: string; initial: string;
  expiresAt: number; maxFixes: number;
};
type Current = () => TaskBranchGrant | undefined;
type Build = { head: string; jobId: string };
type Prepare = (failedHead: string) => Promise<string>;

// The trusted host supplies both the original assignment and a live lookup.
// Neither a chat message nor an executor receipt can construct a grant here.
export function openTaskBranch(directory: string, grant: TaskBranchGrant, current: Current, jobs: ExecutorJobs) {
  const snapshot = { ...grant };
  return new TaskBranch(directory, snapshot, current,
    taskBranchGit(snapshot.repository, snapshot.destination), taskBranchBuilds(jobs, snapshot));
}

type Step = {
  head: string; expected: string | null; fixes: number; requestId: string;
  trigger?: string; jobId?: string;
  phase: 'pushing' | 'submitting' | 'building' | 'preparing' | 'blocked' | 'closed';
};
type Save = (step: Step) => void;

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
    db.exec(`PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA synchronous=FULL;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS branches (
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
export async function closeAbandonedTaskBranch(directory: string, original: TaskBranchGrant, head: string) {
  const grant = binding(original);
  return withBinding(directory, grant, async (step, save) => {
    if (!step || step.phase === 'closed' || head !== step.head) throw new PublicError('Expected the recorded final revision.');
    const git = taskBranchGit(grant.repository, grant.destination);
    if (await git.tip('refs/heads/' + grant.branch) !== head) throw new PublicError('Reconcile the remote tip first.');
    save({ ...step, phase: 'closed' });
  });
}

export class TaskBranch {
  private readonly grant: TaskBranchGrant;
  private readonly ref: string;

  constructor(private directory: string, grant: TaskBranchGrant, private current: Current,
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
    const current = this.current();
    if (!current || !isDeepStrictEqual(this.grant, binding(current)) || Date.now() >= this.grant.expiresAt) {
      throw new PublicError('Task assignment expired, paused or changed. Ask the owner before continuing.');
    }
  };

  private async locked<T>(run: Operation<T>) {
    this.check();
    return withBinding(this.directory, this.grant, run);
  }

  private conflict(step: Step, save: Save): never {
    save({ ...step, phase: 'blocked' });
    throw new PublicError('Unexpected task branch tip. Reconcile with the owner before further publication.');
  }

  private async publish(step: Step, save: Save): Promise<Build> {
    this.check();
    save(step);
    try { await this.git.push(this.ref, step.expected, step.head, this.check); }
    catch (error) {
      if (error instanceof TaskBranchConflict) this.conflict(step, save);
      throw error;
    }
    if (await this.git.tip(this.ref) !== step.head) this.conflict(step, save);
    return this.build(step, save);
  }

  private build(step: Step, save: Save): Build {
    this.check();
    const { requestId, head } = step;
    let jobId: string;
    if (step.phase === 'pushing') {
      save({ ...step, phase: 'submitting' });
      jobId = this.builds.submit(requestId, head, this.check);
    } else {
      // The connector may have saved the job before the task caller saw its ID.
      // Missing and archived receipts require reconciliation, never another run.
      jobId = this.builds.recover(requestId, head);
      if (step.jobId && step.jobId !== jobId) throw new PublicError('Build identity changed.');
    }
    save({ ...step, phase: 'building', jobId });
    return { head, jobId };
  }

  private async recover(step: Step, save: Save): Promise<Build> {
    if (step.phase !== 'pushing' && step.phase !== 'submitting' && step.phase !== 'building') {
      throw new PublicError('Task closed or interrupted. Inspect the saved state before continuing.');
    }
    const tip = await this.git.tip(this.ref);
    if (tip === step.head) return this.build(step, save);
    // An absent ref after initial creation can mean that the owner deleted it.
    if (step.phase !== 'pushing' || !step.expected || tip !== step.expected) this.conflict(step, save);
    return this.publish(step, save);
  }

  start() {
    return this.locked(async (step, save) => {
      if (step) throw new PublicError('Task already recorded. Inspect or resume it.');
      const { base, initial } = this.grant;
      await this.git.verify(base, initial);
      if (await this.git.tip(this.ref) !== null) throw new PublicError('The task branch already exists.');
      return this.publish({ phase: 'pushing', head: initial, expected: null, requestId: randomUUID(), fixes: 0 }, save);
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
      if (step.trigger === jobId && (step.phase === 'pushing' || step.phase === 'submitting')) {
        return this.recover(step, save);
      }
      if (step.jobId !== jobId) return;
      if (step.phase !== 'building') throw new PublicError('This task cannot start another fix.');
      if (step.fixes >= this.grant.maxFixes) throw new PublicError('The assignment does not cover another fix.');
      if (await this.git.tip(this.ref) !== step.head) this.conflict(step, save);
      this.check();
      if (!this.builds.failed(step.requestId, step.head, jobId)) return;
      // Do not automatically start preparation again after a crash or a failed edit.
      save({ ...step, phase: 'preparing' });
      this.check();
      const head = await prepare(step.head);
      this.check();
      if (head === step.head) throw new PublicError('The fix must advance the task branch.');
      await this.git.verify(step.head, head);
      if (await this.git.tip(this.ref) !== step.head) this.conflict(step, save);
      return this.publish({ phase: 'pushing', head, expected: step.head, requestId: randomUUID(),
        trigger: jobId, fixes: step.fixes + 1 }, save);
    });
  }

  finish(head: string) {
    return this.locked(async (step, save) => {
      if (!step || step.phase !== 'building' || head !== step.head) throw new PublicError('Expected the current build revision.');
      if (await this.git.tip(this.ref) !== head) this.conflict(step, save);
      this.check();
      save({ ...step, phase: 'closed' });
    });
  }
}

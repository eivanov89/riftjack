import { conversationKey } from './bridge.js';
import { validCommandArgv } from './command-argv.js';
import { PublicError } from './errors.js';
import type { ExecutorJobs } from './executor-jobs.js';
import { validId } from './executor-protocol.js';

export type TaskBuildGrant = {
  bot: string; owner: string; room: string; thread?: string; session: string;
  task: string; executor: string; wrapper: string;
};

// The host supplies the binding. Ordinary tool calls cannot choose this task's origin.
export function taskBranchBuilds(jobs: ExecutorJobs, grant: TaskBuildGrant) {
  const { bot, owner, room, thread, session, task, executor, wrapper } = grant;
  if (!task || !session || !room || !validId(executor) || !validCommandArgv([wrapper])) {
    throw new PublicError('Invalid task build grant.');
  }
  const origin = { room, thread, session, sender: owner, key: conversationKey(room, owner, thread), event: 'task-branch:' + task };
  const lookup = jobs.taskReceiptReader(bot, origin, executor);
  function receipt(requestId: string, head: string, authorize?: () => void) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new PublicError('Build a full commit ID.');
    const input = { action: 'run', request_id: requestId, executor, argv: [wrapper, head] };
    const saved = lookup(input);
    if (saved) return saved;
    if (!authorize) throw new PublicError('No matching active build. Reconcile the executor journal before continuing.');
    authorize();
    const id: string = JSON.parse(jobs.call(input, origin)).job_id;
    return { id, failed: false };
  }
  return {
    submit: (requestId: string, head: string, authorize: () => void) => receipt(requestId, head, authorize).id,
    recover: (requestId: string, head: string) => receipt(requestId, head).id,
    failed(requestId: string, head: string, jobId: string) {
      const job = receipt(requestId, head);
      return job.id === jobId && job.failed;
    },
  };
}

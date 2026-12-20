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
  const builds = jobs.taskRuns(bot, origin, executor);
  function command(head: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new PublicError('Build a full commit ID.');
    return [wrapper, head];
  }
  return {
    find: (requestId: string, head: string) => builds.find(requestId, command(head)),
    submit: (requestId: string, head: string, authorize: () => void) => builds.submit(requestId, command(head), authorize),
  };
}

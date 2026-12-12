import { readOperatorFile } from './operator-file.js';
import { validExecutorArgv, validId } from './executor-protocol.js';
import type { ExecutorClientPolicy } from './executor-clients.js';
import { validateTaskRun } from './executor-jobs.js';
import { maxTaskBranchLength, type Stage, type TaskProfile } from './task-continuation.js';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function stage(value: unknown, index: number): Stage {
  if (!object(value) || Object.keys(value).some(k => !['action','after','executor','argv','timeoutSeconds'].includes(k)) ||
    value.action !== 'supervised_run' || typeof value.after !== 'string' || !(index === 0 ? value.after === 'owner' : value.after === 'succeeded' || value.after === 'failed') ||
    !validId(value.executor) || !validExecutorArgv(value.argv) || !value.argv.includes('{revision}') ||
    value.argv.some(arg => arg.includes('{') && !['{revision}','{branch}'].includes(arg)) ||
    !Number.isSafeInteger(value.timeoutSeconds) || Number(value.timeoutSeconds) < 1 || Number(value.timeoutSeconds) > 86400)
    throw Error('Invalid continuation stage. Supply an outcome, executor, fixed command with {revision}, and timeoutSeconds.');
  return {after:value.after, action:value.action, executor:value.executor, argv:value.argv, timeoutSeconds:Number(value.timeoutSeconds)};
}
export function resolveTaskProfiles(profiles: Map<string, TaskProfile>, policy: ExecutorClientPolicy | undefined) {
  const available = new Map<string, TaskProfile>();
  for (const [name, profile] of profiles) {
    const stages = [];
    for (const stage of profile.stages) {
      const route = stage.executor && policy?.routes.get(stage.executor);
      if (!route) break;
      stages.push({...stage, room:route.room, recipient:route.recipient});
    }
    if (stages.length !== profile.stages.length) continue;
    // Ref names and hex revisions have no JSON escapes. These substitutions
    // bound the wire size for every branch and revision accepted at start.
    for (const [index, stage] of stages.entries()) {
      try { validateTaskRun(stage, 'a'.repeat(maxTaskBranchLength), 'f'.repeat(64)); }
      catch (cause) { throw new Error(`Task profile ${name} stage ${index + 1}: ${(cause as Error).message}`, {cause}); }
    }
    available.set(name, {stages});
  }
  return available;
}

export function loadTaskPolicies(file: string | undefined, workspace: string, executors: ReadonlyMap<string, ExecutorClientPolicy>) {
  const policies = new Map<string, Map<string, TaskProfile>>();
  if (!file) return policies;
  const raw: unknown = JSON.parse(readOperatorFile(file, workspace, 'TASK_CONTINUATION_FILE', 256 * 1024));
  if (!object(raw)) throw Error('Expected a map of bot IDs to task profiles.');
  for (const [bot, profiles] of Object.entries(raw)) {
    if (!/^@[^\s:]+:\S+$/.test(bot) || !object(profiles)) throw Error('Invalid continuation bot.');
    const parsed = new Map<string, TaskProfile>();
    for (const [name, stages] of Object.entries(profiles)) {
      if (!validId(name) || !Array.isArray(stages) || stages.length < 2 || stages.length > 16)
        throw Error('A named task profile requires 2 to 16 ordered stages.');
      parsed.set(name, {stages:stages.map(stage)});
    }
    policies.set(bot, resolveTaskProfiles(parsed, executors.get(bot)));
  }
  return policies;
}

import { readFileSync, statSync } from 'node:fs';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { publicationUrlError, validPublicationBranch, validPublicationRemote } from './publication-grant.js';
import { exactRevision } from './task-continuation.js';
import { validExecutorArgv, validId } from './executor-protocol.js';
import type { Stage, TaskProfile } from './task-continuation.js';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function stage(value: unknown, index: number): Stage {
  if (index > 0 && object(value) && value.action === 'audited_publish' && value.after === 'succeeded' &&
    Object.keys(value).every(k => ['after','action','destination'].includes(k)) && object(value.destination)) {
    const {repository,remote,url,branch,base} = value.destination;
    if (Object.keys(value.destination).every(k => ['repository','remote','url','branch','base'].includes(k)) &&
      typeof repository === 'string' && repository && validPublicationRemote(remote) && typeof url === 'string' && !publicationUrlError(url) &&
      typeof branch === 'string' && (branch === '{branch}' || validPublicationBranch(branch)) && typeof base === 'string' && exactRevision(base))
      return {action:value.action,after:value.after,destination:{repository,remote,url,branch,base}};
  }
  if (index > 0 && object(value) && ['publish_task_branch','finish_task_branch'].includes(String(value.action)) &&
    ['failed','succeeded'].includes(String(value.after)) && Object.keys(value).every(k => ['after','action'].includes(k)))
    return {action:String(value.action), after:String(value.after)};
  if (!object(value) || Object.keys(value).some(k => !['action','after','executor','argv','timeoutSeconds'].includes(k)) ||
    value.action !== 'supervised_run' || !(index === 0 ? value.after === 'owner' : ['succeeded','failed','branch_updated'].includes(String(value.after))) ||
    !validId(value.executor) || !validExecutorArgv(value.argv) || !value.argv.includes('{revision}') ||
    value.argv.some(arg => arg.includes('{') && !['{revision}','{branch}'].includes(arg)) ||
    !Number.isSafeInteger(value.timeoutSeconds) || Number(value.timeoutSeconds) < 1 || Number(value.timeoutSeconds) > 86400)
    throw Error('Invalid continuation stage. Supply an outcome, executor, fixed command with {revision}, and timeoutSeconds.');
  return {after:String(value.after), action:value.action, executor:value.executor, argv:value.argv, timeoutSeconds:Number(value.timeoutSeconds)};
}
export function loadTaskPolicies(file: string | undefined, workspace: string) {
  const policies = new Map<string, Map<string, TaskProfile>>();
  if (!file) return policies;
  operatorFileOutsideWorkspace(file, workspace, 'TASK_CONTINUATION_FILE');
  const st = statSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 256 * 1024) throw Error('Expected a bounded, single-link task policy file.');
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!object(raw)) throw Error('Expected a map of bot IDs to task profiles.');
  for (const [bot, profiles] of Object.entries(raw)) {
    if (!/^@[^\s:]+:\S+$/.test(bot) || !object(profiles)) throw Error('Invalid continuation bot.');
    const parsed = new Map<string, TaskProfile>();
    for (const [name, stages] of Object.entries(profiles)) {
      if (!validId(name) || !Array.isArray(stages) || stages.length < 2 || stages.length > 16)
        throw Error('A named task profile requires 2 to 16 ordered stages.');
      const steps = stages.map(stage);
      if (steps.slice(0,-1).some(step => step.action === 'audited_publish')) throw Error('Audited publication must be the final stage.');
      if (steps.some((step,i) => (step.action === 'finish_task_branch' && i !== steps.length - 1) ||
        (i > 0 && (steps[i-1].action === 'publish_task_branch') !== (step.after === 'branch_updated'))))
        throw Error('A branch update emits branch_updated. Closure must be the final stage.');
      parsed.set(name, {stages:steps});
    }
    policies.set(bot, parsed);
  }
  return policies;
}

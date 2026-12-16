import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { validId } from './executor-protocol.js';

export type ExecutorRoute = { alias: string; recipient: string; room: string };
export type ExecutorClientPolicy = { routes: Map<string, ExecutorRoute>; users: string[]; default?: string };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const user = (v: unknown): v is string => typeof v === 'string' && /^@[^\s:]+:\S+$/.test(v);

export const executorJournalFile = (dir: string) => join(dir, 'executor-jobs.json');
export const retiredExecutorFile = (journal: string) => journal + '.retired';
export const isExecutorBot = (kind: string): kind is 'codex' | 'claude' => kind === 'codex' || kind === 'claude';

// Relocate the bot directory as a unit. A file link can alias another
// writer's scratch path, including one used by a previous connector.
export function executorFileExists(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) {
    throw Error('Each executor journal and retired ledger must be a separate regular file without links.');
  }
  return !!file;
}

// Check both names before a background writer can replace a linked scratch file.
export function checkExecutorFiles(dir: string) {
  const journal = executorJournalFile(dir);
  executorFileExists(journal);
  executorFileExists(retiredExecutorFile(journal));
}

export function executorFileOutsideWorkspace(file: string, workspace: string) {
  const root = realpathSync(workspace);
  // Check each parent as well: a workspace-controlled symlink may lead outside it.
  for (let path = resolve(file); ; path = dirname(path)) {
    const rel = relative(root, realpathSync(path));
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'))) throw new Error('EXECUTOR_CLIENTS_FILE must be outside every agent workspace.');
    if (path === dirname(path)) break;
  }
}
export function loadExecutorClients(file: string | undefined, workspace: string) {
  const policies = new Map<string, ExecutorClientPolicy>();
  if (!file) return policies;
  executorFileOutsideWorkspace(file, workspace);
  const config: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!object(config) || !object(config.executors) || !object(config.bots) || Object.keys(config).some(k => !['executors', 'bots'].includes(k))) {
    throw new Error('EXECUTOR_CLIENTS_FILE requires executors and bots objects.');
  }
  const executors = new Map<string, string>();
  for (const [alias, recipient] of Object.entries(config.executors)) {
    if (!validId(alias) || !user(recipient)) throw new Error('Invalid executor alias or Matrix ID.');
    executors.set(alias, recipient);
  }
  const rooms = new Set<string>();
  for (const [bot, grant] of Object.entries(config.bots)) {
    if (!user(bot) || !object(grant) || Object.keys(grant).some(k => !['grants', 'users', 'default'].includes(k)) ||
      !object(grant.grants) || !Object.keys(grant.grants).length ||
      (grant.users !== undefined && (!Array.isArray(grant.users) || !grant.users.every(user)))) throw new Error('Invalid executor bot grants or users.');
    const routes = new Map<string, ExecutorRoute>();
    for (const [alias, room] of Object.entries(grant.grants)) {
      const recipient = executors.get(alias);
      if (!recipient || recipient === bot || typeof room !== 'string' || !/^![^\s:]+:\S+$/.test(room) || rooms.has(room)) {
        throw new Error('Each executor grant needs a configured executor and a dedicated Matrix room.');
      }
      routes.set(alias, { alias, recipient, room }); rooms.add(room);
    }
    const selected = grant.default === undefined && routes.size === 1 ? [...routes.keys()][0] : grant.default;
    if (selected !== undefined && (typeof selected !== 'string' || !routes.has(selected))) throw new Error('Default executor must name a granted alias.');
    policies.set(bot, { routes, users: grant.users as string[] ?? [], default: selected });
  }
  return policies;
}

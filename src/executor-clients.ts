import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { validId } from './executor-protocol.js';

export type ExecutorRoute = { alias: string; recipient: string; room: string };
export type ExecutorClientPolicy = { routes: Map<string, ExecutorRoute>; users: string[]; default?: string };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const user = (v: unknown): v is string => typeof v === 'string' && /^@[^\s:]+:\S+$/.test(v);

export const executorJournalFile = (dir: string) => join(dir, 'executor-jobs.json');
export const retiredExecutorFile = (journal: string) => journal + '.retired';
export const isExecutorBot = (kind: string): kind is 'codex' | 'claude' => kind === 'codex' || kind === 'claude';

// Other connector stores can replace their files and scratch names before a
// bot starts. Check every executor link before any of those writers run.
export function checkExecutorJournals(dataDir: string, bots: { dir: string; kind: string }[], starting?: string) {
  const identity = (entry: { dev: bigint; ino: bigint }) => `${entry.dev}:${entry.ino}`;
  const unavailable = new Set<string>(), checked = new Set<string>();
  // During a retry the returning account must be readable, and only
  // conflicts involving it block its start.
  const relevant = (dir: string, other?: string) => !starting || starting === dir || starting === other;
  function probe<T>(dir: string, read: () => T, required = false) {
    try { return read(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A dangling file link is a layout error. A temporary access failure
      // leaves this store unchecked until it can be inspected on startup.
      if (!code || starting === dir || (required && !starting && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code))) throw error;
      unavailable.add(dir);
    }
  }
  // An executor bot's store also holds its notification queue. Even a bot
  // without executor support can rewrite that queue if it shares the store.
  const managed = new Map([[identity(statSync(dataDir, { bigint: true })), { executor: false }]]);
  let startingRoot: string | undefined;
  for (const { dir, kind } of bots) {
    const root = probe(dir, () => statSync(dir, { bigint: true, throwIfNoEntry: false }));
    if (!root) {
      // A fresh bot need not have a directory yet. Never cache absence as a
      // successful check, including a symlink whose target may return later.
      if (probe(dir, () => lstatSync(dir, { throwIfNoEntry: false }))) unavailable.add(dir);
      continue;
    }
    if (!root.isDirectory()) {
      unavailable.add(dir);
      continue;
    }
    // Keep the identity below even if child files cannot be accessed.
    probe(dir, () => accessSync(dir, constants.X_OK));
    const id = identity(root);
    if (dir === starting) startingRoot = id;
    const owner = managed.get(id);
    const executor = isExecutorBot(kind) || !!owner?.executor;
    if (owner && executor && (!starting || startingRoot === id)) {
      throw Error('Use a separate store directory for each executor bot.');
    }
    managed.set(id, { executor });
    if (!unavailable.has(dir)) checked.add(dir);
  }
  // An inaccessible journal target does not prevent reading unrelated
  // files in the bot's own directory.
  const searchableStores = new Set(checked);
  const files = new Map<string, string>();
  for (const { dir, kind } of bots) {
    if (!isExecutorBot(kind)) continue;
    const journal = executorJournalFile(dir);
    for (let path of [journal, retiredExecutorFile(journal)]) {
      let entry = probe(dir, () => lstatSync(path, { bigint: true, throwIfNoEntry: false }));
      if (!entry) continue;
      for (;;) {
        const id = identity(entry);
        const owner = files.get(id);
        if (entry.nlink !== 1n || owner || (!entry.isFile() && !entry.isSymbolicLink())) {
          if (!relevant(dir, owner)) break;
          throw Error('Use a separate regular file for each executor journal and retired ledger.');
        }
        files.set(id, dir);
        if (entry.isFile()) break;
        // Check intermediate links too. Preserve '..' after directory links for the kernel.
        const link = probe(dir, () => {
          const next = readlinkSync(path);
          const target = isAbsolute(next) ? next : dirname(path) + sep + next;
          return { target, parent: identity(statSync(dirname(target), { bigint: true })) };
        }, true);
        if (!link) break;
        if (managed.has(link.parent) && (relevant(dir) || startingRoot === link.parent)) {
          throw Error('Relocate executor files to a dedicated directory. Do not place them directly in DATA_DIR or a bot store directory.');
        }
        path = link.target;
        entry = probe(dir, () => lstatSync(path, { bigint: true }), true);
        if (!entry) break;
      }
    }
  }
  for (const dir of unavailable) checked.delete(dir);
  return { searchableStores, unavailable, checked };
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

import { checkOperatorFile, operatorFileOutsideWorkspace, protectedWorkspace, traversesDirectory } from './operator-file.js';
import { drawioOutsideWorkspace } from './drawio.js';
import { realpathSync, statSync, lstatSync, readdirSync, accessSync, mkdirSync, constants } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { resolve, dirname, basename, join } from 'node:path';
import type { Config } from './config.js';
import { audioOutsideWorkspace } from './audio-transcription.js';
import { PublicError } from './errors.js';
import type { Interact } from './interactions.js';

function expandWorkspace(path: string, base: string): string {
  if (!path || path.length > 4096 || /[\0\r\n]/.test(path)) throw new PublicError('Workspace must be a non-empty local directory path.');
  return path === '~' ? homedir() : path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(base, path);
}

export function resolveWorkspace(path: string, base: string): string {
  const expanded = expandWorkspace(path, base);
  try {
    const directory = realpathSync(expanded);
    if (!statSync(directory).isDirectory()) throw new Error('not a directory');
    accessSync(directory, constants.R_OK | constants.X_OK);
    return directory;
  } catch (cause) {
    throw new PublicError('Workspace does not exist, is not a directory, or is inaccessible. Create the folder on the connector host first and use its absolute path.', { cause });
  }
}

export const matrixCryptoDirectory = 'crypto';

export const taskStateFiles = {
  matrix: 'matrix.json',
  continuation: 'continuation-tasks.json',
  executor: 'executor-jobs.json',
  background: 'background-tasks.json',
} as const;

// Files opened at account startup. These names also define the restore
// requirements if an account store becomes unavailable during startup.
export const botStateFiles = {
  ...taskStateFiles,
  cryptoMetadata: `${matrixCryptoDirectory}/bot-sdk.json`,
  subscriptions: 'github-subscriptions.json',
  runs: 'run-journal.json',
  publications: 'publications.json',
  confirmations: 'confirmations.json',
  approvals: 'run-approvals.json',
  deliveries: 'delivery-receipts.json',
  workerQueue: 'worker/queue.sqlite',
  workerToken: 'worker/token',
  workerReceipts: 'worker/room-receipts.json',
} as const;

const sharedTaskState = ['sessions.json', 'allowed-users.json', 'accounts.json', 'conversation-links.json'] as const;

export type StoreUnavailable = (directory: string, error: unknown) => void;

export function storeIoError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return !!code && Object.hasOwn(osConstants.errno, code) && !['EMFILE','ENFILE','ENOMEM'].includes(code);
}

// Only filesystem probes on the bot side of an already checked workspace
// enter this boundary. Mount topology, shared state and enumeration stay strict.
function availableLayout<T>(inspect: () => T, unavailable?: (error: unknown) => void): T | undefined {
  try { return inspect(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (unavailable && storeIoError(error)) {
      unavailable(error);
      return undefined;
    }
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(code ?? '')) return undefined;
    throw error;
  }
}

export function taskStorageOverlapsWorkspace(dataDir: string, workspace: string, unavailable?: StoreUnavailable) {
  const overlaps = protectedWorkspace(workspace);
  if (overlaps(dataDir, 'Task journals')) return true;
  const exposedLink = (path: string, targetTemporary = false) =>
    lstatSync(path, {throwIfNoEntry:false})?.isSymbolicLink() && overlaps(path, 'Task journals', targetTemporary);
  const bots = join(dataDir, 'bots');
  if (sharedTaskState.some(name => exposedLink(join(dataDir, name))) || exposedLink(bots)) return true;
  if (!lstatSync(bots, {throwIfNoEntry:false})) return false;
  for (const name of readdirSync(bots)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const directory = join(bots, name);
    const failed = unavailable && ((error: unknown) => unavailable(directory, error));
    if (availableLayout(() => exposedLink(directory), failed)) return true;
    for (const file of Object.values(taskStateFiles)) {
      if (availableLayout(() => exposedLink(join(directory, file), file !== taskStateFiles.matrix), failed)) return true;
    }
    if (cryptoStoreOverlaps(join(directory, matrixCryptoDirectory), overlaps, false, failed)) return true;
  }
  return false;
}

export function classifyTaskJournal(directory: string, workspaces: Iterable<string>,
  name: typeof taskStateFiles.continuation | typeof taskStateFiles.executor = taskStateFiles.continuation): 'absent' | 'workspace-owned' | 'isolated' {
  // A missing component is ordinary on first startup. A dangling directory
  // symlink, including one above the bot directory, can hide existing state.
  let ancestor = directory;
  while (!lstatSync(ancestor, {throwIfNoEntry:false})) ancestor = dirname(ancestor);
  if (!statSync(ancestor).isDirectory()) throw new Error('Task journal parent must be a directory.');
  const actual = realpathSync(ancestor);
  const roots = [...workspaces];
  if (roots.some(workspace => traversesDirectory(actual, workspace, 'Task journals'))) return 'workspace-owned';
  for (const workspace of roots) operatorFileOutsideWorkspace(directory, workspace, 'Task journals');
  const file = join(directory, name);
  if (!lstatSync(file, {throwIfNoEntry:false})) return 'absent';
  checkStoredFile(directory, name, roots.map(protectedWorkspace), 'target');
  return 'isolated';
}

// The containing state directory has already been checked. Journals and their
// atomic-write paths may be absent until the first write.
function checkStoredFile(directory: string, name: string, boundaries: Iterable<ReturnType<typeof protectedWorkspace>>,
  temporary: 'entry' | 'target' | 'unique' = 'entry') {
  const path = join(directory, name);
  const entry = lstatSync(path, {throwIfNoEntry:false});
  let destination = path;
  if (entry?.isSymbolicLink()) {
    for (const overlaps of boundaries) {
      if (overlaps(path, 'Task journals', temporary === 'target')) throw new Error('Task journals must be outside every agent workspace.');
    }
    if (temporary === 'target') destination = realpathSync(path);
  }
  if (entry) {
    const target = entry.isSymbolicLink() ? statSync(path) : entry;
    if (!target.isFile() || target.nlink !== 1) throw new Error('Task journals require single-link regular files.');
  }
  if (temporary !== 'unique') {
    const entry = lstatSync(destination + '.tmp', {throwIfNoEntry:false});
    if (entry && (!entry.isFile() || entry.nlink !== 1))
      throw new Error('Task journal temporary files must be single-link regular files.');
  }
}

// The SDK creates per-device subdirectories and SQLite sidecars. Validate the
// store as a directory tree so a change of SDK filenames preserves isolation.
function cryptoStoreOverlaps(root: string, overlaps: ReturnType<typeof protectedWorkspace>, validateFiles: boolean, unavailable?: (error: unknown) => void) {
  const pending = [root], directories = new Set<string>();
  const inspect = (path: string) => {
    const entry = lstatSync(path, {bigint:true, throwIfNoEntry:false});
    if (!entry) return false;
    const link = entry.isSymbolicLink(), checkLocation = path === root || link;
    if (checkLocation && overlaps(path, 'Matrix crypto storage')) return true;
    const target = link ? statSync(path, {bigint:true}) : entry;
    if (target.isDirectory()) {
      const id = target.dev + '/' + target.ino;
      if (!directories.has(id)) {
        for (const name of readdirSync(path)) pending.push(join(path, name));
        directories.add(id);
      }
    } else if (validateFiles && (path === root || !target.isFile() || target.nlink !== 1n)) {
      throw new Error('Matrix crypto storage requires a directory containing single-link regular files.');
    }
    return false;
  };
  while (pending.length) {
    const path = pending.pop()!;
    if (validateFiles ? inspect(path) : availableLayout(() => inspect(path), unavailable)) return true;
  }
  return false;
}

export function validatePolicyFiles(config: Pick<Config, 'taskContinuationFile' | 'executorClientsFile'>, workspace: string,
  requireIsolation = !!config.taskContinuationFile) {
  const overlaps = requireIsolation && protectedWorkspace(workspace);
  for (const [label, file] of [['EXECUTOR_CLIENTS_FILE', config.executorClientsFile], ['TASK_CONTINUATION_FILE', config.taskContinuationFile]] as const) {
    if (!file) continue;
    if (overlaps && overlaps(file, label)) throw new Error(label + ' must be outside every agent workspace.');
    checkOperatorFile(file, workspace, label);
  }
}

export function validateOperatorWorkspace(config: Config, workspace: string, directories?: readonly string[]) {
  const requireIsolation = !!config.taskContinuationFile || !!directories?.length;
  validatePolicyFiles(config, workspace, requireIsolation);
  if (requireIsolation) validateTaskStorage(config, workspace, directories);
}

export function validateTaskStorage(config: Config, workspace: string, directories?: readonly string[]) {
  const overlaps = protectedWorkspace(workspace);
  if (overlaps(config.dataDir, 'Task journals')) throw new Error('Task journals must be outside every agent workspace.');
  for (const name of sharedTaskState) {
    checkStoredFile(config.dataDir, name, [overlaps]);
  }
  const journals = join(config.dataDir, 'bots');
  if (overlaps(journals, 'Task journals')) throw new Error('Task journals must be outside every agent workspace.');
  if (!lstatSync(journals, {throwIfNoEntry:false})) return;
  if (!statSync(journals).isDirectory()) throw new Error('Task journal parent must be a directory.');
  const selected = directories ?? readdirSync(journals)
    .filter(name => /^[a-f0-9]{64}$/.test(name)).map(name => join(journals, name));
  for (const directory of selected) validateBotTaskStorage(directory, workspace, overlaps);
}

export function validateBotTaskStorage(directory: string, workspace: string, overlaps = protectedWorkspace(workspace)) {
  const entry = lstatSync(directory, {throwIfNoEntry:false});
  if (!entry) return;
  if (overlaps(directory, 'Task journals')) throw new Error('Task journals must be outside every agent workspace.');
  if (!(entry.isSymbolicLink() ? statSync(directory) : entry).isDirectory()) throw new Error('Task journal parent must be a directory.');
  if (cryptoStoreOverlaps(join(directory, matrixCryptoDirectory), overlaps, true))
    throw new Error('Matrix crypto storage must be outside every agent workspace.');
  for (const name of Object.values(taskStateFiles)) {
    // MatrixStorage creates its temporary file exclusively under a unique name.
    checkStoredFile(directory, name, [overlaps], name === taskStateFiles.matrix ? 'unique' : 'target');
  }
}

export function configForWorkspace(config: Config, workspace?: string, directories?: readonly string[]): Config {
  const selected = workspace === undefined ? config : { ...config, workspace: resolveWorkspace(workspace, config.workspace) };
  validateOperatorWorkspace(selected, selected.workspace, directories);
  if (selected.drawio) drawioOutsideWorkspace(selected.drawio, selected.workspace);
  if (selected.audioTranscription) {
    try { audioOutsideWorkspace(selected.audioTranscription, selected.workspace); }
    catch (error) {
      return { ...selected, audioTranscription: undefined, audioTranscriptionError: error,
        audioTranscriptionWarning: 'Audio transcription is disabled: its files must be outside every agent workspace. Original audio attachments remain available. Move the transcription files and restart to enable transcription.' };
    }
  }
  return selected;
}

// Resolve existing ancestors too, so the confirmation shows the actual destination.
function inspectWorkspace(path: string): { path: string; exists: boolean; identity?: string } {
  try {
    const stat = statSync(path);
    if (!stat.isDirectory()) throw new PublicError('The path is a file, not a directory. Choose another folder.');
    accessSync(path, constants.R_OK | constants.X_OK);
    return { path: realpathSync(path), exists: true, identity: `${stat.dev}:${stat.ino}` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      if (error instanceof PublicError) throw error;
      throw new PublicError('Could not access the workspace. Check its path and permissions.', { cause: error });
    }
    const parent = dirname(path);
    if (parent === path) throw new PublicError('Could not find a parent directory.');
    return { path: join(inspectWorkspace(parent).path, basename(path)), exists: false };
  }
}

// null means declined; undefined retains the configured default workspace.
export async function creationWorkspace(config: Config, requested: string | undefined, sender: string,
  interact: Interact | undefined, signal: AbortSignal, validate?: (directory: string) => void): Promise<string | undefined | null> {
  if (requested !== undefined && sender !== config.owner) throw new PublicError('Only the initial owner can select a custom workspace when creating a bot.');
  if (!interact) throw new PublicError('Could not request workspace confirmation. Bot creation cancelled.');
  const target = expandWorkspace(requested ?? config.workspace, config.workspace);
  while (true) {
    signal.throwIfAborted();
    const before = inspectWorkspace(target);
    const answer = await interact({
      text: before.exists
        ? `This folder already exists:\n${before.path}\nUse it for the new bot? The bot will work with the files in this folder.`
        : `This folder does not exist yet:\n${before.path}\nCreate it, including any missing parent directories, and use it for the new bot?`,
      approve: { approved: true }, deny: { approved: false },
    }, signal);
    signal.throwIfAborted();
    if ((answer as { approved?: boolean }).approved !== true) return null;
    const after = inspectWorkspace(target);
    // A newly appeared/replaced directory needs its own confirmation.
    if (before.path !== after.path || before.exists !== after.exists || before.identity !== after.identity) continue;
    validate?.(after.path);
    if (!after.exists) {
      try { mkdirSync(after.path, { recursive: true, mode: 0o700 }); }
      catch (cause) { throw new PublicError('Could not create the workspace. Check its path and permissions. The bot was not created.', { cause }); }
    }
    const directory = resolveWorkspace(after.path, config.workspace);
    return requested === undefined ? undefined : directory;
  }
}

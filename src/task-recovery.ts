import { botStoreFile } from './bot-store-file.js';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { syncDirectory } from '../scripts/executor-storage.mjs';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { ContinuationTasks, readContinuationJournal, type TaskProfile } from './task-continuation.js';
import { botStateFiles, classifyTaskJournal, taskStateFiles, taskStorageOverlapsWorkspace, type StoreUnavailable } from './workspace.js';

const generationFile = 'task-grant-generation';
const generationHeader = 'riftjack-task-grant-generation-v1\n';
const policyGrantFile = 'task-policy-grants.json';
const policyGrantKind = 'riftjack-task-policy-grants';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const disabledObservation = 'task-grants-observed-disabled';

// The previous writer used JSON.stringify without a generation record. These
// signatures identify its task journal envelope and executor job metadata.
// Evidence from an untrusted layout can only cause refusal and withdrawal.
type JournalName = typeof taskStateFiles.continuation | typeof taskStateFiles.executor;

export function taskJournalFormat(directory: string, name: JournalName, entry: Stats, onJournal?: (fd: number, format: 'legacy' | 'current') => void,
  beforeRead?: (fd: number) => void) {
  const file = join(directory, name);
  const target = entry.isSymbolicLink() ? statSync(file, {throwIfNoEntry:false}) : entry;
  if (!target?.isFile()) return 'unknown';
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== target.dev || opened.ino !== target.ino) return 'unknown';
    beforeRead?.(fd);
    const recognized = (format: 'legacy' | 'current') => {
      onJournal?.(fd, format);
      return format;
    };
    const block = Buffer.allocUnsafe(32 * 1024);
    const taskJournal = name === taskStateFiles.continuation;
    const legacy = taskJournal ? '{"version":1,"tasks":[' : '{"version":1,"jobs":[';
    const current = taskJournal ? ['{"version":2,"authorizations":{', '{"version":2,"generation":'] : ['{"version":2,"jobs":['];
    let readingHeader = true;
    let tail = '', offset = 0;
    const signature = ',"task":{"id":';
    while (offset < opened.size) {
      const count = readSync(fd, block, 0, Math.min(block.length, opened.size - offset), offset);
      if (!count) return 'unknown';
      offset += count;
      const text = tail + block.toString('latin1', 0, count).replace(/[ \t\n\r]/g, '');
      // The published serializers put the envelope first. Ordinary files
      // sharing a journal name do not establish prior task enrollment.
      if (readingHeader) {
        if (current.some(header => text.startsWith(header))) return recognized('current');
        if (!text.startsWith(legacy)) {
          // A short read can split the signature. Only a definite mismatch
          // lets an offline scan release this file as ordinary.
          if (![legacy, ...current].some(header => header.startsWith(text))) return 'ordinary';
          tail = text;
          continue;
        }
        if (taskJournal) return recognized('legacy');
        readingHeader = false;
      }
      if (text.includes(signature)) return recognized('legacy');
      tail = text.slice(1 - signature.length);
    }
    return 'ordinary';
  } finally { closeSync(fd); }
}

export const taskMigrationFile = 'task-queue-migration-pending.json';

export const taskMigrationKind = 'riftjack-task-queue-migration';

// Ordinary workspaces can contain files at these paths. Inspect only the
// connector's fixed header. A matching header establishes history, never grants.
function hasRecordHeader(file: string, header: string) {
  const entry = lstatSync(file, {throwIfNoEntry:false});
  if (!entry?.isFile() || entry.size < header.length) return false;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) return false;
      const found = Buffer.alloc(header.length);
      return readSync(fd, found, 0, found.length, 0) === found.length && found.toString() === header;
    } finally { closeSync(fd); }
  } catch (error) {
    if (['EACCES', 'EPERM', 'ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

export function hasEnrollmentRecord(dataDir: string) {
  const policy = join(dataDir, policyGrantFile), policyHeader = '{"kind":"' + policyGrantKind + '",';
  // The generation and policy snapshot are independent evidence. A failed
  // metadata lookup is as inconclusive as a failed read of the record.
  let generationError: unknown;
  try {
    if (hasRecordHeader(join(dataDir, generationFile), generationHeader) && readGeneration(dataDir)) return true;
  } catch (error) { generationError = error; }
  if (hasRecordHeader(policy, policyHeader) && readTaskPolicyGrants(dataDir)) return true;
  if (generationError) throw generationError;
  return false;
}

// A marker outside the affected volume remembers which paths must return.
// Its name can only impose a hold. Clear only connector-owned marker bytes.
const holdPrefix = 'unavailable-bot-store-';
const holdSignature = 'riftjack-unavailable-bot-store-v1\n';
const holdName = /^unavailable-bot-store-([a-f0-9]{64})(?:-(.+))?$/;

// Only durable files opened by the connector. Temporary files, SQLite
// sidecars and arbitrary workspace entries must not become prerequisites.
const accountFiles = new Set<string>(Object.values(botStateFiles));
const deviceDirectory = /^[a-f0-9]{64}$/;
function accountFile(name: string) {
  return accountFiles.has(name) || /^crypto\/[a-f0-9]{64}\/matrix-sdk-crypto\.sqlite3$/.test(name);
}

export class TaskStoreHolds {
  readonly stores = new Map<string, Set<string>>();
  private readonly observed = new Map<string, Set<string>>();

  constructor(private dataDir: string, private recordHolds: boolean) {
    if (lstatSync(dataDir, {throwIfNoEntry:false})) this.load();
  }

  private load(only?: string) {
    for (const name of readdirSync(this.dataDir)) {
      const match = holdName.exec(name);
      if (!match) continue;
      const directory = join(this.dataDir, 'bots', match[1]);
      if (only && only !== directory) continue;
      const path = match[2]?.replaceAll('+', '/') ?? '';
      if (path && !accountFile(path)) continue;
      const paths = this.stores.get(directory) ?? new Set<string>();
      if (path) this.observe(directory, path);
      paths.add(path);
      this.stores.set(directory, paths);
    }
  }

  private marker(directory: string, name: string) {
    return join(this.dataDir, holdPrefix + basename(directory) + (name && '-' + name.replaceAll('/', '+')));
  }

  // Keep the first pass's evidence in memory. A later layout failure may be
  // the first sign that the volume disappeared.
  observe(directory: string, name: string) {
    const names = this.observed.get(directory) ?? new Set<string>();
    names.add(name);
    this.observed.set(directory, names);
  }

  // Read names before metadata and file opens can fail. The directory
  // listing can still supply the name of a file whose lstat fails.
  inspect(directory: string) {
    const scan = (prefix: string) => {
      const entries = readdirSync(join(directory, prefix));
      for (const name of entries) {
        const path = join(prefix, name);
        if (accountFile(path)) this.observe(directory, path);
      }
      return entries;
    };
    const entries = scan('');
    if (entries.includes('worker')) scan('worker');
    if (entries.includes('crypto')) {
      for (const device of scan('crypto')) if (deviceDirectory.test(device)) scan(join('crypto', device));
    }
    for (const name of this.observed.get(directory) ?? []) {
      if (!statSync(join(directory, name)).isFile()) throw new Error('Restore the original bot store.');
    }
  }

  // Write ahead of account-local opens. An interrupted constructor or SDK
  // initialization cannot run a catch block. Recheck at asynchronous breaks,
  // merging any holds left by a concurrent replacement preflight.
  opening(directory: string) {
    const check = () => {
      this.load(directory);
      try {
        if (this.stores.has(directory) || this.observed.has(directory) || lstatSync(directory, {throwIfNoEntry:false}))
          this.inspect(directory);
      } finally {
        if (this.observed.has(directory)) this.hold(directory);
      }
    };
    check();
    const file = (name: typeof botStateFiles[keyof typeof botStateFiles]) => {
      const known = this.observed.get(directory)?.has(name);
      const entry = botStoreFile(join(directory, name), known);
      if (entry.exists && !known) {
        this.observe(directory, name);
        this.hold(directory);
      }
      return entry;
    };
    return {file, check, complete:() => { check(); this.restored(directory); }};
  }

  hold(directory: string) {
    const names = this.observed.get(directory);
    const paths = this.stores.get(directory) ?? new Set<string>();
    if (!names && paths.size) return;
    for (const name of names ?? ['']) {
      if (paths.has(name)) continue;
      if (this.recordHolds) {
        try { writeFileSync(this.marker(directory, name), holdSignature, {flag:'wx', mode:0o600, flush:true}); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        syncDirectory(this.dataDir);
      }
      paths.add(name);
    }
    this.stores.set(directory, paths);
  }

  private restored(directory: string) {
    const names = this.stores.get(directory);
    if (!names) return;
    for (const name of names) {
      const file = this.marker(directory, name);
      const entry = lstatSync(file, {throwIfNoEntry:false});
      if (entry?.nlink === 1 && entry.size === holdSignature.length && hasRecordHeader(file, holdSignature)) {
        unlinkSync(file);
        syncDirectory(this.dataDir);
      }
    }
    this.stores.delete(directory);
  }
}

// Keep affirmative task signatures even if the other journal cannot be read.
export function inspectBotTaskHistory(directory: string, requireExisting: boolean, holds?: TaskStoreHolds) {
  const result = {history:false, legacy:false, unavailable:false};
  const expected = holds?.stores.get(directory);
  try {
    if (!lstatSync(directory, {throwIfNoEntry:false})) {
      result.unavailable = requireExisting || !!expected;
    } else if (!statSync(directory).isDirectory()) {
      result.unavailable = true;
    } else {
      try { holds?.inspect(directory); }
      catch { result.unavailable = true; }
      for (const name of [taskStateFiles.continuation, taskStateFiles.executor] as const) {
        try {
          const entry = lstatSync(join(directory, name), {throwIfNoEntry:false});
          if (!entry) {
            if (expected?.has(name)) result.unavailable = true;
            continue;
          }
          holds?.observe(directory, name);
          const format = taskJournalFormat(directory, name, entry);
          if (format === 'legacy' || format === 'current') result.history = true;
          if (format === 'legacy') result.legacy = true;
          if (format === 'unknown') result.unavailable = true;
        } catch { result.unavailable = true; }
      }
    }
  } catch { result.unavailable = true; }
  if (result.unavailable) holds?.hold(directory);
  return result;
}

export function inspectTaskHistory(dataDir: string, enrolled = hasEnrollmentRecord(dataDir), holds?: TaskStoreHolds, wasPending?: boolean) {
  const migration = join(dataDir, taskMigrationFile);
  const pending = wasPending ?? (enrolled ? !!lstatSync(migration, {throwIfNoEntry:false}) :
    hasRecordHeader(migration, '{"kind":"' + taskMigrationKind + '",'));
  const state = {enrolled, history:enrolled || pending, legacy:pending,
    inventoryIncomplete:false, unavailableStores:new Set(holds?.stores.keys())};
  const bots = join(dataDir, 'bots');
  try {
    if (!lstatSync(bots, {throwIfNoEntry:false})) return state;
    const entries = opendirSync(bots);
    try {
      for (let entry; (entry = entries.readSync()); ) {
        if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const directory = join(bots, entry.name);
        const store = inspectBotTaskHistory(directory, true, holds);
        state.history ||= store.history;
        state.legacy ||= store.legacy;
        if (store.unavailable) state.unavailableStores.add(directory);
        else state.unavailableStores.delete(directory);
      }
    } finally { entries.closeSync(); }
  } catch { state.inventoryIncomplete = true; }
  return state;
}

export function hasTaskHistory(dataDir: string) {
  return hasEnrollmentRecord(dataDir) || inspectTaskHistory(dataDir, false).history;
}

export function writeAuthorityRecord(dataDir: string, name: string, value: string) {
  const path = join(dataDir, name);
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, value, {flag:'wx', mode:0o600, flush:true});
  try { renameSync(temporary, path); }
  catch (error) { unlinkSync(temporary); throw error; }
  syncDirectory(dataDir);
}

function readGeneration(dataDir: string, ownsInstance = false): string | undefined {
  const path = join(dataDir, generationFile);
  const entry = lstatSync(path, {throwIfNoEntry:false});
  if (!entry) return undefined;
  const invalid = () => new Error('Invalid task grant generation.');
  if (!entry.isFile()) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, {bigint:true});
    if (!stat.isFile() || stat.size !== BigInt(generationHeader.length + 36)) throw invalid();
    const record = readFileSync(fd, 'utf8');
    const value = record.slice(generationHeader.length);
    if (!record.startsWith(generationHeader) || !uuid.test(value)) throw invalid();
    if (stat.nlink !== 1n) {
      // A crash after exclusive publication can leave its private staging link.
      // Account for both names before trusting the file or removing that link.
      const temporary = path + '.' + value + '.tmp';
      const stage = lstatSync(temporary, {bigint:true, throwIfNoEntry:false});
      if (stat.nlink === 2n && stage?.dev === stat.dev && stage.ino === stat.ino) {
        if (ownsInstance) { unlinkSync(temporary); syncDirectory(dataDir); }
      } else if (fstatSync(fd).nlink !== 1) throw invalid();
    }
    return value;
  } finally { closeSync(fd); }
}

function publishFirstGeneration(dataDir: string, generation: string) {
  const path = join(dataDir, generationFile), temporary = path + '.' + generation + '.tmp';
  writeFileSync(temporary, generationHeader + generation, {flag:'wx', mode:0o600, flush:true});
  let published = true;
  try { linkSync(temporary, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    published = false;
  } finally { unlinkSync(temporary); }
  syncDirectory(dataDir);
  return published;
}

// An existing project entry here is only a reason to block legacy adoption.
export function observeTasksDisabled(dataDir: string) {
  const marker = join(dataDir, disabledObservation);
  if (!lstatSync(marker, {throwIfNoEntry:false})) {
    try { mkdirSync(marker, {mode:0o700}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    syncDirectory(dataDir);
  }
}

// A caller holding the instance lock supplies its configured enrollment state.
// A configuration check or contended preflight only reads the current generation.
export function taskGrantEnrollment(dataDir: string, enroll?: boolean) {
  let value = readGeneration(dataDir, enroll !== undefined);
  let adoptLegacy = false;
  if (value === undefined && enroll !== undefined) {
    // This marker can only prevent inheritance. Ordinary workspace-backed data
    // may contain any entry at this name, which we neither open nor replace.
    const marker = join(dataDir, disabledObservation);
    const disabled = lstatSync(marker, {throwIfNoEntry:false});
    if (enroll) {
      // A replacement preflight can withdraw work while this instance holds
      // the lock. Only the creator may adopt legacy journals into its UUID.
      const initial = randomUUID();
      const created = publishFirstGeneration(dataDir, initial);
      adoptLegacy = created && !disabled && !lstatSync(join(dataDir, policyGrantFile), {throwIfNoEntry:false});
      value = readGeneration(dataDir);
      if (!value) throw new Error('Task grant generation disappeared during enrollment.');
      adoptLegacy &&= value === initial;
    } else observeTasksDisabled(dataDir);
  }
  return {generation:value, adoptLegacy};
}

// A refused replacement can rotate this record while the original instance
// holds the lock. Losing the record also withdraws that instance's grants.
export function taskGrantIsCurrent(dataDir: string, generation: string | undefined) {
  return generation !== undefined && readGeneration(dataDir) === generation;
}

const grantId = /^[a-f0-9]{64}$/;

export function readTaskPolicyGrants(dataDir: string): Record<string, string | null> | undefined {
  const file = join(dataDir, policyGrantFile);
  if (!lstatSync(file, {throwIfNoEntry:false})) return undefined;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('Invalid task policy grant record.');
    const data = JSON.parse(readFileSync(fd, 'utf8'));
    if (data?.kind !== policyGrantKind || data.version !== 1 || !data.grants || typeof data.grants !== 'object' || Array.isArray(data.grants) ||
        Object.entries(data.grants).some(([id, token]) => !grantId.test(id) ||
          (token !== null && (typeof token !== 'string' || !uuid.test(token))))) throw new Error('Invalid task policy grant record.');
    return data.grants;
  } finally { closeSync(fd); }
}

function policyGrantId(bot: string, owner: string, name: string, profile: TaskProfile) {
  return createHash('sha256').update(JSON.stringify([bot, owner, name, profile.stages])).digest('hex');
}

// A contended preflight cannot update the lock owner's per-profile snapshot.
// On rejection, keep its generation only if every recorded grant is retained.
export function withdrawRejectedTaskPolicy(dataDir: string, owner: string, policies: ReadonlyMap<string, ReadonlyMap<string, TaskProfile>>, enrolled: boolean) {
  let previous: Record<string, string | null> | undefined;
  try { previous = readTaskPolicyGrants(dataDir); }
  catch { /* An indeterminate record cannot affirm the running grants. */ }
  if (previous) {
    const removed = new Set(Object.keys(previous));
    for (const [bot, profiles] of policies)
      for (const [name, profile] of profiles) removed.delete(policyGrantId(bot, owner, name, profile));
    if (!removed.size) return;
  }
  withdrawTaskGrants(dataDir, enrolled || !!previous);
}

// The instance lock serializes policy snapshots. An uninterrupted grant keeps
// its identity even when a sibling changes. A returning grant gets a new
// identity, including when its old journal was unmounted during withdrawal.
export function recordTaskPolicyGrants(dataDir: string, owner: string, policies: Map<string, Map<string, TaskProfile>>,
  enrollment: ReturnType<typeof taskGrantEnrollment>) {
  if (!enrollment.generation) return;
  try {
    const previous = readTaskPolicyGrants(dataDir);
    const first = !previous && enrollment.adoptLegacy && taskGrantIsCurrent(dataDir, enrollment.generation);
    const current: Record<string, string | null> = {};
    let changed = false;
    for (const [bot, profiles] of policies) {
      for (const [name, profile] of profiles) {
        const id = policyGrantId(bot, owner, name, profile);
        const continuing = previous && Object.hasOwn(previous, id);
        // Only the verified first enrollment may match an unstamped legacy
        // profile. A missing snapshot after that point withdraws old grants.
        const token = continuing ? previous[id] : first ? null : randomUUID();
        current[id] = token;
        if (!continuing) changed = true;
        if (token) profiles.set(name, {...profile, incarnation:token});
      }
    }
    if (!previous || changed || Object.keys(previous).length !== Object.keys(current).length)
      writeAuthorityRecord(dataDir, policyGrantFile, JSON.stringify({kind:policyGrantKind, version:1, grants:current}));
  } catch (cause) {
    // Defer all dispatch when the shared history cannot be committed. A
    // healthy generation file also invalidates grants across a later restart.
    withdrawTaskGrants(dataDir, true);
    throw new Error('Could not reconcile the task policy grant record. Repair storage and restart.', {cause});
  }
}

// Replacement preflight can withdraw the current writer while it owns the
// instance lock. Replacing the generation also covers unavailable journals.
export function withdrawTaskGrants(dataDir: string, enrolled = false) {
  const next = randomUUID();
  // A verified enrollment already permits replacement. Only callers with
  // journal history alone must first prove ownership of the generation path.
  if (!enrolled && !hasEnrollmentRecord(dataDir)) {
    if (publishFirstGeneration(dataDir, next)) return;
    if (!hasEnrollmentRecord(dataDir)) {
      // A v1 or indeterminate store can require withdrawal while a project
      // file occupies the generation path. Block adoption even after it moves.
      observeTasksDisabled(dataDir);
      throw new Error('The task generation path is occupied. Preserve the existing file and restore isolated task storage before restarting.');
    }
  }
  writeAuthorityRecord(dataDir, generationFile, generationHeader + next);
}

export function requireIsolatedTaskWorkspace(dataDir: string, workspace: string,
  required = hasTaskHistory(dataDir), unavailable?: StoreUnavailable) {
  if (required && taskStorageOverlapsWorkspace(dataDir, workspace, unavailable))
    throw new Error('Task journals require DATA_DIR and every agent workspace to be separate. Restore isolation and restart.');
}

export function botTaskDirectory(dataDir: string, bot: string) {
  return join(dataDir, 'bots', createHash('sha256').update(bot).digest('hex'));
}

function taskJournalPaths(dataDir: string, bot: string) {
  const directory = botTaskDirectory(dataDir, bot);
  return {directory, marker:join(dataDir, 'pending-task-revocation-' + basename(directory))};
}

function taskJournalState(directory: string, marker: string, workspaces: ReadonlySet<string>) {
  const status = classifyTaskJournal(directory, workspaces);
  const pending = status !== 'workspace-owned' && lstatSync(marker, {throwIfNoEntry:false});
  if (pending && !pending.isDirectory()) throw new Error('Invalid pending task revocation marker.');
  if (pending && status === 'absent') throw new Error('Restore the task journal to complete its pending revocation.');
  return {status, pending};
}

export function checkTaskJournal(dataDir: string, bot: string, workspaces: ReadonlySet<string>) {
  const {directory, marker} = taskJournalPaths(dataDir, bot);
  const {status, pending} = taskJournalState(directory, marker, workspaces);
  if (status === 'isolated') readContinuationJournal({path:join(directory, taskStateFiles.continuation), exists:true}, bot);
  if (pending) {
    // Reconciliation removes the empty marker after revoking the journal.
    const entries = opendirSync(marker);
    try { if (entries.readSync()) throw new Error('Invalid pending task revocation marker.'); }
    finally { entries.closeSync(); }
  }
  return status;
}

// Called under the connector instance lock. The empty marker lives outside the
// bot directory so it survives a failure to inspect or update the journal.
export function reconcileTaskJournal(dataDir: string, bot: string, owner: string,
  profiles: ReadonlyMap<string, TaskProfile> | undefined, workspaces: ReadonlySet<string>, generation?: string, adoptLegacy = false,
  pendingRevocations?: Map<string, string>) {
  const {directory, marker} = taskJournalPaths(dataDir, bot);
  try {
    const {status, pending} = taskJournalState(directory, marker, workspaces);
    if (status !== 'isolated') return status;
    new ContinuationTasks({path:join(directory, taskStateFiles.continuation), exists:true}, bot, owner,
      name => pending ? undefined : profiles?.get(name), undefined, generation,
      adoptLegacy && !pending && taskGrantIsCurrent(dataDir, generation));
    if (pending && pendingRevocations) pendingRevocations.set(directory, marker);
    else if (pending) {
      rmdirSync(marker);
      syncDirectory(dataDir);
    }
    return status;
  } catch (cause) {
    try {
      for (const workspace of workspaces) operatorFileOutsideWorkspace(dataDir, workspace, 'Task revocation state');
      const pending = lstatSync(marker, {throwIfNoEntry:false});
      if (!pending) mkdirSync(marker, {mode:0o700});
      else if (!pending.isDirectory()) throw new Error('Invalid pending task revocation marker.');
      syncDirectory(dataDir);
    } catch (markerError) {
      throw new AggregateError([cause, markerError], 'Could not reconcile the task journal or persist its pending revocation.');
    }
    throw new Error('Task recovery is pending. Repair the journal and restart to revoke its outstanding grants.', {cause});
  }
}

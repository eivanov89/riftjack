import { createHash } from 'node:crypto';
import { fstatSync, lstatSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Account } from './accounts.js';
import { validId } from './executor-protocol.js';
import { normalizeExecutorJob } from './executor-jobs.js';
import { decodeContinuationJournal, exactRevision } from './task-continuation.js';
import { syncDirectory } from '../scripts/executor-storage.mjs';
import { botTaskDirectory, taskJournalFormat, taskMigrationFile, taskMigrationKind, writeAuthorityRecord } from './task-recovery.js';
import { classifyTaskJournal, taskStateFiles } from './workspace.js';

export const coldMigrationInstructions = 'Stop the legacy supervisor and connector, mount all previously used bot stores, then run scripts/start-connector.sh --migrate-task-queues from the instance directory. Keep rollback offline until migration completes.';

// Both git and source-archive connectors leave the SQLite lock file after a
// start attempt. Only a git build may also leave a successful-start revision.
// Neither file says whether the published task writer ran on this instance.
export function hasPriorConnectorStart(dataDir: string) {
  return ['connector.lock.sqlite', 'startup-version.json'].some(name =>
    !!lstatSync(join(dataDir, name), {throwIfNoEntry:false}));
}

export function taskQueueStartupError(state: {legacy:boolean; enrolled:boolean; priorStart:boolean; observedDisabled:boolean; inventoryIncomplete:boolean; unavailableStores:ReadonlySet<string>}, configured: boolean, policyReconciled = false) {
  if (state.legacy) return coldMigrationInstructions;
  if (state.inventoryIncomplete) return 'Cannot enumerate the bot stores. Restore access to the bot store directory and retry.';
  if (configured && state.unavailableStores.size && !policyReconciled) return 'Restore all unreadable bot stores before enabling task workflows.';
  if (configured && state.priorStart && !state.enrolled && !state.observedDisabled) {
    return 'This data directory shows a prior connector start attempt. If you know this instance never used the v1 task writer, start the new connector once with TASK_CONTINUATION_FILE unset, then enable tasks. If it used v1 or you are unsure, follow the offline upgrade. ' + coldMigrationInstructions;
  }
}

// The host launcher holds the startup lock after verifying the supervisor
// and child are offline. A regular child or direct invocation cannot enroll
// a legacy store during a supervisor's backoff or restart gap.
export function requireOfflineMigrationLock(dataDir: string) {
  const fd = process.env.RIFTJACK_MIGRATION_LOCK_FD;
  if (!fd || !/^\d+$/.test(fd)) throw new Error(coldMigrationInstructions);
  const held = fstatSync(Number(fd)), lock = statSync(join(dataDir, 'connector-start.lock'));
  if (!held.isFile() || held.dev !== lock.dev || held.ino !== lock.ino) throw new Error(coldMigrationInstructions);
}

const names = [taskStateFiles.continuation, taskStateFiles.executor] as const;
const hash = /^[a-f0-9]{64}$/;
const inventoryVersion = 3;

type JournalName = typeof names[number];
type MigrationJournal = Parameters<typeof decodeContinuationJournal>[0] & {
  jobs?: Parameters<typeof normalizeExecutorJob>[0][];
};

// Journal sealing changes the envelope and normalizes old representations.
// Preserve all record fields, including send/receipt progress, independent of
// property ordering. Arrays retain their order.
function recordFingerprint(name: JournalName | 'revoked', record: unknown) {
  const serialized = JSON.stringify([name, record], (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(serialized).digest('hex');
}

function journalEvidence(name: JournalName, data: MigrationJournal) {
  const evidence = new Set<string>(), ids = new Set<string>();
  if (name === taskStateFiles.continuation) {
    const {tasks} = decodeContinuationJournal(data);
    for (const {revoked, ...task} of tasks) {
      if (ids.has(task.id)) throw new Error('Restore the task journal with unique task IDs.');
      ids.add(task.id);
      const state = recordFingerprint(name, task);
      evidence.add(state);
      // The offline converter can withdraw an active grant. A retired grant
      // must still be retired on every retry.
      if (revoked) evidence.add(recordFingerprint('revoked', state));
    }
  } else {
    if (!Array.isArray(data.jobs)) throw new Error('Restore the executor queue.');
    for (const job of data.jobs) {
      if (ids.has(job.id)) throw new Error('Restore the executor queue with unique job IDs.');
      ids.add(job.id);
      if (!job.task) continue;
      if (!validId(job.id) || typeof job.task.id !== 'string' || !hash.test(job.task.id) ||
          typeof job.task.revision !== 'string' || !exactRevision(job.task.revision))
        throw new Error('Restore the executor queue with valid task stage identities.');
      evidence.add(recordFingerprint(name, normalizeExecutorJob(job)));
    }
  }
  return evidence;
}

function requireObservedRecords(path: string, records: Set<string>, expected?: Set<string>) {
  if (expected && [...expected].some(record => !records.has(record)))
    throw new Error('Restore the previously observed task journal or executor queue ' + path + '.');
}

// Persist what was visible before converting the first journal. On a retry,
// losing a store previously seen during the handoff must not certify completion.
export function beginTaskQueueMigration(dataDir: string, onHistory?: () => void) {
  const file = join(dataDir, taskMigrationFile);
  const old = lstatSync(file, {throwIfNoEntry:false});
  const inventory = new Set<string>();
  const evidence = new Map<string, Set<string>>();
  // A probe is pinned before the first byte is scanned. Strong logical
  // identities replace the temporary backing constraint after a complete read.
  const probes = new Map<string, {backing:string; legacy:boolean}>();
  const restore = (path: string) => new Error('Restore the original journal backing for ' + path + ' and retry the offline migration.');
  if (old) {
    if (!old.isFile() || old.nlink !== 1) throw new Error('Invalid migration inventory.');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved?.kind !== taskMigrationKind || saved.version !== inventoryVersion || !Array.isArray(saved.paths))
      throw new Error('Invalid migration inventory.');
    for (const path of saved.paths) {
      if (typeof path !== 'string' || !/^[a-f0-9]{64}(?:\/(?:executor-jobs|continuation-tasks)\.json)?$/.test(path))
        throw new Error('Invalid migration inventory.');
      inventory.add(path);
    }
    // The pending handoff is already evidence of task history, even if a
    // damaged probe or record prevents us from completing it.
    onHistory?.();
    if (!saved.evidence || typeof saved.evidence !== 'object' || Array.isArray(saved.evidence) ||
        !saved.probes || typeof saved.probes !== 'object' || Array.isArray(saved.probes))
      throw new Error('Invalid migration inventory.');
    for (const [path, value] of Object.entries(saved.probes)) {
      if (!inventory.has(path) || !path.includes('/') || !value || typeof value !== 'object' ||
          !('backing' in value) || typeof value.backing !== 'string' || !/^\d+:\d+:-?\d+:\d+:-?\d+$/.test(value.backing) ||
          !('legacy' in value) || typeof value.legacy !== 'boolean') throw new Error('Invalid migration inventory.');
      probes.set(path, {backing:value.backing, legacy:value.legacy});
    }
    for (const [path, records] of Object.entries(saved.evidence)) {
      if (!inventory.has(path) || !path.includes('/') || !Array.isArray(records) || !records.length ||
          !records.every(record => typeof record === 'string' && hash.test(record)))
        throw new Error('Invalid migration inventory.');
      evidence.set(path, new Set(records));
    }
  }
  let savedSize = old ? inventory.size : -1;
  function saveInventory(changed = false) {
    if (!changed && inventory.size === savedSize) return;
    const record = Object.fromEntries([...evidence].map(([path, records]) => [path, [...records]]));
    writeAuthorityRecord(dataDir, taskMigrationFile, JSON.stringify({
      kind:taskMigrationKind, version:inventoryVersion, paths:[...inventory], evidence:record, probes:Object.fromEntries(probes),
    }));
    savedSize = inventory.size;
  }
  function recordEvidence(path: string, records: Set<string>) {
    // At this point the backing was fully decoded. A known-wrong substitute
    // must not prevent restoration of the previously identified original.
    let changed = probes.delete(path);
    try {
      const previous = evidence.get(path);
      requireObservedRecords(path, records, previous);
      if (records.size > (previous?.size ?? 0)) {
        evidence.set(path, records);
        changed = true;
      }
    } finally { if (changed) saveInventory(true); }
  }
  saveInventory(); // Establish the pending handoff even if directory enumeration fails.
  const bots = join(dataDir, 'bots');
  const stores = lstatSync(bots, {throwIfNoEntry:false}) ? readdirSync(bots).filter(id => hash.test(id)) : [];
  for (const id of stores) inventory.add(id);
  saveInventory();

  // Every task journal transfers its backing pin to record evidence on the
  // first complete read. A sealed envelope says nothing about whether this
  // handoff has seen the grants, sends and receipts inside it.
  let discoveryError: unknown;
  for (const name of names) {
    for (const id of stores) {
      try {
        const directory = join(bots, id);
        const entry = lstatSync(join(directory, name), {throwIfNoEntry:false});
        if (!entry) continue;
        const path = id + '/' + name;
        inventory.add(path);
        const format = taskJournalFormat(directory, name, entry, (fd, format) => {
          const probe = probes.get(path)!;
          if (probe.legacy && format !== 'legacy') throw restore(path);
          if (format === 'legacy' && !probe.legacy) {
            probe.legacy = true;
            saveInventory(true);
          }
          onHistory?.();
          if (fstatSync(fd).nlink !== 1) throw new Error('Restore the isolated journal ' + path + '.');
          recordEvidence(path, journalEvidence(name, JSON.parse(readFileSync(fd, 'utf8'))));
        }, fd => {
          const st = fstatSync(fd, {bigint:true});
          const backing = [st.dev, st.ino, st.birthtimeNs, st.size, st.mtimeNs].join(':');
          const probe = probes.get(path);
          if (probe) {
            if (probe.backing !== backing) throw restore(path);
          } else {
            probes.set(path, {backing, legacy:false});
            saveInventory(true);
          }
        });
        if (format === 'ordinary') {
          if (probes.get(path)?.legacy) throw restore(path);
          recordEvidence(path, new Set());
        }
      } catch (error) { discoveryError ??= error; }
    }
    saveInventory();
  }
  if (discoveryError) throw discoveryError;
  const [unresolved] = probes.keys();
  if (unresolved) throw restore(unresolved);
  return {paths:inventory, evidence, wasPending:!!old, recordEvidence, pendingRevocations:new Map<string, string>()};
}

// Check every inventoried path, including orphaned bot stores. A queue that
// already accepted a stage exists even if its volume temporarily looks empty.
export function finishTaskQueueMigration(dataDir: string, inventory: ReturnType<typeof beginTaskQueueMigration>, accounts: Account[], workspaces: Set<string>) {
  const bots = join(dataDir, 'bots');
  const registered = new Map(accounts.map(account => [basename(botTaskDirectory(dataDir, account.userId)), account]));
  for (const path of inventory.paths) {
    const [id, name] = path.split('/');
    const directory = join(bots, id);
    if (!statSync(directory, {throwIfNoEntry:false})?.isDirectory()) throw new Error('Restore bot store ' + id + '.');
    if (!name) continue;
    const journal = names.find(n => n === name)!;
    if (classifyTaskJournal(directory, workspaces, journal) !== 'isolated')
      throw new Error('Restore the isolated journal ' + path + '.');
    const data = JSON.parse(readFileSync(join(directory, journal), 'utf8'));
    if (inventory.evidence.has(path) && data.version !== 2)
      throw new Error('Restore and seal the previously observed task journal or executor queue ' + path + '.');
    if (journal === taskStateFiles.executor) {
      if (!Array.isArray(data.jobs) || (data.version !== 1 && data.version !== 2))
        throw new Error('Restore the executor queue ' + path + '.');
      if (data.version === 1 && data.jobs.every((job: {task?:unknown}) => !job.task)) continue;
      const account = registered.get(id);
      if (account?.kind !== 'codex' && account?.kind !== 'claude') throw new Error('Restore the executor bot registry entry for ' + id + '.');
      if (data.version !== 2) throw new Error('Restore and seal ' + path + '.');
    } else {
      if (!registered.has(id)) throw new Error('Restore the bot registry entry for ' + id + '.');
      if (data.version !== 2 || !Array.isArray(data.tasks)) throw new Error('Restore and seal ' + path + '.');
    }
    // A conversion may have withdrawn a grant. Persist that stronger state
    // before inspecting another archive or removing the pending inventory.
    inventory.recordEvidence(path, journalEvidence(journal, data));
    if (journal === taskStateFiles.continuation) {
      // Until this exact withdrawal is durable in the inventory the marker
      // remains the instruction to repeat it, even across a journal rename.
      const marker = inventory.pendingRevocations.get(directory);
      if (marker) {
        if (data.tasks.some((task: {revoked:boolean}) => !task.revoked))
          throw new Error('Restore the withdrawn grants in ' + path + '.');
        rmdirSync(marker);
        syncDirectory(dataDir);
        inventory.pendingRevocations.delete(directory);
      }
      const admitted = (data.tasks as {id:string; cursor:number; source:string; revision:string}[]).filter(task => task.cursor > 0);
      if (!admitted.length) continue;
      const restore = () => new Error('Restore the executor queue for previously admitted task stages in ' + id + '.');
      if (classifyTaskJournal(directory, workspaces, taskStateFiles.executor) !== 'isolated') throw restore();
      const queue = JSON.parse(readFileSync(join(directory, taskStateFiles.executor), 'utf8'));
      if (queue.version !== 2 || !Array.isArray(queue.jobs)) throw restore();
      const tasksByJobId = new Map((queue.jobs as {id:string; task?:{id:string; revision:string}}[]).map(job => [job.id, job.task]));
      for (const task of admitted) {
        const queuedTask = tasksByJobId.get(task.source);
        if (queuedTask?.id !== task.id || queuedTask.revision !== task.revision) throw restore();
      }
    }
  }
  if (inventory.pendingRevocations.size) throw new Error('Restore the task journals with pending revocations.');
  unlinkSync(join(dataDir, taskMigrationFile));
  syncDirectory(dataDir);
}

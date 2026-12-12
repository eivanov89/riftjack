import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class InstanceBusyError extends Error {
  constructor() { super('Another connector is using this data directory. Stop that instance before starting another.'); }
}

// SQLite's exclusive transaction holds OS file locks for this process. No data
// is committed: the database is only a lock, independent of the diagnostic PID.
// Never unlink this file, even on clean shutdown: contenders must use one inode.
export function lockInstance(dir: string, initializeEmptyDirectory?: () => void): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const database = 'connector.lock.sqlite';
  const file = join(dir, database);
  const pidFile = join(dir, 'connector.pid');
  const pid = String(process.pid);
  let db: DatabaseSync | undefined;
  try {
    // Distinguish the first provisioning attempt from an earlier writer or
    // a contender that created the lock database before we acquired it.
    let empty = false;
    if (initializeEmptyDirectory) {
      try {
        closeSync(openSync(file, 'wx', 0o600));
        empty = readdirSync(dir).length === 1;
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    // BEGIN EXCLUSIVE may create a rollback journal. Recheck under the lock
    // before replacing a stale PID or creating any other instance state.
    if (empty && readdirSync(dir).every(name => name === database || name === database + '-journal')) {
      initializeEmptyDirectory?.();
    }
    // Only the lock owner can replace a stale PID, including a reused live PID.
    writeFileSync(pidFile, pid, { mode: 0o600 });
  } catch (error) {
    db?.close();
    const code = (error as { errcode?: number }).errcode;
    if (code === 5 || code === 6) throw new InstanceBusyError(); // SQLITE_BUSY / SQLITE_LOCKED
    throw error;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try {
      if (readFileSync(pidFile, 'utf8') === pid) unlinkSync(pidFile);
    } catch { /* Diagnostic cleanup must not prevent releasing the OS lock. */ }
    db!.close();
  };
  process.once('exit', release);
  return release;
}

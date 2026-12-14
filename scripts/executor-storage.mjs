import { randomUUID } from 'node:crypto';
import { openSync, closeSync, writeFileSync, fsyncSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function syncDirectory(dir) {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
// A relocated journal can share its directory with unrelated files, including
// another ledger at path + '.tmp'. The caller must sync the directory after replacement.
export function replaceJournal(path, value) {
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp');
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
// Persist contents before replacement, then the directory entry before returning.
// Callers must not launch a command or acknowledge admission if this fails.
export function saveJson(path, value, previous) {
  replaceJournal(path, value);
  try { syncDirectory(dirname(path)); }
  catch (error) {
    // The replacement is visible even though its durability is unknown.
    // A caller staging an uncommitted change can restore its live snapshot.
    if (previous !== undefined) {
      try { saveJson(path, previous); }
      catch (rollback) { throw new AggregateError([error, rollback], 'Could not confirm journal rollback.'); }
    }
    throw error;
  }
}

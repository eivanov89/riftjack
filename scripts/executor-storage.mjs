import { openSync, closeSync, writeFileSync, fsyncSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

export function syncDirectory(dir) {
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
// Stage the whole file before the final admission check. The caller must
// sync the parent directory after replacement.
export function replaceJson(path, value, beforeReplace) {
  const temp = path + '.tmp';
  const fd = openSync(temp, 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  beforeReplace?.();
  renameSync(temp, path);
}
// Persist contents before replacement, then the directory entry before returning.
// Callers must not launch a command or acknowledge admission if this fails.
export function saveJson(path, value, previous) {
  replaceJson(path, value);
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

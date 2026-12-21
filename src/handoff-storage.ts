import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// The scheduler replaces the state file atomically. If the open inode has
// already been unlinked, inspect the replacement before granting a dispatch.
export function readHandoffSnapshot(file: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink > 1n) throw new Error('Linked handoff data requires a single-link regular file.');
      if (stat.nlink === 0n) continue;
      return { value: JSON.parse(readFileSync(fd, 'utf8')), stat };
    } finally { closeSync(fd); }
  }
  throw new Error('Linked handoff data changed repeatedly while being opened.');
}

// The caller invalidates cached state and syncs the directory after replacement.
export function replaceHandoffSnapshot(ledger: string, records: unknown) {
  const temp = ledger + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(records)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, ledger);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

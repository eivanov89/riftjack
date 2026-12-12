import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { taskGrantEnrollment } from '../../src/task-recovery.js';

const [directory, point] = process.argv.slice(2);
const generation = join(directory, 'task-grant-generation');
const {writeFileSync, linkSync, unlinkSync, fsyncSync} = fs;

mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => {
  const [file, , options] = args;
  if (typeof file === 'string' && file.startsWith(generation)) {
    if (point === 'created') { writeFileSync(file, '', options); process.exit(42); }
    writeFileSync(...args);
    if (point === 'flushed') process.exit(42);
  } else writeFileSync(...args);
});
mock.method(fs, 'linkSync', (...args: Parameters<typeof linkSync>) => {
  linkSync(...args);
  if (args[1] === generation && point === 'published') process.exit(42);
});
mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
  unlinkSync(file);
  if (String(file).startsWith(generation) && point === 'unlinked') process.exit(42);
});
mock.method(fs, 'fsyncSync', (fd: number) => {
  fsyncSync(fd);
  if (fs.fstatSync(fd).isDirectory() && point === 'synced') process.exit(42);
});
syncBuiltinESMExports();
taskGrantEnrollment(directory, true);

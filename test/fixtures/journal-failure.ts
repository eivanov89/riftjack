import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mock, type TestContext } from 'node:test';

// Fail only the journal replacement, leaving the previous record and other saves intact.
export function failJournalSave(file: string, t?: TestContext) {
  const rename = fs.renameSync;
  const replacement = (t?.mock ?? mock).method(fs, 'renameSync', (source: fs.PathLike, destination: fs.PathLike) => {
    if (destination === file) throw Object.assign(new Error('Cannot replace journal'), { code: 'EISDIR' });
    rename(source, destination);
  });
  syncBuiltinESMExports();
  const restore = () => { replacement.mock.restore(); syncBuiltinESMExports(); };
  t?.after(restore);
  return restore;
}

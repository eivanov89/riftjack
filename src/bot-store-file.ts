import { lstatSync } from 'node:fs';

// Pass one lookup result from account startup to the reader. A second
// optional probe could silently turn a known file into a fresh store.
export type BotStoreFile = string | {path:string; exists:boolean};

export function botStoreFile(file: BotStoreFile, required = false) {
  if (typeof file !== 'string') return file;
  const entry = lstatSync(file, {throwIfNoEntry:required});
  return {path:file, exists:!!entry};
}

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, statSync, type BigIntStats, type Stats } from 'node:fs';
import { linuxWorkspaceMounts } from './linux-mounts.js';
import { dirname, isAbsolute, join, sep } from 'node:path';

// Walk the same components the kernel traverses. A link may enter a writable
// workspace and leave it again, including through another link or "..".
function resolveComponents(file: string, label: string,
  exposed?: (entry: BigIntStats | undefined) => boolean,
  mountExposed?: (path: string, subtree: boolean) => boolean): string | undefined {
  const absolute = isAbsolute(file) ? file : process.cwd() + sep + file;
  const components = absolute.split(sep);
  let current: string = sep, links = 0;
  while (components.length) {
    const name = components.shift()!;
    if (!name || name === '.') continue;
    if (name === '..') { current = dirname(current); continue; }
    const next = join(current, name);
    if (mountExposed?.(next, false)) return undefined;
    let info: BigIntStats | undefined;
    try { info = lstatSync(next, {bigint:true, throwIfNoEntry:false}); }
    catch (error) {
      // An unreadable component can still have confirmed or indeterminate
      // mounts beneath it. Evaluate that evidence before isolating the store.
      if (mountExposed?.(next, true)) return undefined;
      throw error;
    }
    if (exposed?.(info)) return undefined;
    if (info?.isSymbolicLink()) {
      if (++links > 40) throw Object.assign(new Error(label + ' has too many symbolic links.'), {code:'ELOOP'});
      const target = readlinkSync(next);
      if (isAbsolute(target)) current = sep;
      components.unshift(...target.split(sep));
    } else current = next;
  }
  return current;
}

function sameEntry(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}

export function traversesDirectory(file: string, directory: string, label: string): boolean {
  const root = statSync(directory, {bigint:true});
  return sameEntry(root, statSync(sep, {bigint:true})) ||
    resolveComponents(file, label, info => sameEntry(info, root)) === undefined;
}

// Snapshot the workspace view once per layout check. The component walk also
// evaluates intermediate symlink entries and the intended path of a new file.
export function protectedWorkspace(workspace: string) {
  const root = statSync(workspace, {bigint:true, throwIfNoEntry:false});
  // Read the workspace side once, outside any individual store's failure
  // boundary. A location can traverse a protected directory via a symlink.
  const identity = (entry: BigIntStats) => entry.dev + '/' + entry.ino;
  const systemRoot = statSync(sep, {bigint:true});
  const ancestors = new Set([identity(systemRoot)]);
  const resolved = resolveComponents(workspace, 'Agent workspace', entry => {
    if (entry?.isDirectory()) ancestors.add(identity(entry));
    return false;
  });
  const mounts = linuxWorkspaceMounts(resolved!);
  const filesystemRoot = sameEntry(root, systemRoot);
  return (file: string, label: string, targetTemporary = false) => {
    const target = resolveComponents(file, label, info => sameEntry(info, root), mounts?.overlaps);
    if (filesystemRoot || target === undefined || mounts?.overlaps(target) ||
        (targetTemporary && mounts?.overlaps(target + '.tmp'))) return true;
    const entry = statSync(file, {bigint:true, throwIfNoEntry:false});
    return entry?.isDirectory() === true && ancestors.has(identity(entry));
  };
}

export function operatorFileOutsideWorkspace(file: string, workspace: string, label: string) {
  if (traversesDirectory(file, workspace, label)) throw new Error(label + ' must be outside every agent workspace.');
}

function requireOperatorFile(st: Stats, label: string) {
  if (!st.isFile() || st.nlink !== 1) throw new Error(label + ' must be a single-link regular file.');
}

export function checkOperatorFile(file: string, workspace: string, label: string) {
  operatorFileOutsideWorkspace(file, workspace, label);
  requireOperatorFile(statSync(file), label);
}

export function readOperatorFile(file: string, workspace: string, label: string, maxBytes?: number) {
  checkOperatorFile(file, workspace, label);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    requireOperatorFile(st, label);
    if (maxBytes !== undefined && st.size > maxBytes) throw new Error(label + ' exceeds its file size limit.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

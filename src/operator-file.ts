import { lstatSync, readlinkSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';

// Walk the same components the kernel traverses. A link may enter a writable
// workspace and leave it again, including through another link or "..".
export function operatorFileOutsideWorkspace(file: string, workspace: string, label: string) {
  const root = statSync(workspace, { bigint: true });
  const absolute = isAbsolute(file) ? file : process.cwd() + sep + file;
  const components = absolute.split(sep);
  let current: string = sep, links = 0;
  const filesystemRoot = statSync(current, { bigint: true });
  if (root.ino === filesystemRoot.ino && root.dev === filesystemRoot.dev) {
    throw new Error(label + ' must be outside every agent workspace.');
  }
  while (components.length) {
    const name = components.shift()!;
    if (!name || name === '.') continue;
    if (name === '..') { current = dirname(current); continue; }
    const next = join(current, name);
    const info = lstatSync(next, { bigint: true, throwIfNoEntry: false });
    if (info?.dev === root.dev && info.ino === root.ino) throw new Error(label + ' must be outside every agent workspace.');
    if (info?.isSymbolicLink()) {
      if (++links > 40) throw new Error(label + ' has too many symbolic links.');
      const target = readlinkSync(next);
      if (isAbsolute(target)) current = sep;
      components.unshift(...target.split(sep));
    } else current = next;
  }
}

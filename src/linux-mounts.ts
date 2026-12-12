import { readFileSync } from 'node:fs';
import { platform } from 'node:os';
import { posix } from 'node:path';

// mountinfo records the filesystem-relative root at each namespace mount point.
// A bind of a directory or a single file retains these backing coordinates.
interface Mount {
  id: string;
  parent: string;
  device: string;
  root: string;
  point: string;
  type: string;
  children: Mount[];
}
interface Region {
  mount: Mount;
  root: string;
  hidden: string[];
}
function inside(path: string, root: string) {
  return path === root || path.startsWith(root === '/' ? '/' : root + '/');
}
function indeterminate(reason: string, mount?: Mount) {
  const subject = mount ? `Linux mount ${mount.id} at ${JSON.stringify(mount.point)}` : 'the Linux mount table';
  return new Error(`Cannot verify ${subject} for task workspace isolation (${reason}).`);
}
function decodePath(value: string) {
  const escapes: Record<string, string> = {'040':' ', '011':'\t', '012':'\n', '134':'\\'};
  return value.replace(/\\([0-7]{3})|\\/g, (_match, code: string) => {
    if (!Object.hasOwn(escapes, code)) throw indeterminate('invalid path escape');
    return escapes[code];
  });
}
function canonical(path: string) {
  return path.startsWith('/') && path === posix.resolve(path) && !path.endsWith(' (deleted)');
}
function coordinate(mount: Mount, path: string) {
  return posix.join(mount.root, posix.relative(mount.point, path));
}

// Distinct local volumes have distinct device numbers. An overlay mount can
// share an underlying directory with another volume. A single merged view can
// still be compared with itself, including its binds. Other backing schemes
// (network filesystems, subvolume mappings and userspace servers) need evidence
// beyond this table, even when two mount sources have different display names.
const localFilesystems = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'tmpfs', 'ramfs']);
function intersects(a: Region, b: Region, pointOnly: boolean) {
  if (!localFilesystems.has(a.mount.type) || !localFilesystems.has(b.mount.type)) {
    if (a.mount.type !== 'overlay' || b.mount.type !== 'overlay' || a.mount.device !== b.mount.device) {
      const opaque = localFilesystems.has(a.mount.type) ? b.mount : a.mount;
      throw indeterminate('cannot establish backing storage for ' + opaque.type + ' across these views', opaque);
    }
  }
  if (a.mount.device !== b.mount.device) return false;
  const common = inside(b.root, a.root) ? b.root : !pointOnly && inside(a.root, b.root) ? a.root : undefined;
  return common !== undefined && !a.hidden.some(hole => inside(common, hole)) && !b.hidden.some(hole => inside(common, hole));
}

export class LinuxMountTable {
  private readonly mounts: Mount[];
  private readonly byPoint = new Map<string, Mount>();
  private readonly uncertain: {mount: Mount; reason: string}[] = [];
  constructor(mountInfo: string) {
    if (!mountInfo.endsWith('\n') || /[\0\uFFFD]/.test(mountInfo)) throw indeterminate('incomplete or undecodable input');
    const byId = new Map<string, Mount>();
    for (const line of mountInfo.slice(0, -1).split('\n')) {
      const fields = line.split(' '), separator = fields.indexOf('-', 6);
      if (separator < 6 || separator + 4 !== fields.length || fields.includes('') ||
          !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1]) || !/^\d+:\d+$/.test(fields[2])) throw indeterminate('invalid record');
      const [id, parent, device] = fields, root = decodePath(fields[3]), point = decodePath(fields[4]);
      const mount: Mount = {id, parent, device, root, point, type:fields[separator + 1], children:[]};
      if (!canonical(point)) throw indeterminate('unlocatable mount point', mount);
      if (byId.has(id)) throw indeterminate('duplicate mount ID', mount);
      if (this.byPoint.has(point)) this.uncertain.push({mount, reason:'stacked mount point'});
      byId.set(id, mount);
      this.byPoint.set(point, mount);
    }
    if (!this.byPoint.has('/')) throw indeterminate('missing namespace root');
    this.mounts = [...byId.values()];
    for (const mount of this.mounts) {
      const parent = byId.get(mount.parent);
      if (mount.point === '/') {
        if (parent && parent !== mount) throw indeterminate('invalid namespace root parent', mount);
      } else {
        if (!parent || !inside(mount.point, parent.point)) throw indeterminate('missing or inconsistent parent', mount);
        if (parent.point !== mount.point && parent.point !== this.covering(posix.dirname(mount.point)).point)
          this.uncertain.push({mount, reason:'mount is shadowed by a different parent'});
        parent.children.push(mount);
      }
    }
    // With one parent per record, a cycle cannot be reached from the root.
    const reachable = [this.covering('/')];
    for (const mount of reachable) for (const child of mount.children) reachable.push(child);
    if (reachable.length !== this.mounts.length) throw indeterminate('disconnected parent chain');
  }
  private covering(path: string) {
    if (!posix.isAbsolute(path)) throw indeterminate('path must be absolute');
    let mount = this.byPoint.get(path);
    while (!mount) {
      path = posix.dirname(path);
      mount = this.byPoint.get(path);
    }
    return mount;
  }
  private regions(path: string, subtree: boolean): Region[] {
    for (const {mount, reason} of this.uncertain) {
      if (inside(path, mount.point) || (subtree && inside(mount.point, path))) throw indeterminate(reason, mount);
    }
    const covering = this.covering(path);
    const mounts = subtree ? [covering, ...this.mounts.filter(m => m !== covering && inside(m.point, path))] : [covering];
    return mounts.map(mount => {
      if (!canonical(mount.root)) {
        const deleted = mount.root.endsWith('//deleted') || mount.root.endsWith(' (deleted)');
        throw indeterminate(deleted ? 'deleted backing path' : 'filesystem root has no canonical backing path', mount);
      }
      return {mount, root:mount === covering ? coordinate(mount, path) : mount.root,
        hidden:mount.children.map(child => coordinate(mount, child.point))};
    });
  }
  workspace(path: string) {
    const visible = this.regions(path, true);
    return {overlaps: (protectedPath: string, subtree = true) => this.regions(protectedPath, subtree)
      .some(region => visible.some(work => intersects(work, region, !subtree)))};
  }
}

// A later validation observes the current namespace. Identical observations
// share their parsed table across accounts and journals.
let previous: {description: string; table: LinuxMountTable} | undefined;
export function linuxWorkspaceMounts(path: string) {
  if (platform() !== 'linux') return undefined;
  let description: string;
  try { description = readFileSync('/proc/self/mountinfo', 'utf8'); }
  catch (cause) { throw new Error('Cannot read /proc/self/mountinfo for task workspace isolation.', {cause}); }
  if (!previous || description !== previous.description) previous = {description, table:new LinuxMountTable(description)};
  return previous.table.workspace(path);
}

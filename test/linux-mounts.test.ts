import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { test } from 'node:test';
import { LinuxMountTable, linuxWorkspaceMounts } from '../src/linux-mounts.js';

// Synthetic filesystem descriptions only. Each root is a path within the
// filesystem identified by its major:minor device number.
const root = '1 0 8:1 / / rw - ext4 /dev/example rw';
const volume = '2 1 8:2 / /volume rw - ext4 /dev/other rw';
function view(...lines: string[]) {
  return new LinuxMountTable([...lines, ''].join('\n')).workspace('/projects/demo');
}

test('Linux storage checks compare filesystem-relative subtrees on both sides', () => {
  const ordinary = view(root, volume, '3 1 8:1 /projects/demo-old /projects/demo/vendor rw - ext4 disk rw');
  assert.equal(ordinary.overlaps('/projects/demo-notes'), false);
  assert.equal(ordinary.overlaps('/volume/state'), false);
  assert.equal(ordinary.overlaps('/projects/demo-old/record'), true);

  const alias = '3 1 8:2 /records /projects/demo/cache rw - ext4 disk rw';
  assert.equal(view(root, volume, alias).overlaps('/volume/records/account'), true);
  assert.equal(view(root, volume, alias).overlaps('/volume/recordset'), false);
  assert.equal(view(root, volume, alias).overlaps('/volume'), true);
  const state = '4 1 8:2 /records/keys /state/bots/keys rw - ext4 disk rw';
  assert.equal(view(root, alias, state).overlaps('/state'), true);
});

test('a covering mount determines coordinates and a submount hides its original subtree', () => {
  const projects = '2 1 8:2 /shared /projects rw - ext4 disk rw';
  const mounts = [root, projects, '3 1 8:2 /shared/demo /records rw - ext4 disk rw'];
  assert.equal(view(...mounts).overlaps('/records/journal'), true);
  const hidden = '4 2 8:3 / /projects/demo/cache rw - tmpfs tmpfs rw';
  assert.equal(view(...mounts, hidden).overlaps('/records/cache/task'), false);
  assert.equal(view(root, '3 1 8:1 /relocated\\040state /projects/demo/settings rw - ext4 disk rw')
    .overlaps('/relocated state/file'), true);
});

test('incomplete or ambiguous Linux filesystem evidence cannot establish isolation', () => {
  for (const lines of [[], [volume], [root, 'unparseable'], [root, root],
    [root, '2 1 8:1 /bad\\099path /alias rw - ext4 disk rw'],
    [root, '2 18 8:1 /data /projects/demo/alias rw - ext4 disk rw']])
    assert.throws(() => view(...lines), /mount/i);
  const opaque = view(root, '2 1 0:5 / /mounted rw - fuse.example custom rw');
  assert.throws(() => opaque.overlaps('/mounted/state'), /mount/i);
});

test('an unrelated system mount stack permits disjoint files and preserves ordinary overlap checks', () => {
  const table = new LinuxMountTable([
    root,
    '2 1 0:23 / /proc rw - proc proc rw',
    '3 2 0:32 / /proc/sys/fs/binfmt_misc rw - autofs systemd-1 rw',
    '4 3 0:46 / /proc/sys/fs/binfmt_misc rw - binfmt_misc binfmt_misc rw',
    '5 1 0:41 / /tmp rw - tmpfs tmpfs rw',
    '6 5 0:41 /state /tmp/project/reference rw - tmpfs tmpfs rw',
    '',
  ].join('\n'));
  const workspace = table.workspace('/tmp/project');
  assert.equal(workspace.overlaps('/tmp/other/file'), false);
  assert.equal(workspace.overlaps('/tmp/state/file'), true);

  // Both the covering mount and all submounts must be known on each side.
  for (const path of ['/proc', '/proc/sys/fs/binfmt_misc', '/proc/sys/fs/binfmt_misc/status']) {
    assert.throws(() => table.workspace(path), /mount/i);
    assert.throws(() => workspace.overlaps(path), /mount/i);
  }
});

test('a relevant stack of local filesystems stays indeterminate in either record order', () => {
  const lower = '2 1 8:2 /records /storage rw - ext4 data rw';
  const upper = '3 2 8:3 /public /storage rw - ext4 public rw';
  for (const stack of [[lower, upper], [upper, lower]]) {
    const mounts = new LinuxMountTable([root, ...stack, ''].join('\n'));
    const workspace = mounts.workspace('/project');
    assert.equal(workspace.overlaps('/storage-archive/file'), false);
    assert.throws(() => workspace.overlaps('/storage/file'), /mount/i);
    assert.throws(() => mounts.workspace('/storage/project'), /mount/i);
  }
});

test('a stack disconnected from its namespace parent is an invalid table', () => {
  assert.throws(() => view(root, '2 3 8:2 / /other rw - ext4 data rw', '3 2 8:3 / /other rw - ext4 data rw'), /mount/i);
});

for (const [description, entries, point, id, reason] of [
  ['namespace handle', ['3 1 0:44 net:[12345] /run/example/ns rw - nsfs nsfs rw'], '/run/example/ns', '3', /filesystem root/i],
  ['deleted bind source', ['3 1 8:1 /old//deleted /run/example/deleted rw - ext4 disk rw'], '/run/example/deleted', '3', /deleted/i],
  ['mount shadowed by a later parent', ['2 1 8:2 / /run/example rw - ext4 disk rw',
    '3 1 8:3 / /run/example/hidden rw - ext4 disk rw'], '/run/example/hidden', '3', /shadow/i],
  ['stacked mount', ['2 1 8:2 / /run/example/stack rw - ext4 disk rw',
    '3 2 8:3 / /run/example/stack rw - ext4 disk rw'], '/run/example/stack', '3', /stack/i],
  ['btrfs subvolume', ['3 1 0:44 /@state /run/example/btrfs rw - btrfs disk rw'], '/run/example/btrfs', '3', /btrfs/i],
] as const) test('Linux mount checks scope and diagnose a ' + description, () => {
  const table = new LinuxMountTable([root, ...entries, ''].join('\n'));
  const workspace = table.workspace('/tmp/project');
  assert.equal(workspace.overlaps('/tmp/state/file'), false);
  assert.equal(workspace.overlaps('/tmp/project/file'), true);
  const named = (e: Error) => e.message.includes(point) && e.message.includes(id) && reason.test(e.message);
  assert.throws(() => workspace.overlaps(point + '/file'), named);
  assert.throws(() => workspace.overlaps('/run/example'), named);
  assert.throws(() => table.workspace('/run/example').overlaps('/tmp/state/file'), named);
});

test('overlay coordinates are comparable within one merged filesystem and indeterminate across its backing volumes', () => {
  const overlay = '1 0 0:30 / / rw - overlay overlay rw';
  const workspace = view(overlay, volume);
  assert.equal(workspace.overlaps('/state'), false);
  assert.equal(workspace.overlaps('/projects/demo/journal'), true);
  assert.throws(() => workspace.overlaps('/volume/state'), /mount 1 .*overlay/i);
});

test('account revalidation observes a changed Linux table and a later repair', t => {
  let description = root + '\n';
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof original>) =>
    args[0] === '/proc/self/mountinfo' ? description : original(...args));
  t.mock.method(os, 'platform', () => 'linux');
  syncBuiltinESMExports();
  try {
    const check = () => linuxWorkspaceMounts('/project')!.overlaps('/storage/file');
    assert.equal(check(), false);
    description += '2 1 8:1 /storage /project/ref rw - ext4 data rw\n';
    assert.equal(check(), true);
    description = root + '\n';
    assert.equal(check(), false);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

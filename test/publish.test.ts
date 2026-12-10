import { interactivePublication, publicationMode } from '../src/publication-grant.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync, existsSync } from 'node:fs';
import { linkSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preparePublish, pushReviewed, pushReviewedBatch, requestPublish, publishInput, pushFailure, publicationDestination } from '../src/publish.js';

import { PublicError } from '../src/errors.js';

test('only an explicit GitHub denial matching the reviewed destination names the repository and account', () => {
  const url = 'https://github.com/example/project.git';
  const failure = (stderr: string) => new PublicError('Git failed', { cause: { stderr } });
  const denied = failure('remote: Permission to example/project.git denied to demo-user.\nfatal: HTTP 403\n');
  assert.equal(pushFailure(url, denied, 'uncertain').message, 'GitHub denied write access to example/project for account demo-user.');
  assert.match(pushFailure('git@github.com:example/project.git', denied, 'uncertain').message, /demo-user/);
  for (const other of ['https://github.com/example/other', 'https://mirror.example/example/project.git']) {
    assert.equal(pushFailure(other, denied, 'uncertain').message, 'uncertain');
  }
  assert.equal(pushFailure(url, failure('fatal: HTTP 403'), 'uncertain').message, 'uncertain');
});

function setup(t: { after(fn: () => void): void }, existing = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'publish-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('init', '--bare', remote);
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git('add', '.'); git('commit', '-m', 'Initial');
  git('remote', 'add', 'origin', remote);
  if (existing) git('push', 'origin', 'main');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'file.txt'), 'base\n<script>alert("test")</script>\n'); git('add', '.'); git('commit', '-m', 'Update <script>');
  const head = git('rev-parse', 'HEAD');
  const input = { repository: repo, remote: 'origin', branch: 'main' };
  const prepare = () => preparePublish(input, root, new AbortController().signal);
  const remoteHead = () => git('ls-remote', 'origin', 'refs/heads/main').split('\t')[0] || null;
  return { root, repo, remote, git, base, head, input, prepare, remoteHead };
}
const signal = () => new AbortController().signal;

test('review uses committed outgoing history and escapes HTML with numbered diff lines', async t => {
  const f = setup(t);
  writeFileSync(join(f.repo, 'file.txt'), 'uncommitted-private-text');
  writeFileSync(join(f.repo, 'untracked.txt'), 'untracked-private-text');
  const r = await f.prepare();
  assert.equal(r.base, f.base); assert.equal(r.head, f.head);
  assert.deepEqual(r.commits, [f.head]); assert.equal(r.workingTreeDirty, true);
  assert.match(r.html, /&lt;script&gt;/); assert.doesNotMatch(r.html, /<script>|uncommitted-private-text|untracked-private-text/);
  assert.match(r.html, /Content-Security-Policy/); assert.match(r.html, /class="line add"/);
  assert.match(r.html, /class="number">2</);
  assert.equal(f.remoteHead(), f.base);
  assert.ok(Object.isFrozen(r));
});

test('review includes reverted intermediate changes, renames, deletions and binary markers', async t => {
  const f = setup(t);
  writeFileSync(join(f.repo, 'temporary.txt'), 'intermediate-change');
  f.git('add', '.'); f.git('commit', '-m', 'Add temporary file');
  rmSync(join(f.repo, 'temporary.txt')); renameSync(join(f.repo, 'file.txt'), join(f.repo, 'renamed.txt'));
  writeFileSync(join(f.repo, 'binary.dat'), Buffer.from([0, 1, 2, 0, 4]));
  f.git('add', '-A'); f.git('commit', '-m', 'Rename, delete and add binary');
  const r = await f.prepare();
  assert.match(r.html, /rename from file.txt/); assert.match(r.patch, /Binary files/);
  assert.doesNotMatch(r.patch, /intermediate-change/);
  assert.match(r.html, /intermediate-change/); assert.match(r.html, /deleted file mode/);
  assert.equal(r.commits.length, 3);
});

test('new branch report covers the complete tree and history', async t => {
  const f = setup(t, false), r = await f.prepare();
  assert.equal(r.base, null); assert.equal(r.commits.length, 2);
  assert.match(r.patch, /new file mode/); assert.match(r.patch, /\+base/);
  await pushReviewed(r, signal()); assert.equal(f.remoteHead(), f.head);
});

test('new branch excludes a long published history and ignores local tracking refs', async t => {
  const f = setup(t);
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  let parent = f.head;
  for (let i = 0; i < 101; i++) parent = f.git('commit-tree', tree, '-p', parent, '-m', 'Published ' + i);
  f.git('update-ref', 'refs/heads/main', parent);
  f.git('push', 'origin', 'main');
  f.git('--git-dir=' + f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  f.git('commit', '--allow-empty', '-m', 'Only new change');
  const head = f.git('rev-parse', 'HEAD');
  f.git('update-ref', 'refs/remotes/origin/main', head);
  const r = await preparePublish({ ...f.input, branch: 'feature' }, f.root, signal());
  assert.equal(r.base, null); assert.equal(r.reviewBase, parent);
  assert.deepEqual(r.baseReference, { ref: 'refs/heads/main', head: parent });
  assert.deepEqual(r.commits, [head]); assert.equal(r.patch, '');
  assert.match(r.html, new RegExp(parent));
  await pushReviewed(r, signal());
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/feature').split('\t')[0], head);
});

test('new branch uses the common ancestor when the published default branch diverged', async t => {
  const f = setup(t);
  f.git('--git-dir=' + f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  f.git('checkout', '-b', 'other', f.base);
  writeFileSync(join(f.repo, 'remote-only.txt'), 'Only remote');
  f.git('add', '.'); f.git('commit', '-m', 'Remote diverges');
  const remoteTip = f.git('rev-parse', 'HEAD');
  f.git('push', 'origin', 'HEAD:main'); f.git('checkout', 'main');
  const r = await preparePublish({ ...f.input, branch: 'feature' }, f.root, signal());
  assert.equal(r.reviewBase, f.base); assert.equal(r.baseReference?.head, remoteTip);
  assert.deepEqual(r.commits, [f.head]); assert.doesNotMatch(r.patch, /remote-only/);
  await pushReviewed(r, signal());
  assert.equal(f.remoteHead(), remoteTip);
});

for (const change of ['published-base', 'new-destination'] as const) test(`new-branch review rejects changed ${change}`, async t => {
  const f = setup(t);
  f.git('--git-dir=' + f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const r = await preparePublish({ ...f.input, branch: 'feature' }, f.root, signal());
  f.git('push', 'origin', change === 'published-base' ? 'HEAD:main' : 'HEAD:feature');
  await assert.rejects(pushReviewed(r, signal()), /changed after review/);
});

test('creating a branch at an already published tip still requires approval', async t => {
  const f = setup(t);
  f.git('push', 'origin', 'HEAD:main');
  f.git('--git-dir=' + f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  let requested = false;
  const result = await requestPublish({ ...f.input, branch: 'feature' }, f.root, f.root, 1024 ** 2, signal(), async request => {
    requested = true;
    assert.match(request.text, /Published base reference/);
    return request.deny;
  }, async () => {}, interactivePublication);
  assert.ok(requested); assert.match(result, /declined/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/feature'), '');
});

test('reviewed push sends only the approved commit and no unrelated tags', async t => {
  const f = setup(t), r = await f.prepare();
  f.git('tag', '-a', 'unrelated', '-m', 'Tag'); f.git('config', 'push.followTags', 'true');
  await pushReviewed(r, signal()); assert.equal(f.remoteHead(), f.head);
  assert.equal(f.git('ls-remote', 'origin', 'refs/tags/unrelated'), '');
  await assert.rejects(f.prepare(), /nothing to publish/);
});

for (const change of ['head', 'remote', 'destination'] as const) test(`publication refuses changed ${change}`, async t => {
  const f = setup(t), r = await f.prepare();
  if (change === 'head') f.git('commit', '--allow-empty', '-m', 'Later');
  if (change === 'remote') { const other = join(f.root, 'other.git'); f.git('init', '--bare', other); f.git('remote', 'set-url', '--push', 'origin', other); }
  if (change === 'destination') f.git('push', 'origin', 'HEAD:main');
  await assert.rejects(pushReviewed(r, signal()), /changed after review/);
});

test('remote race after revalidation is rejected by the explicit lease', async t => {
  const f = setup(t), r = await f.prepare();
  await assert.rejects(pushReviewed(r, signal(), async () => { f.git('commit', '--allow-empty', '-m', 'Concurrent publication'); f.git('push', 'origin', 'HEAD:main'); }), /not confirmed/);
  assert.equal(f.remoteHead(), f.git('rev-parse', 'HEAD'));
  assert.notEqual(f.remoteHead(), f.head);
});

test('outside workspaces and unsupported remotes are rejected', async t => {
  const f = setup(t);
  await assert.rejects(preparePublish(f.input, join(f.root, 'remote.git'), signal()), /workspace/);
  f.git('remote', 'set-url', '--push', 'origin', 'ext::echo unsafe');
  await assert.rejects(f.prepare(), /HTTPS, SSH/);
  f.git('remote', 'set-url', '--push', 'origin', 'https://user:password@example.com/repo');
  await assert.rejects(f.prepare(), /credential-free/);
  f.git('remote', 'set-url', '--push', 'origin', f.remote);
  assert.throws(() => publishInput({ ...f.input, remote: '--help' }), /Supply/);
  assert.throws(() => publishInput({ ...f.input, force: true }), /Supply/);
});

for (const approved of [false, true]) test(`report attachment precedes ${approved ? 'approval' : 'denial'} and is cleaned up`, async t => {
  const f = setup(t); let path = '';
  const result = await requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(), async request => {
    path = request.attachments![0].path;
    const html = readFileSync(path, 'utf8'); assert.match(html, /Publication review/);
    assert.match(request.text, new RegExp(f.head)); assert.equal(f.remoteHead(), f.base);
    return approved ? request.approve! : request.deny;
  }, async () => {}, interactivePublication);
  assert.equal(existsSync(path), false);
  assert.equal(f.remoteHead(), approved ? f.head : f.base);
  assert.match(result, approved ? /Published/ : /declined/);
});

test('cancellation, access revocation, attachment failure and size limit never publish', async t => {
  const f = setup(t);
  await assert.rejects(requestPublish(f.input, f.root, f.root, 1, signal(), async () => assert.fail('No approval'), async () => {}, interactivePublication), /attachment limit/);
  await assert.rejects(requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(), async () => { throw new Error('Delivery failed'); }, async () => {}, interactivePublication), /Delivery failed/);
  await assert.rejects(requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(), async r => r.approve!, async () => { throw new Error('Revoked'); }, interactivePublication), /Revoked/);
  const controller = new AbortController();
  await assert.rejects(requestPublish(f.input, f.root, f.root, 1024 ** 2, controller.signal, async r => { controller.abort(); return r.approve!; }, async () => {}, interactivePublication));
  assert.equal(f.remoteHead(), f.base);
});

test('report-only CLI emits structured metadata, never pushes and refuses overwriting its output', t => {
  const f = setup(t), output = join(f.root, 'review.html');
  const args = ['--import', 'tsx', 'scripts/prepare-publish.mts', '--workspace', f.root, '--request', JSON.stringify(f.input), '--output', output];
  const metadata = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(metadata.head, f.head); assert.equal(metadata.published, false);
  assert.equal(metadata.output, output); assert.match(metadata.sha256, /^[a-f0-9]{64}$/);
  assert.match(readFileSync(output, 'utf8'), /Publication review/);
  const before = readFileSync(output, 'utf8');
  const failed = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  const diagnostic = JSON.parse(failed.stderr.trim().split('\n').at(-1)!);
  assert.equal(diagnostic.operation, 'publish.prepare');
  assert.ok(diagnostic.errorDetails.nodes.some((node: { code?: string }) => node.code === 'EEXIST'));
  assert.ok(failed.stderr.includes(output));
  assert.equal(readFileSync(output, 'utf8'), before);
  assert.equal(f.remoteHead(), f.base);
});

function rewritten(t: { after(fn: () => void): void }) {
  const f = setup(t);
  f.git('push', 'origin', 'HEAD:main');
  f.git('commit', '--amend', '-m', 'Rewritten update');
  return f;
}

for (const approved of [false, true]) test(`history replacement ${approved ? 'approval' : 'denial'} reviews both histories before pushing`, async t => {
  const f = rewritten(t), head = f.git('rev-parse', 'HEAD');
  const r = await f.prepare();
  assert.equal(r.historyReplacement, true); assert.equal(r.base, f.head);
  assert.equal(r.patch, ''); assert.deepEqual(r.commits, [head]);
  assert.deepEqual(r.removedHistory.map(c => c.oid), [f.head]);
  assert.match(r.html, /History replacement/); assert.match(r.html, /Removed history/);
  assert.match(r.html, /Update &lt;script&gt;/); assert.doesNotMatch(r.html, /<script>/);
  assert.ok(Object.isFrozen(r.removedHistory));
  const result = await requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(), async request => {
    assert.match(request.text, /HISTORY REPLACEMENT/); assert.match(request.text, /Removed commits/);
    assert.match(readFileSync(request.attachments![0].path, 'utf8'), new RegExp(f.head));
    assert.equal(f.remoteHead(), f.head);
    return approved ? request.approve! : request.deny;
  }, async () => {}, interactivePublication);
  assert.equal(f.remoteHead(), approved ? head : f.head);
  assert.match(result, approved ? /Published/ : /declined/);
});

for (const race of ['before-validation', 'after-validation'] as const) test(`history replacement preserves concurrent updates ${race}`, async t => {
  const f = rewritten(t), r = await f.prepare();
  const concurrent = f.git('commit-tree', f.git('rev-parse', f.head + '^{tree}'), '-p', f.head, '-m', 'Concurrent work');
  const advance = () => { f.git('push', 'origin', concurrent + ':main'); };
  if (race === 'before-validation') advance();
  await assert.rejects(pushReviewed(r, signal(), async () => { if (race === 'after-validation') advance(); }),
    race === 'before-validation' ? /changed after review/ : /not confirmed/);
  assert.equal(f.remoteHead(), concurrent);
});

test('rebase shows fresh base commits and old reverted history', async t => {
  const f = setup(t);
  writeFileSync(join(f.repo, 'temporary.txt'), 'Old history only');
  f.git('add', '.'); f.git('commit', '-m', 'Intermediate');
  rmSync(join(f.repo, 'temporary.txt')); f.git('add', '-A'); f.git('commit', '-m', 'Revert');
  f.git('push', 'origin', 'HEAD:main');
  const oldHead = f.git('rev-parse', 'HEAD');
  f.git('checkout', '-b', 'upstream', f.base);
  writeFileSync(join(f.repo, 'new-base.txt'), 'Upstream change');
  f.git('add', '.'); f.git('commit', '-m', 'Fresh base');
  const upstream = f.git('rev-parse', 'HEAD'); f.git('cherry-pick', f.head);
  const r = await f.prepare();
  assert.equal(r.base, oldHead); assert.equal(r.historyReplacement, true);
  assert.equal(r.commits.length, 2); assert.ok(r.commits.includes(upstream));
  assert.equal(r.removedHistory.length, 3); assert.match(r.html, /Old history only/);
  assert.match(r.patch, /Upstream change/); assert.doesNotMatch(r.patch, /Old history only/);
});

test('rollback lists removed commits even without outgoing commits', async t => {
  const f = setup(t); f.git('push', 'origin', 'HEAD:main'); f.git('reset', '--hard', f.base);
  const r = await f.prepare();
  assert.equal(r.historyReplacement, true); assert.equal(r.commits.length, 0);
  assert.deepEqual(r.removedHistory.map(c => c.oid), [f.head]); assert.match(r.patch, /-<script>/);
});

test('removed history counts towards the review limit', async t => {
  const f = setup(t); let parent = f.head;
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  for (let i = 0; i < 101; i++) parent = f.git('commit-tree', tree, '-p', parent, '-m', 'Old ' + i);
  f.git('push', 'origin', parent + ':main');
  await assert.rejects(f.prepare(), /100 outgoing and removed/);
});

test('unrelated history is rejected without changing the destination', async t => {
  const f = setup(t);
  const unrelated = f.git('commit-tree', f.git('rev-parse', 'HEAD^{tree}'), '-m', 'Unrelated root');
  f.git('checkout', '--detach', unrelated);
  await assert.rejects(f.prepare()); assert.equal(f.remoteHead(), f.base);
});

for (const rewrite of [false, true]) test(`published main history does not exhaust the limit on ${rewrite ? 'rebase' : 'merge'}`, async t => {
  const f = setup(t);
  f.git('push', 'origin', 'HEAD:feature');
  f.git('--git-dir=' + f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  f.git('checkout', '-b', 'fresh', f.base);
  writeFileSync(join(f.repo, 'upstream.txt'), 'Upstream must not appear in PR diff');
  f.git('add', '.'); f.git('commit', '-m', 'Upstream change');
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  let parent = f.git('rev-parse', 'HEAD');
  for (let i = 0; i < 105; i++) parent = f.git('commit-tree', tree, '-p', parent, '-m', 'Published ' + i);
  f.git('reset', '--hard', parent); f.git('push', 'origin', 'HEAD:main');
  if (rewrite) f.git('cherry-pick', f.head);
  else { f.git('checkout', 'main'); f.git('merge', '--no-ff', parent, '-m', 'Merge published main'); }
  const head = f.git('rev-parse', 'HEAD');
  // A forged tracking ref must not hide this unpublished commit.
  f.git('update-ref', 'refs/remotes/origin/main', head);
  const r = await preparePublish({ ...f.input, branch: 'feature' }, f.root, signal());
  assert.deepEqual(r.commits, [head]);
  assert.equal(r.publishedHistory.length, 106);
  assert.equal(r.historyReplacement, rewrite);
  assert.equal(r.removedHistory.length, rewrite ? 1 : 0);
  assert.doesNotMatch(r.patch, /Upstream must not appear in PR diff/);
  assert.match(r.patch, /script/);
  assert.equal(r.reviewBase, parent);
  assert.match(r.html, /Already published incoming history/);
  assert.match(r.html, new RegExp(parent));
  assert.equal(r.base, f.head);
  await pushReviewed(r, signal());
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/feature').split('\t')[0], head);
});

test('history known only to another remote still counts towards the limit', async t => {
  const f = setup(t);
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  let parent = f.head;
  for (let i = 0; i < 101; i++) parent = f.git('commit-tree', tree, '-p', parent, '-m', 'Unpublished ' + i);
  f.git('update-ref', 'refs/heads/main', parent);
  const other = join(f.root, 'other.git'); f.git('init', '--bare', other);
  f.git('remote', 'add', 'other', other); f.git('push', 'other', 'main');
  f.git('update-ref', 'refs/remotes/origin/main', parent);
  await assert.rejects(f.prepare(), /100 outgoing and removed/);
});

test('an unrelated published reference changing after review does not invalidate approval', async t => {
  const f = setup(t);
  f.git('push', 'origin', f.base + ':refs/heads/known');
  const r = await f.prepare();
  f.git('push', 'origin', f.head + ':refs/heads/known');
  await pushReviewed(r, signal());
  assert.equal(f.remoteHead(), f.head);
});

function forkRebase(t: { after(fn: () => void): void }, large = false) {
  const f = setup(t);
  f.git('--git-dir=' + f.remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  f.git('push', 'origin', 'HEAD:feature');
  const upstream = join(f.root, 'upstream.git');
  f.git('init', '--bare', '-b', 'main', upstream);
  f.git('remote', 'add', 'upstream', upstream);
  f.git('checkout', '-b', 'fresh-base', f.base);
  writeFileSync(join(f.repo, 'upstream-only.txt'), large ? 'public upstream payload\n'.repeat(400_000) : 'public upstream payload\n');
  f.git('add', '.'); f.git('commit', '-m', 'Upstream advances');
  let parent = f.git('rev-parse', 'HEAD');
  if (large) {
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    for (let i = 0; i < 101; i++) parent = f.git('commit-tree', tree, '-p', parent, '-m', 'Published upstream ' + i);
    f.git('reset', '--hard', parent);
  }
  f.git('push', 'upstream', 'HEAD:main');
  f.git('cherry-pick', f.head);
  const head = f.git('rev-parse', 'HEAD');
  // A forged tracking ref must not let an unpublished commit disappear.
  f.git('update-ref', 'refs/remotes/upstream/main', head);
  const input = { ...f.input, branch: 'feature', review_base: { remote: 'upstream', branch: 'main' } };
  const tip = () => f.git('ls-remote', 'origin', 'refs/heads/feature').split('\t')[0];
  return { ...f, input, upstream, parent, rebased: head, tip };
}

test('explicit upstream excludes over 8 MiB and 100 published commits while retaining both PR histories', async t => {
  const f = forkRebase(t, true);
  const r = await preparePublish(f.input, f.root, signal());
  assert.equal(r.reviewBase, f.parent);
  assert.equal(r.base, f.head); assert.equal(r.historyReplacement, true);
  assert.deepEqual(r.upstreamReference, { remote: 'upstream', url: f.upstream, ref: 'refs/heads/main', head: f.parent });
  assert.deepEqual(r.commits, [f.rebased]);
  assert.equal(r.publishedHistory.length, 102);
  assert.deepEqual(r.removedHistory.map(c => c.oid), [f.head]);
  assert.doesNotMatch(r.html, /public upstream payload/);
  assert.match(r.patch, /alert/);
  assert.ok(r.html.includes(f.upstream) && r.html.includes(f.parent));
  assert.equal(f.tip(), f.head);
});

for (const approved of [false, true]) test(`explicit upstream rebase ${approved ? 'approval' : 'denial'} uses the exact destination lease`, async t => {
  const f = forkRebase(t);
  const result = await requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(), async request => {
    assert.match(request.text, /Published upstream base/);
    assert.ok(request.text.includes(f.parent));
    assert.equal(f.tip(), f.head);
    return approved ? request.approve! : request.deny;
  }, async () => {}, interactivePublication);
  assert.match(result, approved ? /Published/ : /declined/);
  assert.equal(f.tip(), approved ? f.rebased : f.head);
  assert.equal(f.remoteHead(), f.base); // The fork's default branch is untouched.
});

for (const change of ['advance', 'delete', 'remote-url', 'destination'] as const) test(`explicit upstream refuses changed ${change} after review`, async t => {
  const f = forkRebase(t), r = await preparePublish(f.input, f.root, signal());
  if (change === 'advance') f.git('push', 'upstream', 'HEAD:main');
  if (change === 'delete') f.git('--git-dir=' + f.upstream, 'update-ref', '-d', 'refs/heads/main');
  if (change === 'remote-url') f.git('remote', 'set-url', 'upstream', f.remote);
  if (change === 'destination') f.git('push', '--force', 'origin', f.parent + ':feature');
  await assert.rejects(pushReviewed(r, signal()), /changed after review/);
  assert.equal(f.tip(), change === 'destination' ? f.parent : f.head);
});

test('explicit upstream rejects unpublished and unrelated bases', async t => {
  const f = forkRebase(t);
  await assert.rejects(preparePublish({ ...f.input, review_base: { remote: 'upstream', branch: 'local-only' } }, f.root, signal()), /not published/);
  const unrelated = f.git('commit-tree', f.git('rev-parse', 'HEAD^{tree}'), '-m', 'Unrelated root');
  f.git('push', '--force', 'upstream', unrelated + ':main');
  await assert.rejects(preparePublish(f.input, f.root, signal()), /common ancestor/);
  assert.equal(f.tip(), f.head);
});

for (const base of [null, [], { remote: 'upstream' }, { remote: 'upstream', branch: 'main', head: 'a'.repeat(40) }, { remote: '-x', branch: 'main' }]) {
  test('invalid explicit review base is rejected: ' + JSON.stringify(base), () => {
    assert.throws(() => publishInput({ repository: '.', remote: 'origin', branch: 'feature', review_base: base }), /review_base/);
  });
}

test('explicit upstream does not bypass the limit for new unpublished changes', async t => {
  const f = forkRebase(t);
  writeFileSync(join(f.repo, 'large-new-change.txt'), 'unpublished payload\n'.repeat(500_000));
  f.git('add', '.'); f.git('commit', '-m', 'Oversized new change');
  await assert.rejects(preparePublish(f.input, f.root, signal()), /exceeds 8 MiB/);
  assert.equal(f.tip(), f.head);
});

test('review does not download thousands of unrelated remote branches', async t => {
  const f = setup(t);
  // Create an object only in the bare remote, so downloading it is observable.
  const unrelated = f.git('--git-dir=' + f.remote, 'commit-tree', f.git('rev-parse', f.base + '^{tree}'), '-m', 'Unrelated remote history');
  const refs = Array.from({ length: 2062 }, (_, i) => `create refs/heads/unrelated-${i} ${unrelated}\n`).join('');
  execFileSync('git', ['--git-dir=' + f.remote, 'update-ref', '--stdin'], { input: refs, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.throws(() => f.git('cat-file', '-e', unrelated));
  const r = await f.prepare();
  assert.deepEqual(r.commits, [f.head]);
  assert.throws(() => f.git('cat-file', '-e', unrelated), 'Unrelated history must not be fetched');
  assert.deepEqual(r.publishedReferences, [{ ref: 'refs/heads/main', head: f.base }]);
  await pushReviewed(r, signal());
  assert.equal(f.remoteHead(), f.head);
});

test('commits published on an unrelated branch retain their full review patches', async t => {
  const f = setup(t);
  f.git('push', 'origin', f.head + ':refs/heads/other-feature');
  const r = await f.prepare();
  assert.deepEqual(r.commits, [f.head]);
  assert.deepEqual(r.publishedHistory, []);
  assert.deepEqual(r.history.map(commit => commit.oid), [f.head]);
});

test('explicit review base ignores a changing destination default branch', async t => {
  const f = forkRebase(t);
  const r = await preparePublish(f.input, f.root, signal());
  assert.deepEqual(r.publishedReferences, [{ ref: 'refs/heads/feature', head: f.head }]);
  f.git('push', 'origin', f.head + ':refs/heads/main');
  await pushReviewed(r, signal());
  assert.equal(f.tip(), f.rebased);
});

test('report-only CLI retains the malformed request parser cause on stderr', () => {
  const failed = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/prepare-publish.mts',
    '--workspace', process.cwd(), '--request', 'invalid-request-json', '--output', 'unused-review.html'], { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /--request must contain a JSON object/);
  const diagnostic = JSON.parse(failed.stderr.trim().split('\n').at(-1)!);
  assert.ok(diagnostic.errorDetails.nodes.some((node: { name?: string }) => node.name === 'SyntaxError'));
});

test('standing publication grant pushes only the exact audited branch without prompting', async t => {
  const f = setup(t), branch = 'cases/demo', auditor = join(f.root, 'audit');
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'cases/', auditor };
  const submit = (name = branch, authorize = async () => {}) => requestPublish(
    { repository: '.', remote: 'origin', branches: [{ branch: name, head: f.head }] },
    f.repo, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'), authorize, publicationMode([grant]));
  writeFileSync(auditor, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await assert.rejects(submit(), /audit/i);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/'+branch), '');
  writeFileSync(auditor, '#!/bin/sh\ntest "$GIT_NO_REPLACE_OBJECTS" = 1 && test "$1" = cases/demo && test "$2" = '+f.head+' && test "$3" = new\n');
  await assert.rejects(submit(branch, async () => { throw Error('revoked'); }), /revoked/);
  await assert.rejects(submit('ordinary'), /Manual review/);
  const alias = join(f.repo, 'audit-alias');
  linkSync(auditor, alias);
  await assert.rejects(submit(), /audit/i);
  unlinkSync(alias);
  const receipt = await submit();
  assert.match(receipt, /Published/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/'+branch).split('\t')[0], f.head);
});

test('standing grant rejects rewrites and excludes multi-branch packages', async t => {
  const f = setup(t), auditor = join(f.root,'audit');
  writeFileSync(auditor,'#!/bin/sh\nexit 0\n',{mode:0o700});
  const branch = 'cases/demo', grant = { workspace:f.repo, remote:'origin', url:f.remote, branchPrefix:'cases/', auditor };
  f.git('push','origin',f.head+':refs/heads/'+branch);
  const submit = (branches: {branch:string;head:string}[]) => requestPublish({ repository:'.',remote:'origin',branches },
    f.repo,f.root,1024**2,signal(),async () => assert.fail('Manual review'),async () => {},publicationMode([grant]));
  await assert.rejects(submit([{branch,head:f.base}]),/fast-forward/);
  await assert.rejects(submit([{branch:'cases/a',head:f.head},{branch:'cases/b',head:f.head}]),/Manual review/);
  const mixed = [{ branch, head: f.base }, { branch: 'other', head: f.head }];
  for (const branches of [mixed, [...mixed].reverse()]) {
    const response = await requestPublish({ repository: '.', remote: 'origin', branches }, f.repo, f.root,
      1024 ** 2, signal(), async () => ({ publish: false }), async () => {}, publicationMode([{ ...grant, allowBatch: true }]));
    assert.match(response, /declined/);
  }
  assert.equal(f.git('ls-remote','origin','refs/heads/'+branch).split('\t')[0],f.head);
});

for (const batch of [false, true]) test('cancelling an active audit stops publication (batch=' + batch + ')', async t => {
  const f = setup(t), auditor = join(f.root, 'audit'), calls = join(f.repo, 'audit-calls');
  writeFileSync(auditor, '#!/bin/sh\nprintf "%s\\n" "$1" >> audit-calls\nexec sleep 5\n', { mode: 0o700 });
  const mode = publicationMode([{ workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'review/', allowBatch: true, auditor }]);
  const branches = [{ branch: 'review/first', head: f.head }, { branch: 'review/second', head: f.base }];
  const input = batch ? { repository: f.repo, remote: 'origin', branches } : { ...f.input, branch: branches[0].branch };
  const cancel = new AbortController();
  const result = requestPublish(input, f.repo, f.root, 1024 ** 2, cancel.signal, async () => assert.fail('Manual review'),
    async () => {}, mode).then(() => undefined, error => error);
  try {
    for (let i = 0; i < 1000 && !existsSync(calls); ++i) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(existsSync(calls));
    cancel.abort(new Error('Stopped by owner'));
    assert.equal(await result, cancel.signal.reason);
    assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [branches[0].branch]);
    assert.equal(f.git('ls-remote', '--heads', 'origin', 'refs/heads/review/*'), '');
  } finally { cancel.abort(); await result; }
});

test('single-branch standing grant checks its destination and fast-forwards the reviewed tip', async t => {
  const f = setup(t), branch = 'cases/progress', auditor = join(f.root, 'audit');
  f.git('push', 'origin', f.base + ':refs/heads/' + branch);
  writeFileSync(auditor, '#!/bin/sh\ntest "$3" = ' + f.base + '\n', { mode: 0o700 });
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'cases/', auditor };
  const submit = (policy: typeof grant, input: typeof f.input & { review_base?: { remote: string; branch: string } }) =>
    requestPublish(input, f.repo, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'), async () => {}, publicationMode([policy]));
  const input = { ...f.input, branch };
  for (const mismatch of [{ workspace: f.root }, { url: '/different' }, { remote: 'other' }]) {
    await assert.rejects(submit({ ...grant, ...mismatch }, input), /Manual review/);
  }
  await assert.rejects(submit(grant, { ...input, review_base: { remote: 'origin', branch: 'main' } }), /Manual review/);
  assert.match(await submit(grant, input), /standing grant/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/' + branch).split('\t')[0], f.head);
});

test('publication destination verifies read and push URL identity using only local configuration', async t => {
  const f = setup(t), resolved = join(f.root, 'configured.git');
  const label = 'demo:target', other = join(f.root, 'another.git');
  const space = join(f.root, 'local repo ');
  f.git('remote', 'add', 'spaced', space);
  assert.equal(await publicationDestination(f.repo, 'spaced', signal()), space);
  f.git('remote', 'add', 'configured', label);
  f.git('config', 'url.' + resolved + '.insteadOf', label);
  assert.equal(await publicationDestination(f.repo, 'configured', signal()), resolved);
  for (const kind of ['insteadOf', 'pushInsteadOf']) {
    const key = 'url.' + other + '.' + kind;
    f.git('config', key, resolved);
    await assert.rejects(publicationDestination(f.repo, 'configured', signal()), /rewrite|stable/);
    f.git('config', '--unset', key);
  }
  assert.equal(existsSync(resolved), false);
  assert.equal(existsSync(other), false);
});

test('an identity URL rewrite preserves ordinary publication and the standing grant stays strict', async t => {
  const f = setup(t), auditor = join(f.root, 'audit');
  for (const kind of ['insteadOf', 'pushInsteadOf']) {
    f.git('config', 'url.' + join(f.root, 'unused') + '.' + kind, f.root);
    f.git('config', 'url.' + f.remote + '.' + kind, f.remote);
  }
  assert.equal(f.git('ls-remote', '--get-url', '--', f.remote), f.remote);
  assert.equal(f.git('remote', 'get-url', '--push', 'origin'), f.remote);
  const review = await f.prepare();
  assert.equal(review.url, f.remote);
  assert.equal(review.head, f.head);
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branch: 'main', auditor };
  const submit = (mode: ReturnType<typeof publicationMode>) => requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(),
    async () => ({ publish: true }), async () => { throw Error('Reached final authorization'); }, mode);
  for (const mode of [interactivePublication, publicationMode([{ ...grant, branch: 'other' }])]) {
    await assert.rejects(submit(mode), /Reached final authorization/);
  }
  await assert.rejects(submit(publicationMode([grant])), /stable URL/);
  assert.equal(f.remoteHead(), f.base);
});

test('single and batch revalidation check the reviewed endpoint before final authorization', async t => {
  const f = setup(t), absent = join(f.root, 'absent.git');
  const single = await f.prepare();
  const batch = await preparePublish({ repository: f.repo, remote: 'origin', branches: [{ branch: 'main', head: f.head }] }, f.repo, signal());
  f.git('remote', 'set-url', '--push', 'origin', f.remote);
  f.git('config', 'url.' + absent + '.pushInsteadOf', f.remote);
  // Deny the final authorization unconditionally. This test only observes preflight.
  const deny = async () => { throw Error('Unexpected final authorization'); };
  await assert.rejects(pushReviewed(single, signal(), deny), /stable URL/);
  await assert.rejects(pushReviewedBatch(batch, signal(), deny), /stable URL/);
  assert.equal(existsSync(absent), false);
});

function installGitRecorder(t: { after(fn: () => void): void }, root: string, lines: string[]) {
  const bin = join(root, 'bin'), gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  mkdirSync(bin);
  writeFileSync(join(bin, 'git-path'), gitBin + '\n');
  const recorder = ['#!/bin/sh', ...lines, 'IFS= read -r git_bin < "${0%/*}/git-path"', 'exec "$git_bin" "$@"'];
  writeFileSync(join(bin, 'git'), recorder.join('\n') + '\n', { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ':' + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  return bin;
}

function recordGitCommand(t: { after(fn: () => void): void }, root: string, command: 'fetch' | 'push') {
  // Pushes are recorded and short-circuited. Reads use the disposable repository.
  const bin = installGitRecorder(t, root, ['for arg do', '  if [ "$arg" = ' + command + ' ]; then',
    '    echo "$*" >> "${0%/*}/trace"', command === 'push' ? '    exit 0' : '    break', '  fi', 'done']);
  return () => readFileSync(join(bin, 'trace'), 'utf8').trim().split('\n');
}

test('a batch rechecks its shared upstream once before authorization', async t => {
  const f = setup(t);
  const review = await preparePublish({ repository: f.repo, remote: 'origin', review_base: { remote: 'origin', branch: 'main' },
    branches: [{ branch: 'review/a', head: f.head }, { branch: 'review/b', head: f.head }] }, f.root, signal());
  const bin = installGitRecorder(t, f.root, ['for arg do', '  case "$arg" in',
    '    --refs) echo upstream >> "${0%/*}/trace" ;;', '    push) exit 72 ;;', '  esac', 'done']);
  await assert.rejects(pushReviewedBatch(review, signal(), async () => { throw Error('Stop before push'); }), /Stop before push/);
  assert.deepEqual(readFileSync(join(bin, 'trace'), 'utf8').trimEnd().split('\n'), ['upstream']);
});

test('standing grants require an ordinary complete repository before reading objects or remotes', async t => {
  const f = setup(t), included = join(f.root, 'included-config'), auditor = join(f.root, 'audit');
  f.git('config', 'include.path', included);
  writeFileSync(auditor, '#!/bin/sh\ntouch audited\n', { mode: 0o700 });
  const bin = installGitRecorder(t, f.root, [
    'for arg do', '  case "$arg" in',
    '    *partialclone*) if test -f "${0%/*}/config-error"; then exit 2; fi ;;',
    '    ls-remote|fetch|cat-file|merge-base|rev-list|diff|show|status|push) echo "$arg" >> "${0%/*}/trace"; exit 72 ;;',
    '  esac', 'done',
  ]);
  const branches = [{ branch: 'review/a', head: f.head }, { branch: 'review/b', head: f.base }];
  const inputs = [{ ...f.input, branch: branches[0].branch }, { repository: f.repo, remote: 'origin', branches }];
  const settings = [['extensions.partialClone', 'origin'], ['remote.origin.promisor', 'true'], ['remote.origin.partialCloneFilter', 'blob:none']];
  for (const [key, value] of settings) {
    f.git('config', '--file', included, key, value);
    for (const exclusive of [false, true]) {
      const mode = publicationMode([{ workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'review/', exclusive, allowBatch: true, auditor }]);
      for (const input of inputs) {
        await assert.rejects(requestPublish(input, f.repo, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'),
          async () => {}, mode), /partial.clone/i);
      }
    }
    f.git('config', '--file', included, '--unset-all', key);
  }
  writeFileSync(join(bin, 'config-error'), '');
  const mode = publicationMode([{ workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'review/', auditor }]);
  await assert.rejects(requestPublish(inputs[0], f.repo, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'),
    async () => {}, mode), /operation: config/);
  assert.equal(existsSync(join(bin, 'trace')), false);
  assert.equal(existsSync(join(f.repo, 'audited')), false);
  assert.equal(f.git('--git-dir=' + f.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/review/'), '');
});

test('standing grants recheck clone eligibility after the auditor and before further transport', async t => {
  const f = setup(t), auditor = join(f.root, 'audit'), changed = join(f.root, 'changed-config');
  f.git('config', 'include.path', changed);
  const bin = installGitRecorder(t, f.root, [
    'if test -f "${0%/*}/audited"; then', '  for arg do', '    case "$arg" in',
    '      --is-shallow-repository) if test -f "${0%/*}/now-shallow"; then echo true; exit 0; fi ;;',
    '      ls-remote|fetch|cat-file|merge-base|rev-list|diff|show|status|push) echo "$arg" >> "${0%/*}/trace"; exit 72 ;;',
    '    esac', '  done', 'fi',
  ]);
  const mode = publicationMode([{ workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'review/', exclusive: true, allowBatch: true, auditor }]);
  const inputs = [{ ...f.input, branch: 'review/a' }, { repository: f.repo, remote: 'origin',
    branches: [{ branch: 'review/a', head: f.head }, { branch: 'review/b', head: f.base }] }];
  for (const input of inputs) for (const change of ['promisor', 'shallow']) {
    writeFileSync(changed, '');
    const mark = change === 'shallow' ? 'touch "${0%/*}/bin/now-shallow"' : "printf '[remote \"origin\"]\\n  promisor = true\\n' > \"${0%/*}/changed-config\"";
    writeFileSync(auditor, '#!/bin/sh\ntouch "${0%/*}/bin/audited"\n' + mark + '\n', { mode: 0o700 });
    await assert.rejects(requestPublish(input, f.repo, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'),
      async () => {}, mode), change === 'shallow' ? /shallow/ : /partial.clone/i);
    assert.ok(existsSync(join(bin, 'audited')));
    assert.equal(existsSync(join(bin, 'trace')), false);
    rmSync(join(bin, 'audited'));
    rmSync(join(bin, 'now-shallow'), { force: true });
  }
  assert.equal(f.git('--git-dir=' + f.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/review/'), '');
});

for (const stage of ['audit', 'authorization']) for (const shape of ['single', 'batch']) {
  test('a worktree moved during ' + stage + ' invalidates granted ' + shape + ' publication', async t => {
    const f = setup(t), auditor = join(f.root, 'audit'), audited = join(f.root, 'audit-branches');
    const branches = [{ branch: 'review/a', head: f.head }, { branch: 'review/b', head: f.base }];
    const move = 'if ! test -d "${0%/*}/moved"; then mv "${0%/*}/repo" "${0%/*}/moved" && mkdir "${0%/*}/repo"; fi';
    writeFileSync(auditor, '#!/bin/sh\nprintf "%s\\n" "$1" >> "${0%/*}/audit-branches"\n' + (stage === 'audit' ? move : '') + '\n',
      { mode: 0o700 });
    const bin = installGitRecorder(t, f.root, [
      'if test -d "${0%/*}/../moved"; then echo "$*" >> "${0%/*}/trace"; exit 72; fi',
      'for arg do if test "$arg" = push; then exit 72; fi; done',
    ]);
    const mode = publicationMode([{ workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'review/', exclusive: true, allowBatch: true, auditor }]);
    const input = { repository: f.repo, remote: 'origin', ...(shape === 'single' ? { branch: branches[0].branch } : { branches }) };
    let authorizations = 0;
    await assert.rejects(requestPublish(input, f.root, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'), async () => {
      authorizations++;
      if (stage === 'authorization') { renameSync(f.repo, join(f.root, 'moved')); mkdirSync(f.repo); }
    }, mode), /worktree.*changed/i);
    assert.deepEqual(readFileSync(audited, 'utf8').trimEnd().split('\n'),
      stage === 'audit' || shape === 'single' ? [branches[0].branch] : branches.map(entry => entry.branch));
    assert.equal(authorizations, stage === 'authorization' ? 1 : 0);
    assert.equal(existsSync(join(bin, 'trace')), false);
  });
}

test('a submitted repository path must resolve through every directory component', async t => {
  const f = setup(t);
  const unresolved = 'repo/missing/..';
  for (const repository of [unresolved, f.root + '/' + unresolved]) {
    await assert.rejects(preparePublish({ ...f.input, repository }, f.root, signal()), { code: 'ENOENT' });
  }
});

test('a repository name may end in a space', async t => {
  const f = setup(t), repository = f.repo + ' ';
  renameSync(f.repo, repository);
  const review = await preparePublish({ ...f.input, repository }, f.root, signal());
  assert.equal(review.repository, repository);
});

test('partial-clone settings preserve ordinary reviews and exclusive destination refusals', async t => {
  const f = setup(t);
  f.git('config', 'remote.origin.promisor', 'true');
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'review/', auditor: join(f.root, 'audit') };
  assert.equal((await f.prepare()).head, f.head);
  const submit = (exclusive: boolean) => requestPublish(f.input, f.root, f.root, 1024 ** 2, signal(),
    async () => ({ publish: false }), async () => {}, publicationMode([{ ...grant, exclusive }]));
  assert.match(await submit(false), /declined/);
  await assert.rejects(submit(true), /outside this bot’s standing grant/);
});

test('single and batch pushes use a typed immutable source in each refspec', async t => {
  const f = setup(t), single = await f.prepare();
  const batch = await preparePublish({ repository: f.repo, remote: 'origin', branches: [{ branch: 'review/demo', head: f.head }] }, f.repo, signal());
  const recorded = recordGitCommand(t, f.root, 'push');
  await pushReviewed(single, signal());
  await pushReviewedBatch(batch, signal());
  const commands = recorded();
  assert.equal(commands.length, 2);
  assert.ok(commands[0].split(' ').includes(f.head + '^{commit}:refs/heads/main'));
  assert.ok(commands[1].split(' ').includes(f.head + '^{commit}:refs/heads/review/demo'));
});

test('both publication fetches ignore submodule recursion', async t => {
  const f = setup(t), recorded = recordGitCommand(t, f.root, 'fetch');
  f.git('config', 'fetch.recurseSubmodules', 'true');
  await preparePublish({ ...f.input, review_base: { remote: 'origin', branch: 'main' } }, f.repo, signal());
  const commands = recorded();
  assert.equal(commands.length, 2);
  assert.ok(commands.every(args => args.split(' ').includes('--no-recurse-submodules')));
});

test('exclusive publication rejects out-of-scope destinations and review bases before contacting them', async t => {
  const f = setup(t), auditor = join(f.root, 'audit');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  f.git('remote', 'add', 'offline', join(f.root, 'absent.git'));
  const mode = publicationMode([{ workspace: f.repo, remote: 'origin', url: f.remote, branch: f.input.branch, exclusive: true, auditor }]);
  for (const input of [{ ...f.input, remote: 'offline' }, { ...f.input, review_base: { remote: 'offline', branch: 'main' } }]) {
    await assert.rejects(requestPublish(input, f.repo, f.root, 1024 ** 2, signal(), async () => assert.fail('Manual review'),
      async () => {}, mode), /outside this bot’s standing grant/);
  }
});

test('a second standing grant accepts only its configured published review base', async t => {
  const f = setup(t), branch = 'cases/progress', auditor = join(f.root, 'audit');
  writeFileSync(auditor, '#!/bin/sh\ntest "$1" = ' + branch + ' && test "$2" = ' + f.head + '\n', { mode: 0o700 });
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: 'cases/', auditor,
    reviewBaseBranch: 'main', historyReplacement: 'prompt' as const };
  const grants = [{ ...grant, workspace: f.root }, grant];
  f.git('push', 'origin', f.base + ':refs/heads/another-base');
  f.git('remote', 'add', 'mirror', f.remote);
  const submit = (remote: string, base: string, head = f.head) => requestPublish(
    { repository: '.', remote: 'origin', branches: [{ branch, head }], review_base: { remote, branch: base } },
    f.repo, f.root, 1024 ** 2, signal(), async () => ({ publish: false }), async () => {}, publicationMode(grants));
  assert.match(await submit('origin', 'another-base'), /declined/);
  assert.match(await submit('mirror', 'main'), /declined/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/' + branch), '');
  assert.match(await submit('origin', 'main'), /standing grant/);
  assert.match(await submit('origin', 'main', f.base), /declined/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/' + branch).split('\t')[0], f.head);
});

test('a default grant admits a whole atomic package and keeps mixed or rewriting updates in review', async t => {
  const f = setup(t), auditor = join(f.root, 'audit');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: '', auditor,
    allowBatch: true, historyReplacement: 'prompt' as const };
  const submit = (branches: { branch: string; head: string }[]) => requestPublish({ repository: '.', remote: 'origin', branches },
    f.repo, f.root, 1024 ** 2, signal(), async () => ({ publish: false }), async () => {}, publicationMode([grant]));
  const a = { branch: 'a', head: f.head }, b = { branch: 'b', head: f.head };
  assert.match(await submit([a, { ...b, branch: 'main' }]), /declined/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/a'), '');
  writeFileSync(auditor, '#!/bin/sh\ntest "$1" != b\n');
  await assert.rejects(submit([a, b]), /audit/i);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/a', 'refs/heads/b'), '');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n');
  assert.match(await submit([a, b]), /standing grant/);
  const replacement = [{ ...a, head: f.base }, { ...b, branch: 'c' }];
  assert.match(await submit(replacement), /declined/);
  f.git('config', 'remote.origin.promisor', 'true');
  await assert.rejects(submit(replacement), /full clone/);
  f.git('config', '--unset', 'remote.origin.promisor');
  f.git('config', 'url.' + f.remote + '.insteadOf', f.remote);
  await assert.rejects(submit(replacement), /stable URL/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/a').split('\t')[0], f.head);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/c'), '');
});


test('a fast-forward package may use its own published destination as the review base', async t => {
  const f = setup(t), branch = 'topic', auditor = join(f.root, 'audit');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  f.git('push', 'origin', f.base + ':refs/heads/' + branch);
  const grant = { workspace: f.repo, remote: 'origin', url: f.remote, branchPrefix: '', auditor, reviewBaseBranch: 'main' };
  const result = await requestPublish({ repository: '.', remote: 'origin', branches: [{ branch, head: f.head }],
    review_base: { remote: 'origin', branch } }, f.repo, f.root, 1024 ** 2, signal(),
    async () => ({ publish: false }), async () => {}, publicationMode([grant]));
  assert.match(result, /standing grant/);
});

test('receipt publication requires the exact destination, base, candidate and auditor', async t => {
  const {publishVerifiedTask} = await import('../src/publish.js');
  const f = setup(t), auditor = join(f.root,'audit');
  const grant = {workspace:f.repo,remote:'origin',url:f.remote,branch:'main',exclusive:true,auditor};
  writeFileSync(auditor,'#!/bin/sh\nexit 1\n',{mode:0o700});
  const args = {repository:f.repo,remote:'origin',url:f.remote,branch:'main',head:f.head,base:f.base};
  let prepared = false;
  const recovery = {prepared:() => prepared, record:() => { prepared = true; }};
  const submit = (changes = {}) => publishVerifiedTask({...args,...changes},f.repo,publicationMode([grant]),signal(),async () => {},recovery);
  await assert.rejects(submit());
  assert.equal(f.remoteHead(), f.base);
  writeFileSync(auditor,'#!/bin/sh\nexit 0\n');
  for (const change of [{base:'a'.repeat(40)},{head:'b'.repeat(40)},{branch:'other'},{url:f.remote+'-other'}])
    await assert.rejects(submit(change));
  await submit();
  assert.equal(f.remoteHead(), f.head);
  await submit();
  assert.equal(f.remoteHead(), f.head);
});

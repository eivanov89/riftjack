import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TaskBranchConflict, taskBranchGit } from '../src/task-branch-git.js';
import { taskBranchRepo } from './fixtures/task-branch-git.js';

const ref = 'refs/heads/build/demo/run-42';

test('the task fork gets exactly the selected commit and branch, even with a branch named after the commit', async t => {
  const { git, fork, a, b, backend } = taskBranchRepo(t);
  git('branch', a, b);
  git('config', 'push.followTags', 'true');
  git('tag', '-a', 'extra', '-m', 'Extra', b);
  assert.equal(await backend.tip(ref), null);
  await backend.verify(a, a);
  await assert.rejects(backend.push(ref, null, a, () => { throw Error('revoked'); }), /revoked/);
  assert.equal(await backend.tip(ref), null);
  await backend.push(ref, null, a);
  assert.equal(await backend.tip(ref), a);
  await backend.verify(a, b);
  await backend.push(ref, a, b);
  assert.equal(git('ls-remote', '--refs', fork), b + '\t' + ref);
});

test('the remote checks both the creation and update leases, including a competing fast-forward or deletion', async t => {
  const { git, fork, a, b, commit, backend } = taskBranchRepo(t), c = commit('C');
  await assert.rejects(backend.push(ref, null, b, () => { git('push', fork, a + ':' + ref); }));
  assert.equal(await backend.tip(ref), a);
  await assert.rejects(backend.push(ref, a, c, () => { git('push', fork, b + ':' + ref); }));
  assert.equal(await backend.tip(ref), b);
  await assert.rejects(backend.push(ref, b, a));
  assert.equal(await backend.tip(ref), b);
  await assert.rejects(backend.push(ref, b, c, () => { git('push', fork, ':' + ref); }));
  assert.equal(await backend.tip(ref), null);
});

test('a concurrent push of the same commit does not grant ownership of the branch', async t => {
  const { git, fork, a, b, backend } = taskBranchRepo(t);
  await assert.rejects(backend.push(ref, null, a, () => { git('push', fork, a + ':' + ref); }), TaskBranchConflict);
  await assert.rejects(backend.push(ref, a, b, () => { git('push', fork, b + ':' + ref); }), TaskBranchConflict);
  assert.equal(await backend.tip(ref), b);
});

test('task commits require full repository-format IDs, exact commit types and actual ancestry', async t => {
  const { git, a, b, backend } = taskBranchRepo(t, 'sha256');
  const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'Unrelated');
  git('replace', '--graft', unrelated, a);
  git('tag', '-a', 'annotated', '-m', 'Annotated', b);
  await backend.verify(a, b);
  for (const bad of [b.slice(0, 40), 'HEAD', git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'annotated'), unrelated]) {
    await assert.rejects(backend.verify(a, bad));
  }
  await backend.push(ref, null, b);
  assert.equal(await backend.tip(ref), b);
});

test('task publication rejects ambiguous refs, remote aliases and non-bare local destinations', async t => {
  const { git, repo, fork, a, backend } = taskBranchRepo(t);
  git('remote', 'add', 'origin', fork);
  for (const name of ['main', 'refs/tags/demo', ref + ':refs/heads/main', ref + '/..', ref + '*']) {
    await assert.rejects(backend.push(name, null, a));
  }
  for (const destination of ['origin', repo, 'https://user@example.com/demo', 'file://' + fork]) {
    await assert.rejects(async () => taskBranchGit(repo, destination).tip(ref));
  }
  git('config', 'url.' + repo + '.pushInsteadOf', fork);
  await assert.rejects(backend.push(ref, null, a), /rewriting/);
  assert.equal(git('ls-remote', '--refs', fork), '');
});

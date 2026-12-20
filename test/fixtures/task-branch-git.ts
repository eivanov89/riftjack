import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { taskBranchGit } from '../../src/task-branch-git.js';

export function taskBranchRepo(t: TestContext, format = 'sha1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-branch-')));
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, 'repo'), fork = join(root, 'fork.git');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd: repo, env: { HOME: root, PATH: process.env.PATH }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main', '--object-format=' + format);
  git('init', '--bare', '--object-format=' + format, fork);
  const commit = (name: string) => {
    git('commit', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const a = commit('A'), b = commit('B');
  return { root, git, repo, fork, a, b, commit, backend: taskBranchGit(repo, fork) };
}

import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { PublicError } from './errors.js';

const exec = promisify(execFile);

export class TaskBranchConflict extends PublicError {
  constructor() { super('Task branch tip changed or the server rejected the update.'); }
}

// The host provisions these paths and its credential helper. Neither the agent
// nor a task request supplies Git configuration, hooks or a remote name.
export function taskBranchGit(repository: string, destination: string) {
  const local = isAbsolute(destination);
  if (!isAbsolute(repository) || /[\x00-\x1f\x7f]/.test(repository + destination)) throw new PublicError('Invalid task repository or destination.');
  if (!local) {
    if (!destination.startsWith('https://')) throw new PublicError('Use an absolute bare fork path or HTTPS URL.');
    const url = new URL(destination);
    if (url.username || url.password || /[?#]/.test(destination) || url.href !== destination) throw new PublicError('Use a canonical credential-free HTTPS URL.');
  }

  async function git(cwd: string, ...args: string[]) {
    const { PATH, HOME, TMPDIR } = process.env;
    try {
      const command = exec('git', ['-c', 'http.followRedirects=false', ...args], {
        cwd, timeout: 120_000, encoding: 'utf8',
        env: { PATH, HOME, TMPDIR, LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: local ? 'file' : 'https' },
      });
      command.child.stdin?.end();
      return (await command).stdout;
    } catch (cause) {
      // Git's porcelain format distinguishes a refused ref update from a
      // disconnect without a result. Only the latter needs reconciliation.
      if (args[0] === 'push' && cause instanceof Error && 'stdout' in cause &&
          /^!\t[^\t\n]+\t\[(?:remote )?rejected\]/m.test(String(cause.stdout))) throw new TaskBranchConflict();
      throw new PublicError('Task branch Git operation failed (' + args[0] + ').', { cause });
    }
  }

  async function source() {
    const [root, format, shallow] = (await git(repository, 'rev-parse', '--show-toplevel', '--show-object-format', '--is-shallow-repository')).split('\n');
    if (root !== repository || shallow !== 'false' || (format !== 'sha1' && format !== 'sha256')) {
      throw new PublicError('Use a canonical Git worktree root with full history.');
    }
    return format === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
  }

  async function verify(base: string, head: string) {
    const oid = await source();
    for (const id of new Set([base, head])) {
      if (!oid.test(id) || await git(repository, 'cat-file', '-t', id) !== 'commit\n') throw new PublicError('Expected a full commit ID.');
    }
    if (head !== base) await git(repository, 'merge-base', '--is-ancestor', base, head);
  }

  async function tip(ref: string) {
    if (!ref.startsWith('refs/heads/') || ref.startsWith('refs/heads/-')) throw new PublicError('Expected a branch ref.');
    await git(repository, 'check-ref-format', ref);
    const oid = await source();
    if (local && (await realpath(destination) !== destination ||
        await git(destination, 'rev-parse', '--absolute-git-dir', '--is-bare-repository') !== destination + '\ntrue\n')) {
      throw new PublicError('Expected a canonical bare fork path.');
    }
    // A pushInsteadOf rule can send a push elsewhere even when ls-remote sees the pinned URL.
    const keys = await git(repository, 'config', '--name-only', '--list');
    if (keys.split('\n').some(k => /^url\..*\.(push)?insteadof$/i.test(k) || k.startsWith('remote.' + destination + '.'))) {
      throw new PublicError('Task publication requires a literal destination without Git URL rewriting.');
    }
    const result = await git(repository, 'ls-remote', '--refs', '--symref', '--', destination, ref);
    if (!result) return null;
    const id = result.split('\t')[0];
    if (!oid.test(id) || result !== id + '\t' + ref + '\n') throw new PublicError('Expected one direct branch tip.');
    return id;
  }

  async function push(ref: string, expected: string | null, head: string, authorize?: () => void) {
    await verify(expected ?? head, head);
    if (await tip(ref) !== expected) throw new TaskBranchConflict();
    // The lease covers races after the read. An explicit commit expression
    // disambiguates a local branch whose name happens to equal the object ID.
    authorize?.();
    const result = await git(repository, 'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
      '--force-with-lease=' + ref + ':' + (expected ?? ''), '--', destination, head + '^{commit}:' + ref);
    // Git reports success without testing the lease if another writer
    // already installed this exact commit. We know this push did not win.
    if (/^=\t/m.test(result)) throw new TaskBranchConflict();
  }

  return { tip, verify, push };
}

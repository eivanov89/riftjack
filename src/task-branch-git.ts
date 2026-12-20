import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { PublicError } from './errors.js';

const exec = promisify(execFile);

export class PushNotStarted extends PublicError {}
export class InvalidTaskRevision extends PublicError {}

export class TaskBranchConflict extends PublicError {
  constructor(readonly atTarget = false) { super('Task branch tip changed or the server rejected the update.'); }
}

// The host provisions these paths and its credential helper. Neither the agent
// nor a task request supplies Git configuration, hooks or a remote name.
export function taskBranchGit(repository: string, destination: string) {
  const local = isAbsolute(destination);
  if (!isAbsolute(repository) || /[\x00-\x1f\x7f]/.test(repository + destination)) throw new PublicError('Invalid task repository or destination.');
  let remotePath: string | undefined;
  if (!local) {
    if (!destination.startsWith('https://')) throw new PublicError('Use an absolute bare fork path or HTTPS URL.');
    const url = new URL(destination);
    if (url.username || url.password || /[?#]/.test(destination) || url.href !== destination) throw new PublicError('Use a canonical credential-free HTTPS URL.');
    remotePath = decodeURI(url.pathname).slice(1).replace(/(?:\.git)?\/?$/i, '').toLowerCase();
  }

  // This decides whether an update can be retried. Never expose the server's
  // diagnostic or infer rejection from a generic HTTP or transport failure.
  function refused(stderr = '') {
    if (!remotePath) return false;
    return stderr.split(/\r?\n/).some(line => {
      const match = /^remote: (?:ERROR: )?Permission to (.+?) denied to .+\.$/i.exec(line);
      return match?.[1].replace(/\.git$/i, '').toLowerCase() === remotePath;
    });
  }

  async function git(cwd: string, ...args: string[]) {
    const { PATH, HOME, TMPDIR } = process.env;
    let started = false;
    try {
      const command = exec('git', ['-c', 'http.followRedirects=false', ...args], {
        cwd, timeout: 120_000, encoding: 'utf8',
        env: { PATH, HOME, TMPDIR, LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: local ? 'file' : 'https' },
      });
      started = command.child.pid !== undefined;
      command.child.stdin?.end();
      return (await command).stdout;
    } catch (cause) {
      if (args[0] === 'merge-base' && cause instanceof Error && 'code' in cause && cause.code === 1) {
        throw new InvalidTaskRevision('The task commit must descend from the required base.');
      }
      if (args[0] === 'push' && !started) throw new PushNotStarted('Git push could not start.', { cause });
      if (args[0] === 'push' && cause instanceof Error) {
        const { stdout, stderr } = cause as { stdout?: string; stderr?: string };
        if (/^!\t[^\t\n]+\t\[(?:remote )?rejected\]/m.test(stdout ?? '') || refused(stderr)) {
          throw new TaskBranchConflict();
        }
      }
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
      if (!oid.test(id) || await git(repository, 'cat-file', '-t', id) !== 'commit\n') throw new InvalidTaskRevision('Expected a full commit ID.');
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
    // ls-remote matches suffixes, including refs/original/refs/heads/...
    if (!result) return null;
    if (!result.endsWith('\n')) throw new PublicError('Incomplete remote ref listing.');
    let found: string | null = null;
    for (const record of result.slice(0, -1).split('\n')) {
      const [id, name, extra] = record.split('\t');
      if (!name || extra !== undefined) throw new PublicError('Invalid remote ref listing.');
      if (name !== ref) continue;
      if (found || !oid.test(id)) throw new PublicError('Expected one direct branch tip.');
      found = id;
    }
    return found;
  }

  async function push(ref: string, expected: string | null, head: string, beforePush: () => void) {
    await verify(expected ?? head, head);
    const observed = await tip(ref);
    if (observed !== expected) throw new TaskBranchConflict(observed === head);
    // The lease covers races after the read. An explicit commit expression
    // disambiguates a local branch whose name happens to equal the object ID.
    beforePush();
    const result = await git(repository, 'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
      '--force-with-lease=' + ref + ':' + (expected ?? ''), '--', destination, head + '^{commit}:' + ref);
    // Git reports success without testing the lease if another writer
    // already installed this exact commit. We know this push did not win.
    if (/^=\t/m.test(result)) throw new TaskBranchConflict(true);
  }

  return { tip, verify, push };
}

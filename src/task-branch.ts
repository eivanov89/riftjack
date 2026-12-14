import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { isAbsolute } from 'node:path';
import type { BackgroundTarget } from './background-tasks.js';
import { PublicError } from './errors.js';
import { isFullObjectId, validPublicationBranch } from './publication-ref.js';

export const TASK_BRANCH_ACTIONS = ['publish_task_branch', 'finish_task_branch'] as const;
export function isTaskBranchAction(value: unknown): value is typeof TASK_BRANCH_ACTIONS[number] {
  return TASK_BRANCH_ACTIONS.some(action => action === value);
}

type Origin = BackgroundTarget & { event: string };
function unconfirmed(reason: string) {
  return new PublicError(reason + ' Check the remote ref and the helper record before retrying.');
}

const runHelper = async (file: string, args: string[], cwd: string, signal?: AbortSignal) => {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'SSH_AUTH_SOCK']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(file, args, { cwd, env, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    let bytes = 0, failure: Error | undefined;
    const closeOutput = () => { child.stdout?.destroy(); child.stderr?.destroy(); };
    let drainTimer: NodeJS.Timeout | undefined;
    child.once('exit', () => {
      // Allow buffered output to drain even when a descendant keeps a pipe open.
      if (failure) closeOutput();
      else drainTimer = setTimeout(closeOutput, 250);
    });
    const stop = (reason: Error) => {
      failure ??= reason;
      if (child.exitCode !== null || child.signalCode !== null) { closeOutput(); return; }
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error);
      }
    };
    const abort = () => stop(unconfirmed('Task branch operation interrupted.'));
    signal?.addEventListener('abort', abort, { once: true });
    const capture = (chunk: Buffer, stdout: boolean) => {
      bytes += chunk.length;
      if (bytes > 16384) {
        if (!failure) stop(unconfirmed('Task branch helper exceeded its output limit.'));
      } else if (stdout) output.push(chunk);
    };
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(drainTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(unconfirmed('Task branch helper did not confirm the operation.'));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
    // A failed spawn can report its error without creating either pipe.
    child.stdout?.on('data', chunk => capture(chunk, true));
    child.stderr?.on('data', chunk => capture(chunk, false));
    if (signal?.aborted) abort();
  });
};

export function checkTaskBranchHelper(file: string, workspace: string) {
  if (!isAbsolute(file)) throw new Error('TASK_BRANCH_HELPER must be an absolute path.');
  operatorFileOutsideWorkspace(file, workspace, 'TASK_BRANCH_HELPER');
  const stat = statSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('TASK_BRANCH_HELPER must be a single-link regular file.');
  accessSync(file, constants.X_OK);
}

export function taskBranchAction(file: string, cwd: string, bot: string, owner: string, run = runHelper) {
  if (!isAbsolute(file)) throw new Error('TASK_BRANCH_HELPER must be an absolute path.');
  return async (input: unknown, origin: Origin, signal?: AbortSignal) => {
    if (origin.sender !== owner || !origin.session || !origin.event) throw new PublicError('Task publication requires the owner and an active native session.');
    const { action, branch, head, base } = (input ?? {}) as Record<string, unknown>;
    if (!isTaskBranchAction(action) || !input || typeof input !== 'object'
      || Object.keys(input).some(k => !['action', 'branch', 'head', 'base'].includes(k))
      || !validPublicationBranch(branch) || !isFullObjectId(head) || !isFullObjectId(base) || base.length !== head.length) {
      throw new PublicError('Supply only action, branch, head and base. Use a short branch name and full lowercase commit IDs of the same length for head and original base.');
    }
    const scope = createHash('sha256').update(JSON.stringify([bot, owner, origin.room, origin.thread ?? '', origin.key, origin.session])).digest('hex');
    return run(file, [action, scope, branch, head, base], cwd, signal);
  };
}

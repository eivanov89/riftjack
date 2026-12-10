import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { isAbsolute } from 'node:path';
import type { BackgroundTarget } from './background-tasks.js';
import { PublicError } from './errors.js';

type Origin = BackgroundTarget & { event: string };
const runHelper = async (file: string, args: string[], cwd: string, signal?: AbortSignal) => {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'SSH_AUTH_SOCK']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(file, args, { cwd, env, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    let bytes = 0, failure: Error | undefined;
    const closeOutput = () => { child.stdout.destroy(); child.stderr.destroy(); };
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
    const abort = () => stop(new PublicError('Task branch operation interrupted. Check the destination before retrying.'));
    signal?.addEventListener('abort', abort, { once: true });
    const capture = (chunk: Buffer, stdout: boolean) => {
      bytes += chunk.length;
      if (bytes > 16384) { if (!failure) stop(new PublicError('Task branch helper exceeded its output limit.')); }
      else if (stdout) output.push(chunk);
    };
    child.stdout.on('data', chunk => capture(chunk, true));
    child.stderr.on('data', chunk => capture(chunk, false));
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(drainTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new PublicError('Task branch helper did not confirm the operation. Check the destination before retrying.'));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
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
  return async (input: unknown, origin: Origin, signal?: AbortSignal, expectedTip?: string) => {
    if (origin.sender !== owner || !origin.session || !origin.event) throw new PublicError('Task publication requires the owner and an active native session.');
    const { action, branch, head, base } = (input ?? {}) as Record<string, unknown>;
    if ((action !== 'publish_task_branch' && action !== 'finish_task_branch') || !input || typeof input !== 'object'
      || Object.keys(input).some(k => !['action', 'branch', 'head', 'base'].includes(k))
      || typeof branch !== 'string' || !branch || branch.startsWith('-') || branch.length > 255 || /[\x00-\x20\x7f]/.test(branch)
      || typeof head !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)
      || typeof base !== 'string' || base.length !== head.length || !/^[0-9a-f]+$/.test(base)) throw new PublicError('Expected a task branch, exact head and original base.');
    const scope = createHash('sha256').update(JSON.stringify([bot, owner, origin.room, origin.thread ?? '', origin.key, origin.session])).digest('hex');
    if (expectedTip === undefined) return run(file, [action, scope, branch, head, base], cwd, signal);
    const finish = action === 'finish_task_branch';
    if (expectedTip.length !== head.length || !/^[a-f0-9]+$/.test(expectedTip) || (finish && head !== expectedTip))
      throw new PublicError('Task receipt revision differs from this branch operation.');
    const result = await run(file, [finish ? 'resume_finish_task_branch' : 'resume_task_branch', scope, branch, head, base, expectedTip], cwd, signal);
    const confirmed = JSON.parse(result);
    if (confirmed?.branch !== branch || confirmed.sha !== head || confirmed.closed !== finish)
      throw new PublicError('Helper did not confirm the requested revision and binding.');
    return result;
  };
}

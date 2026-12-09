import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve, relative } from 'node:path';
import { promisify } from 'node:util';
import { PublicError } from './errors.js';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import type { PublishReview } from './publish.js';

export type PublicationGrant = Readonly<{
  workspace: string; remote: string; url: string; branchPrefix?: string; branch?: string; exclusive?: boolean; auditor: string; reviewBaseBranch?: string; historyReplacement?: 'prompt';
  allowBatch?: boolean; upstreamUrl?: string;
}>;

function parseGrant(g: unknown): PublicationGrant {
  const required = ['auditor', 'remote', 'url', 'workspace'] as const;
  if (!g || typeof g !== 'object' || Array.isArray(g) ||
      !required.every(key => Object.hasOwn(g, key)) ||
      !Object.entries(g).every(([key, value]) =>
        key === 'historyReplacement' ? value === 'prompt' :
          (key === 'allowBatch' || key === 'exclusive') ? typeof value === 'boolean' :
          (key === 'reviewBaseBranch' || key === 'upstreamUrl' || key === 'branch' || key === 'branchPrefix' || required.some(field => field === key)) &&
          typeof value === 'string' && (value.length > 0 || key === 'branchPrefix'))) {
    throw new Error('Invalid bot publication grant.');
  }
  const grant = g as PublicationGrant;
  if (!isAbsolute(grant.workspace) || !isAbsolute(grant.auditor) ||
      (grant.branch === undefined) === (grant.branchPrefix === undefined) ||
      (grant.branchPrefix !== undefined && grant.branchPrefix !== '' && !grant.branchPrefix.endsWith('/')) ||
      grant.branchPrefix === '/' ||
      (grant.branch !== undefined && (!/^[a-zA-Z0-9_-]+$/.test(grant.branch) || !grant.exclusive ||
        grant.allowBatch || grant.historyReplacement || grant.upstreamUrl))) {
    throw new Error('Invalid bot publication grant.');
  }
  return Object.freeze(grant);
}

function readGrantFile(file: string, workspaces: readonly string[]): unknown {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    for (const workspace of workspaces) operatorFileOutsideWorkspace(file, workspace, 'Publication grant files');
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw Error('Publication grants require a single-link regular file.');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

export function loadPublicationGrants(singleFile: string, additionalFile: string, workspaces: readonly string[] = []): readonly PublicationGrant[] {
  const single = readGrantFile(singleFile, workspaces);
  const grants = single === undefined ? [] : [parseGrant(single)];
  const additional = readGrantFile(additionalFile, workspaces);
  if (additional !== undefined) {
    if (!Array.isArray(additional)) throw new Error('Invalid bot publication grants.');
    grants.push(...additional.map(parseGrant));
  }
  return Object.freeze(grants);
}

export function ownerRoomGrants(grants: readonly PublicationGrant[], target: { sender: string; room: string },
  owner: string, homeRoom: string | undefined): readonly PublicationGrant[] {
  return target.sender === owner && target.room === homeRoom ? grants : [];
}

export function loadDefaultPublicationGrants(file: string, workspace: string, workspaces: readonly string[] = [workspace]): readonly PublicationGrant[] {
  const values = readGrantFile(file, workspaces);
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new Error('Invalid default publication grants.');
  return Object.freeze(values.map(value => {
    if (!value || typeof value.workspace !== 'string' || isAbsolute(value.workspace)) throw new Error('Expected a relative publication workspace.');
    const path = resolve(workspace, value.workspace);
    const rel = relative(workspace, path);
    if (rel === '..' || rel.startsWith('../')) throw new Error('Publication workspace leaves the bot workspace.');
    return parseGrant({ ...value, workspace: path });
  }));
}

export function publicationPolicy(local: readonly PublicationGrant[], defaults: readonly PublicationGrant[],
  sender: string, room: string, owner: string, home: string | undefined) {
  const restricted = local.filter(grant => grant.exclusive);
  if (!restricted.length) return ownerRoomGrants([...defaults, ...local], { sender, room }, owner, home);
  if (sender !== owner || room !== home) {
    throw new PublicError('This bot may publish only through its standing grant in its private chat.');
  }
  return restricted;
}

type Destination = Pick<PublishReview, 'repository' | 'remote' | 'url' | 'branch'>;
export function grantsDestination(grant: PublicationGrant, target: Destination): boolean {
  return target.repository === grant.workspace && target.remote === grant.remote && target.url === grant.url &&
    (grant.branch !== undefined ? target.branch === grant.branch :
      target.branch.startsWith(grant.branchPrefix!) && (grant.branchPrefix !== '' || !['main', 'master'].includes(target.branch)));
}

export function grantsReview(grant: PublicationGrant, review: PublishReview): boolean {
  if (!grantsDestination(grant, review)) return false;
  const upstream = review.upstreamReference;
  if (upstream) {
    const sameDestination = upstream.remote === grant.remote && upstream.url === grant.url;
    const configuredBase = upstream.ref === 'refs/heads/' + grant.reviewBaseBranch;
    const publishedDestination = sameDestination && upstream.ref === 'refs/heads/' + review.branch;
    if (!grant.reviewBaseBranch || !(publishedDestination || (configuredBase && (sameDestination || upstream.url === grant.upstreamUrl)))) return false;
  }
  if (review.historyReplacement) {
    if (grant.historyReplacement === 'prompt') return false;
    throw new PublicError('The standing grant allows fast-forward publication only.');
  }
  return true;
}

export async function auditGrantedPublication(grant: PublicationGrant, review: Destination & { head: string; base: string | null }, signal: AbortSignal): Promise<void> {
  try {
    const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'SSH_AUTH_SOCK']
      .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    await promisify(execFile)(grant.auditor, [review.branch, review.head, review.base ?? 'new'],
      { cwd: review.repository, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, signal, timeout: 120000, maxBuffer: 16384 });
  } catch (cause) {
    signal.throwIfAborted();
    throw new PublicError('The host publication audit did not authorize this exact update.', { cause });
  }
}

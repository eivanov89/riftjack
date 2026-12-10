import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { PublicError } from './errors.js';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import type { PublishReview } from './publish.js';

export type PublicationGrant = Readonly<{
  workspace: string; remote: string; url: string; branchPrefix?: string; branch?: string; exclusive?: boolean; auditor: string; reviewBaseBranch?: string; historyReplacement?: 'prompt';
  allowBatch?: boolean; upstreamUrl?: string;
}>;

export function validPublicationRemote(remote: unknown): remote is string {
  return typeof remote === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(remote);
}

export function publicationUrlError(url: string): string | undefined {
  if (/^(https|ssh):\/\//.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return 'Invalid remote URL.'; }
    if (parsed.protocol === 'https:' && (parsed.username || parsed.password || parsed.search || parsed.hash)) {
      return 'Use a credential-free HTTPS remote URL and host Git authentication.';
    }
    if (parsed.protocol === 'ssh:' && parsed.password) return 'Use SSH keys without a password embedded in the URL.';
  } else if (!(/^[\w.-]+@[\w.-]+:[^\s]+$/.test(url) || isAbsolute(url))) {
    return 'Use an HTTPS, SSH, or absolute local-path remote.';
  }
  if (/[\x00-\x1f\x7f]/.test(url) || (!isAbsolute(url) && /\s/.test(url))) return 'Invalid remote URL.';
}

export function validPublicationBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && !!branch && branch.length <= 255 && !branch.startsWith('-') && !/[\x00-\x20\x7f]/.test(branch);
}

function validGrantBranch(branch: string): boolean {
  if (!validPublicationBranch(branch)) return false;
  const result = spawnSync('git', ['check-ref-format', 'refs/heads/' + branch]);
  if (result.error) throw result.error;
  return result.status === 0;
}

function parseGrant(g: unknown, relativeWorkspace: boolean): PublicationGrant {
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
  const branch = grant.branch ?? (grant.branchPrefix ? grant.branchPrefix + 'x' : undefined);
  if (grant.workspace.includes('\0')) throw Error('Invalid bot publication grant workspace.');
  if (isAbsolute(grant.workspace) === relativeWorkspace || grant.workspace.split(sep).includes('..')) {
    throw Error(relativeWorkspace ? 'Expected a relative publication workspace without parent components.' : 'Invalid bot publication grant workspace.');
  }
  if (!isAbsolute(grant.auditor) || !validPublicationRemote(grant.remote) ||
      publicationUrlError(grant.url) || (grant.upstreamUrl && publicationUrlError(grant.upstreamUrl)) ||
      (grant.branch === undefined) === (grant.branchPrefix === undefined) ||
      (grant.branchPrefix !== undefined && grant.branchPrefix !== '' && !grant.branchPrefix.endsWith('/')) ||
      (grant.exclusive && grant.historyReplacement === 'prompt') ||
      (branch !== undefined && !validGrantBranch(branch)) ||
      (grant.reviewBaseBranch !== undefined && !validGrantBranch(grant.reviewBaseBranch)) ||
      (grant.branch !== undefined && (!grant.exclusive || grant.allowBatch || grant.historyReplacement || grant.upstreamUrl))) {
    throw new Error('Invalid bot publication grant.');
  }
  return Object.freeze(grant);
}

function readGrantFile(file: string, workspaces: readonly string[], files: Set<string>): unknown {
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    // A missing bot directory is normal. An installed directory link with a missing target is not.
    let parent = dirname(file);
    while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
    if (!statSync(parent).isDirectory()) throw Error('Publication policy parent must be a directory.');
    return undefined;
  }
  for (const workspace of workspaces) operatorFileOutsideWorkspace(file, workspace, 'Publication grant files');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw Error('Publication grants require a single-link regular file.');
    const contents = JSON.parse(readFileSync(fd, 'utf8'));
    files.add(file);
    return contents;
  } finally { closeSync(fd); }
}

export function publicationMode(grants: readonly PublicationGrant[], unavailable?: ReadonlySet<PublicationGrant>) {
  const exclusive = grants.filter(grant => grant.exclusive);
  return Object.freeze({ exclusive: exclusive.length > 0, grants: Object.freeze((exclusive.length ? exclusive : grants).filter(grant => !unavailable?.has(grant))) });
}
export type PublicationMode = ReturnType<typeof publicationMode>;
export const interactivePublication = publicationMode([]);

function canonicalWorkspace(workspace: string, configured: string): string | undefined {
  const root = realpathSync.native(workspace), target = resolve(root, configured);
  // A shared default may name a repository that does not exist for this bot.
  // Resolve the existing ancestors. An unusable alias disables only this route.
  let existing = target;
  try {
    while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
    const canonical = resolve(realpathSync.native(existing), relative(existing, target));
    const rel = relative(root, canonical);
    if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) return canonical;
  } catch (error) {
    if (!['EACCES', 'ELOOP', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export function publicationPolicyLoader(dataDir: string, workspaces: readonly string[]) {
  const sharedFiles = new Set<string>(), checkedAuditors = new Set<string>();
  function declaration(value: unknown, relativeWorkspace: boolean, files: Set<string>, currentRoots?: readonly string[]) {
    const grant = parseGrant(value, relativeWorkspace);
    if (currentRoots || !checkedAuditors.has(grant.auditor)) {
      checkPublicationAuditor(grant.auditor);
      for (const root of currentRoots ?? workspaces) operatorFileOutsideWorkspace(grant.auditor, root, 'Publication policy files');
      if (!currentRoots) checkedAuditors.add(grant.auditor);
    }
    files.add(grant.auditor);
    return grant;
  }
  const defaultsFile = readGrantFile(join(dataDir, 'publication-defaults.json'), workspaces, sharedFiles);
  if (defaultsFile !== undefined && !Array.isArray(defaultsFile)) throw Error('Invalid default publication grants.');
  const defaults: PublicationGrant[] = (defaultsFile ?? []).map(value => declaration(value, true, sharedFiles));
  return (botDir?: string, currentRoots?: readonly string[]) => {
    if (currentRoots) {
      for (const root of currentRoots) for (const file of sharedFiles) operatorFileOutsideWorkspace(file, root, 'Publication policy files');
    }
    const files = new Set(sharedFiles), declarations = [...defaults];
    if (botDir) {
      const single = readGrantFile(join(botDir, 'publication-grant.json'), currentRoots ?? workspaces, files);
      if (single !== undefined) declarations.push(declaration(single, false, files, currentRoots));
      const list = readGrantFile(join(botDir, 'publication-grants.json'), currentRoots ?? workspaces, files);
      if (list !== undefined) {
        if (!Array.isArray(list)) throw Error('Invalid bot publication grants.');
        for (const item of list) declarations.push(declaration(item, false, files, currentRoots));
      }
    }
    return Object.freeze({
      files: Object.freeze([...files]),
      forWorkspace(workspace: string) {
        const unavailable = new Set<PublicationGrant>();
        const grants = declarations.map(entry => {
          const canonical = canonicalWorkspace(workspace, entry.workspace);
          const grant = Object.freeze({ ...entry, workspace: canonical ?? resolve(workspace, entry.workspace) });
          if (canonical === undefined) unavailable.add(grant);
          return grant;
        });
        return publicationMode(grants, unavailable);
      },
    });
  };
}

export function loadPublicationPolicy(dataDir: string, botDir: string | undefined, workspace: string, workspaces: readonly string[]) {
  const snapshot = publicationPolicyLoader(dataDir, workspaces)(botDir);
  return Object.freeze({ mode: snapshot.forWorkspace(workspace), files: snapshot.files });
}

type Origin = { sender: string; room: string };
export function publicationForRequest(mode: PublicationMode, owner: string, home?: string, target?: Origin, human?: Origin): PublicationMode {
  if (target?.sender === owner && target.room === home && human?.sender === owner && human.room === home) return mode;
  if (mode.exclusive) throw new PublicError('This standing grant requires a new owner message in the bot’s private chat and an active session.');
  return interactivePublication;
}

type Destination = Pick<PublishReview, 'repository' | 'remote' | 'url' | 'branch'>;
export function grantsDestination(grant: PublicationGrant, target: Destination): boolean {
  return target.repository === grant.workspace && target.remote === grant.remote && target.url === grant.url &&
    (grant.branch !== undefined ? target.branch === grant.branch :
      target.branch.startsWith(grant.branchPrefix!) && (grant.branchPrefix !== '' || !['main', 'master'].includes(target.branch)));
}

type GrantUpdate = Destination & {
  upstreamReference: Omit<NonNullable<PublishReview['upstreamReference']>, 'head'> | null;
  historyReplacement?: boolean;
};

function coversReview(grant: PublicationGrant, review: GrantUpdate): boolean {
  if (!grantsDestination(grant, review)) return false;
  const upstream = review.upstreamReference;
  if (upstream) {
    const sameDestination = upstream.remote === grant.remote && upstream.url === grant.url;
    const configuredBase = upstream.ref === 'refs/heads/' + grant.reviewBaseBranch;
    const publishedDestination = sameDestination && upstream.ref === 'refs/heads/' + review.branch;
    if (!grant.reviewBaseBranch || !(publishedDestination || (configuredBase && (sameDestination || upstream.url === grant.upstreamUrl)))) return false;
  }
  return true;
}

export function selectPublicationGrant(mode: PublicationMode, branches: readonly GrantUpdate[]): PublicationGrant | undefined {
  for (const grant of mode.grants) {
    if ((branches.length > 1 && !grant.allowBatch) || !branches.every(branch => coversReview(grant, branch))) continue;
    if (!branches.some(branch => branch.historyReplacement)) return grant;
    if (grant.historyReplacement !== 'prompt') throw new PublicError('The standing grant allows fast-forward publication only.');
  }
  if (mode.exclusive) throw new PublicError('Destination is outside this bot’s standing grant.');
}

export function checkPublicationAuditor(file: string) {
  const stat = statSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Publication auditors require a single-link regular file.');
  accessSync(file, constants.X_OK);
}

export function publicationEnvironment() {
  const keys = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT', 'SSH_AUTH_SOCK'];
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.includes(key))),
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
}

export async function auditGrantedPublication(grant: PublicationGrant, review: Destination & { head: string; base: string | null }, signal: AbortSignal, receiptContext?: string): Promise<void> {
  signal.throwIfAborted();
  try {
    checkPublicationAuditor(grant.auditor);
    const grouped = process.platform !== 'win32';
    const child = spawn(grant.auditor, [review.branch, review.head, review.base ?? 'new', ...(receiptContext ? [receiptContext] : [])], {
      cwd: review.repository, env: publicationEnvironment(), stdio: 'ignore', detached: grouped,
    });
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (grouped) {
        try { process.kill(-child.pid, 'SIGKILL'); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; }
      }
      child.kill('SIGKILL');
    };
    signal.addEventListener('abort', stop, { once: true });
    const deadline = setTimeout(stop, 120000);
    try {
      const [code] = await once(child, 'close');
      if (stopped || code !== 0) throw Error('Publication auditor did not exit successfully.');
    } finally { clearTimeout(deadline); signal.removeEventListener('abort', stop); }
  } catch (cause) {
    signal.throwIfAborted();
    throw new PublicError('The host publication audit did not authorize this exact update.', { cause });
  }
}

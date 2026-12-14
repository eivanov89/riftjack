import { isFullObjectId, validPublicationBranch } from './publication-ref.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PublicError } from './errors.js';
import { githubCliEnvironment } from './github-cli.js';
import { auditGrantedPublication, grantsDestination, type PublicationGrant } from './publication-grant.js';
import { checkPublicationBranch, checkPublicationClone, exactPublicationHead, fetchPublicationTips, publicationDestination, publicationLocation, publicationRepository, publishInput, remoteHead, requirePublicationCommit } from './publish.js';

export const createdPullRequestPrefix = 'Created pull request ';

const exec = promisify(execFile);
export const maxGitHubRepositoryLength = 200;

function validRepositoryName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= maxGitHubRepositoryLength && /^[a-z0-9][a-z0-9_-]*\/[a-z0-9_.-]+$/i.test(name);
}

function githubRepository(url: string) {
  const name = /^https:\/\/github\.com\/(.+)\.git$/i.exec(url)?.[1];
  return validRepositoryName(name) ? name : undefined;
}

type PullRequest = Readonly<{
  repository: string; remote: string;
  pull_request: Readonly<{ branch: string; head: string; base_repository: string; base: string; title: string; body: string; draft: boolean }>;
}>;

export function pullRequestInspection(pr: PullRequest['pull_request']): string {
  return `Before retrying, check https://github.com/${pr.base_repository}/pulls for ${pr.branch} into ${pr.base} at ${pr.head}.`;
}

type GitHubBranch = { ref?: string; repo?: { full_name?: string } | null; sha?: string };

type GitHubPull = { number?: number; html_url?: string; head?: GitHubBranch; base?: GitHubBranch };

function sameRepository(name: unknown, expected: string) {
  return validRepositoryName(name) && name.toLowerCase() === expected.toLowerCase();
}

function matchesBranch(actual: GitHubBranch | undefined, repository: string, branch: string) {
  return actual?.ref === branch && sameRepository(actual.repo?.full_name, repository);
}

export function publicationRequest(input: unknown) {
  if (!input || typeof input !== 'object' || !('pull_request' in input)) return publishInput(input);
  const { pull_request: value, ...rest } = input as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(rest).some(key => !['repository', 'remote'].includes(key)) ||
      Object.keys(value).some(key => !['branch', 'head', 'base_repository', 'base', 'title', 'body', 'draft'].includes(key))) {
    throw new PublicError('Supply repository, remote and a pull_request object.');
  }
  const pr = value as Record<string, unknown>;
  const location = publicationLocation(rest.repository, rest.remote);
  const entry = exactPublicationHead(pr.branch, pr.head);
  if (!validPublicationBranch(pr.base) || !validRepositoryName(pr.base_repository)) {
    throw new PublicError('Supply a GitHub base repository and base branch.');
  }
  if (typeof pr.title !== 'string' || !pr.title.trim() || pr.title.length > 256) {
    throw new PublicError('Supply a nonempty PR title of at most 256 characters.');
  }
  if (pr.body !== undefined && (typeof pr.body !== 'string' || pr.body.length > 64_000)) {
    throw new PublicError('Supply a PR body of at most 64000 characters.');
  }
  if (pr.draft !== undefined && typeof pr.draft !== 'boolean') throw new PublicError('Supply a boolean draft setting.');
  const request: PullRequest = { ...location, pull_request: { ...entry,
    base_repository: pr.base_repository, base: pr.base, title: pr.title, body: pr.body ?? '', draft: pr.draft ?? false } };
  return request;
}

export async function requestPullRequest(input: PullRequest, workspace: string, signal: AbortSignal,
  authorize: () => Promise<void>, grants: readonly PublicationGrant[]): Promise<string> {
  const pr = input.pull_request;
  const repository = await publicationRepository(workspace, input.repository, signal);
  const url = await publicationDestination(repository, input.remote, signal);
  const fork = githubRepository(url);
  const target = { repository: repository.path, remote: input.remote, url, branch: pr.branch };
  const baseRepo = pr.base_repository.toLowerCase();
  const grant = grants.find(candidate => !candidate.exclusive && candidate.upstreamUrl && grantsDestination(candidate, target) &&
    (baseRepo === fork?.toLowerCase() || baseRepo === githubRepository(candidate.upstreamUrl)?.toLowerCase()));
  if (!fork || !grant) throw new PublicError('Pull request creation requires a standing grant for this fork and base repository in the owner’s direct chat.');
  await checkPublicationClone(repository, signal, true);
  const ref = 'refs/heads/' + pr.branch;
  await checkPublicationBranch(repository, pr.branch, signal);
  await checkPublicationBranch(repository, pr.base, signal);
  if (await remoteHead(repository, url, ref, signal) !== pr.head) throw new PublicError('The requested SHA must be the published branch tip.');
  await fetchPublicationTips(repository, url, [pr.head], signal);
  await requirePublicationCommit(repository, pr.head, signal);
  repository.verify();
  await auditGrantedPublication(grant, { ...target, head: pr.head, base: pr.head }, signal);
  await checkPublicationClone(repository, signal, true);
  if (await publicationDestination(repository, input.remote, signal) !== url || await remoteHead(repository, url, ref, signal) !== pr.head) {
    throw new PublicError('The published branch changed before pull request creation.');
  }
  await authorize();
  signal.throwIfAborted();
  const sameRepo = baseRepo === fork.toLowerCase();
  const [owner, name] = fork.split('/');
  const body = JSON.stringify({ title: pr.title, body: pr.body, base: pr.base,
    head: sameRepo ? pr.branch : `${owner}:${pr.branch}`, draft: pr.draft,
    ...(!sameRepo && owner.toLowerCase() === baseRepo.split('/')[0] && { head_repo: name }) });
  const cwd = repository.verify();
  let started = false;
  let result: GitHubPull;
  try {
    const child = exec('gh', ['api', '--hostname', 'github.com', '--method', 'POST', `repos/${baseRepo}/pulls`, '--input', '-'],
      { cwd, env: githubCliEnvironment(), signal, encoding: 'utf8', timeout: 120_000, maxBuffer: 1024 ** 2 });
    child.child.once('spawn', () => { started = true; });
    child.child.stdin?.on('error', () => {});
    child.child.stdin?.end(body);
    result = JSON.parse((await child).stdout);
  } catch (cause) {
    if (!started) throw new PublicError('The GitHub CLI could not start. Check the connector’s gh installation and executable permissions.', { cause });
    throw new PublicError('Pull request creation was not confirmed. ' + pullRequestInspection(pr), { cause });
  }
  return createdPullRequestPrefix + verifiedPullRequestUrl(result, fork, pr);
}

export function verifiedPullRequestUrl(result: GitHubPull, fork: string, pr: PullRequest['pull_request']): string {
  const baseRepo = pr.base_repository.toLowerCase();
  const link = result?.html_url;
  const number = result?.number;
  const route = typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? `/pull/${number}` : undefined;
  const urlRepository = typeof link === 'string' && route && link.endsWith(route)
    ? /^https:\/\/github\.com\/(.+)$/i.exec(link.slice(0, -route.length))?.[1] : undefined;
  if (typeof link !== 'string' || !sameRepository(urlRepository, baseRepo)) {
    throw new PublicError('GitHub returned an unexpected PR response. ' + pullRequestInspection(pr));
  }
  if (!isFullObjectId(result.head?.sha) ||
      ![result.head, result.base].every(side => validPublicationBranch(side?.ref) && validRepositoryName(side.repo?.full_name))) {
    throw new PublicError('GitHub returned incomplete commit, branch or repository details. ' + pullRequestInspection(pr));
  }
  if (result.head.sha !== pr.head) {
    throw new PublicError(`GitHub returned ${link}, but its head did not match the requested SHA. Check the branch and PR.`);
  }
  if (!matchesBranch(result.head, fork, pr.branch) || !matchesBranch(result.base, baseRepo, pr.base)) {
    throw new PublicError(`GitHub returned ${link} with a different branch or repository. Inspect the PR before retrying.`);
  }
  return link;
}

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { State } from '../src/state.js';
import { sessionKey } from '../src/bridge.js';
import { realpathSync, mkdtempSync, renameSync, rmSync, writeFileSync, readFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PublicationJobs } from '../src/publication-jobs.js';
import { publicationForRequest, publicationMode, type PublicationGrant } from '../src/publication-grant.js';
import { publicationRequest, requestPullRequest, verifiedPullRequestUrl } from '../src/pull-request.js';

const upstream = 'https://github.com/project/demo.git';
const branch = 'topic';

function githubReply(fullName: string, head: string) {
  return {
    number: 42, html_url: 'https://github.com/project/demo/pull/42',
    head: { sha: head, ref: branch, repo: { full_name: fullName } },
    base: { ref: 'main', repo: { full_name: 'project/demo' } },
  };
}

function prFixture(t: TestContext, owner = 'alice') {
  const fullName = owner + '/demo';
  const fork = 'https://github.com/' + fullName + '.git';
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'publish-pr-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), repo = join(root, 'repo'), params = join(root, 'params');
  mkdirSync(bin); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Fixture');
  git('remote', 'add', 'origin', fork);
  const head = git('rev-parse', 'HEAD');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const published = join(root, 'published.git');
  git('init', '--bare', '-q', published);
  git('push', '-q', published, 'HEAD:refs/heads/' + branch);
  git('-C', published, 'symbolic-ref', 'HEAD', 'refs/heads/' + branch);
  const steps = join(root, 'steps');
  const gitShim = join(bin, 'git');
  writeFileSync(gitShim, `#!/bin/sh
export GIT_ALLOW_PROTOCOL=file
for arg do
  case "$arg" in
    ls-remote|fetch)
      echo "$arg" >> '${steps}'
      set -- -c 'url.${published}.insteadOf=${fork}' "$@"
      break
      ;;
  esac
done
exec '${realGit}' "$@"
`, { mode: 0o700 });
  const replyFile = join(root, 'reply.json'), calls = join(root, 'calls'), ghArgs = join(root, 'gh-args');
  const reply = githubReply(fullName, head);
  writeFileSync(replyFile, JSON.stringify(reply));
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
if [ "$GH_PROMPT_DISABLED" != 1 ] || [ -n "$GH_HOST$GH_CONFIG_DIR$GH_REPO$GH_TOKEN$GITHUB_TOKEN" ]; then
  echo unexpected-environment > '${root}/unexpected-environment'
fi
printf '%s\\n' "$@" > '${ghArgs}'
cat > '${params}'
echo submitted >> '${calls}'
echo submit >> '${steps}'
cat '${replyFile}'
`, { mode: 0o700 });
  const callCount = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0;
  const env = process.env.PATH;
  process.env.PATH = bin + ':' + env;
  t.after(() => { process.env.PATH = env; });
  const auditor = join(bin, 'audit');
  const auditScript = '#!/bin/sh\ntest "$2" = "$3"\n';
  writeFileSync(auditor, auditScript, { mode: 0o700 });
  const grant = { workspace: repo, remote: 'origin', url: fork, branchPrefix: '', auditor, upstreamUrl: upstream };
  const pr = { branch, head, base_repository: 'project/demo', base: 'main', title: 'Update the demo', body: 'Details', draft: true };
  const submit = (updates: Partial<typeof pr> = {}, authorize = async () => {}, selectedGrant: PublicationGrant = grant) => {
    const request = publicationRequest({ repository: '.', remote: 'origin', pull_request: { ...pr, ...updates } });
    assert.ok('pull_request' in request);
    return requestPullRequest(request, repo, AbortSignal.timeout(10000), authorize, [selectedGrant]);
  };
  return { fork, root, repo, params, git, published, gitShim, steps, replyFile, reply, ghArgs, auditor, auditScript, grant, pr, callCount, submit };
}

test('PR creation uses the published SHA and only the configured fork or upstream', async t => {
  const { fork, repo, params, git, steps, replyFile, reply, ghArgs, auditor, auditScript, grant, pr, callCount, submit } = prFixture(t);
  const assertEndpoint = (repository: string) => assert.deepEqual(readFileSync(ghArgs, 'utf8').trim().split('\n'),
    ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/' + repository + '/pulls', '--input', '-']);
  await assert.rejects(submit({ base_repository: 'other/demo' }), /grant/);
  await assert.rejects(submit({}, undefined, { ...grant, exclusive: true }), /grant/);
  await assert.rejects(submit({}, undefined, { ...grant, upstreamUrl: undefined }), /grant/);
  git('config', 'remote.fixture.promisor', 'false');
  await assert.rejects(submit(), /full clone/);
  git('config', '--unset', 'remote.fixture.promisor');
  await assert.rejects(submit({ head: 'a'.repeat(40) }), /published/);
  await assert.rejects(submit({}, async () => { throw new Error('revoked'); }), /revoked/);
  assert.equal(existsSync(params), false);
  writeFileSync(auditor, auditScript + 'git config remote.fixture.promisor false\n');
  await assert.rejects(submit(), /full clone/);
  assert.equal(existsSync(params), false);
  git('config', '--unset', 'remote.fixture.promisor');
  const elsewhere = 'https://github.com/alice/elsewhere.git';
  writeFileSync(auditor, auditScript + `git remote set-url origin '${elsewhere}'\n`);
  await assert.rejects(submit(), /changed/);
  writeFileSync(auditor, auditScript);
  assert.equal(existsSync(params), false);
  git('remote', 'set-url', 'origin', fork);
  writeFileSync(steps, '');
  assert.match(await submit({}, async () => { appendFileSync(steps, 'authorized\n'); }), /https:\/\/github.com\/project\/demo\/pull\/42/);
  assert.deepEqual(JSON.parse(readFileSync(params, 'utf8')), { title: pr.title, body: pr.body, base: 'main', head: 'alice:topic', draft: true });
  assertEndpoint('project/demo');
  assert.deepEqual(readFileSync(steps, 'utf8').trim().split('\n').slice(-2), ['authorized', 'submit']);
  assert.equal(callCount(), 1);
  writeFileSync(replyFile, '{');
  await assert.rejects(submit(), /not confirmed/);
  assert.equal(callCount(), 2);
  writeFileSync(replyFile, JSON.stringify({ ...reply, head: { ...reply.head, sha: 'a'.repeat(40) } }));
  await assert.rejects(submit(), /pull\/42.*head did not match/);
  assert.equal(callCount(), 3);
  for (const [destination, headSpec, extra] of [
    ['alice/demo', 'topic', {}],
    ['alice/upstream', 'alice:topic', { head_repo: 'demo' }],
  ] as const) {
    const url = 'https://github.com/' + destination + '/pull/9';
    writeFileSync(replyFile, JSON.stringify({ ...reply, number: 9, html_url: url, base: { ...reply.base, repo: { full_name: destination } } }));
    const selected = { ...grant, upstreamUrl: destination === 'alice/demo' ? 'https://code.example.org/project/demo.git' : 'https://github.com/alice/upstream.git' };
    const before = callCount();
    assert.equal(await submit({ base_repository: destination }, async () => {}, selected), 'Created pull request ' + url);
    assertEndpoint(destination);
    assert.deepEqual(JSON.parse(readFileSync(params, 'utf8')), { title: pr.title, body: pr.body, base: 'main', head: headSpec, draft: true, ...extra });
    assert.equal(callCount(), before + 1);
  }
  const beforeMove = callCount();
  await assert.rejects(submit({}, async () => { renameSync(repo, repo + '-moved'); }), /worktree.*changed/i);
  assert.equal(callCount(), beforeMove);
});

test('a PR response must identify the requested URL, number, commit and both branches', () => {
  const fork = 'alice/demo', head = 'a'.repeat(40);
  const pr = { branch, head, base_repository: 'project/demo', base: 'main', title: 'Review demo', body: '', draft: false };
  const reply = githubReply(fork, head);
  const verify = (fields: Partial<typeof reply>) => verifiedPullRequestUrl({ ...reply, ...fields }, fork, pr);
  assert.equal(verify({}), reply.html_url);
  const mixedCase = 'https://GitHub.com/Project/Demo/pull/42';
  assert.equal(verify({ html_url: mixedCase }), mixedCase);
  for (const fields of [
    { html_url: 'https://github.com/other/demo/pull/42' }, { html_url: 'https://github.com/project/demo/pull/invalid' },
    { html_url: 'https://github.com/project/demo/PULL/42' }, { number: 43 }, { number: 0 }, { number: undefined },
  ]) assert.throws(() => verify(fields), /unexpected PR response/);
  for (const fields of [
    { head: undefined }, { base: undefined }, { head: { ...reply.head, sha: undefined } },
    { head: { ...reply.head, sha: 'short' } }, { base: { ...reply.base, repo: null } },
    { head: { ...reply.head, ref: '' } }, { base: { ...reply.base, ref: undefined } },
    { head: { ...reply.head, repo: {} } }, { base: { ...reply.base, repo: { full_name: 'demo' } } },
  ]) assert.throws(() => verifiedPullRequestUrl({ ...reply, ...fields }, fork, pr), (error: Error) => {
    assert.match(error.message, /project\/demo\/pulls/);
    assert.ok(error.message.includes(head));
    assert.ok(!error.message.includes(reply.html_url));
    return true;
  });
  assert.throws(() => verify({ head: { ...reply.head, sha: 'b'.repeat(40) } }), /pull\/42.*head did not match/);
  for (const fields of [
    { head: { ...reply.head, ref: 'other-topic' } }, { head: { ...reply.head, repo: { full_name: 'other/demo' } } },
    { base: { ...reply.base, ref: 'other-base' } }, { base: { ...reply.base, repo: { full_name: 'other/demo' } } },
  ]) assert.throws(() => verify(fields), /pull\/42.*branch or repository/);
});

test('oversized PR text identifies the field and its limit', () => {
  const pr = { branch, head: 'a'.repeat(40), base_repository: 'project/demo', base: 'main', title: 'Update' };
  const parse = (fields: Record<string, string>) => publicationRequest({ repository: '.', remote: 'origin', pull_request: { ...pr, ...fields } });
  assert.throws(() => parse({ title: 'a'.repeat(257) }), /title.*256/i);
  assert.throws(() => parse({ body: 'a'.repeat(64_001) }), /body.*64000/i);
});

test('GitHub response repository identities use ASCII case equivalence', () => {
  const name = 'project/book', head = 'a'.repeat(40);
  const pr = { branch, head, base_repository: name, base: 'main', title: 'Review book', body: '', draft: false };
  const reply = { ...githubReply(name, head), base: { ref: 'main', repo: { full_name: name } },
    html_url: 'https://github.com/project/book/pull/42' };
  const differentName = 'project/booK';
  assert.throws(() => verifiedPullRequestUrl({ ...reply, html_url: 'https://github.com/' + differentName + '/pull/42' }, name, pr), /unexpected PR response/);
  for (const side of ['head', 'base'] as const) {
    assert.throws(() => verifiedPullRequestUrl({ ...reply, [side]: { ...reply[side], repo: { full_name: differentName } } }, name, pr), /branch or repository/);
  }
});

test('PR creation preserves a nonbreaking space at the end of a published branch', async t => {
  const { published, git, submit, reply, replyFile } = prFixture(t);
  const branch = 'topic\u00a0';
  git('push', '-q', published, 'HEAD:refs/heads/' + branch);
  writeFileSync(replyFile, JSON.stringify({ ...reply, head: { ...reply.head, ref: branch } }));
  assert.equal(await submit({ branch }), 'Created pull request ' + reply.html_url);
});

test('PR creation requires an eligible owner turn even with a matching destination', async t => {
  const { repo, grant, pr, callCount } = prFixture(t);
  const owner = '@owner:example.com', room = '!home:example.com';
  const mode = publicationMode([grant]);
  const request = publicationRequest({ repository: '.', remote: 'origin', pull_request: pr });
  assert.ok('pull_request' in request);
  for (const origin of [undefined, { sender: '@other:example.com', room }]) {
    const policy = publicationForRequest(mode, owner, room, { sender: owner, room }, origin);
    await assert.rejects(requestPullRequest(request, repo, AbortSignal.timeout(10000), async () => {}, policy.grants), /grant/);
  }
  assert.equal(callCount(), 0);
});

test('the connector persists a PR created from a saved owner session', t => {
  const { root, repo, grant, pr, reply, callCount } = prFixture(t);
  const data = join(root, 'data'), userId = '@builder:example.com';
  mkdirSync(data);
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ name: 'Builder', kind: 'codex', userId, workspace: repo,
    accessToken: 'builder', roomId: '!builder:example.com' }]));
  writeFileSync(join(data, 'publication-defaults.json'), JSON.stringify([{ ...grant, workspace: '.' }]));
  const key = sessionKey('!builder:example.com', { sender: '@alice:example.com',
    content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$release' } } });
  new State(join(data, 'sessions.json')).update(key, { codex: 'fixture-session' });
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
    new URL('./fixtures/publication-defaults.ts', import.meta.url).href, fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, DATA_DIR: data, RIFTJACK_WORKSPACE: repo,
      MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com',
      GH_HOST: 'other.example.com', GH_CONFIG_DIR: join(root, 'other'), GH_REPO: 'other/demo',
      GH_TOKEN: 'fixture-only', GITHUB_TOKEN: 'fixture-only',
      TEST_PUBLICATION_REQUEST: JSON.stringify({ repository: '.', remote: 'origin', pull_request: pr }) },
    timeout: 15000, encoding: 'utf8',
  });
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  const botDir = join(data, 'bots', createHash('sha256').update(userId).digest('hex'));
  const jobs = JSON.parse(readFileSync(join(botDir, 'publications.json'), 'utf8')).jobs;
  assert.ok(jobs.some((job: { state: string; result: string }) => job.state === 'succeeded' && job.result.includes(reply.html_url)));
  assert.equal(callCount(), 1);
  assert.deepEqual({
    defaultEnvironment: !existsSync(join(root, 'unexpected-environment')),
    explainsSession: /session/i.test(readFileSync(join(root, 'builder-reply'), 'utf8')),
  }, { defaultEnvironment: true, explainsSession: true });
});

test('a managed-user fork can open a PR against the upstream or its own repository', async t => {
  const { submit, reply, replyFile, params } = prFixture(t, 'alice_demo');
  for (const [destination, head] of [['project/demo', 'alice_demo:topic'], ['alice_demo/demo', 'topic']]) {
    const url = 'https://github.com/' + destination + '/pull/9';
    writeFileSync(replyFile, JSON.stringify({ ...reply, number: 9, html_url: url, base: { ...reply.base, repo: { full_name: destination } } }));
    assert.equal(await submit({ base_repository: destination }), 'Created pull request ' + url);
    assert.equal(JSON.parse(readFileSync(params, 'utf8')).head, head);
  }
});

test('a change to the advertised branch tip during audit stops PR creation before submission', async t => {
  const { published, git, grant, submit, callCount } = prFixture(t);
  const replacement = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Advance topic');
  writeFileSync(grant.auditor, `#!/bin/sh\ngit push -q '${published}' '${replacement}:refs/heads/topic'\n`);
  await assert.rejects(submit(), /branch changed/);
  assert.equal(callCount(), 0);
});

test('a missing GitHub CLI reports a local launch failure before submission', async t => {
  const { root, submit, callCount } = prFixture(t);
  const emptyBin = join(root, 'empty-bin');
  mkdirSync(emptyBin);
  const authorize = async () => { process.env.PATH = emptyBin; };
  await assert.rejects(submit({}, authorize), (error: Error) => {
    assert.match(error.message, /GitHub CLI could not start/);
    assert.ok(!error.message.includes('/pulls'));
    return true;
  });
  assert.equal(callCount(), 0);
});

test('a commit published from another clone is readable by the PR auditor', async t => {
  const { root, repo, git, gitShim, published, grant, submit, reply, replyFile, callCount } = prFixture(t);
  const writer = join(root, 'writer');
  git('clone', '-q', published, writer);
  writeFileSync(join(writer, 'message.txt'), 'Reviewed content\n');
  git('-C', writer, 'add', 'message.txt');
  git('-C', writer, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Published from another clone');
  git('-C', writer, 'push', '-q', 'origin', 'HEAD:refs/heads/topic');
  const head = git('-C', writer, 'rev-parse', 'HEAD');
  const originalRefs = git('show-ref');
  assert.match(execFileSync('git', ['cat-file', '--batch-check'], { cwd: repo, input: head + '\n', encoding: 'utf8' }), /missing/);
  const readByAuditor = join(root, 'audited-content');
  writeFileSync(grant.auditor, `#!/bin/sh\ngit show "$2:message.txt" > '${readByAuditor}'\n`);
  writeFileSync(replyFile, JSON.stringify({ ...reply, head: { ...reply.head, sha: head } }));
  const run = () => submit({ head });
  const normalGit = readFileSync(gitShim, 'utf8');
  for (const [status, error] of [[1, /fetch/i], [0, /commit object/]] as const) {
    writeFileSync(gitShim, `#!/bin/sh\nfor arg do if [ "$arg" = fetch ]; then exit ${status}; fi; done\n` + normalGit);
    await assert.rejects(run(), error);
    assert.equal(existsSync(readByAuditor), false);
    assert.equal(callCount(), 0);
  }
  writeFileSync(gitShim, normalGit);
  const checkContents = readFileSync(grant.auditor, 'utf8');
  writeFileSync(grant.auditor, checkContents + 'exit 1\n');
  await assert.rejects(run(), /audit/i);
  assert.equal(callCount(), 0);
  assert.equal(readFileSync(readByAuditor, 'utf8'), 'Reviewed content\n');
  writeFileSync(grant.auditor, checkContents);
  assert.equal(await run(), 'Created pull request ' + reply.html_url);
  assert.equal(readFileSync(readByAuditor, 'utf8'), 'Reviewed content\n');
  assert.equal(git('show-ref'), originalRefs);
  assert.equal(existsSync(join(repo, '.git', 'FETCH_HEAD')), false);
  assert.equal(callCount(), 1);
});

for (const [ending, state] of [
  ['stop during audit', 'interrupted'], ['stop during submission', 'interrupted'], ['expire during submission', 'expired'],
  ['cancel during submission', 'cancelled'], ['revoke during submission', 'cancelled'], ['failed response', 'failed'],
] as const) {
  test('PR journal reports the destination when needed after ' + ending, { timeout: 20000 }, async t => {
    const { root, repo, grant, pr, callCount } = prFixture(t);
    const audit = ending === 'stop during audit';
    const marker = join(root, 'started');
    const poll = setTimeout;
    const pause = `echo started > '${marker}'\nexec sleep 30\n`;
    if (audit) writeFileSync(grant.auditor, '#!/bin/sh\n' + pause);
    else writeFileSync(join(root, 'bin', 'gh'), `#!/bin/sh\ncat >/dev/null\necho submitted >> '${join(root, 'calls')}'\n` +
      (ending === 'failed response' ? 'exit 1\n' : pause));
    if (ending === 'expire during submission') t.mock.timers.enable({ apis: ['setTimeout'] });
    const notifications: string[] = [];
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const path = join(root, 'jobs.json');
    const target = { room: '!home:example.com', sender: '@alice:example.com', key: 'demo', session: 'one' };
    const jobs = new PublicationJobs(path, {
      timeoutMs: 60000, valid: () => true, authorize: async () => {}, send: async () => {}, report: () => {},
      execute: async (input, signal, _interact, authorize) => {
        assert.ok('pull_request' in input);
        try { return await requestPullRequest(input, repo, signal, authorize, [grant]); }
        finally { setImmediate(settle); } // Observe the journal after run() handles the result.
      },
      notify: (_id, _target, message) => { notifications.push(message); },
    });
    t.after(() => jobs.stop());
    const { publication_id } = JSON.parse(await jobs.start({ repository: '.', remote: 'origin', pull_request: pr },
      target, new AbortController().signal));
    if (ending !== 'failed response') {
      for (let i = 0; i < 1000 && !existsSync(marker); i++) await new Promise(resolve => poll(resolve, 10));
      assert.ok(existsSync(marker), 'Expected the test process to start');
      if (ending === 'expire during submission') t.mock.timers.tick(60000);
      else if (ending === 'cancel during submission') jobs.cancel(target);
      else if (ending === 'revoke during submission') jobs.revoke(target.sender);
      else jobs.stop();
    }
    await settled;
    const saved = JSON.parse(jobs.status(target, publication_id));
    const onDisk = JSON.parse(readFileSync(path, 'utf8')).jobs[0];
    assert.equal(onDisk.result, saved.result);
    assert.equal(saved.state, state);
    assert.equal(callCount(), audit ? 0 : 1);
    assert.equal(notifications.length, state === 'cancelled' ? 0 : 1);
    for (const result of [saved.result, ...notifications]) {
      assert.equal(result.includes('https://github.com/project/demo/pulls'), !audit);
      if (!audit) for (const part of [pr.branch, pr.base, pr.head]) assert.ok(result.includes(part));
    }
  });
}

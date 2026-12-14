import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { State } from '../src/state.js';
import { sessionKey } from '../src/bridge.js';
import { auditGrantedPublication, grantsDestination, publicationForRequest, publicationMode, publicationPolicyLoader, selectPublicationGrant } from '../src/publication-grant.js';

function loadPublicationPolicy(dataDir: string, botDir: string | undefined, workspace: string, workspaces: readonly string[]) {
  const snapshot = publicationPolicyLoader(dataDir, workspaces)(botDir);
  return { mode: snapshot.forWorkspace(workspace), files: snapshot.files };
}

test('overlapping grants select the first auditor but any refusal blocks history replacement', () => {
  const target = { repository: '/srv/demo', remote: 'origin', url: '/srv/remote', branch: 'tasks/demo', upstreamReference: null };
  const common = { workspace: target.repository, remote: target.remote, url: target.url };
  const broad = { ...common, branchPrefix: '', auditor: '/opt/demo/all', historyReplacement: 'prompt' as const };
  const narrow = { ...common, branchPrefix: 'tasks/', auditor: '/opt/demo/tasks' };
  for (const grants of [[broad, narrow], [narrow, broad]]) {
    const mode = publicationMode(grants);
    assert.equal(selectPublicationGrant(mode, [target])?.auditor, grants[0].auditor);
    assert.throws(() => selectPublicationGrant(mode, [{ ...target, historyReplacement: true }]), /fast-forward/);
  }
});

test('default repository aliases resolve within the bot workspace', t => {
  const data = mkdtempSync(join(tmpdir(), 'grant-workspace-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const workspace = join(data, 'workspace'), repository = join(workspace, 'repo'), auditor = join(data, 'audit');
  mkdirSync(repository, { recursive: true });
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  symlinkSync('repo', join(workspace, 'local'), 'dir');
  symlinkSync(data, join(workspace, 'outside'), 'dir');
  symlinkSync('missing', join(workspace, 'dangling'));
  const select = (name: string) => {
    writeFileSync(join(data, 'publication-defaults.json'), JSON.stringify([{
      workspace: name, branch: 'review/demo', exclusive: true, remote: 'origin', url: 'https://example.com/demo.git', auditor,
    }]));
    return loadPublicationPolicy(data, undefined, workspace, [workspace]).mode;
  };
  for (const name of ['repo', './repo', 'local']) assert.equal(select(name).grants[0].workspace, realpathSync(repository));
  assert.equal(select('local/future').grants[0].workspace, join(realpathSync(repository), 'future'));
  assert.equal(select('demo..pkg').grants[0].workspace, join(realpathSync(workspace), 'demo..pkg'));
  for (const name of ['..', 'repo/..', 'local/../repo']) assert.throws(() => select(name), /workspace/);
  for (const name of ['outside', 'outside/future', 'dangling', 'directory/'.repeat(550)]) {
    const mode = select(name);
    assert.equal(mode.exclusive, true);
    assert.deepEqual(mode.grants, []);
  }
});

test('grant binding uses native filesystem resolution for the workspace and existing repository ancestor', t => {
  const data = mkdtempSync(join(tmpdir(), 'grant-native-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const workspace = join(data, 'workspace'), repo = join(workspace, 'repo'), auditor = join(data, 'audit');
  mkdirSync(repo, { recursive: true });
  symlinkSync('repo', join(workspace, 'alias'), 'dir');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(data, 'publication-defaults.json'), JSON.stringify([{
    workspace: 'alias/future', remote: 'origin', url: '/srv/demo', branchPrefix: 'review/', auditor,
  }]));
  const root = realpathSync.native(workspace), expected = join(realpathSync.native(repo), 'future');
  const native = t.mock.method(realpathSync, 'native');
  const grant = loadPublicationPolicy(data, undefined, workspace, [workspace]).mode.grants[0];
  assert.equal(grant.workspace, expected);
  const paths = native.mock.calls.map(call => call.arguments[0]);
  assert.ok(paths.includes(workspace));
  assert.ok(paths.includes(join(root, 'alias')));
});

test('one startup policy snapshot resolves the same defaults in each bot workspace', t => {
  const data = mkdtempSync(join(tmpdir(), 'grant-shared-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const roots = [join(data, 'one'), join(data, 'two')], auditor = join(data, 'audit');
  for (const root of roots) mkdirSync(join(root, 'repo'), { recursive: true });
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const path = join(data, 'publication-defaults.json');
  writeFileSync(path, JSON.stringify([{ workspace: 'repo', remote: 'origin', url: '/srv/demo', branch: 'main', exclusive: true, auditor }]));
  const load = publicationPolicyLoader(data, roots);
  for (const root of roots) {
    const policy = load();
    assert.deepEqual(policy.forWorkspace(root).grants.map(grant => grant.workspace), [realpathSync(join(root, 'repo'))]);
    assert.deepEqual(new Set(policy.files), new Set([path, auditor]));
    writeFileSync(path, '[]');
  }
  assert.equal(publicationPolicyLoader(data, roots)().forWorkspace(roots[0]).grants.length, 0);
});

test('per-bot grant files bind absolute aliases and trailing separators to the canonical repository', t => {
  const data = mkdtempSync(join(tmpdir(), 'grant-path-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const bot = join(data, 'bot'), workspace = join(data, 'workspace'), repo = join(workspace, 'repo'), auditor = join(data, 'audit');
  mkdirSync(bot); mkdirSync(repo, { recursive: true });
  symlinkSync('repo', join(workspace, 'alias'), 'dir');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const entry = { remote: 'origin', url: '/srv/demo', branch: 'review/demo', exclusive: true, auditor };
  writeFileSync(join(bot, 'publication-grant.json'), JSON.stringify({ ...entry, workspace: repo + '/' }));
  writeFileSync(join(bot, 'publication-grants.json'), JSON.stringify([{ ...entry, workspace: join(workspace, 'alias') }]));
  const { mode } = loadPublicationPolicy(data, bot, workspace, [workspace]);
  assert.equal(mode.exclusive, true);
  assert.deepEqual(mode.grants.map(grant => grant.workspace), [realpathSync(repo), realpathSync(repo)]);
});

test('auditor exit status decides a verbose audit', async t => {
  const repository = mkdtempSync(join(tmpdir(), 'grant-auditor-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const auditor = join(repository, 'auditor');
  const grant = { workspace: repository, branchPrefix: 'review/', remote: 'origin', url: 'https://example.com/demo.git', auditor };
  const signal = new AbortController().signal;
  const review = { ...grant, repository, branch: 'review/demo', head: 'a'.repeat(40), base: null };
  for (const code of [0, 1]) {
    writeFileSync(auditor, '#!/bin/sh\ndd if=/dev/zero bs=1024 count=32 2>/dev/null\nexit ' + code + '\n', { mode: 0o700 });
    const audit = auditGrantedPublication(grant, review, signal);
    if (code === 0) await audit;
    else await assert.rejects(audit, /did not authorize/);
  }
});

for (const trigger of ['cancel', 'deadline']) test('auditor stops its foreground checker at ' + trigger, { skip: process.platform === 'win32' }, async t => {
  const repository = mkdtempSync(join(tmpdir(), 'audit-child-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const auditor = join(repository, 'audit'), ready = join(repository, 'ready'), released = join(repository, 'release');
  const realTimer = setTimeout;
  const wait = (ms: number) => new Promise(resolve => realTimer(resolve, ms));
  writeFileSync(join(repository, 'checker.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync('ready', '');
    const poll = setInterval(() => {
      if (fs.existsSync('release')) { fs.writeFileSync('survived', ''); clearInterval(poll); }
    }, 10);
    setTimeout(() => clearInterval(poll), 2000).unref();
  `);
  writeFileSync(auditor, '#!/bin/sh\nnode checker.cjs &\nwait $!\n', { mode: 0o700 });
  const grant = { workspace: repository, branchPrefix: 'review/', remote: 'origin', url: '/srv/demo', auditor };
  const reviewed = { ...grant, repository, branch: 'review/demo', head: 'a'.repeat(40), base: null };
  const controller = new AbortController();
  if (trigger === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = auditGrantedPublication(grant, reviewed, controller.signal).then(() => undefined, error => error);
  try {
    for (let i = 0; i < 250 && !existsSync(ready); ++i) await wait(10);
    assert.ok(existsSync(ready));
    if (trigger === 'cancel') controller.abort(new Error('audit cancelled'));
    else t.mock.timers.tick(120000);
    const error = await result;
    if (trigger === 'cancel') assert.equal(error, controller.signal.reason);
    else assert.match(String(error), /did not authorize/);
    writeFileSync(released, '');
    await wait(350);
    assert.equal(existsSync(join(repository, 'survived')), false);
  } finally { controller.abort(); writeFileSync(released, ''); await result; }
});

test('policy snapshots combine scoped defaults and per-bot grants and enforce the original owner turn', t => {
  const data = mkdtempSync(join(tmpdir(), 'publication-policy-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const bot = join(data, 'bot'), workspace = join(data, 'workspace'), auditor = join(data, 'review');
  mkdirSync(bot); mkdirSync(workspace);
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const owner = '@alice:example.com', home = '!home:example.com', origin = { sender: owner, room: home };
  const load = () => loadPublicationPolicy(data, bot, workspace, [workspace]);
  const defaultsFile = join(data, 'publication-defaults.json');
  const botFile = join(bot, 'publication-grant.json'), list = join(bot, 'publication-grants.json');
  const locator = { remote: 'origin', url: 'https://example.com/demo.git', auditor };
  const prefixed = { ...locator, branchPrefix: 'review/', workspace };
  const exact = { ...locator, branch: 'release/1.2', exclusive: true, workspace: '.' };
  writeFileSync(botFile, JSON.stringify(prefixed));
  chmodSync(auditor, 0o600);
  assert.throws(load, { code: 'EACCES' });
  chmodSync(auditor, 0o700);
  writeFileSync(list, JSON.stringify([{ ...prefixed, branchPrefix: 'docs/' }]));
  const policy = load();
  assert.equal(policy.mode.grants.length, 2);
  assert.equal(publicationForRequest(policy.mode, owner, home, origin, origin), policy.mode);
  for (const other of [undefined, { ...origin, room: '!shared:example.com' }, { ...origin, sender: '@bob:example.com' }]) {
    assert.equal(publicationForRequest(policy.mode, owner, home, origin, other).grants.length, 0);
    assert.equal(publicationForRequest(policy.mode, owner, home, other, origin).grants.length, 0);
  }
  writeFileSync(defaultsFile, JSON.stringify([exact]));
  const restricted = load();
  assert.deepEqual(restricted.mode.grants, [{ ...exact, workspace: realpathSync(workspace) }]);
  assert.throws(() => publicationForRequest(restricted.mode, owner, home, origin), /new owner message/);
  assert.throws(() => publicationForRequest(restricted.mode, owner), /standing grant/);
  const grant = restricted.mode.grants[0];
  const destination = { ...locator, repository: realpathSync(workspace), branch: exact.branch };
  assert.equal(grantsDestination(grant, destination), true);
  assert.equal(grantsDestination(grant, { ...destination, branch: 'release/1.21' }), false);
  assert.equal(grantsDestination(grant, { ...destination, url: 'https://example.com/other.git' }), false);
  for (const invalid of [{ auditor: 'relative/path' }, { workspace: '.' }, { branchPrefix: '/' }, { extra: 'unexpected' },
    { remote: '--unknown' }, { url: 'unconfigured-relative-path' }, { upstreamUrl: 'unconfigured-relative-path' },
    { reviewBaseBranch: '' }, { reviewBaseBranch: 'review..base' }, { branchPrefix: 'review/*/' },
    { branchPrefix: '-invalid/' }, { exclusive: true, historyReplacement: 'prompt' }]) {
    writeFileSync(botFile, JSON.stringify({ ...prefixed, ...invalid }));
    assert.throws(load, /Invalid/);
  }
  assert.equal(policy.mode.grants.length, 2);
});

test('offline preflight rejects malformed instance publication defaults without accounts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'grant-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(dir, 'publication-defaults.json'), '{}');
  const check = () => spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], {
    env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com',
      DATA_DIR: dir, RIFTJACK_WORKSPACE: workspace }, encoding: 'utf8' });
  const result = check();
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /default publication grants/);
  const auditor = join(dir, 'audit');
  writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const policy = { remote: 'origin', url: 'https://example.com/demo.git', branchPrefix: 'review/', auditor };
  symlinkSync(dir, join(workspace, 'outside'), 'dir');
  for (const [path, status] of [['', 78], ['repo\0name', 78], ['.', 0], ['outside', 0]] as const) {
    writeFileSync(join(dir, 'publication-defaults.json'), JSON.stringify([{ ...policy, workspace: path }]));
    const checked = check();
    assert.equal(checked.status, status, checked.stderr);
  }
});

test('installed policy slots distinguish absent entries from unresolvable links', async t => {
  const root = mkdtempSync(join(tmpdir(), 'policy-slots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  for (const [i, name] of ['publication-defaults.json', 'publication-grant.json', 'publication-grants.json'].entries()) {
    const data = join(root, 'instance-' + i), bot = join(data, 'bots', 'demo'), dir = i ? bot : data;
    const load = () => loadPublicationPolicy(data, bot, workspace, [workspace]);
    assert.deepEqual(load().files, []);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    symlinkSync('unavailable-policy', file);
    assert.throws(load);
    rmSync(file);
    const target = join(root, 'settings-' + i);
    const auditor = join(root, 'review');
    writeFileSync(auditor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const grant = { workspace: i ? workspace : '.', remote: 'origin', url: '/srv/demo', branch: 'releases/1.2', exclusive: true, auditor };
    writeFileSync(target, JSON.stringify(i === 1 ? grant : [grant]));
    symlinkSync(target, file);
    const saved = load();
    assert.ok(saved.files.includes(file));
    writeFileSync(target, 'invalid');
    assert.throws(load);
    assert.ok(saved.files.includes(file));
    rmSync(target);
    assert.throws(load);
    rmSync(file);
    rmSync(dir, { recursive: true });
    symlinkSync(join(root, 'unmounted-' + i), dir);
    assert.throws(load);
  }
});

test('a saved bot without directory search access defers policy loading until its store returns', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, t => {
  const data = mkdtempSync(join(tmpdir(), 'policy-store-'));
  const workspace = join(data, 'work'), userId = '@offline:example.com';
  const dir = join(data, 'bots', createHash('sha256').update(userId).digest('hex'));
  mkdirSync(workspace);
  mkdirSync(dir, { recursive: true });
  t.after(() => { chmodSync(dir, 0o700); rmSync(data, { recursive: true, force: true }); });
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ name: 'Demo', kind: 'grok', userId, workspace, accessToken: 'fixture' }]));
  const check = () => spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], {
    env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com',
      DATA_DIR: data, RIFTJACK_WORKSPACE: workspace }, timeout: 10000, encoding: 'utf8' });
  chmodSync(dir, 0o600);
  const offline = check();
  assert.equal(offline.status, 0, offline.stderr);
  assert.ok(offline.stderr.includes(userId));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, 'publication-grant.json'), '{}');
  const invalid = check();
  assert.equal(invalid.status, 78, invalid.stderr);
  assert.match(invalid.stderr, /publication grant/i);
});

test('startup and offline configuration checks reject installed policy links with missing targets', t => {
  const data = mkdtempSync(join(tmpdir(), 'policy-preflight-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const workspace = join(data, 'work'), userId = '@agent:example.com';
  const botDir = join(data, 'bots', createHash('sha256').update(userId).digest('hex'));
  mkdirSync(workspace);
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ name: 'Demo', kind: 'codex', userId, workspace, accessToken: 'fixture' }]));
  for (const file of [join(data, 'publication-defaults.json'), join(botDir, 'publication-grant.json'), join(botDir, 'publication-grants.json')]) {
    symlinkSync('missing-target', file);
    for (const args of [['--check-config'], []]) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', ...args], {
        env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com',
          DATA_DIR: data, RIFTJACK_WORKSPACE: workspace }, timeout: 10000, encoding: 'utf8' });
      assert.equal(result.status, 78, result.stderr);
      assert.ok(result.stderr.includes(file));
    }
    rmSync(file);
  }
});

test('offline configuration checks grant files and auditors against every agent workspace', t => {
  const data = mkdtempSync(join(tmpdir(), 'grant-roots-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const workspace = join(data, 'first'), other = join(data, 'second'), userId = '@first:example.com';
  const bot = join(data, 'bots', createHash('sha256').update(userId).digest('hex'));
  mkdirSync(bot, { recursive: true }); mkdirSync(workspace); mkdirSync(other);
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([
    { name: 'First', kind: 'codex', userId, workspace, accessToken: 'fixture' },
    { name: 'Second', kind: 'codex', userId: '@second:example.com', workspace: other, accessToken: 'fixture' },
  ]));
  const file = join(bot, 'publication-grant.json'), foreign = join(other, 'policy.json');
  const audit = join(data, 'audit'), foreignAudit = join(other, 'audit');
  for (const path of [audit, foreignAudit]) writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const grant = { workspace, remote: 'origin', url: '/srv/demo', branchPrefix: 'review/', auditor: audit };
  writeFileSync(foreign, JSON.stringify(grant));
  symlinkSync(foreign, file);
  const check = () => spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--check-config'], {
    env: { PATH: process.env.PATH, MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com',
      DATA_DIR: data, RIFTJACK_WORKSPACE: workspace }, encoding: 'utf8' });
  for (const which of ['file', 'auditor']) {
    if (which === 'auditor') { rmSync(file); writeFileSync(file, JSON.stringify({ ...grant, auditor: foreignAudit })); }
    const result = check();
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /outside every agent workspace/);
  }
  writeFileSync(file, JSON.stringify(grant));
  assert.equal(check().status, 0);
});

function exclusiveFixtureGrant(data: string, workspace: string, repo: string) {
  const auditor = join(data, 'auditor'), url = join(data, 'remote.git'), branch = 'release/demo';
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--bare', url);
  git('init', '-b', 'main', repo);
  git('-C', repo, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', 'commit', '--allow-empty', '-m', 'Initial');
  git('-C', repo, 'remote', 'add', 'origin', url);
  const head = git('-C', repo, 'rev-parse', 'HEAD');
  writeFileSync(auditor, '#!/bin/sh\nprintf "%s\\n" "$@" > audit-arguments\n', { mode: 0o700 });
  const key = sessionKey('!builder:example.com', { sender: '@alice:example.com',
    content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$release' } } });
  new State(join(data, 'sessions.json')).update(key, { codex: 'fixture-session' });
  return {
    entry: { workspace, remote: 'origin', url, branch, exclusive: true, auditor },
    verify(workspace: string) {
      assert.deepEqual(readFileSync(join(workspace, 'audit-arguments'), 'utf8').trimEnd().split('\n'), [branch, head, 'new']);
      assert.equal(git('--git-dir', url, 'rev-parse', '--verify', 'refs/heads/' + branch), head);
    },
  };
}

test('a manager-created bot shares the instance defaults captured at startup', t => {
  const root = mkdtempSync(join(tmpdir(), 'grant-manager-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), workspace = join(root, 'workspace');
  mkdirSync(data); mkdirSync(join(workspace, 'next'), { recursive: true });
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ name: 'Manager', kind: 'manager', userId: '@manager:example.com',
    accessToken: 'manager', roomId: '!manager:example.com' }]));
  const repo = join(workspace, 'next'), grant = exclusiveFixtureGrant(data, '.', repo);
  writeFileSync(join(data, 'publication-defaults.json'), JSON.stringify([grant.entry]));
  const env = { PATH: process.env.PATH, HOME: root, DATA_DIR: data, RIFTJACK_WORKSPACE: workspace,
    MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com', SYNAPSE_REGISTRATION_SHARED_SECRET: 'fixture' };
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
    new URL('./fixtures/publication-defaults.ts', import.meta.url).href, entry], { cwd: root, env, timeout: 10000, encoding: 'utf8' });
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /online: @builder:example.com/);
  assert.match(readFileSync(join(root, 'builder-reply'), 'utf8'), /standing grant/);
  grant.verify(repo);
  const restart = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), entry, '--check-config'],
    { cwd: root, env, timeout: 10000, encoding: 'utf8' });
  assert.equal(restart.status, 78, restart.stderr);
  assert.match(restart.stderr, /Invalid default publication grants/);
});

test('first connection checks the policy and its auditors against current workspaces', t => {
  const root = mkdtempSync(join(tmpdir(), 'grant-new-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), first = join(root, 'first'), second = join(root, 'second'), bot = join(root, 'bot');
  for (const dir of [data, first, second, bot]) mkdirSync(dir);
  const auditor = join(root, 'auditor'), localAuditor = join(second, 'auditor');
  for (const file of [auditor, localAuditor]) writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const entry = { workspace: '.', remote: 'origin', url: '/srv/demo', branchPrefix: 'review/', auditor };
  const shared = join(data, 'publication-defaults.json');
  writeFileSync(shared, JSON.stringify([{ ...entry, auditor: localAuditor }]));
  const load = publicationPolicyLoader(data, [first]);
  assert.throws(() => load(undefined, [first, second]), /outside every agent workspace/);
  assert.throws(() => load(undefined, [first, data]), /outside every agent workspace/);

  writeFileSync(shared, '[]');
  const next = publicationPolicyLoader(data, [first]);
  writeFileSync(join(bot, 'publication-grant.json'), JSON.stringify({ ...entry, workspace: second, auditor: localAuditor }));
  assert.throws(() => next(bot, [first, second]), /outside every agent workspace/);
  writeFileSync(join(bot, 'publication-grant.json'), JSON.stringify({ ...entry, workspace: second }));
  assert.throws(() => next(bot, [first, bot]), /outside every agent workspace/);
  assert.equal(next(bot, [first, second]).forWorkspace(second).grants[0].workspace, realpathSync(second));
});

for (const missing of [false, true]) test(missing
  ? 'a saved bot loads its per-bot declarations when its missing store returns'
  : 'a saved bot retains its per-bot declarations while its workspace is offline', t => {
  const root = mkdtempSync(join(tmpdir(), 'grant-recover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), base = join(root, 'workspace'), workspace = join(base, 'next'), userId = '@builder:example.com';
  const bot = join(data, 'bots', createHash('sha256').update(userId).digest('hex'));
  const store = missing ? join(root, 'store') : bot;
  mkdirSync(store, { recursive: true }); mkdirSync(base);
  if (missing) mkdirSync(join(data, 'bots'), { recursive: true });
  writeFileSync(join(data, 'accounts.json'), JSON.stringify([{ name: 'Builder', kind: 'codex', userId, workspace,
    accessToken: 'builder', roomId: '!builder:example.com' }]));
  const file = join(store, 'publication-grants.json');
  const grant = exclusiveFixtureGrant(data, workspace, join(root, 'offline'));
  writeFileSync(file, JSON.stringify([grant.entry]));
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import',
    new URL('./fixtures/publication-defaults.ts', import.meta.url).href, fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, DATA_DIR: data, RIFTJACK_WORKSPACE: base, TEST_RECOVER_POLICY: file,
      TEST_RESTORE_STORE: missing ? bot : undefined,
      MATRIX_HOMESERVER: 'https://matrix.example.com', MATRIX_OWNER_ID: '@alice:example.com' }, timeout: 10000, encoding: 'utf8' });
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /online: @builder:example.com/);
  assert.match(readFileSync(join(root, 'builder-reply'), 'utf8'), /standing grant/);
  grant.verify(workspace);
});

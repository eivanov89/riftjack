import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync, symlinkSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { loadConfig } from '../src/config.js';
import { classifyTaskJournal, configForWorkspace, creationWorkspace, resolveWorkspace } from '../src/workspace.js';
import { Accounts, parseManagerRequest } from '../src/accounts.js';

test('shared workspace configuration requires a valid working directory', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'riftjack-config-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'My Project'); mkdirSync(project);
  const alias = join(root, 'alias'); symlinkSync(project, alias);
  const env = { MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test' };
  assert.equal(loadConfig({ ...env, RIFTJACK_WORKSPACE: ` ${alias} ` }).workspace, project);
  assert.throws(() => loadConfig(env), /Set RIFTJACK_WORKSPACE/);
  assert.throws(() => loadConfig({ ...env, RIFTJACK_WORKSPACE: ' ' }), /Set RIFTJACK_WORKSPACE/);
  const file = join(root, 'file'); writeFileSync(file, 'not a directory');
  assert.throws(() => loadConfig({ ...env, RIFTJACK_WORKSPACE: file }), /RIFTJACK_WORKSPACE must be a directory/);
  assert.throws(() => loadConfig({ ...env, RIFTJACK_WORKSPACE: join(root, 'missing') }), { code: 'ENOENT' });
});

test('creation accepts Codex and Claude workspace paths, including spaces and punctuation', () => {
  for (const engine of ['Codex', 'Claude', 'Claude Code']) {
    assert.deepEqual(parseManagerRequest(`create a ${engine} bot called Builder in "/projects/My Project"`),
      { action: 'create', kind: engine === 'Codex' ? 'codex' : 'claude', name: 'Builder', workspace: '/projects/My Project' });
  }
  assert.equal((parseManagerRequest('create a Codex bot in ~/Projects/site') as { workspace: string }).workspace, '~/Projects/site');
  assert.equal((parseManagerRequest("create a Claude bot called Builder in '/projects/name.'") as { workspace: string }).workspace, '/projects/name.');
  assert.equal((parseManagerRequest('create a Codex bot in /projects/name.') as { workspace: string }).workspace, '/projects/name.');
  assert.equal(parseManagerRequest('create a Codex bot in ""'), null);
  assert.equal(parseManagerRequest('create a Codex bot in "/project\\nother"'), null);
  assert.equal(parseManagerRequest('list bots in /projects'), null);
  assert.equal(parseManagerRequest('create a Codex bot in "/projects/unterminated'), null);
  assert.deepEqual(parseManagerRequest('create a Codex bot called Builder in Blue'), { action: 'create', kind: 'codex', name: 'Builder', workspace: 'Blue' });
});

test('last spaced in separates an unquoted workspace, with optional quotes for paths containing in', () => {
  for (const engine of ['Codex', 'Claude', 'Claude Code']) {
    const kind = engine === 'Codex' ? 'codex' : 'claude';
    for (const workspace of ['demo', 'My Project', '/projects/My Project', '~/My Project', '../demo', './demo']) {
      assert.deepEqual(parseManagerRequest(`create a ${engine} bot called Builder in ${workspace}`),
        { action: 'create', kind, name: 'Builder', workspace });
    }
    assert.deepEqual(parseManagerRequest(`create a ${engine} bot called Alice in Wonderland in demo`),
      { action: 'create', kind, name: 'Alice in Wonderland', workspace: 'demo' });
    assert.deepEqual(parseManagerRequest(`create a ${engine} bot IN demo`),
      { action: 'create', kind, name: engine === 'Codex' ? 'Codex' : 'Claude', workspace: 'demo' });
  }
  for (const quote of ['"', "'"]) {
    assert.equal((parseManagerRequest(`create a Codex bot called Builder in ${quote}Projects in progress${quote}`) as { workspace: string }).workspace, 'Projects in progress');
    assert.equal(parseManagerRequest(`create a Codex bot in ${quote}unfinished`), null);
  }
  assert.deepEqual(parseManagerRequest('create a Codex bot called Linkedin'), { action: 'create', kind: 'codex', name: 'Linkedin' });
  assert.equal(parseManagerRequest('list bots in demo'), null);
});

test('workspace paths preserve Unicode scripts, combining marks and emoji', () => {
  for (const workspace of ['Проект Демо', 'デモ 計画', 'مشروع تجريبي', 'Cafe\u0301', 'demo 🚀']) {
    assert.deepEqual(parseManagerRequest(`create a Codex bot called Builder in "${workspace}"`),
      { action: 'create', kind: 'codex', name: 'Builder', workspace });
  }
});

test('custom workspaces are canonical, owner-only and persist without changing default accounts', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'matrix-workspace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'My Project'); mkdirSync(project);
  const alias = join(root, 'alias'); symlinkSync(project, alias);
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: root });
  const approve = async () => ({ approved: true });
  const signal = new AbortController().signal;
  assert.equal(await creationWorkspace(config, alias, '@owner:test', approve, signal), project);
  assert.equal(resolveWorkspace('My Project', root), project);
  assert.equal(resolveWorkspace('~/', root), realpathSync(homedir()));
  await assert.rejects(creationWorkspace(config, project, '@guest:test', approve, signal), /Only the initial owner/);
  assert.equal(await creationWorkspace(config, undefined, '@guest:test', approve, signal), undefined);
  assert.equal(configForWorkspace(config), config);
  const selected = configForWorkspace(config, project);
  assert.equal(selected.workspace, project); assert.equal(config.workspace, root);
  assert.equal(selected.sandbox, config.sandbox);
  const file = join(root, 'accounts.json');
  const accounts = new Accounts(file);
  accounts.add({ userId: '@old:test', accessToken: 'test', name: 'Old', kind: 'codex' });
  accounts.add({ userId: '@new:test', accessToken: 'test', name: 'New', kind: 'claude', workspace: project });
  const restored = new Accounts(file).list();
  assert.equal(restored[0].workspace, undefined); assert.equal(restored[1].workspace, project);
});

test('workspace admission can reject a confirmed path before any directory is created', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-admission-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const config = loadConfig({MATRIX_HOMESERVER:'https://matrix.test', MATRIX_OWNER_ID:'@owner:test', RIFTJACK_WORKSPACE:root});
  const proposed = join(root, 'private', 'project');
  await assert.rejects(creationWorkspace(config, proposed, config.owner, async request => request.approve!,
    new AbortController().signal, path => {
      assert.equal(path, proposed);
      throw new Error('Rejected workspace');
    }), /Rejected workspace/);
  assert.equal(existsSync(join(root, 'private')), false);
});

test('workspace creation waits for consent, supports decline and creates nested relative paths', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'matrix-workspace-confirm-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: root });
  const signal = new AbortController().signal;
  const target = join(root, 'demo', 'project');
  const declined = await creationWorkspace(config, 'demo/project', config.owner, async request => {
    // Consent must distinguish creating a folder from using existing files.
    assert.match(request.text, /does not exist yet/);
    assert.ok(request.text.includes(target));
    assert.equal(existsSync(target), false);
    return request.deny;
  }, signal);
  assert.equal(declined, null);
  assert.equal(existsSync(join(root, 'demo')), false);
  const approved = await creationWorkspace(config, 'demo/project', config.owner, async request => {
    assert.equal(existsSync(target), false);
    return request.approve!;
  }, signal);
  assert.equal(approved, target);
  assert.equal(existsSync(target), true);
  writeFileSync(join(target, 'keep.txt'), 'keep');
  assert.equal(await creationWorkspace(config, target, config.owner, async request => {
    assert.match(request.text, /already exists/);
    assert.ok(request.text.includes(target));
    assert.equal(existsSync(target), true);
    return request.deny;
  }, signal), null);
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');
  await creationWorkspace(config, undefined, '@guest:test', async request => {
    assert.ok(request.text.includes(root));
    assert.equal(existsSync(root), true);
    return request.approve!;
  }, signal);
});

test('workspace confirmation aborts safely and rechecks changed destinations', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'matrix-workspace-recheck-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = loadConfig({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_OWNER_ID: '@owner:test', RIFTJACK_WORKSPACE: root });
  const controller = new AbortController();
  await assert.rejects(creationWorkspace(config, 'cancelled', config.owner, async request => {
    controller.abort();
    return request.approve!;
  }, controller.signal), /abort/i);
  assert.equal(existsSync(join(root, 'cancelled')), false);
  const signal = new AbortController().signal;
  let asked = 0;
  assert.equal(await creationWorkspace(config, 'appeared', config.owner, async request => {
    if (++asked === 1) {
      assert.ok(request.text.includes(join(root, 'appeared')));
      assert.equal(existsSync(join(root, 'appeared')), false);
      mkdirSync(join(root, 'appeared'));
      return request.approve!;
    }
    assert.ok(request.text.includes(join(root, 'appeared')));
    assert.equal(existsSync(join(root, 'appeared')), true);
    return request.deny;
  }, signal), null);
  assert.equal(asked, 2);
  writeFileSync(join(root, 'file'), 'data');
  await assert.rejects(creationWorkspace(config, 'file', config.owner, async () => {
    assert.fail('a file must not be offered as a workspace');
  }, signal), /is a file/);
  await assert.rejects(creationWorkspace(config, 'missing', config.owner, undefined, signal), /confirmation/);
  assert.equal(existsSync(join(root, 'missing')), false);
});

test('missing or invalid workspaces fail instead of silently using the connector directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'matrix-workspace-invalid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'file'), 'content');
  for (const input of ['missing', 'file', '$HOME/nonexistent', '$(touch pwned)']) assert.throws(() => resolveWorkspace(input, root), /does not exist/);
  for (const input of ['', 'bad\0path', 'one\ntwo']) assert.throws(() => resolveWorkspace(input, root), /non-empty local directory/);
  const registry = join(root, 'accounts.json');
  writeFileSync(registry, JSON.stringify([{ userId: '@bot:test', accessToken: 'test', name: 'Bot', kind: 'codex', workspace: 42 }]));
  assert.throws(() => new Accounts(registry), /Invalid accounts/);
});

test('task-enabled workspaces stay disjoint from bot state in both directions', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-workspace-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const state = join(root, 'data'), project = join(root, 'project');
  const bot = join(state, 'bots', 'builder');
  mkdirSync(bot, {recursive:true});
  mkdirSync(project);
  writeFileSync(join(root, 'tasks.json'), '{}');
  const config = loadConfig({MATRIX_HOMESERVER:'https://matrix.test', MATRIX_OWNER_ID:'@owner:test',
    DATA_DIR:state, RIFTJACK_WORKSPACE:project, TASK_CONTINUATION_FILE:join(root, 'tasks.json')});
  assert.equal(configForWorkspace(config).workspace, project);
  assert.throws(() => configForWorkspace(config, bot), /Task journals/);
  assert.throws(() => configForWorkspace(config, state), /Task journals/);
});

test('task workspace checks include the resolved per-bot storage directory and journal paths', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-storage-layout-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const project = join(root, 'project'), storage = join(root, 'external-storage'), state = join(root, 'data');
  for (const dir of [project, storage, join(state, 'bots')]) mkdirSync(dir, {recursive:true});
  symlinkSync(storage, join(state, 'bots', 'a'.repeat(64)));
  writeFileSync(join(root, 'tasks.json'), '{}');
  const config = loadConfig({MATRIX_HOMESERVER:'https://matrix.test', MATRIX_OWNER_ID:'@owner:test',
    DATA_DIR:state, RIFTJACK_WORKSPACE:project, TASK_CONTINUATION_FILE:join(root, 'tasks.json')});
  assert.equal(configForWorkspace(config).workspace, project);
  assert.throws(() => configForWorkspace(config, storage), /Task journals/);
  symlinkSync(join(project, 'placeholder'), join(storage, 'executor-jobs.json'));
  assert.throws(() => configForWorkspace(config), /Task journals/);
});

test('task workspace checks include the session and access records used to authorize dispatch', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-authority-state-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const project = join(root, 'project'), data = join(root, 'data'), policy = join(root, 'tasks.json');
  mkdirSync(project);
  mkdirSync(data);
  writeFileSync(policy, '{}');
  const config = loadConfig({MATRIX_HOMESERVER:'https://matrix.test', MATRIX_OWNER_ID:'@owner:test',
    DATA_DIR:data, RIFTJACK_WORKSPACE:project, TASK_CONTINUATION_FILE:policy});
  for (const name of ['sessions.json', 'allowed-users.json', 'accounts.json', 'conversation-links.json']) {
    const file = join(data, name), alias = file + '.link';
    writeFileSync(file, '{}');
    linkSync(file, alias);
    assert.throws(() => configForWorkspace(config), /single.link/);
    rmSync(alias);
    assert.doesNotThrow(() => configForWorkspace(config));
  }
});

function journalFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-notice-storage-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const project = join(root, 'project'), data = join(root, 'data'), policy = join(root, 'tasks.json');
  const bot = join(data, 'bots', 'a'.repeat(64));
  mkdirSync(project);
  mkdirSync(bot, {recursive:true});
  writeFileSync(policy, '{}');
  const config = loadConfig({MATRIX_HOMESERVER:'https://matrix.test', MATRIX_OWNER_ID:'@owner:test',
    DATA_DIR:data, RIFTJACK_WORKSPACE:project, TASK_CONTINUATION_FILE:policy});
  return {root, bot, config};
}

for (const name of ['background-tasks.json', 'background-tasks.json.tmp', 'matrix.json']) test('task storage checks ' + name, t => {
  const {bot, config} = journalFixture(t);
  const file = join(bot, name);
  writeFileSync(file, '{}');
  linkSync(file, file + '.backup');
  assert.throws(() => configForWorkspace(config), /single.link/);
  rmSync(file + '.backup');
  assert.doesNotThrow(() => configForWorkspace(config));
});

for (const name of ['executor-jobs.json', 'background-tasks.json']) {
  test('a relocated ' + name + ' checks its actual temporary file', t => {
    const {root, bot, config} = journalFixture(t);
    const target = join(root, 'relocated-state.json');
    writeFileSync(target, '{}');
    symlinkSync(target, join(bot, name));
    writeFileSync(target + '.tmp', 'fixture');
    linkSync(target + '.tmp', target + '.backup');
    assert.throws(() => configForWorkspace(config), /single.link/);
    rmSync(target + '.backup');
    assert.doesNotThrow(() => configForWorkspace(config));
  });
}

test('an absent journal can be initialized but a journal with an unavailable target cannot', t => {
  const {root, bot, config} = journalFixture(t);
  assert.doesNotThrow(() => configForWorkspace(config));
  const target = join(root, 'journal-backup');
  symlinkSync(target, join(bot, 'executor-jobs.json'));
  assert.throws(() => configForWorkspace(config), /ENOENT|missing|unavailable/);
  writeFileSync(target, '{}');
  assert.doesNotThrow(() => configForWorkspace(config));
});

test('task config validates relocated Matrix crypto storage and its existing device records', t => {
  const {root, bot, config} = journalFixture(t);
  const external = join(root, 'sdk-storage'), crypto = join(bot, 'crypto');
  const device = join(external, 'a'.repeat(64));
  mkdirSync(device, {recursive:true});
  symlinkSync(external, crypto);
  assert.doesNotThrow(() => configForWorkspace(config));
  assert.throws(() => configForWorkspace(config, external), /workspace/);
  const record = join(device, 'sample.db');
  writeFileSync(record, 'fixture');
  linkSync(record, join(root, 'backup'));
  assert.throws(() => configForWorkspace(config), /single.link/);
  rmSync(join(root, 'backup'));
  assert.doesNotThrow(() => configForWorkspace(config));
});

test('residual journal classification uses only paths needed for revocation', t => {
  const {root, bot, config} = journalFixture(t);
  const workspaces = [config.workspace], file = join(bot, 'continuation-tasks.json');
  assert.equal(classifyTaskJournal(join(root, 'missing', 'bot'), workspaces), 'absent');
  assert.equal(classifyTaskJournal(bot, workspaces), 'absent');
  writeFileSync(file, '{}');
  const unrelated = join(bot, 'matrix.json');
  writeFileSync(unrelated, 'fixture');
  linkSync(unrelated, unrelated + '.backup');
  assert.equal(classifyTaskJournal(bot, workspaces), 'isolated');
  const owned = join(config.workspace, 'bot');
  mkdirSync(owned);
  mkdirSync(join(owned, 'continuation-tasks.json'));
  assert.equal(classifyTaskJournal(owned, workspaces), 'workspace-owned');
});

test('residual journal classification reports indeterminate paths separately from absent or workspace-owned data', t => {
  const {root, bot, config} = journalFixture(t);
  const second = join(root, 'other-project');
  mkdirSync(second);
  const workspaces = [config.workspace, second];
  const journal = join(bot, 'continuation-tasks.json'), temporary = journal + '.tmp';
  symlinkSync(join(root, 'unmounted'), join(root, 'unavailable'));
  assert.throws(() => classifyTaskJournal(join(root, 'unavailable', 'bot'), workspaces), /ENOENT/);
  symlinkSync(join(root, 'missing'), journal);
  assert.throws(() => classifyTaskJournal(bot, workspaces), /ENOENT/);
  rmSync(journal);
  writeFileSync(journal, '{}');
  linkSync(journal, journal + '.backup');
  assert.throws(() => classifyTaskJournal(bot, workspaces), /single.link/);
  rmSync(journal + '.backup');
  const otherFile = join(second, 'placeholder');
  writeFileSync(otherFile, 'fixture');
  symlinkSync(otherFile, temporary);
  assert.throws(() => classifyTaskJournal(bot, workspaces));
  assert.equal(readFileSync(otherFile, 'utf8'), 'fixture');
  rmSync(temporary);
  symlinkSync(bot, join(second, 'relocated'));
  symlinkSync(join(second, 'relocated'), join(root, 'through-project'));
  assert.throws(() => classifyTaskJournal(join(root, 'through-project'), workspaces), /outside every agent workspace/);
});

test('a relocated continuation journal validates the temporary file at its backing destination', t => {
  const {root, bot, config} = journalFixture(t);
  const target = join(root, 'relocated-journal.json');
  writeFileSync(target, '{}');
  symlinkSync(target, join(bot, 'continuation-tasks.json'));
  mkdirSync(target + '.tmp');
  assert.throws(() => classifyTaskJournal(bot, [config.workspace]), /regular file/);
  assert.throws(() => configForWorkspace(config), /regular file/);
});

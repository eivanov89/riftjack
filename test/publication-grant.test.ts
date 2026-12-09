import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPublicationGrants, ownerRoomGrants } from '../src/publication-grant.js';

test('a configured grant applies only to its owner in its home room', t => {
  const dir = mkdtempSync(join(tmpdir(), 'publication-grant-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'grant.json');
  const additional = join(dir, 'grants.json');
  assert.deepEqual(loadPublicationGrants(file, additional), []);
  const config = { workspace: '/srv/demo', remote: 'origin', url: '/srv/git/demo', branchPrefix: 'cases/', auditor: '/srv/audit' };
  const sender = '@alice:example.com', room = '!home:example.com';
  writeFileSync(file, JSON.stringify(config));
  const caseGrant = { ...config, workspace: '/srv/case-source', reviewBaseBranch: 'main' };
  writeFileSync(additional, JSON.stringify([caseGrant]));
  const grants = loadPublicationGrants(file, additional);
  assert.deepEqual(grants, [config, caseGrant]);
  assert.equal(ownerRoomGrants(grants, { sender, room }, sender, room), grants);
  assert.deepEqual(ownerRoomGrants(grants, { sender, room: '!shared:example.com' }, sender, room), []);
  assert.deepEqual(ownerRoomGrants(grants, { sender: '@bob:example.com', room }, sender, room), []);
  for (const invalid of [{ auditor: 'relative/path' }, { workspace: '.' }, { branchPrefix: '/' }, { extra: 'unexpected' }]) {
    writeFileSync(file, JSON.stringify({ ...config, ...invalid }));
    assert.throws(() => loadPublicationGrants(file, additional), /Invalid/);
  }
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(additional, JSON.stringify([{ ...caseGrant, reviewBaseBranch: '' }]));
  assert.throws(() => loadPublicationGrants(file, additional), /Invalid/);
});

test('an exclusive exact branch grant rejects other destinations', async t => {
  const { grantsDestination, publicationPolicy } = await import('../src/publication-grant.js');
  const dir = mkdtempSync(join(tmpdir(), 'exclusive-grant-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'grant.json');
  const repo = { workspace: '/srv/demo', remote: 'origin', url: 'https://example.com/demo.git' };
  writeFileSync(file, JSON.stringify({ ...repo, branch: 'master', exclusive: true, auditor: '/srv/audit' }));
  const grants = loadPublicationGrants(file, join(dir, 'missing'));
  const dest = { repository: repo.workspace, remote: repo.remote, url: repo.url, branch: 'master' };
  assert.equal(grantsDestination(grants[0], dest), true);
  assert.equal(grantsDestination(grants[0], { ...dest, branch: 'master-elsewhere' }), false);
  assert.equal(grantsDestination(grants[0], { ...dest, url: 'https://example.com/other.git' }), false);
  assert.throws(() => publicationPolicy(grants, [], 'owner', 'shared', 'owner', 'home'), /standing grant/);
  assert.deepEqual(publicationPolicy(grants, [], 'owner', 'home', 'owner', 'home'), grants);
});

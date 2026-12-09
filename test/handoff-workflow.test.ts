import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CASE_HANDOFF, CaseHandoffs, linkedCaseNotices } from '../src/case-handoffs.js';

test('a report depends on confirmed handoffs in the configured rooms and dispatch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const author = '@author:example.com', reviewer = '@reviewer:example.com', coordinator = '@editor:example.com';
  const room = '!reports:example.com', reviewRoom = '!review:example.com', state = join(dir, 'active.json');
  const policy = { author, coordinator, room, state, reportRequires: 'assessment', phases: [
    { phase: 'proposal', from: author, to: reviewer, room: reviewRoom, dispatchRevision: 'master' },
    { phase: 'assessment', from: reviewer, to: author, room: reviewRoom, sameRevisionAs: 'proposal' },
  ] };
  const id = 'demo/0001_work', revision = 'a'.repeat(40);
  const input = (phase: string, rev = revision) => ({ case: id, phase, revision: rev });
  const activate = (dispatch: string) => writeFileSync(state, JSON.stringify({ active: { case: id, dispatch, master: revision } }));
  writeFileSync(join(dir, 'case-handoff-ledger.json'), '{}');
  writeFileSync(join(dir, 'case-handoffs.json'), JSON.stringify(policy));
  activate('one');
  let registry = CaseHandoffs.load(dir)!;
  const report = () => registry.reserve(author, room, coordinator, input('report'), 'Report');
  assert.throws(report);
  assert.throws(() => registry.reserve(author, reviewRoom, reviewer, input('proposal', 'b'.repeat(40)), 'Proposal'));
  const proposal = registry.reserve(author, reviewRoom, reviewer, input('proposal'), 'Proposal');
  const assess = () => registry.reserve(reviewer, reviewRoom, author, input('assessment'), 'Assessment');
  assert.throws(assess);
  registry.confirm(proposal.grant.id, '$proposal');
  assert.throws(() => registry.reserve(reviewer, room, author, input('assessment'), 'Assessment'));
  assert.throws(() => registry.reserve(reviewer, reviewRoom, author, input('assessment', 'b'.repeat(40)), 'Assessment'));
  const assessment = assess();
  assert.throws(report);
  registry.confirm(assessment.grant.id, '$assessment');
  registry = CaseHandoffs.load(dir)!;
  assert.equal(report().grant.phase, 'report');
  const target = { room: '!home:example.com', sender: '@alice:example.com', session: 'native', key: 'key' };
  let readable = room;
  const notified: string[] = [];
  const notices = linkedCaseNotices(registry, author, target, async candidate => candidate === readable || candidate === target.room,
    receipt => notified.push(receipt));
  notices.receive(reviewRoom, { type: 'm.room.message', room_id: reviewRoom, sender: reviewer, event_id: '$assessment',
    content: { msgtype: 'm.text', body: 'Assessment', 'm.mentions': { user_ids: [author] }, [CASE_HANDOFF]: assessment.grant } });
  await notices.flush();
  assert.deepEqual(notified, []);
  assert.equal(await notices.sharedRoomAllowed(assessment.grant.id), false);
  readable = reviewRoom;
  await notices.flush();
  assert.equal(await notices.sharedRoomAllowed(assessment.grant.id), true);
  assert.deepEqual(notified, [assessment.grant.id]);
  activate('two');
  assert.throws(report);
});

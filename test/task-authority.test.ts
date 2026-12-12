import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ExecutorOperation } from '../src/executor-protocol.js';
import { ExecutorJobs } from '../src/executor-jobs.js';
import { resolveTaskProfiles } from '../src/task-policy.js';
import { TaskWorkflows } from '../src/task-workflows.js';

const bot = '@builder:example.com', owner = '@alice:example.com';
const route = {alias:'build', room:'!build:example.com', recipient:'@executor:example.com'};
const policy = {routes:new Map([[route.alias, route]]), users:[]};
const target = {membership:'$join', room:'!dm:example.com', thread:'$thread', key:'conversation', sender:owner, session:'native'};
const build = '/opt/demo/build', review = '/opt/demo/review';
const profiles = resolveTaskProfiles(new Map([['ci', {stages:[
  {after:'owner', action:'supervised_run', executor:'build', argv:[build, '{revision}'], timeoutSeconds:900},
  {after:'succeeded', action:'supervised_run', executor:'build', argv:[review, '{revision}'], timeoutSeconds:300},
]}]]), policy);

function workflowFixture(t: TestContext, synced = () => true) {
  const dir = mkdtempSync(join(tmpdir(), 'task-authority-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const sent: {argv:string[]; request:string; operation:ExecutorOperation}[] = [];
  function open(enabled = true) {
    const flow = new TaskWorkflows(join(dir, 'tasks.json'), bot, owner, enabled ? profiles : new Map(),
      origin => origin.session === target.session);
    const jobs = new ExecutorJobs(join(dir, 'jobs.json'), bot, 'codex', policy, owner, {
      authorized:sender => sender === owner, stopping:() => false, taskAllowed:(...args) => synced() && flow.permitsJob(...args),
      dmAllowed:async () => true, roomAllowed:async () => true, notify:() => {},
      encrypt:async (_room, message) => message,
      send:async (room, txn, content, guard) => {
        if (await guard.authorize() === false || !guard.stillPending()) return false;
        assert.equal(room, route.room);
        const message = content as {body:string; 'riftjack.executor_request':ExecutorOperation};
        const prefix = '!exec ' + route.recipient + ' ';
        assert.ok(message.body.startsWith(prefix));
        const {argv} = JSON.parse(message.body.slice(prefix.length));
        const request = '$' + txn;
        sent.push({argv, request, operation:message['riftjack.executor_request']});
        return request;
      },
    });
    return {flow, jobs};
  }
  let {flow, jobs} = open();
  const start = (revision: string) => flow.command('!task start ci feature/demo ' + revision, target, '$owner-' + revision);
  const succeed = async (revision: string) => {
    const submission = sent.find(({argv}) => argv[0] === build && argv[1] === revision);
    if (!submission) return;
    const {request, operation} = submission;
    await jobs.receive(route.room, {type:'m.room.message', sender:route.recipient, event_id:'$result-' + request,
      content:{msgtype:'m.text', 'm.relates_to':{rel_type:'m.thread', event_id:request},
        'riftjack.executor_observation':{...operation, request, sequence:1, state:'succeeded'}}});
  };
  const admit = () => flow.pump(jobs, synced), dispatch = () => jobs.pump();
  const restart = (enabled = true) => { ({flow, jobs} = open(enabled)); };
  const close = () => flow.command('!task close', target, '$close');
  return {start, succeed, admit, dispatch, restart, close, sent};
}

test('only CI stages dispatched under an open owner grant survive in the send history', async t => {
  // Each durable boundary has a fixed permitted prefix. Closing authority freezes that
  // prefix even when old commands and receipts are replayed after the policy returns.
  const boundaries = [
    ['build queued', 1, []],
    ['build sent', 2, [build]],
    ['build succeeded', 3, [build]],
    ['review queued', 4, [build]],
    ['review sent', 5, [build, review]],
  ] as const;
  for (const [boundary, count, permitted] of boundaries) {
    for (const withdrawal of ['close', 'remove profile']) await t.test(boundary + ' / ' + withdrawal, async t => {
      const {start, succeed, admit, dispatch, restart, close, sent} = workflowFixture(t);
      const old = 'a'.repeat(40), fresh = 'b'.repeat(40);
      const oldSteps = [admit, dispatch, () => succeed(old), admit, dispatch];
      const expected = permitted.map(program => [program, old]);
      const check = () => assert.deepEqual(sent.map(message => message.argv), expected);

      start(old);
      for (const step of oldSteps.slice(0, count)) await step();
      check();
      if (withdrawal === 'close') close();
      else restart(false);
      restart();
      start(old);
      for (const step of oldSteps.slice(count)) await step();
      await succeed(old);
      await admit();
      await dispatch();
      check();

      start(fresh);
      await admit();
      await dispatch();
      expected.push([build, fresh]);
      check();
      await succeed(old);
      await admit();
      await dispatch();
      check();
      await succeed(fresh);
      restart();
      await succeed(fresh);
      await admit();
      await dispatch();
      expected.push([review, fresh]);
      check();
      await admit();
      await dispatch();
      check();
    });
  }
});

test('mixed workflow and dispatch ticks follow the owner grant across sync pauses and restarts', async t => {
  const revision = 'a'.repeat(40);
  const choices = ['admit','dispatch','restart','resume','success','start','pause','dispatch','resume','admit','success'];
  for (let seed = 1; seed <= 36; seed++) {
    // Generate repeatable schedules independently of the executor's random job IDs.
    let state = seed;
    const steps = Array.from({length:36}, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return choices[state % choices.length];
    });
    if (seed % 3) steps.splice(7 + seed % 29, 0, seed % 3 === 1 ? 'close' : 'withdraw');
    // Give every live task time to finish, replaying even a retired task's owner event.
    steps.push('resume','start','dispatch','admit','dispatch','success','success','admit','restart','resume','dispatch','dispatch');

    let synced = true, phase = 'started';
    const {start, succeed, admit, dispatch, restart, close, sent} = workflowFixture(t, () => synced);
    const expected: string[][] = [];
    start(revision);
    for (const [index, step] of steps.entries()) {
      if (step === 'pause' || step === 'resume') synced = step === 'resume';
      if (step === 'start') start(revision);
      if (step === 'close' || step === 'withdraw') {
        phase = 'retired';
        if (step === 'close') close();
        else restart(false);
      }
      if (step === 'restart' || step === 'withdraw') {
        synced = false;
        restart();
      }
      if (step === 'success') {
        if (phase === 'building') phase = 'passed';
        await succeed(revision);
      }
      if (step === 'admit') {
        if (synced && phase === 'started') phase = 'build queued';
        if (synced && phase === 'passed') phase = 'review queued';
        await admit();
      }
      if (step === 'dispatch') {
        if (synced && phase === 'build queued') { expected.push([build, revision]); phase = 'building'; }
        if (synced && phase === 'review queued') { expected.push([review, revision]); phase = 'done'; }
        await dispatch();
      }
      assert.deepEqual(sent.map(message => message.argv), expected, 'seed ' + seed + ': ' + steps.slice(0, index + 1).join(' '));
    }
    if (phase !== 'retired') assert.equal(phase, 'done');
  }
});

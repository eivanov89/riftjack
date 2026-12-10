import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { saveJson } from '../scripts/executor-storage.mjs';
import type { CaseHandoffs } from './case-handoffs.js';
import type { BackgroundTarget } from './background-tasks.js';
import { sameTaskScope, exactRevision, type TaskScope } from './task-continuation.js';
import { validId } from './executor-protocol.js';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { publicationUrlError, validPublicationBranch, validPublicationRemote } from './publication-grant.js';
import { publishInput, type TaskPublication } from './publish.js';
import { PublicError } from './errors.js';

type Destination = { bot:string; repository:string; remote:string; url:string; branch:string;
  transitions:{phase:string; name:string; closes?:boolean}[] };
type Binding = { rule:Destination; scope:TaskScope; branch:string; tip:string | null };
type Attempt = { receipt:string; transition:string; destination:string; head:string; base:string | null; prepared:boolean; done:boolean };
type CaseTask = { event:string; coordinator:TaskScope; case:string; dispatch:string; source:string; ignored:string[];
  closed:boolean; bindings:Record<string,Binding>; attempts:Attempt[] };
type Evidence = NonNullable<ReturnType<CaseHandoffs['publicationEvidence']>>;
type Publish = (request:TaskPublication, signal:AbortSignal, context:string,
  recovery:{prepared():boolean; record():void}, authorize:() => Promise<void>, sourceRoom:string | undefined) => Promise<void>;
const object = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const caseName = /^[a-z][a-z0-9_]{0,47}\/[0-9]{4}_[a-z][a-z0-9_]{0,63}$/;
const fail = (message:string):never => { throw new PublicError(message); };

export class CasePublications {
  private file: string;
  private task?: CaseTask;
  private unhealthy = false;
  private running?: AbortController;
  constructor(dir:string, private policy:Record<string,Destination>, private handoffs:CaseHandoffs,
    private scope:(bot:string) => TaskScope | undefined) {
    this.file = join(dir,'case-publication-task.json');
    if (!object(policy) || !Object.keys(policy).length || Object.keys(policy).length > 32) throw Error('Invalid case publication policy.');
    for (const [name,r] of Object.entries(policy)) {
      if (!validId(name) || !object(r) || Object.keys(r).some(k => !['bot','repository','remote','url','branch','transitions'].includes(k)) ||
        typeof r.bot !== 'string' || typeof r.repository !== 'string' || !r.repository || !validPublicationRemote(r.remote) ||
        typeof r.url !== 'string' || publicationUrlError(r.url) || typeof r.branch !== 'string' ||
        !validPublicationBranch(r.branch.replace('{case}','demo/0001_case')) || !Array.isArray(r.transitions) ||
        !r.transitions.length || r.transitions.length > 32 || r.transitions.some(t => !object(t) ||
          Object.keys(t).some(k => !['phase','name','closes'].includes(k)) || !validId(t.phase) || !validId(t.name) ||
          (t.closes !== undefined && typeof t.closes !== 'boolean'))) throw Error('Invalid case publication destination or transition.');
    }
    if (existsSync(this.file)) {
      const data = JSON.parse(readFileSync(this.file,'utf8'));
      if (data.version !== 1 || !data.task || !Array.isArray(data.task.attempts) || !object(data.task.bindings)) throw Error('Invalid case task journal.');
      this.task = data.task;
      if (!this.task!.closed && !this.current(this.task!)) this.close();
    }
  }
  static load(dir:string, roots:readonly string[], handoffs:CaseHandoffs | undefined, scope:(bot:string) => TaskScope | undefined) {
    const file = join(dir,'case-publication-policy.json');
    if (!existsSync(file) && !existsSync(join(dir,'case-publication-task.json'))) return;
    for (const root of roots) CasePublications.protect(dir,root);
    if (!handoffs || !existsSync(file)) {
      const state = join(dir,'case-publication-task.json');
      if (existsSync(state)) {
        const data = JSON.parse(readFileSync(state,'utf8'));
        data.task.closed = true; saveJson(state,data);
      }
      return;
    }
    const st = statSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > 256 * 1024) throw Error('Expected a bounded single-link case publication policy.');
    return new CasePublications(dir,JSON.parse(readFileSync(file,'utf8')),handoffs,scope);
  }
  static protect(dir:string, root:string) {
    for (const name of ['case-publication-policy.json','case-publication-task.json','case-publication-task.json.tmp'])
      operatorFileOutsideWorkspace(join(dir,name),root,'Case publication files');
  }
  private save(task:CaseTask) {
    if (this.unhealthy) throw Error('Case task journal requires repair and restart.');
    try { saveJson(this.file,{version:1,task}); this.task = task; }
    catch (error) { this.unhealthy = true; this.running?.abort(); throw error; }
  }
  private close() {
    this.running?.abort();
    if (this.task && !this.task.closed) this.save({...this.task,closed:true});
  }
  private current(t:CaseTask) {
    const coordinator = this.scope(t.coordinator.bot);
    return !this.unhealthy && !t.closed && coordinator && sameTaskScope(t.coordinator,coordinator) && Object.entries(t.bindings).every(([name,b]) => {
      const s = this.scope(b.rule.bot);
      return s && sameTaskScope(b.scope,s) && Object.hasOwn(this.policy,name) && isDeepStrictEqual(this.policy[name],b.rule);
    });
  }
  revoke(s:TaskScope) {
    const task = this.task;
    if (!task || task.closed || !(sameTaskScope(s,task.coordinator) || Object.values(task.bindings).some(b => sameTaskScope(s,b.scope)))) return false;
    this.close(); return true;
  }
  start(s:TaskScope, event:string, input:unknown) {
    const coordinator = this.scope(this.handoffs.publicationCoordinator());
    if (!coordinator || !sameTaskScope(s,coordinator) || !object(input) ||
      Object.keys(input).some(k => !['case','dispatch','source','tips'].includes(k)) ||
      typeof input.case !== 'string' || !caseName.test(input.case) || !validId(input.dispatch) ||
      typeof input.source !== 'string' || !exactRevision(input.source) || !object(input.tips) || !Object.keys(input.tips).length)
      return fail('Specify the case, dispatch, full source revision and each authorized destination tip in the coordinator home session.');
    if (this.task?.event === event || (this.task && !this.task.closed)) return fail('Close the existing case task before starting another.');
    const bindings:Record<string,Binding> = Object.create(null);
    const destinations = new Set<string>();
    for (const [name,tip] of Object.entries(input.tips)) {
      const rule = Object.hasOwn(this.policy,name) && this.policy[name];
      const scope = rule && this.scope(rule.bot);
      if (!rule || !scope || scope.sender !== s.sender || typeof tip !== 'string' || !(tip === 'new' || exactRevision(tip)))
        return fail('Invalid destination, remote tip or participant.');
      const branch = rule.branch.replace('{case}',input.case);
      const ref = JSON.stringify([rule.url,branch]);
      if (destinations.has(ref)) return fail('Duplicate case destination.');
      destinations.add(ref);
      bindings[name] = {rule, scope, branch, tip:tip === 'new' ? null : tip};
    }
    this.save({event, coordinator:s, case:input.case, dispatch:input.dispatch, source:input.source,
      ignored:this.handoffs.publicationBaseline(), closed:false, bindings, attempts:[]});
    return 'Authorized case task: ' + JSON.stringify({case:input.case, dispatch:input.dispatch, source:input.source, tips:input.tips}) + '.';
  }
  async publish(s:TaskScope, delivery:string, input:unknown, signal:AbortSignal, execute:Publish) {
    const t = this.task;
    if (!t || !this.current(t) || this.running) return fail('No active case publication for this result.');
    const ownerStart = delivery === t.event && sameTaskScope(s,t.coordinator);
    if (!ownerStart && !delivery.startsWith('$timer-case-')) return fail('Unrecognized case event.');
    const id = ownerStart ? delivery : delivery.slice('$timer-'.length);
    let requestedTransition: string | undefined;
    if (ownerStart) {
      if (!object(input) || !validId(input.case_transition)) return fail('Specify an authorized owner-start case_transition.');
      const {case_transition, ...request} = input;
      requestedTransition = case_transition;
      input = request;
    }
    const evidence = () => ownerStart
      ? {case:t.case, dispatch:t.dispatch, source:t.source, revision:t.source, phase:'owner-start', room:undefined}
      : this.handoffs.publicationEvidence(s.bot,id,s);
    const matches = (e?:Pick<Evidence,'case'|'dispatch'|'source'>) => e && e.case === t.case && e.dispatch === t.dispatch && e.source === t.source;
    const receipt = evidence();
    if (!receipt || !matches(receipt) || t.ignored.includes(id)) return fail('Handoff does not match the authorized case.');
    const parsed = publishInput(input);
    if (!('branches' in parsed) || parsed.branches.length !== 1 || parsed.review_base) return fail('Use a single explicit branch and exact head for case publication.');
    const [{branch,head}] = parsed.branches;
    const pair = Object.entries(t.bindings).find(([,b]) => sameTaskScope(b.scope,s) && b.branch === branch &&
      b.rule.remote === parsed.remote && b.rule.repository === parsed.repository);
    if (!pair) return fail('Destination is outside the owner-started case.');
    const [destination,b] = pair;
    const prior = t.attempts.find(a => a.destination === destination && a.receipt === id && a.head === head);
    const transition = b.rule.transitions.find(step => step.phase === receipt.phase && (!requestedTransition || step.name === requestedTransition) && (prior ? prior.transition === step.name :
      !t.attempts.some(a => a.destination === destination && a.receipt === id && a.transition === step.name)));
    if (!transition || (prior?.done && head !== b.tip)) return fail('No remaining authorized transition for this handoff.');
    if (!prior && t.attempts.some(a => !a.done)) return fail('Inspect the pending case publication before continuing.');
    const attempt = prior ?? {receipt:id, transition:transition.name, destination, head, base:b.tip, prepared:false, done:false};
    if (!prior) { t.attempts.push(attempt); this.save(t); }
    const controller = new AbortController();
    this.running = controller;
    const lifetime = AbortSignal.any([signal,controller.signal]);
    const authorize = async () => {
      lifetime.throwIfAborted();
      if (!this.current(t) || this.task !== t || !matches(evidence())) return fail('Case task or handoff was revoked.');
    };
    try {
      await execute({repository:parsed.repository,remote:parsed.remote,url:b.rule.url,branch,head,base:attempt.base},lifetime,
        JSON.stringify({case:t.case,dispatch:t.dispatch,source:t.source,phase:receipt.phase,revision:receipt.revision,
          transition:transition.name}), {prepared:() => attempt.prepared, record:() => { attempt.prepared = true; this.save(t); }}, authorize, receipt.room);
      lifetime.throwIfAborted();
      attempt.done = true; b.tip = head;
      if (transition.closes) t.closed = true;
      this.save(t);
      return 'Published ' + head + ' to ' + parsed.remote + '/' + branch + '.';
    } finally { this.running = undefined; }
  }
}

import { spawn } from 'node:child_process';
import { PublicError } from './errors.js';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveJson, syncDirectory } from '../scripts/executor-storage.mjs';
import { executorDetailLimit, executorOperation, type ExecutorObservation, type ExecutorOperation, parseExecutorRequest, type ExecutorPolicy, type RunRequest } from './executor-protocol.js';

export type ExecutorEvent = { type?: string; sender?: string; event_id?: string; origin_server_ts?: number;
  content?: { msgtype?: string; body?: string; 'riftjack.executor_request'?: unknown; 'm.relates_to'?: { rel_type?: string } } };
type Result = { status: string; pid?: number; started?: number; updated?: number; finished?: number; code?: number | null; signal?: string | null; bytes?: number };
type Job = { operation?: ExecutorOperation; bodyHash?: string; request: RunRequest; policy: string; room: string; sender: string; event: string; dir: string; state: string;
  offset: number; progressAt: number; wakeAt?: number; wakeOffset?: number; reported?: boolean; uncertaintyReported?: boolean; result?: Result };
// Completions already in the persisted outbox may lack state.
type ExecutorWake = { jobId: string; reason: 'completed'; state?: string }
  | { jobId: string; reason: 'uncertain' | 'response' | 'progress' };
export type ExecutorPost = { observation?: ExecutorObservation; id: string; room: string; sender: string; event: string; body: string; file?: string; wake?: ExecutorWake; encrypted?: unknown };
type Saved = { version: 1; since: number; heads: Record<string, string>; events: string[]; jobs: Job[]; outbox: ExecutorPost[]; sequence: number };
export type ExecutorTransport = {
  allowed(room: string, sender: string, dedicated?: boolean): Promise<boolean>;
  prepare(post: ExecutorPost): Promise<unknown>;
  send(post: ExecutorPost): Promise<void>;
};
const jobLimit = 1000, eventLimit = 10000, replyLimit = 1000;
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'output_limit']);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function saveExecutorJson(path: string, value: unknown) {
  saveJson(path, value);
}
export class ExecutorQueue {
  private data: Saved;
  private pumping = false;
  private savedJson?: string;
  private persistenceError?: PublicError;
  constructor(private dir: string, readonly bot: string, readonly policy: ExecutorPolicy,
    private launch = (directory: string) => {
      const runner = fileURLToPath(new URL('../scripts/executor-runner.mjs', import.meta.url));
      const child = spawn(process.execPath, [runner, directory], { detached: true, stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: policy.workspace } });
      child.on('error', () => {}); // Unknown launch results remain uncertain, never rerun automatically.
      child.unref();
    }) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'queue.json');
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) :
      { version: 1, since: Date.now(), heads: {}, events: [], jobs: [], outbox: [], sequence: 0 };
    if (this.data.version !== 1 || !Array.isArray(this.data.jobs) || !Array.isArray(this.data.events) || !Array.isArray(this.data.outbox)) throw new Error('Invalid executor queue; restore its state instead of resetting it.');
    this.save();
  }
  get since() { return this.data.since; }
  // Old journal entries only carry a room and event ID. Missing metadata
  // must keep a possible command pending until its envelope is available.
  mayNeedDecryption(room: string, event: ExecutorEvent) {
    return this.policy.rooms.includes(room) &&
      (event.sender === undefined || (event.sender !== this.bot && this.policy.senders.includes(event.sender))) &&
      (event.origin_server_ts === undefined || event.origin_server_ts >= this.since) &&
      (!event.event_id || !this.data.events.includes(event.event_id));
  }
  get heads() { return { ...this.data.heads }; }
  saveHeads(heads: Record<string, string>) { this.healthy(); this.data.heads = heads; this.save(); }
  private healthy() { if (this.persistenceError) throw this.persistenceError; }
  private save() {
    this.healthy();
    const next = JSON.stringify(this.data);
    if (next === this.savedJson) return;
    try { saveExecutorJson(join(this.dir, 'queue.json'), this.data); this.savedJson = next; }
    catch (cause) {
      // A failed directory fsync may follow a successful rename. Do not guess
      // which state is durable, or let another in-flight callback save/launch it.
      this.persistenceError = new PublicError('Executor journal persistence failed. Repair storage and restart the executor to recover saved work; no automatic retry is safe.', { cause });
      throw this.persistenceError;
    }
  }
  private post(room: string, sender: string, event: string, body: string, file?: string, wake?: ExecutorPost['wake'],
    correlation?: { operation: ExecutorOperation; job?: Job; incoming?: true }) {
    const sequence = ++this.data.sequence;
    const observation = correlation && this.observation(correlation.operation, correlation.job, event, sequence, body, this.data.events.length + (correlation.incoming ? 1 : 0));
    this.data.outbox.push({ id: hash(this.bot + ':' + this.data.since + ':' + sequence), room, sender, event, body,
      ...(observation ? { observation } : { ...(file && { file }), ...(wake && { wake }) }) });
  }
  private postJob(job: Job, body: string, file?: string, wake?: ExecutorPost['wake']) {
    this.post(job.room, job.sender, job.event, body, file, wake, job.operation && { operation: job.operation, job });
  }
  private observation(operation: ExecutorOperation, job: Job | undefined, request: string, sequence: number, body: string, events: number): ExecutorObservation {
    const { action, jobId, token } = operation;
    const meta = { action, jobId, token, sequence, request };
    const replies = this.data.outbox.length + 1;
    const warning = this.data.jobs.length >= jobLimit * 0.8 || events >= eventLimit * 0.8 || replies >= replyLimit * 0.8
      ? `Executor journal: ${this.data.jobs.length}/${jobLimit} jobs, ${events}/${eventLimit} control messages, ${replies}/${replyLimit} pending replies.` : '';
    if (!job) {
      const suffix = warning ? ' ' + warning : '';
      // A split surrogate pair would make the encrypted observation unreadable.
      const reason = body.slice(0, executorDetailLimit - suffix.length).replace(/[\uD800-\uDBFF]$/, '');
      return { ...meta, state: 'rejected', detail: reason + suffix };
    }
    const result: ExecutorObservation = { ...meta, state: job.state, code: job.result?.code, signal: job.result?.signal };
    if (warning) result.detail = warning;
    // A retry can acquire a new Matrix event ID after transaction deduplication expires.
    if (action === 'run' && job.operation?.token === token && job.event !== request) result.originalRequest = job.event;
    const path = join(job.dir, 'output.log');
    if (existsSync(path)) {
      const size = statSync(path).size, buffer = Buffer.alloc(Math.min(size, 2000));
      const fd = openSync(path, 'r');
      try {
        const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
        result.tail = buffer.toString('utf8', 0, bytes);
      } finally { closeSync(fd); }
    }
    return result;
  }
  private describe(job: Job) {
    const r = job.result;
    const elapsed = r?.started ? Math.floor(((r.finished ?? Date.now()) - r.started) / 1000) : 0;
    return `${job.request.id}: ${job.state}; elapsed ${elapsed}s; exit ${r?.code ?? 'unknown'}; signal ${r?.signal ?? 'none'}; mode ${this.policy.mode}.`;
  }
  async receive(room: string, event: ExecutorEvent, allowed: ExecutorTransport['allowed']) {
    this.healthy();
    if (!this.policy.rooms.includes(room) || !event.sender || !this.policy.senders.includes(event.sender) || event.sender === this.bot ||
      event.type !== 'm.room.message' || !event.event_id || event.content?.msgtype !== 'm.text' ||
      event.content['m.relates_to']?.rel_type === 'm.replace' || !event.content.body?.startsWith(`!exec ${this.bot} `) ||
      !Number.isFinite(event.origin_server_ts) || event.origin_server_ts! < this.data.since) return;
    if (this.data.events.includes(event.event_id)) return;
    const operation = event.content['riftjack.executor_request'];
    if (operation !== undefined && !executorOperation(operation)) return;
    if (!await allowed(room, event.sender, !!operation)) return;
    this.healthy();
    // Recheck after the asynchronous room check; sync and delivery can overlap.
    if (this.data.events.includes(event.event_id)) return;
    if (this.data.events.length >= eventLimit || this.data.outbox.length >= replyLimit) throw new Error('Executor journal is full; archive it locally before accepting more work.');
    let response: ExecutorPost['wake'];
    let observed: Job | undefined;
    const reply = (text: string, file?: string) => this.post(room, event.sender!, event.event_id!, text, file, response,
      operation && { operation, job: observed, incoming: true });
    try {
      const accepted = operation?.action === 'run' ? this.data.jobs.find(j => j.request.id === operation.jobId) : undefined;
      // A transport retry carries the original body. Recover its receipt even if the
      // command removed its cwd or the operator has since changed the launch policy.
      if (accepted && (accepted.room !== room || accepted.sender !== event.sender || accepted.operation?.token !== operation?.token ||
        (accepted.bodyHash && accepted.bodyHash !== hash(event.content.body)))) {
        throw new Error('Job ID already exists with a different request or owner. Use a new ID for new work.');
      }
      const request = accepted?.bodyHash ? accepted.request : parseExecutorRequest(event.content.body, this.bot, this.policy, accepted?.request)!;
      if (operation && (request.id !== operation.jobId || request.action !== operation.action)) return;
      if (request.action !== 'run') response = { jobId: request.id, reason: 'response' };
      const job = accepted ?? this.data.jobs.find(j => j.request.id === request.id);
      if (request.action === 'run') {
        if (job) {
          if (job.room !== room || job.sender !== event.sender || JSON.stringify(job.request) !== JSON.stringify(request)) reply('Job ID already exists with a different request or owner. Use a new ID for new work.');
          else {
            observed = job;
            if (operation) job.bodyHash ??= hash(event.content.body);
            reply(this.describe(job) + ' Existing job retained; nothing was restarted.');
          }
        } else if (this.data.jobs.length >= jobLimit) reply('Executor job journal is full; ask the owner to archive it.');
        else {
          const directory = join(this.dir, 'jobs', hash(request.id)); mkdirSync(directory, { recursive: true, mode: 0o700 }); syncDirectory(join(this.dir, 'jobs')); syncDirectory(this.dir);
          observed = { operation, ...(operation && { bodyHash: hash(event.content.body) }), request, policy: hash(JSON.stringify(this.policy)), room, sender: event.sender!, event: event.event_id!, dir: directory, state: 'queued', offset: 0, progressAt: 0 };
          this.data.jobs.push(observed);
          reply(`${request.id}: queued; mode ${this.policy.mode}; timeout ${request.timeoutSeconds}s.`);
        }
      } else if (!job || job.room !== room) reply('No such job in this room.');
      else {
        observed = job;
        if (request.action === 'cancel') {
          if (job.state === 'queued') job.state = 'cancelled';
          else if (!terminal.has(job.state)) writeFileSync(join(job.dir, 'cancel'), 'cancel', { mode: 0o600 });
          reply(this.describe(job) + ' Cancellation requested; completed effects are not undone.');
        } else if (request.action === 'log' && !operation) {
          const file = join(job.dir, 'output.log');
          if (!existsSync(file)) reply(this.describe(job) + ' No output yet.');
          else {
            // A stable snapshot can be encrypted and retried while the live log grows.
            const snapshot = join(job.dir, `snapshot-${hash(event.event_id!)}.log`);
            writeFileSync(snapshot, readFileSync(file), { mode: 0o600 });
            reply(this.describe(job), snapshot);
          }
        } else reply(this.describe(job));
      }
    } catch (error) {
      // Storage failures after locating a job can have side effects. Leave the sync
      // checkpoint for replay instead of reporting a definitive control outcome.
      if (operation && observed) throw error;
      reply(error instanceof Error ? error.message : 'Invalid executor request.');
    }
    this.data.events.push(event.event_id); this.save();
  }
  private refresh(job: Job) {
    const file = join(job.dir, 'result.json');
    if (existsSync(file)) {
      const result: Result = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof result.status !== 'string' || !Number.isFinite(result.updated)) throw new Error('Invalid runner result.');
      job.result = result;
      job.state = terminal.has(result.status) ? result.status : Date.now() - result.updated! > 30000 ? 'uncertain' : 'running';
    } else if (job.state === 'starting') job.state = 'uncertain';
  }
  async tick(transport: ExecutorTransport) {
    this.healthy();
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const job of this.data.jobs) {
        const previous = job.state;
        if (['starting', 'running', 'uncertain'].includes(job.state)) this.refresh(job);
        if (job.operation && job.state === 'running' && previous !== 'running') this.postJob(job, this.describe(job));
        if (this.data.outbox.length >= 50) continue;
        if (job.state === 'uncertain' && !job.uncertaintyReported) {
          this.postJob(job, this.describe(job) + ' Queue paused. Inspect the supervisor and existing effects; the command will not be restarted automatically.', undefined, { jobId: job.request.id, reason: 'uncertain' });
          job.uncertaintyReported = true;
        }
        const log = join(job.dir, 'output.log');
        const size = existsSync(log) ? statSync(log).size : 0;
        if (job.state === 'running' && size > job.offset && Date.now() - job.progressAt >= 10000) {
          if (job.operation) {
            this.postJob(job, this.describe(job));
            job.offset = size; // The structured observation carries the current tail.
          } else {
            const fd = openSync(log, 'r'), buffer = Buffer.alloc(Math.min(4000, size - job.offset));
            try { readSync(fd, buffer, 0, buffer.length, job.offset); } finally { closeSync(fd); }
            this.postJob(job, `${this.describe(job)}\nOutput bytes ${job.offset}–${job.offset + buffer.length}:\n${buffer.toString('utf8')}`);
            job.offset += buffer.length;
          }
          job.progressAt = Date.now();
        }
        const interval = job.request.wakeIntervalSeconds;
        if (job.state === 'running' && interval && size > (job.wakeOffset ?? 0) && Date.now() - (job.wakeAt ?? 0) >= interval * 1000) {
          // Wake with the newest output, independently of the room log cursor.
          // Coalesce only unsent, unencrypted notices; encrypted retries keep their transaction.
          this.data.outbox = this.data.outbox.filter(p => !(p.event === job.event && p.wake?.reason === 'progress' && !p.encrypted));
          const start = Math.max(job.wakeOffset ?? 0, size - 2000);
          const fd = openSync(log, 'r'), buffer = Buffer.alloc(size - start);
          try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
          this.postJob(job, `${this.describe(job)}\nLatest output bytes ${start}–${size}:\n${buffer.toString('utf8')}`,
            undefined, { jobId: job.request.id, reason: 'progress' });
          job.wakeAt = Date.now(); job.wakeOffset = size;
        }
        if (terminal.has(job.state) && !job.reported) {
          this.data.outbox = this.data.outbox.filter(p => !(p.event === job.event && p.wake?.reason === 'progress' && !p.encrypted));
          this.postJob(job, this.describe(job) + (size && !job.operation ? '\nComplete captured stdout/stderr log attached.' : ''),
            size ? log : undefined, { jobId: job.request.id, reason: 'completed', state: job.state });
          job.reported = true;
        }
      }
      this.save();
      if (!this.data.jobs.some(j => ['starting', 'running', 'uncertain'].includes(j.state))) {
        const job = this.data.jobs.find(j => j.state === 'queued');
        if (job) {
          const permitted = job.policy === hash(JSON.stringify(this.policy)) && await transport.allowed(job.room, job.sender, !!job.operation);
          this.healthy();
          if (job.state === 'queued') {
            if (!permitted) job.state = 'cancelled';
            else {
              saveExecutorJson(join(job.dir, 'spec.json'), { ...job.request, maxLogBytes: 8 * 1024 * 1024,
                env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: this.policy.workspace, LANG: 'C.UTF-8' } });
              // Persist BEFORE spawn. An uncertain spawn can block the queue, never execute twice.
              job.state = 'starting'; job.wakeAt = Date.now(); this.save(); this.launch(job.dir);
              this.postJob(job, `${job.request.id}: starting; mode ${this.policy.mode}.`);
            }
            this.save();
          }
        }
      }
      const post = this.data.outbox[0];
      if (post) {
        if (!await transport.allowed(post.room, post.sender, !!post.observation)) { this.data.outbox.shift(); this.save(); return; }
        this.healthy();
        if (!post.encrypted) { post.encrypted = await transport.prepare(post); this.save(); }
        if (!await transport.allowed(post.room, post.sender, !!post.observation)) return;
        this.healthy();
        await transport.send(post);
        this.data.outbox.shift(); this.save();
      }
    } finally { this.pumping = false; }
  }
}

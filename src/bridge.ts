import { closesTask } from './task-workflows.js';
import type { ControlDecryption } from './worker-matrix-client.js';
import { withoutOwnerDiagnostics } from './diagnostics.js';
import { relative } from 'node:path';
import { createHash } from 'node:crypto';
import { DeliveryReceipts, type ScopedReceipts } from './delivery-receipts.js';
import type { ApprovalJobs } from './approval-jobs.js';
import type { PublicationJobs } from './publication-jobs.js';
import type { BackgroundTarget } from './background-tasks.js';
import type { BackgroundAction } from './background-tasks.js';
import type { RunJournal } from './run-journal.js';
import type { CompactionPhase } from './compaction-notices.js';
import { taskTyping, type TypingMeasurement } from './task-typing.js';
import { roomMessageDelivery, type MessageRequest, type RoomMessageTool } from './room-messages.js';
import { attachmentDelivery, type SendAttachments } from './attachment-delivery.js';
import type { Pending, QuotaScope, State } from './state.js';
import { PublicError } from './accounts.js';
import { formatQuotaTime } from './usage-table.js';
import { CodexCyberPolicyError, ProviderNotice, UsageLimitError, compactErrorMessage, errorMessage } from './errors.js';
import type { RestartTarget } from './restart-notice.js';
import type { RestartMode } from './restart.js';
import { MANAGER_HELP } from './manager-help.js';
import { botHelp } from './bot-help.js';
import { isMedia, type MediaContent, type IncomingAttachment, type OutgoingAttachment, type BackendReply } from './media.js';
import { Interactions, confirmationLink, pendingLine, type PendingConfirmation, type Interact, type ReactionControls } from './interactions.js';
import type { PublishAction } from './publish-mcp.js';
import { feedbackMeaning, reactionFeedback, type ReactionReader } from './reaction-feedback.js';
import { splitToolConversation, type ToolConversation, type ToolContext } from './tool-conversation.js';

// Connector-defined content fields. A trigger marks a turn started by a peer
// agent's mention; it is created locally and never accepted from Matrix.
// A reply ID is shared by the parts of one split reply.
// A grant carries the peer credit reserved for a mention. A notice marks a
// locally created turn in the human's approval scope (a background result, a
// timer or reaction feedback), so it is not presented as the human's words.
export const AGENT_TRIGGER = 'riftjack.trigger', SERVICE = 'riftjack.service', REPLY = 'riftjack.reply', GRANT = 'riftjack.grant',
  NOTICE = 'riftjack.notice';
export type BackgroundCompletion = (cancelled?: boolean, failure?: 'cyberPolicy' | 'usageLimit') => void;
export type Notice = 'background' | 'timer' | 'reaction' | 'restart' | 'shared-backlog';
export const RESTART_PROMPT = 'Riftjack restarted. Check current work and background tasks; continue if there is work to do.';
export type MatrixEvent = {
  type?: string; event_id?: string; sender?: string; origin_server_ts?: number; room_id?: string;
  content?: MediaContent & { 'm.mentions'?: { user_ids?: string[] }; 'm.relates_to'?: { rel_type?: string; event_id?: string; key?: string; 'm.in_reply_to'?: { event_id: string } };
    'riftjack.peer'?: unknown;
    'riftjack.executor_observation'?: unknown;
    'riftjack.executor_result'?: { jobId?: string; reason?: string; request?: string };
    [AGENT_TRIGGER]?: { agent: string; event: string; events?: string[] }; [SERVICE]?: unknown; [REPLY]?: unknown; [GRANT]?: unknown; [NOTICE]?: Notice };
};
// replyTo: an event of the same room the reply answers (sent as a Matrix reply).
export type Mentions = { text: string; mentions: string[]; replyTo?: string; error?: string };
export type Mode = 'codex' | 'claude' | 'pi' | 'grok' | 'manager';
export type BackendHooks = { executorJobs?: BackgroundAction; quotaCheck?: boolean; accountUsageInReply?: boolean; submittingInput?: () => void; beforeInputRetry?: () => Promise<void>; releaseNotes?: () => string; deliveryReceipts?: () => Promise<ScopedReceipts>; detached?: BackgroundAction; confirmation?: BackgroundAction; github?: BackgroundAction; background?: BackgroundAction; progress?: (text: string) => Promise<void>; streamAssistantText?: boolean; compaction?: (phase: CompactionPhase) => Promise<void>; sendAttachments?: SendAttachments; roomMessages?: RoomMessageTool };

export type Backend = (mode: Mode, prompt: string, key: string, signal: AbortSignal, sender: string, attachments?: IncomingAttachment[], interact?: Interact, publish?: PublishAction, hooks?: BackendHooks) => Promise<string | BackendReply>;
export type Steer = (prompt: string, key: string, signal: AbortSignal, sender: string, attachments?: IncomingAttachment[]) => Promise<boolean>;
type Options = {
  botId: string; isAuthorized: (user: string) => boolean; kind: Mode; since: number; timeoutMs: number;
  isPrivateRoom: (room: string, sender: string) => Promise<boolean>;
  state: State; run: Backend;
  steer?: Steer;
  recoverMessages?: boolean;
  controlDecryption?: (event: MatrixEvent) => ControlDecryption | undefined;
  taskHistory?: boolean;
  releaseNotes?: () => string;
  queuedUpdateMessage?: string;
  owner?: string;
  ownerDiagnostic?: (error: unknown, context: { room: string; sender: string; summary: string }) => Promise<boolean | void>;
  isStopping?: () => boolean;
  restart?: (reply: (text: string) => Promise<void>, target: RestartTarget, mode: RestartMode) => Promise<void>;
  reply: (room: string, event: MatrixEvent, text: string, markdown?: boolean, msgtype?: 'm.text' | 'm.notice', mentions?: string[], sent?: (eventId: string) => void, replyTo?: string) => Promise<void>;
  turnStarted?: () => Promise<void>;
  turnCompleted?: (room: string, eventId: string, sender: string) => Promise<void>;
  typing?: (room: string, typing: boolean, timeout: number, signal: AbortSignal) => Promise<unknown>;
  typingMeasurement?: (room: string, measurement: TypingMeasurement) => void;
  confirmation?: (room: string, event: MatrixEvent, text: string, controls: ReactionControls, markdown: string) => Promise<void>;
  confirmationReminder?: (room: string, event: MatrixEvent, markdown: string, stillPending: () => boolean) => Promise<boolean>;
  receive?: (event: MatrixEvent, key: string, signal: AbortSignal, authorize: () => Promise<void>) => Promise<IncomingAttachment>;
  transcribe?: (file: IncomingAttachment, signal: AbortSignal) => Promise<IncomingAttachment>;
  reactionTarget?: ReactionReader;
  resolveManagerAvatar?: (prompt: string, sender: string) => string | false;
  maxMediaBytes?: number;
  sendAttachments?: (room: string, event: MatrixEvent, files: OutgoingAttachment[], signal: AbortSignal, sent?: (eventId: string) => void) => Promise<void>;
  status?: (key: string) => string;
  tasks?: (room: string, event: MatrixEvent, key: string, options: { history: boolean; page: number }) => string;
  detached?: (input: unknown, context: { room: string; event: MatrixEvent; key: string }, signal: AbortSignal, interact: Interact, authorize: () => Promise<void>) => Promise<string>;
  requestConfirmation?: (input: unknown, signal: AbortSignal, interact: Interact) => Promise<string>;
  journal?: RunJournal;
  receipts?: DeliveryReceipts;
  publications?: PublicationJobs;
  confirmationJobs?: ApprovalJobs;
  detachedJobs?: ApprovalJobs;
  publish?: (input: unknown, signal: AbortSignal, interact: Interact, authorize: () => Promise<void>) => Promise<string>;
  github?: (input: unknown, context: { room: string; event: MatrixEvent; key: string }, signal: AbortSignal) => Promise<string>;
  background?: (input: unknown, context: { room: string; event: MatrixEvent; key: string }, signal: AbortSignal) => Promise<string>;
  startMembership?: (room: string, event: MatrixEvent) => Promise<string | undefined>;
  continuation?: {
    command?(prompt: string, target: BackgroundTarget & {membership?:string}, event: string): string;
    revoke(target: BackgroundTarget, throughTask?: string): boolean;
  };
  executorJobs?: { permitted(sender: string): boolean; call(input: unknown, origin: BackgroundTarget & { event: string }): string };
  roomMessages?: (request: MessageRequest, context: { room: string; event: MatrixEvent; key: string; sent: (room: string, eventId: string) => void; onCancel: (cancel: () => void) => void }, signal: AbortSignal) => Promise<string>;
  // Account usage and limits of the engine.
  usage?: (signal: AbortSignal) => Promise<string>;
  report: (error: unknown) => void;
  // Compaction notices may be routed to a private home while work runs in a shared room.
  compactionRoom?: string;
  compaction?: (phase: CompactionPhase, context: { room: string; sender: string }) => Promise<void>;
  linkedSession?: (room: string, event: MatrixEvent) => string;
  toolConversation?: (selection: ToolConversation, source: ToolContext, signal: AbortSignal) => Promise<ToolContext>;
  decoratePrompt?: (room: string, event: MatrixEvent, prompt: string, steering?: boolean) => string;
  promptDelivered?: () => void;
  // Unfinished background work of the conversation this restart notice is delivered in.
  restartContext?: (room: string, event: MatrixEvent, key: string, session: string) => string | undefined;
  // Extracts a validated peer mention request from a final reply in a shared room.
  mentions?: (room: string, text: string) => Mentions | undefined;
  // Shared rooms: the agent may decline a human message with NO_REPLY, so no
  // acknowledgement is sent before it decides.
  shared?: (room: string) => boolean;
  // Called once for each newly accepted human message (not commands, reactions,
  // notices or replays), after access and privacy checks.
  accepted?: (room: string, event: MatrixEvent) => void;
};
function help(kind: Mode, taskWorkflows: boolean): string {
  return kind === 'manager' ? MANAGER_HELP : botHelp(kind, taskWorkflows);
}

type Followup = { prompt: string; event: MatrixEvent; attachments: IncomingAttachment[] };
type Active = {
  room: string; event: MatrixEvent;
  key: string; backendKey: string; sender: string; controller: AbortController; running: boolean; failed: boolean;
  ready: Promise<void>; markReady: () => void; steering: Promise<void>; buffered: number; followups: Followup[];
  inputIds: string[]; cancelled?: boolean;
  cancelContinuations?: (() => void)[];
  interactions: Interactions; publication?: boolean; typing?: ReturnType<typeof taskTyping>;
};

export function messageBody(event: MatrixEvent) {
  const content = event.content;
  const body = typeof content?.body === 'string' ? content.body : '';
  return content?.msgtype === 'm.text' && content['m.relates_to']?.['m.in_reply_to']
    ? body.replace(/^>[^\n]*(?:\r?\n>[^\n]*)*\r?\n\r?\n/, '').trim() : body.trim();
}

type OwnerControl = { decryption: ControlDecryption; revokes: boolean; acknowledgment?: () => Promise<void> };
type ControlAdmission = OwnerControl | 'ignore' | undefined;

function taskControl(prompt: string) {
  return /^!task(?:\s|$)/.test(prompt) || prompt === '!cancel' || prompt === '!reset';
}

export function sessionKey(room: string, event: MatrixEvent) {
  const relation = event.content?.['m.relates_to'];
  return JSON.stringify([room, event.sender, relation?.rel_type === 'm.thread' ? relation.event_id : null]);
}

const RECOVERY_PAGE_SIZE = 25;
type RecoveryRoute = (room: string, event: MatrixEvent) => Promise<boolean>;

function recoveryPage(events: MatrixEvent[], requestedPage: number) {
  const pages = Math.max(1, Math.ceil(events.length / RECOVERY_PAGE_SIZE));
  const page = Math.min(requestedPage, pages);
  return { page, pages, events: events.slice((page - 1) * RECOVERY_PAGE_SIZE, page * RECOVERY_PAGE_SIZE) };
}

export class Bridge {
  private active?: Active;
  private quotaCheck?: { controller: AbortController; key: string; sender: string };
  private stopped = false;
  private draining = false;
  private retained = new Set<string>();
  private replaying = new Set<string>();
  private delayedRecovery = new Map<string, RecoveryRoute>();
  private recoveryOwns(eventId: string | undefined): boolean {
    const o = this.options;
    return eventId !== undefined && (this.replaying.has(eventId) ||
      (!!o.recoverMessages && o.state.admittedMessage(o.botId, eventId)));
  }
  private recoveryCode(event: MatrixEvent): string {
    return createHash('sha256').update(JSON.stringify([this.options.botId, event.event_id])).digest('hex').slice(0, 12);
  }
  private pausedMessages(key: string) {
    return this.options.state.recoverable(this.options.botId).filter(m =>
      (m.attempted || (!m.quota && this.delayedRecovery.has(m.event.event_id!))) &&
      !m.event.content?.[AGENT_TRIGGER] && !m.event.content?.[NOTICE] &&
      sessionKey(m.room, m.event) === key && !this.active?.inputIds.includes(m.event.event_id!));
  }
  private recoveryCleanupCode(key: string, page: number, ids: string[]): string {
    return createHash('sha256').update(JSON.stringify([this.options.botId, key, page, [...ids].sort()])).digest('hex').slice(0, 12);
  }
  private recoveryList(room: string, key: string, events: MatrixEvent[], requestedPage = 1): string {
    if (!events.length) return 'No unfinished messages awaiting your choice in this conversation.';
    const page = recoveryPage(events, requestedPage);
    const navigation = [
      ...(page.page > 1 ? ['!recover page ' + (page.page - 1)] : []),
      ...(page.page < page.pages ? ['!recover page ' + (page.page + 1)] : []),
    ];
    return ['These messages may already have produced replies or taken action. To retry one, send its command:',
      ...(page.pages > 1 ? [`Page ${page.page} of ${page.pages}`] : []),
      ...page.events.map(e => {
        const preview = this.options.shared?.(room)
          ? `https://matrix.to/#/${encodeURIComponent(room)}/${encodeURIComponent(e.event_id!)}`
          : (e.content?.body || e.content?.msgtype || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        return `!recover ${this.recoveryCode(e)} — ${new Date(e.origin_server_ts!).toISOString().slice(0, 16).replace('T', ' ')} UTC — ${preview}`;
      }),
      ...navigation, '', 'To dismiss the messages on this page, send the command below.',
      `!recover cleanup ${page.page} ${this.recoveryCleanupCode(key, page.page, page.events.map(e => e.event_id!))}`].join('\n');
  }
  private restartNotice?: { room: string; event: MatrixEvent; key: string; session: string };
  private admission = Promise.resolve();
  private avatarUploads = new Map<string, { prompt: string; sender: string; expires: number }>();
  constructor(private options: Options) {}
  private deliver<T>(room: string, send: () => Promise<T>): Promise<T> {
    const typing = this.active?.room === room ? this.active.typing : undefined;
    return typing ? typing.message(send) : send();
  }
  private reply(...args: Parameters<Options['reply']>): Promise<void> {
    return this.deliver(args[0], () => this.options.reply(...args));
  }
  get pendingTurns(): boolean { return !!this.active?.followups.length || this.options.state.queued(this.options.botId) > 0; }
  get busy(): boolean { return !!this.quotaCheck || !!this.active || this.draining || (!!(this.options.linkedSession || this.options.recoverMessages) && this.options.state.queued(this.options.botId) > 0); }
  stop() { for (const jobs of this.approvalJobs()) jobs.stop(); this.avatarUploads.clear(); this.stopped = true; this.quotaCheck?.controller.abort(); this.active?.controller.abort(); }
  revoke(sender: string) {
    const { state, botId } = this.options;
    const held = state.recoverable(botId).filter(m => m.quota && m.event.sender === sender).map(m => m.event.event_id!);
    if (held.length) {
      state.completeMessages(botId, held);
      for (const id of held) this.retained.delete(id);
    }
    for (const jobs of this.approvalJobs()) jobs.revoke(sender);
    for (const [key, upload] of this.avatarUploads) if (upload.sender === sender) this.avatarUploads.delete(key);
    if (this.restartNotice?.event.sender === sender) this.restartNotice = undefined;
    if (this.quotaCheck?.sender === sender) this.quotaCheck.controller.abort();
    if (this.active?.sender === sender) this.active.controller.abort();
  }
  // One notice per bot startup, only for an existing conversation. No private
  // task files are read to decide whether to start a turn.
  scheduleRestart(id: string, room: string, sender: string, session: string, thread?: string, version?: string): void {
    if (this.options.kind !== 'codex' && this.options.kind !== 'claude' && this.options.kind !== 'pi') return;
    const event: MatrixEvent = { type: 'm.room.message', event_id: `restart:${id}:${this.options.botId}`,
      sender, origin_server_ts: Date.now(), content: { msgtype: 'm.text', body: RESTART_PROMPT + (version ? '\n' + version : ''), [NOTICE]: 'restart',
        ...(thread && { 'm.relates_to': { rel_type: 'm.thread', event_id: thread } }) } };
    const key = this.options.linkedSession?.(room, event) ?? sessionKey(room, event);
    this.restartNotice = { room, event, key, session };
  }
  async resumeRestart(): Promise<void> {
    const notice = this.restartNotice, o = this.options;
    if (!notice || this.busy || this.stopped || o.isStopping?.()) return;
    if (!o.isAuthorized(notice.event.sender!) || o.state.session(notice.key)[o.kind as 'codex' | 'claude' | 'pi'] !== notice.session) {
      this.restartNotice = undefined; return;
    }
    await this.resumeBackground(notice.room, notice.event, notice.session, () => {}, () => this.restartNotice === notice);
  }
  // Called synchronously by the Matrix inbox before /sync advances its checkpoint.
  capture(room: string, event: MatrixEvent): void {
    const o = this.options;
    if (!o.recoverMessages || !event.sender || !o.isAuthorized(event.sender) || event.sender === o.botId ||
        event.type !== 'm.room.message' || !event.event_id || event.content?.[AGENT_TRIGGER] || event.content?.[NOTICE] ||
        event.content?.[SERVICE] || event.content?.['m.relates_to']?.rel_type === 'm.replace' ||
        !Number.isFinite(event.origin_server_ts) || event.origin_server_ts! < o.since ||
        (event.content?.msgtype !== 'm.text' && !isMedia(event.content?.msgtype)) ||
        (!isMedia(event.content?.msgtype) && (typeof event.content?.body !== 'string' || event.content.body.replace(/^>[^\n]*(?:\r?\n>[^\n]*)*\r?\n\r?\n/, '').trim().startsWith('!')))) return;
    o.state.rememberMessage(o.botId, { room, event, feedback: false });
  }
  async recoverMessages(route: RecoveryRoute = async () => true): Promise<void> {
    if (!this.options.recoverMessages || this.active || this.draining) return;
    const o = this.options, pending = o.state.recoverable(o.botId);
    this.draining = true;
    try {
      const notified = new Set<string>();
      // Show held messages before running potentially long offline tasks.
      for (const message of pending.filter(m => m.attempted && !m.quota)) {
        if (this.stopped || o.isStopping?.()) return;
        const { room, event } = message, key = sessionKey(room, event);
        o.state.removePending(o.botId, [event.event_id!]);
        if (notified.has(key) || !event.sender || !o.isAuthorized(event.sender)) continue;
        notified.add(key);
        try {
          const linkedKey = o.linkedSession?.(room, event) ?? key;
          if (this.restartNotice?.key === linkedKey) this.restartNotice = undefined;
          if (!(await o.isPrivateRoom(room, event.sender)) || !o.isAuthorized(event.sender)) continue;
          const events = this.pausedMessages(key).map(m => m.event);
          if (events.length) await this.reply(room, event, this.recoveryList(room, key, events));
        } catch (error) { o.report(error); }
      }
      for (const message of pending.filter(m => !m.attempted && !m.quota)) {
        if (this.stopped || o.isStopping?.()) break;
        const id = message.event.event_id!;
        const canReplay = () => o.state.recoverable(o.botId).some(m => m.event.event_id === id && !m.attempted && !m.quota);
        if (!canReplay()) continue;
        let routed: boolean;
        try {
          routed = !!message.event.sender && o.isAuthorized(message.event.sender) && await route(message.room, message.event);
        } catch (error) {
          o.report(error);
          this.delayedRecovery.set(id, route);
          o.state.removePending(o.botId, [id]);
          continue;
        }
        if (!routed) {
          o.state.discardUnroutedMessage(o.botId, id);
          // Keep accepted work in the journal for a later authorized recovery.
          o.state.removePending(o.botId, [id]);
          continue;
        }
        const { previous, admitted } = this.reserveAdmission();
        this.replaying.add(id);
        await previous;
        try {
          if (this.stopped || o.isStopping?.()) break;
          if (!canReplay()) continue;
          o.state.removePending(o.botId, [id]);
          const result = await this.acceptMessage(message.room, message.event, false, undefined, true, [], admitted);
          if (result !== 'duplicate' && !this.retained.has(id)) o.state.completeMessages(o.botId, [id]);
        }
        catch (error) {
          if (canReplay()) this.delayedRecovery.set(id, route);
          o.report(error);
        }
        finally { this.replaying.delete(id); admitted(); }
      }
    } finally { this.draining = false; void this.drainQueued().catch(o.report); }
  }
  private privateOwner(room: string, sender?: string) {
    const o = this.options;
    return !!sender && sender === o.owner && o.isAuthorized(sender) && !o.shared?.(room);
  }
  private showTaskCommands(room: string, sender?: string) {
    return !!this.options.continuation?.command && this.privateOwner(room, sender);
  }
  private classifyControl(room: string, event: MatrixEvent, synthetic = false): ControlAdmission {
    const content = event.content;
    const prompt = messageBody(event);
    if (event.type !== 'm.room.message' || content?.msgtype !== 'm.text' || !taskControl(prompt)) return;
    const decryption = this.options.controlDecryption?.(event);
    // A restart can disable task commands while a room key is missing.
    // Never reinterpret the recovered control as a fresh session command.
    // The v1 failed-decryption journal had only room and event IDs. Use
    // this bot's task history to recognize a late owner command in that case.
    const recorded = decryption && decryption !== 'timeline' &&
      (decryption.throughTask !== undefined || (this.options.taskHistory && event.sender === this.options.owner));
    if (!recorded && !(this.options.continuation && this.privateOwner(room, event.sender))) return;
    if (synthetic || content[NOTICE] || content[SERVICE] || content[AGENT_TRIGGER]) return 'ignore';
    return decryption ? {decryption,
      revokes:closesTask(prompt) || prompt === '!cancel' || prompt === '!reset'} : 'ignore';
  }
  async handleInbox(room: string, event: MatrixEvent): Promise<void> {
    const control = this.classifyControl(room, event);
    const handling = this.handleIncoming(room, event, control);
    if (control && control !== 'ignore') await handling;
    else void handling.catch(this.options.report);
  }
  handle(room: string, event: MatrixEvent) {
    return this.handleIncoming(room, event, this.classifyControl(room, event));
  }
  private async handleIncoming(room: string, event: MatrixEvent, control: ControlAdmission): Promise<void> {
    if (control === 'ignore') return;
    const o = this.options;
    // Locally created turns are never accepted from Matrix.
    if (!event.sender || !o.isAuthorized(event.sender) || event.sender === o.botId || event.content?.[AGENT_TRIGGER] || event.content?.[NOTICE]) return;
    if (event.type === 'm.reaction') { await this.handleReaction(room, event); return; }
    if (this.recoveryOwns(event.event_id)) return;
    this.capture(room, event);
    const result = await this.handleMessage(room, event, false, undefined, control);
    if (o.recoverMessages && event.event_id && !this.retained.has(event.event_id)) {
      if (result !== 'duplicate') o.state.completeMessages(o.botId, [event.event_id], !!control);
      else if (control) o.state.retainSeenControl(o.botId, event.event_id);
    }
    // Local effects and replay bookkeeping have committed before any network acknowledgment.
    if (control?.acknowledgment) void control.acknowledgment().catch(o.report);
  }

  // A budgeted peer mention prepared by the conversation links. It runs in the
  // human's approval scope, never steers a running task and may end silently.
  async handleAgentMention(room: string, event: MatrixEvent): Promise<void> {
    if (!this.options.linkedSession || !event.content?.[AGENT_TRIGGER]) return;
    await this.handleMessage(room, event, true);
  }

  // `ready` is rechecked synchronously right before admission, after the privacy check.
  async resumeBackground(room: string, event: MatrixEvent, session: string, admitted: () => void, ready?: () => boolean, completed?: BackgroundCompletion): Promise<boolean> {
    if (this.busy || this.stopped || this.options.isStopping?.() || !this.options.state.quotaRetryReady(this.options.botId)) return false;
    let finished = false;
    await this.handleMessage(room, event, true, { session, ready, admitted, completed: (cancelled, failure) => { completed?.(cancelled, failure); finished = !failure; } });
    return finished;
  }

  // Check using one small service turn. The original input stays with its queue
  // until the provider has accepted a request. No progress, replies or unread
  // Matrix observations are forwarded by this turn.
  private async checkQuota(key: string, roomKey: string, sender: string) {
    const o = this.options;
    if (this.active || this.quotaCheck || this.stopped || o.isStopping?.() ||
        (!o.state.quotaRetryReady(o.botId) && !o.state.nextQuotaMessage(o.botId)) || !o.isAuthorized(sender)) return;
    const controller = new AbortController();
    o.state.postponeQuotaCheck(o.botId);
    this.quotaCheck = { controller, key: roomKey, sender };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(o.timeoutMs)]);
    let submitted = false, refused = false;
    try {
      await o.run(o.kind, 'Riftjack service notice: agent work was paused because the provider quota was exhausted. This message checks whether quota is available again. Reply only with OK. Do not use tools or resume work during this check.',
        key, signal, sender, [], undefined, undefined, { quotaCheck: true, submittingInput: () => { submitted = true; } });
      if (submitted && !signal.aborted && o.isAuthorized(sender)) o.state.clearQuota(o.botId);
    } catch (error) {
      if (error instanceof UsageLimitError && !signal.aborted) {
        refused = true;
        o.state.postponeQuotaCheck(o.botId, error.retryAt);
      } else if (!controller.signal.aborted) withoutOwnerDiagnostics(() => o.report(error));
    } finally { this.quotaCheck = undefined; }
    if (!controller.signal.aborted && o.state.quotaExhausted(o.botId)) await this.notifyQuotaWaiters(refused);
  }

  private async notifyQuotaWaiters(refused: boolean) {
    const o = this.options;
    const status = refused ? 'The provider quota is still exhausted.' : 'Riftjack could not verify that quota is available.';
    for (const { room, event } of o.state.finishRequestedChecks(o.botId)) {
      try {
        if (!event.sender || !(await o.isPrivateRoom(room, event.sender)) || !o.isAuthorized(event.sender) ||
            this.stopped || o.isStopping?.() || !o.state.quotaExhausted(o.botId) ||
            !o.state.recoverable(o.botId).some(m => m.quota && m.event.event_id === event.event_id)) continue;
        const nextCheck = o.state.nextQuotaCheckAt(o.botId);
        const schedule = nextCheck !== undefined && event.sender === o.owner && !o.shared?.(room)
          ? ' Next scheduled check: ' + formatQuotaTime(nextCheck) + '.' : '';
        await this.reply(room, event, status + ' Your message is queued. Riftjack will retry automatically.' + schedule + ' You do not need to resend it.');
      } catch (error) { o.report(error); }
    }
  }

  async drainQueued(): Promise<void> {
    const o = this.options;
    const hasWork = () => o.state.queued(o.botId) > 0 || !!o.state.nextQuotaMessage(o.botId);
    const canDrain = () => !this.active && !this.quotaCheck && !this.stopped && !o.isStopping?.();
    if ((!o.linkedSession && !o.recoverMessages) || this.draining || !canDrain() || !hasWork()) return;
    this.draining = true;
    try {
      while (canDrain() && hasWork()) {
        const { previous, admitted } = this.reserveAdmission();
        await previous;
        try {
          if (!canDrain()) break;
          // An earlier cancellation can remove queued messages before we take them.
          const batch = o.state.dequeueBatch(o.botId);
          const next = batch[0];
          if (next) {
            try { await this.acceptMessage(next.room, next.event, next.feedback, undefined, true, batch.map(m => m.event), admitted); }
            catch (error) { o.report(error); }
            continue;
          }
          const held = o.state.nextQuotaMessage(o.botId);
          if (!held?.quota) break;
          const checking = o.state.quotaExhausted(o.botId);
          await this.acceptMessage(held.room, held.event, held.feedback, undefined, held.quota, [], admitted);
          // A concurrent stop or renewed quota failure leaves the event on disk.
          if (o.state.nextQuotaMessage(o.botId) === held && (!checking || o.state.quotaExhausted(o.botId))) break;
        } finally { admitted(); }
      }
    } finally { this.draining = false; }
  }

  private takeAvatarUpload(key: string) {
    for (const [uploadKey, upload] of this.avatarUploads) {
      if (upload.expires <= Date.now()) this.avatarUploads.delete(uploadKey);
    }
    const pending = this.avatarUploads.get(key);
    this.avatarUploads.delete(key);
    return pending;
  }

  private reserveAdmission() {
    const previous = this.admission;
    let admitted!: () => void;
    this.admission = new Promise<void>(resolve => { admitted = resolve; });
    return { previous, admitted };
  }

  private async handleMessage(room: string, event: MatrixEvent, feedback = false, background?: { session: string; admitted: () => void; ready?: () => boolean; completed?: BackgroundCompletion }, control?: OwnerControl): Promise<void | 'duplicate'> {
    // A watch is lower priority than a human message arriving during its
    // privacy check. It must not reserve the human admission queue.
    if (background) return this.acceptMessage(room, event, feedback, background, false, [], () => {});
    const { previous, admitted } = this.reserveAdmission();
    await previous;
    try { return await this.acceptMessage(room, event, feedback, undefined, false, [], admitted, undefined, control); }
    finally { admitted(); }
  }

  private async acceptMessage(room: string, event: MatrixEvent, feedback: boolean, background: { session: string; admitted: () => void; ready?: () => boolean; completed?: BackgroundCompletion } | undefined,
    fromQueue: boolean | QuotaScope, batch: MatrixEvent[], admitted: () => void, retryMode?: 'attempted' | 'unrouted', ownerControl?: OwnerControl): Promise<void | 'duplicate'> {
    const o = this.options;
    const quotaReplay = typeof fromQueue === 'object' ? fromQueue : undefined;
    const discardQuotaReplay = () => {
      if (quotaReplay && event.event_id) {
        o.state.completeMessages(o.botId, [event.event_id]);
        this.retained.delete(event.event_id);
      }
    };
    const rejectedReplay = (): void | 'duplicate' => {
      if (quotaReplay) discardQuotaReplay();
      else if (fromQueue && o.recoverMessages && event.event_id && o.state.admittedMessage(o.botId, event.event_id)) return 'duplicate';
    };
    if (!event.sender || !o.isAuthorized(event.sender) || event.sender === o.botId) return rejectedReplay();
    const media = isMedia(event.content?.msgtype);
    if (event.type !== 'm.room.message' || (event.content?.msgtype !== 'm.text' && !media) || !event.event_id) return;
    if (!Number.isFinite(event.origin_server_ts) || (!fromQueue && !background && event.origin_server_ts! < o.since)) return;
    if (event.content?.['m.relates_to']?.rel_type === 'm.replace') return;
    let prompt = messageBody(event) || (media ? 'An attachment was sent. Describe what you can inspect, or ask what to do with it.' : '');
    if (!prompt) {
      discardQuotaReplay(); return;
    }
    // A replay of a completed control has no remaining effects or reply. The
    // old room can be gone while other events in the same batch still need admission.
    if (ownerControl && o.recoverMessages && o.state.seenMessage(o.botId, event.event_id)) return 'duplicate';
    const privateConversation = await o.isPrivateRoom(room, event.sender);
    if (!fromQueue && !background && this.recoveryOwns(event.event_id)) return 'duplicate';
    if (!o.isAuthorized(event.sender) || (!privateConversation && !ownerControl?.revokes)) return rejectedReplay();
    if ((background || fromQueue || feedback) && this.classifyControl(room, event, true) === 'ignore') return;
    if (ownerControl && !this.privateOwner(room, event.sender)) return;
    let previouslyAttempted = false;
    if (quotaReplay) {
      const held = o.state.nextQuotaMessage(o.botId);
      if (this.stopped || o.isStopping?.() || held?.event.event_id !== event.event_id) return;
      const key = o.linkedSession?.(room, event) ?? sessionKey(room, event);
      previouslyAttempted = held.attempted;
      // An input that reached the model remains model input on recovery.
      if (previouslyAttempted && prompt.startsWith('!')) prompt = 'Original message:\n' + prompt;
      if (key !== quotaReplay.key || (quotaReplay.session && o.state.session(key)[o.kind as 'codex' | 'claude' | 'pi'] !== quotaReplay.session)) {
        discardQuotaReplay(); return;
      }
    }
    if (background) {
      if (this.active || this.quotaCheck || this.stopped || o.isStopping?.() || (o.kind !== 'codex' && o.kind !== 'claude' && o.kind !== 'pi') ||
        o.state.session(o.linkedSession?.(room, event) ?? sessionKey(room, event))[o.kind] !== background.session || background.ready?.() === false) return;
    } else if (!fromQueue) {
      // For short workflow controls the Matrix inbox waits for durable effects.
      // Record completion afterwards so a crash before journal write can replay.
      const deferClaim = o.recoverMessages && ownerControl;
      if (deferClaim ? o.state.seenMessage(o.botId, event.event_id) : !o.state.claimMessage(o.botId, event.event_id)) return 'duplicate';
      if (!feedback && !event.content?.[AGENT_TRIGGER] && !prompt.startsWith('!')) o.accepted?.(room, event);
    }
    const key = sessionKey(room, event);
    // A link can point at a different room, thread or native session.
    // Grants always belong to the original conversation.
    const revoke = (throughTask?: string) => {
      const target = ownerControl?.revokes && this.publicationTarget(room, event, key);
      return target && o.continuation?.revoke(target, throughTask);
    };
    const reply = (text: string) => {
      if (!ownerControl) return this.reply(room, event, text);
      ownerControl.acknowledgment = () => this.reply(room, event, text);
      return Promise.resolve();
    };
    if (ownerControl && ownerControl.decryption !== 'timeline') {
      // The plaintext identifies the conversation only now. Never use a
      // delayed command to cancel a live turn, reset a session or start work.
      const {throughTask} = ownerControl.decryption;
      const revoked = throughTask && revoke(throughTask);
      if (!privateConversation) return;
      if (revoked) return reply('Room keys arrived late. Earlier task dispatch authorization revoked. Later tasks and the current session are unchanged.' +
        (closesTask(prompt) ? '' : ' Send the command again to act on the current session.'));
      return reply('Room keys arrived after this command. Send the command again for the current conversation.');
    }
    if (!privateConversation) {
      // Revoke without sending anything to the room.
      revoke();
      return;
    }
    if (ownerControl && !o.continuation?.command && closesTask(prompt)) {
      return reply(revoke() ? 'Task continuation revoked.' : 'No task to revoke.');
    }
    const backendKey = o.linkedSession?.(room, event) ?? key;
    const avatar = o.kind === 'manager' ? this.takeAvatarUpload(key) : undefined;
    const automatic = background || fromQueue || event.content?.[AGENT_TRIGGER] || event.content?.[NOTICE] === 'reaction';
    if (retryMode && (this.busy || this.stopped || o.isStopping?.())) {
      admitted();
      return this.reply(room, event, 'Wait until the bot is idle, then retry this command.');
    }
    if (automatic && retryMode !== 'attempted' && o.state.quotaExhausted(o.botId)) {
      const key = o.linkedSession?.(room, event) ?? sessionKey(room, event);
      if (!background && !quotaReplay) {
        const session = o.state.session(key)[o.kind as 'codex' | 'claude' | 'pi'];
        const inputs = batch.length ? batch : [event];
        o.state.queueForQuota(o.botId, { key, session }, inputs.map(input => ({ room, event: input, feedback })));
        for (const input of inputs) this.retained.add(input.event_id!);
      }
      admitted();
      await this.checkQuota(key, sessionKey(room, event), event.sender);
      return;
    }
    // Attachments never execute conversation controls. Manager avatar captions are allowed explicitly below.
    const publishCommand = !media && /^!publish(?:\s|$)/.test(prompt);
    const restartOption = !media && /^!restart\s+(\S+)$/.exec(prompt)?.[1];
    const restartMode = restartOption === 'force' || restartOption === 'supervisor' ? restartOption : undefined;
    const tasksCommand = !media && /^!tasks(?:\s|$)/.test(prompt);
    const verb = tasksCommand ? 'tasks' : publishCommand ? 'publish' : restartMode ? 'restart' : (!media && /^!(help|reset|cancel|restart|usage|status|tasks|pending)$/.exec(prompt)?.[1]) || o.kind;
    // All local bots share State. Claim this connector-wide command once,
    // after authorization but before even the stopping/busy reply. Persisting
    // the claim also silences delayed copies received after the restart.
    if (verb === 'restart' && (background || feedback || event.content?.[NOTICE] || event.content?.[AGENT_TRIGGER] || event.content?.[SERVICE])) return;
    if (verb === 'restart' && event.sender === o.owner &&
      !o.state.claim(JSON.stringify(['connector-restart', room, event.event_id]))) return;
    if (!media && o.recoverMessages && /^!recover(?:\s|$)/.test(prompt)) {
      // Serialize recovery decisions, but let other commands proceed during delivery.
      const replyToRecovery = (text: string) => {
        admitted();
        return this.reply(room, event, text);
      };
      const paused = this.pausedMessages(key);
      const held = paused.map(m => m.event);
      const navigation = /^!recover page ([1-9][0-9]{0,8})$/.exec(prompt);
      if (prompt === '!recover' || navigation) {
        return replyToRecovery(this.recoveryList(room, key, held, navigation ? Number(navigation[1]) : 1));
      }
      const cleanup = /^!recover cleanup(?: ([1-9][0-9]{0,8}) ([0-9a-f]{12}))?$/.exec(prompt);
      if (cleanup) {
        const page = recoveryPage(held, cleanup[1] ? Number(cleanup[1]) : 1);
        const ids = page.events.map(event => event.event_id!);
        if (!ids.length || cleanup[2] !== this.recoveryCleanupCode(key, page.page, ids)) {
          return replyToRecovery(this.recoveryList(room, key, held, page.page));
        }
        o.state.completeMessages(o.botId, ids);
        for (const id of ids) {
          this.retained.delete(id);
          this.delayedRecovery.delete(id);
        }
        return replyToRecovery(`Dismissed ${ids.length} unfinished message${ids.length === 1 ? '' : 's'} in this conversation.`);
      }
      const code = /^!recover ([0-9a-f]{12})$/.exec(prompt)?.[1];
      const matches = paused.filter(message => this.recoveryCode(message.event) === code);
      if (matches.length !== 1) return replyToRecovery('No matching unfinished message. Send !recover in the original conversation.');
      // Keep the admission slot until the original input has reserved the bot.
      // Its own event carries the attachment, reply target and thread.
      const message = matches[0], id = message.event.event_id!;
      const route = message.attempted ? undefined : this.delayedRecovery.get(id);
      if (!route) return this.acceptMessage(room, message.event, false, undefined, true, [], admitted, 'attempted');
      this.replaying.add(id);
      try {
        let routed = false;
        try { routed = await route(room, message.event); }
        catch (error) { o.report(error); }
        if (!routed) return replyToRecovery('The original message cannot be routed right now. Send !recover to try again.');
        return await this.acceptMessage(room, message.event, false, undefined, true, [], admitted, 'unrouted');
      } finally {
        this.replaying.delete(id);
        if (!o.state.recoverable(o.botId).some(m => m.event.event_id === id && !m.attempted && !m.quota)) {
          this.delayedRecovery.delete(id);
        }
      }
    }
    // Room-state requests may finish out of order. Preserve incoming admission
    // order, then release before any model work so controls/steering can proceed.
    admitted();
    if (this.stopped || o.isStopping?.()) {
      if (revoke()) {
        const retry = verb === 'cancel' || verb === 'reset'
          ? ' Send ' + prompt + ' again after restart for its other effects.' : '';
        return reply('Task dispatch authorization revoked.' + retry);
      }
      const saved = o.recoverMessages && o.state.recoverable(o.botId).some(m => m.event.event_id === event.event_id);
      if (saved) this.retained.add(event.event_id);
      await reply(saved ? 'The connector is restarting or stopping. Your message will be recovered after restart.'
        : 'The connector is restarting or stopping. Please retry in a few seconds.');
      return;
    }
    if (!media && o.continuation?.command && /^!task(?:\s|$)/.test(prompt)) {
      if (automatic || feedback || event.content?.[NOTICE] || event.content?.[SERVICE] || o.shared?.(room)) return;
      if (event.sender !== o.owner) { await reply('Only the initial owner can use task continuation.'); return; }
      const target = this.publicationTarget(room, event, backendKey);
      if (!target) { await reply('Task continuation requires a configured bot and an active native session.'); return; }
      if (!ownerControl) return;
      let response: string;
      try {
        const membership = prompt.startsWith('!task start ') ? await o.startMembership?.(room, event) : undefined;
        response = o.continuation.command(prompt, membership ? {...target, membership} : target, event.event_id);
      }
      catch (error) {
        if (!(error instanceof PublicError)) throw error;
        response = errorMessage(error, 'Task command failed');
      }
      await reply(response);
      return;
    }
    if (verb === 'pending') {
      const items = this.pendingConfirmations({ room, event, key: backendKey });
      await this.reply(room, event, items.length ? items.map(item => pendingLine(room, item)).join('\n\n')
        : 'No pending confirmation in this conversation.', true);
      return;
    }
    if (o.kind === 'manager') {
      if (!media && verb === 'cancel' && avatar && !this.active) {
        await reply('Avatar upload cancelled.'); return;
      }
      try {
        if (!media && /^set avatar(?:\s|$)/i.test(prompt)) {
          const resolved = o.resolveManagerAvatar?.(prompt, event.sender);
          if (resolved) {
            if (this.active) { await reply('A task is running. Wait for it to finish, then send the avatar command again.'); return; }
            this.avatarUploads.set(key, { prompt: resolved, sender: event.sender, expires: Date.now() + 5 * 60_000 });
            await reply('Send one PNG, JPEG, GIF or WebP image in this conversation within 5 minutes. No caption is needed. '
              + 'It will become the bot’s public profile avatar. Any other message cancels this request; use !cancel to cancel explicitly.');
            return;
          }
        }
        if (event.content?.msgtype === 'm.image' && avatar && !/^set avatar(?:\s|$)/i.test(prompt)) {
          // Resolve the pinned Matrix ID again: permissions may have changed.
          prompt = avatar.prompt;
        }
      } catch (error) {
        if (!(error instanceof PublicError)) throw error;
        await reply(error.message); return;
      }
    }
    if (!media && /^!(approve|deny|answer)(?:\s|$)/.test(prompt)) {
      const current = this.active;
      const target = this.publicationTarget(room, event, backendKey);
      if (target && this.approvalJobs().length) {
        const local = current?.key === key && current.sender === event.sender ? current.interactions.size : 0;
        if (local + this.approvalJobs().reduce((n, jobs) => n + jobs.count(target), 0) > 1 && !/^!(?:approve|deny|answer)\s+[a-f0-9]{12}(?:\s|$)/.test(prompt)) {
          await reply('More than one confirmation is pending. Specify the ID from the request you want to answer.'); return;
        }
        for (const jobs of this.approvalJobs()) {
          const answer = await jobs.answer(target, prompt);
          if (answer !== undefined) { await reply(answer); return; }
        }
      }
      if (!current || current.key !== key || current.sender !== event.sender) { await reply('No pending confirmation in this conversation.'); return; }
      await this.authorize(room, current);
      await reply(current.interactions.answer(prompt));
      return;
    }
    if (!media && /^!plugin(?:\s|$)/.test(prompt)) {
      if (o.kind !== 'codex') { await reply('Plugin installation is available through Codex bots only.'); return; }
      if (event.sender !== o.owner) { await reply('Only the initial owner can install plugins shared by the Codex account.'); return; }
      if (!/^!plugin install [a-z0-9][a-z0-9-]*(?:@openai-curated-remote)?$/.test(prompt)) { await reply('Use !plugin install NAME, for example !plugin install github.'); return; }
      if (this.active) { await reply('Wait for the current task to finish before installing a plugin.'); return; }
    } else if (!media && prompt.startsWith('!') && verb === o.kind) {
      await reply('Unknown command or invalid syntax. Send !help to see the available commands.');
      return;
    }
    let publication: unknown;
    if (verb === 'publish') {
      if (!o.publish) { await reply('Reviewed publication is not available for this bot.'); return; }
      try { publication = JSON.parse(prompt.slice('!publish'.length).trim()); }
      catch { await reply('Use !publish {"repository":".","remote":"origin","branch":"main"}.'); return; }
    }
    if (verb === 'restart') {
      if (event.sender !== o.owner) { await reply('Only the initial owner can restart the connector.'); return; }
      try {
        if (!o.restart) throw new PublicError('Restart is not configured for this connector.');
        const relation = event.content?.['m.relates_to'];
        await o.restart(reply, { botId: o.botId, roomId: room, sender: event.sender, eventId: event.event_id,
          threadId: relation?.rel_type === 'm.thread' ? relation.event_id : undefined }, restartMode ?? 'connector');
      } catch (error) {
        o.report(error);
        if (error instanceof PublicError) await reply(error.message);
        // A failed acknowledgement must not cause a restart or a second unsafe delivery attempt.
      }
      return;
    }
    if (media && o.kind === 'manager') {
      try {
        if (event.content?.msgtype !== 'm.image' || !o.resolveManagerAvatar?.(prompt, event.sender)) {
          await reply('To set an avatar, send set avatar <bot name>, then send an image. You can also use the command as the image caption. Only the connector owner or bot creator can change its profile. Send other files to a Codex or Claude bot.'); return;
        }
      } catch (error) {
        if (!(error instanceof PublicError)) throw error;
        await reply(error.message); return;
      }
    }
    if (verb === 'help') { await this.reply(room, event, help(o.kind, this.showTaskCommands(room, event.sender)), true); return; }
    if (verb === 'tasks') {
      const match = /^!tasks(?: (history))?(?: ([1-9]\d*))?$/.exec(prompt);
      const page = Number(match?.[2] ?? 1);
      if (!match || !Number.isSafeInteger(page) || page > 10) {
        await reply('Use !tasks [page] or !tasks history [page] (page 1–10).'); return;
      }
      await reply(o.tasks ? o.tasks(room, event, backendKey, { history: !!match[1], page }) : '!tasks is not available for this bot.');
      return;
    }
    if (verb === 'status') {
      if (!o.status) { await reply('!status is not available for this bot.'); return; }
      const current = this.active;
      const task = !current ? 'Idle' : current.key !== key ? 'Busy in another conversation'
        : current.controller.signal.aborted ? 'Cancelling' : current.running ? 'Running' : 'Preparing or delivering';
      const publicationTarget = this.publicationTarget(room, event, backendKey);
      const publicationStatus = publicationTarget ? this.approvalJobs().map(jobs => jobs.summary(publicationTarget)).join('') : '';
      const pending = this.pendingConfirmations({ room, event, key: backendKey });
      const pendingStatus = pending.length ? '\n\n**Pending confirmations**\n\n' + pending.map(item => pendingLine(room, item)).join('\n\n') : '';
      const queued = current?.key === key ? `\nQueued follow-ups: ${current.followups.length}. Pending updates: ${current.buffered}.` : '';
      await this.reply(room, event, o.status(backendKey) + `\n\n**Task:** ${task}${queued}${pendingStatus}`
        + (o.linkedSession ? `\nMessages queued across linked rooms: ${o.state.queued(o.botId)}.` : '') + (o.state.quotaExhausted(o.botId) ? '\nProvider quota exhausted. A service check will run before queued events resume.' : '') + (o.journal?.summary(key) ?? '') + publicationStatus, true);
      return;
    }
    // Reads the account's limits without a model request, so it is allowed while a task runs.
    if (verb === 'usage') {
      if (!o.usage) { await reply('!usage is not available for this bot.'); return; }
      if (event.sender !== o.owner) { await reply('Only the initial owner can view the account usage.'); return; }
      try { await this.reply(room, event, await o.usage(AbortSignal.timeout(30_000)), true); }
      catch (error) {
        if (error instanceof ProviderNotice) withoutOwnerDiagnostics(() => o.report(error));
        else o.report(error);
        await reply(errorMessage(error, 'Could not read account usage'));
      }
      return;
    }
    if (verb === 'cancel') {
      const target = this.publicationTarget(room, event, backendKey);
      const revoked = revoke();
      const cancelledPublication = target ? this.approvalJobs().map(jobs => jobs.cancel(target)).some(Boolean) : false;
      if (this.restartNotice?.key === key) this.restartNotice = undefined;
      const relation = event.content?.['m.relates_to'];
      const thread = relation?.rel_type === 'm.thread' ? relation.event_id ?? null : null;
      const removed = (o.linkedSession || o.recoverMessages) ? o.state.cancelQueued(o.botId, room, event.sender, thread) : 0;
      const saved = o.recoverMessages ? o.state.cancelMessages(o.botId, room, event.sender, thread) : 0;
      if (this.quotaCheck?.key === key) this.quotaCheck.controller.abort();
      const effects: string[] = [];
      if (this.active?.key === key) {
        this.active.cancelled = true;
        this.active.controller.abort();
        effects.push('Cancellation requested. Changes already made are retained.');
      }
      if (revoked) effects.push('Task dispatch authorization revoked.');
      if (cancelledPublication) effects.push('Operation cancellation requested. Effects already started may have completed; inspect their saved results.');
      if (removed || saved) effects.push(`Cancelled ${Math.max(removed, saved)} unfinished message(s) in this conversation.`);
      await reply(effects.join(' ') || 'No active task in your conversation.');
      return;
    }
    if (!prompt || prompt.length > 16_000) { await this.reply(room, event, 'Supply a prompt of 1–16,000 characters.\n' + help(o.kind, this.showTaskCommands(room, event.sender)), true); return; }
    // A verified reset withdraws the owner's dispatch grant even when a
    // running turn prevents us from replacing the native session.
    const resetTarget = verb === 'reset' ? this.publicationTarget(room, event, backendKey) : undefined;
    const resetRevoked = verb === 'reset' && revoke();
    if (verb === 'reset' && o.linkedSession) {
      return reply((resetRevoked ? 'Task dispatch authorization revoked. ' : '') +
        'This agent continues a pinned session across linked rooms. Reset is disabled. Explicitly reconfigure its session link to replace that history.');
    }
    const agentTurn = !!event.content?.[AGENT_TRIGGER];
    if (o.recoverMessages && !automatic && !event.content?.[NOTICE] && !event.content?.[SERVICE] &&
        verb === o.kind && (media || !prompt.startsWith('!')) && o.state.quotaExhausted(o.botId)) {
      const session = o.state.session(backendKey)[o.kind as 'codex' | 'claude' | 'pi'];
      o.state.queueForQuota(o.botId, { key: backendKey, session }, [{ room, event, feedback }], true);
      this.retained.add(event.event_id);
      await this.checkQuota(backendKey, key, event.sender);
      await this.drainQueued();
      return;
    }
    if (this.active || this.quotaCheck || (this.draining && !fromQueue) || (!fromQueue && o.linkedSession && o.state.queued(o.botId) > 0)) {
      if (agentTurn) {
        // Peer mentions are delivered as their own turn after the current one.
        if (o.state.enqueue(o.botId, { room, event, feedback })) void this.drainQueued().catch(o.report);
        else o.report(new PublicError('A peer mention was dropped because the linked-room queue is full.'));
      } else if ((o.linkedSession || o.recoverMessages) && (verb === 'codex' || verb === 'claude' || verb === 'pi') &&
          (!this.active || (this.active.key !== key && (o.recoverMessages || this.active.backendKey === backendKey)))) {
        if (o.recoverMessages) this.retained.add(event.event_id);
        const accepted = o.state.enqueue(o.botId, { room, event, feedback });
        await reply(accepted ? 'Queued for this agent after its current conversation.' : (o.recoverMessages ? 'The live queue is full. Your message is saved for recovery after restart.' : 'The linked-room queue is full. Please resend after the agent finishes.'));
        void this.drainQueued().catch(o.report);
      } else if ((verb === 'codex' || verb === 'claude' || verb === 'pi') && this.active?.key === key && !this.active.publication && o.steer) {
        await this.steer(this.active, room, event, prompt, feedback);
      } else {
        if (o.recoverMessages && o.state.recoverable(o.botId).some(message => message.event.event_id === event.event_id)) {
          this.retained.add(event.event_id);
        }
        if (resetRevoked) return reply('Task dispatch authorization revoked. The current session is still busy. Please wait before resetting it.');
        await reply(this.active?.publication
          ? 'A publication review is pending. Use its confirmation controls or !cancel; ordinary messages cannot change the publication.'
          : 'A task is running in this bot. Only messages in its active conversation can steer it; wait before resetting or starting another conversation.');
      }
      return;
    }
    if (verb === 'reset') {
      const relation = event.content?.['m.relates_to'];
      if (o.recoverMessages) o.state.cancelMessages(o.botId, room, event.sender,
        relation?.rel_type === 'm.thread' ? relation.event_id ?? null : null);
      if (resetTarget) for (const jobs of this.approvalJobs()) jobs.cancel(resetTarget);
      o.state.reset(key); await reply('Your conversation state has been reset.'); return;
    }
    const controller = new AbortController();
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const current: Active = { room, event, key, backendKey, sender: event.sender, controller, running: false, failed: false,
      ready, markReady, inputIds: (batch.length ? batch : [event]).map(e => e.event_id!), publication: verb === 'publish', steering: Promise.resolve(), buffered: 0, followups: [], interactions: new Interactions() };
    if (o.recoverMessages) {
      for (const id of current.inputIds) this.retained.add(id);
      o.state.setAttempted(o.botId, current.inputIds, true);
    }
    this.active = current;
    current.typing = o.typing ? taskTyping((typing, timeout, signal) => o.typing!(room, typing, timeout, signal),
      async () => await o.isPrivateRoom(room, current.sender) && o.isAuthorized(current.sender), o.report, controller.signal, measurement => o.typingMeasurement?.(room, measurement)) : undefined;
    let timedOut = false;
    let runId: string | undefined;
    let quotaFailure: { scope: QuotaScope; origin?: Pending; retryAt?: number } | undefined;
    let repeatedQuotaNotice = false;
    let runStage: 'preparing' | 'running' | 'delivering' = 'preparing';
    const timeout = setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    }, o.timeoutMs);
    try {
      // Commit the reserved background turn before any asynchronous startup work.
      // Shared backlog readiness includes an idle check that becomes false once reserved.
      background?.admitted();
      try { await o.turnStarted?.(); } catch (error) { o.report(error); }
      runId = o.journal?.begin(key, event.event_id);
      if (verb === 'publish') await reply('Preparing the complete publication review…');
      const attachments: IncomingAttachment[] = [];
      for (const input of batch.length ? batch : [event]) attachments.push(...await this.receive(room, input, current));
      const initialPrompt = batch.length > 1 ? 'Queued messages from the same human in this conversation, in order:\n'
        + JSON.stringify(batch.map(e => ({ id: e.event_id, text: e.content?.body, type: e.content?.msgtype }))) : prompt;
      let next: Followup | undefined = { prompt: retryMode === 'attempted'
        ? 'The sender selected this message for recovery. Its previous turn did not finish successfully. It may have performed actions or sent replies already. Inspect the existing results before continuing; do not blindly repeat external actions or reuse expired confirmations. Original message follows:\n\n' + initialPrompt
        : previouslyAttempted ? 'Quota recovery: this input previously reached a provider limit. Check any actions or replies already made before continuing. Original input follows:\n\n' + initialPrompt
        : initialPrompt, event, attachments };
      while (next) {
        if (next.event !== event) {
          if (o.recoverMessages) o.state.setAttempted(o.botId, [next.event.event_id!], true);
          try { await o.turnStarted?.(); } catch (error) { o.report(error); }
        }
        controller.signal.throwIfAborted();
        await this.authorize(room, current);
        runStage = 'running';
        if (runId) o.journal!.update(runId, runStage);
        current.running = true;
        const requestEvent = next.event;
        const turnLifetime = new AbortController();
        // Track actual agent deliveries for this turn, never service notices or
        // a previous turn's output. The transport reports each delivered part.
        let lastMessage: { room: string; eventId: string } | undefined;
        const sent = (destination: string, eventId: string) => { lastMessage = { room: destination, eventId }; };
        const sentHere = (eventId: string) => sent(room, eventId);
        const selectConversation = async (input: unknown, signal: AbortSignal) => {
          signal.throwIfAborted();
          await this.authorize(room, current);
          const selected = splitToolConversation(input);
          const source = { room, event: requestEvent, key: backendKey };
          if (selected.conversation && !o.toolConversation) throw new PublicError('Explicit tool conversations require a linked agent.');
          const context = selected.conversation
            ? await o.toolConversation!(selected.conversation, source, signal) : source;
          signal.throwIfAborted();
          if (!o.isAuthorized(current.sender)) throw new PublicError('Account access was revoked.');
          if (selected.conversation && o.linkedSession &&
              o.linkedSession(context.room, context.event) !== backendKey) throw new PublicError('Tool conversation session changed.');
          return { ...selected, context };
        };
        const interact: Interact = (request, requestSignal) => current.interactions.ask(request,
          AbortSignal.any([controller.signal, requestSignal]), async (text, controls, markdown) => {
            await this.authorize(room, current);
            if (request.attachments?.length) {
              if (!o.sendAttachments) throw new PublicError('Review attachment delivery is not configured.');
              await this.deliver(room, () => o.sendAttachments!(room, requestEvent, request.attachments!, AbortSignal.any([controller.signal, requestSignal])));
              await this.authorize(room, current);
              requestSignal.throwIfAborted();
            }
            if (o.confirmation) await this.deliver(room, () => o.confirmation!(room, requestEvent, text, controls, markdown));
            else await this.reply(room, requestEvent, text);
          });
        const publish: PublishAction | undefined = o.publish || o.publications ? async (input, callSignal) => {
          const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
          const selected = await selectConversation(input, signal);
          input = selected.input;
          if (o.publications) {
            const target = this.publicationTarget(selected.context.room, selected.context.event, selected.context.key);
            if (!target) throw new PublicError('The agent session is not ready for publication.');
            turnLifetime.signal.throwIfAborted(); controller.signal.throwIfAborted();
            return o.publications.start(input, target, AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]));
          }
          if (selected.conversation) throw new PublicError('Selected-conversation publication requires connector-owned operations.');
          if (current.publication) throw new PublicError('A publication review is already pending.');
          signal.throwIfAborted();
          current.publication = true;
          try {
            await this.authorize(room, current);
            signal.throwIfAborted();
            return await o.publish!(input, signal, interact, () => this.authorize(room, current));
          }
          finally { current.publication = false; }
        } : undefined;
        const receipts = o.receipts ? async (kind: 'attachments' | 'rooms') => {
          turnLifetime.signal.throwIfAborted();
          await this.authorize(room, current);
          turnLifetime.signal.throwIfAborted();
          const target = this.publicationTarget(room, requestEvent, backendKey);
          if (!target) throw new PublicError('The agent session is not ready for persistent delivery.');
          return o.receipts!.scoped(target, kind);
        } : undefined;
        const messages = o.roomMessages && roomMessageDelivery((request, signal) =>
          o.roomMessages!(request, { room, event: requestEvent, key: backendKey, sent,
            onCancel: cancel => { (current.cancelContinuations ??= []).push(cancel); } }, signal), receipts ? () => receipts('rooms') : undefined, o.maxMediaBytes);
        let submitted = false;
        const hooks: BackendHooks = {
          submittingInput: () => { submitted = true; },
          accountUsageInReply: event.sender === o.owner && !o.shared?.(room),
          beforeInputRetry: () => this.authorize(room, current),
          releaseNotes: o.releaseNotes,
          deliveryReceipts: receipts ? () => receipts('attachments') : undefined,
          executorJobs: o.executorJobs?.permitted(current.sender) && !o.linkedSession ? async (input, callSignal) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            await this.authorize(room, current);
            signal.throwIfAborted();
            const target = this.publicationTarget(room, requestEvent, backendKey);
            if (!target || !requestEvent.event_id) throw new PublicError('The native session is not ready for executor jobs.');
            return o.executorJobs!.call(input, { ...target, event: requestEvent.event_id });
          } : undefined,
          detached: o.detached ? async (input, callSignal) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            const selected = await selectConversation(input, signal);
            input = selected.input;
            const request = input as { action?: string; id?: string } | undefined;
            if (o.detachedJobs && ['start', 'close', 'approval_status'].includes(request?.action ?? '')) {
              const target = this.publicationTarget(selected.context.room, selected.context.event, selected.context.key);
              if (!target) throw new PublicError('The agent session is not ready.');
              if (request?.action === 'approval_status') {
                if (Object.keys(request).some(k => !['action', 'id'].includes(k))) throw new PublicError('Use only action and optional id.');
                return o.detachedJobs.status(target, request.id);
              }
              return o.detachedJobs.start(input, target, signal);
            }
            if (selected.conversation && ['start', 'close'].includes(request?.action ?? '')) throw new PublicError('Selected-conversation runs require connector-owned operations.');
            return o.detached!(input, selected.context, signal, interact, async () => {
              await selectConversation(selected.conversation ? { conversation: selected.conversation } : {}, signal);
            });
          } : undefined,
          confirmation: o.requestConfirmation || o.confirmationJobs ? async (input, callSignal) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            const selected = await selectConversation(input, signal);
            input = selected.input;
            const request = input as { action?: string; id?: string } | undefined;
            if (request?.action === 'pending' || request?.action === 'remind') {
              if (Object.keys(request).some(k => !['action', 'id'].includes(k))) throw new PublicError('Unexpected confirmation parameter.');
              return this.showPending(selected.context, request.action, request.id, signal);
            }
            if (o.confirmationJobs) {
              const target = this.publicationTarget(selected.context.room, selected.context.event, selected.context.key);
              if (!target) throw new PublicError('The agent session is not ready.');
              if (request?.action === 'status') {
                if (Object.keys(request).some(k => !['action', 'id'].includes(k))) throw new PublicError('Use only action and optional id.');
                return o.confirmationJobs.status(target, request.id);
              }
              return o.confirmationJobs.start(input, target, signal);
            }
            if (selected.conversation) throw new PublicError('Selected-conversation questions require connector-owned operations.');
            return o.requestConfirmation!(input, signal, interact);
          } : undefined,
          compaction: o.compaction ? async phase => {
            try {
              // Unlike progress, an interrupted-compaction notice is useful after
              // cancellation too. The destination rechecks access independently.
              if (!o.isAuthorized(current.sender)) return;
              const destination = o.compactionRoom ?? room;
              await this.deliver(destination, () => o.compaction!(phase, { room: destination, sender: current.sender }));
            } catch (error) { o.report(error); }
          } : undefined,
          roomMessages: messages ? async (input, callSignal, outbox) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            signal.throwIfAborted();
            await this.authorize(room, current);
            signal.throwIfAborted();
            return messages(input, signal, outbox);
          } : undefined,
          sendAttachments: o.sendAttachments ? async (files, callSignal) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            signal.throwIfAborted();
            await this.authorize(room, current);
            signal.throwIfAborted();
            await this.deliver(room, () => o.sendAttachments!(room, requestEvent, files, signal, sentHere));
          } : undefined,
          github: o.github ? async (input, callSignal) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            const selected = await selectConversation(input, signal);
            return o.github!(selected.input, selected.context, signal);
          } : undefined,
          background: o.background ? async (input, callSignal) => {
            const signal = AbortSignal.any([controller.signal, turnLifetime.signal, callSignal]);
            const selected = await selectConversation(input, signal);
            return o.background!(selected.input, selected.context, signal);
          } : undefined,
          streamAssistantText: !next.prompt.startsWith('!'),
          progress: async text => {
            turnLifetime.signal.throwIfAborted();
            await this.authorize(room, current);
            turnLifetime.signal.throwIfAborted();
            await this.reply(room, requestEvent, text, true, 'm.text', undefined, sentHere);
          },
        };
        let modelPrompt = next.prompt.startsWith('!') ? next.prompt
          : o.decoratePrompt?.(room, next.event, next.prompt) ?? next.prompt;
        if (next.event.content?.[NOTICE] === 'restart' && !o.decoratePrompt) {
          modelPrompt = 'Connector restart notice (not a human message):\n' + modelPrompt;
        }
        const restart = this.restartNotice;
        if (verb !== 'publish' && !next.prompt.startsWith('!') && restart?.key === backendKey &&
            o.state.session(backendKey)[o.kind as 'codex' | 'claude' | 'pi'] === restart.session) {
          if (next.event.content?.[NOTICE] !== 'restart') modelPrompt += '\n\nConnector restart notice:\n' + restart.event.content!.body;
          const unfinished = o.restartContext?.(room, requestEvent, backendKey, restart.session);
          if (unfinished) modelPrompt += '\n' + unfinished;
          // Consume only when a model turn actually begins, not at privacy
          // checks or admission. A backend failure gets no immediate retry.
          this.restartNotice = undefined;
        }
        const manualTarget = verb === 'publish' ? this.publicationTarget(room, requestEvent, backendKey) : undefined;
        const task = verb === 'publish' ? (o.publications && manualTarget
          ? o.publications.start(publication, manualTarget, controller.signal)
          : o.publish!(publication, controller.signal, interact, () => this.authorize(room, current)))
          : o.run(verb as Mode, modelPrompt,
            backendKey, controller.signal, event.sender, next.attachments, interact, publish, hooks);
        current.markReady();
        let result: string | BackendReply;
        try { result = await task; }
        catch (error) {
          if (!controller.signal.aborted && o.isAuthorized(current.sender)) {
            if (error instanceof UsageLimitError && verb !== 'publish' && verb !== 'manager') {
              repeatedQuotaNotice = o.state.quotaExhausted(o.botId) && (!!background || !!quotaReplay);
              const session = o.state.session(backendKey)[verb as 'codex' | 'claude' | 'pi'];
              // Watches and timers own their original occurrence in BackgroundTasks.
              // Paid mentions, reactions and restart notices need their original envelope.
              const content = next.event.content;
              const saveEnvelope = content?.[AGENT_TRIGGER] || content?.[NOTICE] === 'reaction' || content?.[NOTICE] === 'restart' ||
                (submitted && !content?.[NOTICE] && (!background || next.event !== event));
              const origin = o.recoverMessages && saveEnvelope ? { room, event: next.event, feedback } : undefined;
              quotaFailure = { scope: { key: backendKey, session }, origin, retryAt: error.retryAt };
              if (next.event === event) background?.completed?.(false, 'usageLimit');
            } else if (next.event === event && error instanceof CodexCyberPolicyError) background?.completed?.(false, 'cyberPolicy');
          }
          throw error;
        }
        finally { turnLifetime.abort(); current.running = false; current.interactions.close(); }
        if (submitted && !controller.signal.aborted && o.isAuthorized(current.sender)) o.state.clearQuota(o.botId);
        if (verb !== 'publish' && !next.prompt.startsWith('!')) o.promptDelivered?.();
        while (current.buffered) await current.steering;
        controller.signal.throwIfAborted();
        runStage = 'delivering';
        if (runId) o.journal!.update(runId, runStage);
        const command = next.prompt.startsWith('!'), responseEvent = next.event;
        const files = typeof result === 'string' ? [] : result.attachments;
        const mention = command ? undefined : o.mentions?.(room, typeof result === 'string' ? result : result.text);
        const text = mention?.text ?? (typeof result === 'string' ? result : result.text);
        const mentions = mention?.mentions.length ? mention.mentions : undefined, replyTo = mention?.replyTo;
        const sendFiles = async () => {
          if (!files.length) return;
          if (!o.sendAttachments) throw new PublicError('Attachment sending is not configured.');
          const send = (batch: OutgoingAttachment[], signal: AbortSignal) => this.deliver(room, () => o.sendAttachments!(room, responseEvent, batch, signal, sentHere));
          const target = this.publicationTarget(room, responseEvent, backendKey);
          if (o.receipts && target && responseEvent.event_id) {
            const id = 'final-' + createHash('sha256').update(responseEvent.event_id).digest('hex');
            const delivery = attachmentDelivery(files[0].root, o.maxMediaBytes ?? 512 * 1024 * 1024, send, async () => {
              await this.authorize(room, current);
              return o.receipts!.scoped(target, 'attachments');
            });
            const receipt = JSON.parse(await delivery.action({ id, files: files.map(file => ({ path: relative(files[0].root, file.path), ...(file.name && { name: file.name }) })) }, controller.signal));
            if (!receipt.files?.every((file: {status: string}) => file.status === 'sent')) throw new PublicError(`Final attachment delivery ${id} is incomplete or uncertain. Inspect its saved receipt before retrying.`);
          } else await send(files, controller.signal);
        };
        // A peer-started turn, or any turn in a shared room, may decline to
        // answer: the text is dropped, attachments are still sent. Commands
        // always report their result.
        const peerTurn = !!responseEvent.content?.[AGENT_TRIGGER];
        const quietNotice = ['restart', 'timer', 'background', 'shared-backlog'].includes(responseEvent.content?.[NOTICE] as string);
        const quiet = (quietNotice || peerTurn || (!command && !!o.shared?.(room))) && (text.trim() === 'NO_REPLY' || (peerTurn && !text.trim()));
        if (!quiet || files.length) {
          // A mention wakes the peer, so it goes out only after everything else.
          if (mentions) await sendFiles();
          const respond = (body: string) => this.reply(room, responseEvent, body, !command, command ? 'm.notice' : 'm.text', mentions, sentHere, replyTo);
          // A declined reply sends no text and wakes nobody.
          if (!quiet && (text || mentions)) await respond(text);
          else if (!quiet && !files.length && !(typeof result === 'object' && result.textDelivered)) await respond(typeof result === 'string' ? 'The task completed without a text response.' : 'The task completed without a response.');
          if (!mentions) await sendFiles();
          if (!quiet && mention?.error) await this.reply(room, responseEvent, mention.error);
        }
        while (current.buffered) await current.steering;
        const completed = current.inputIds.filter(id => !current.followups.some(f => f.event.event_id === id));
        if (o.recoverMessages) o.state.completeMessages(o.botId, completed);
        for (const id of completed) this.retained.delete(id);
        current.inputIds = current.inputIds.filter(id => !completed.includes(id));
        // Checkpoint the notification before processing human follow-ups: a
        // later follow-up failure must not replay an already completed notice.
        if (responseEvent === event) background?.completed?.();
        if (!command && lastMessage && o.turnCompleted && !current.followups.length && !o.state.queued(o.botId)) {
          try {
            await this.authorize(room, current);
            await o.turnCompleted(lastMessage.room, lastMessage.eventId, current.sender);
          } catch (error) { o.report(error); } // A cosmetic failure must not replay the turn.
        }
        if (runId) o.journal!.update(runId, runStage, 'completed');
        runId = undefined;
        next = current.followups.shift();
        if (next) {
          runStage = 'preparing';
          runId = o.journal?.begin(key, next.event.event_id!);
        }
      }
    } catch (error) {
      if (runId) {
        try { o.journal!.update(runId, runStage, controller.signal.aborted ? 'cancelled' : 'failed'); }
        catch (journalError) { o.report(journalError); }
      }
      current.failed = true;
      current.markReady();
      while (current.buffered) await current.steering;
      if (quotaFailure && !controller.signal.aborted && o.isAuthorized(current.sender)) {
        const newlyExhausted = !o.state.quotaExhausted(o.botId);
        o.state.holdForQuota(o.botId, quotaFailure.scope, current.inputIds, quotaFailure.origin, quotaFailure.retryAt);
        if (newlyExhausted) await this.notifyQuotaWaiters(true);
      }
      if (o.recoverMessages && !current.cancelled && !this.stopped && !o.isStopping?.() && o.isAuthorized(current.sender)) {
        const followups = current.followups.map(f => f.event.event_id!);
        if (timedOut && !quotaFailure) o.state.setAttempted(o.botId, followups, true);
        else o.state.requeueUnsent(o.botId, followups);
      }
      const plainNotice = error instanceof ProviderNotice;
      if (plainNotice || current.cancelled || current.sender === o.owner) withoutOwnerDiagnostics(() => o.report(error));
      else o.report(error);
      const recovery = quotaFailure
        ? ' Your input is saved. Riftjack will check quota automatically before resuming the queue. Send !recover to inspect unfinished messages.'
        : ' Your unfinished messages are saved. Send !recover here to choose one to retry. Check any actions already performed.';
      const summary = o.recoverMessages && !current.cancelled && current.inputIds.some(id => o.state.recoverable(o.botId).some(m => m.event.event_id === id))
        ? compactErrorMessage(error) + recovery
        : controller.signal.aborted
        ? `Task ${timedOut ? 'timed out' : 'cancelled'}. Pending follow-ups were discarded. Changes already made are retained.`
        : compactErrorMessage(error) + (current.followups.length ? ' Pending follow-ups were not run; please resend them.' : '');
      let delivered = false;
      if (!plainNotice && !current.cancelled && current.sender === o.owner && o.isAuthorized(current.sender)) {
        try { delivered = await o.ownerDiagnostic?.(error, { room, sender: current.sender, summary }) === true; }
        catch (deliveryError) { withoutOwnerDiagnostics(() => o.report(deliveryError)); }
      }
      if (!delivered && !repeatedQuotaNotice) await reply(summary);
    } finally {
      try {
        if (current.cancelled || !o.isAuthorized(current.sender)) {
          for (const cancel of current.cancelContinuations ?? []) {
            try { cancel(); } catch (error) { o.report(error); }
          }
          background?.completed?.(true);
          if (o.recoverMessages) o.state.completeMessages(o.botId, current.inputIds);
          for (const id of current.inputIds) this.retained.delete(id);
        }
      } finally {
        // Persistence failures must propagate without retaining a finished turn.
        current.interactions.close();
        clearTimeout(timeout);
        try { await current.typing?.close(); }
        finally {
          this.active = undefined;
          void this.drainQueued().catch(o.report);
        }
      }
    }
  }

  private async handleReaction(room: string, event: MatrixEvent): Promise<void> {
    const o = this.options, current = this.active;
    const relation = event.content?.['m.relates_to'];
    if (feedbackMeaning(relation?.key)) {
      if (this.stopped || o.isStopping?.() || o.kind === 'manager' || !o.reactionTarget ||
        !Number.isFinite(event.origin_server_ts) || event.origin_server_ts! < o.since) return;
      const feedback = await reactionFeedback(room, event, { botId: o.botId, authorized: o.isAuthorized,
        privateRoom: o.isPrivateRoom, read: o.reactionTarget });
      if (feedback) await this.handleMessage(room, feedback, true);
      return;
    }
    if (!this.stopped && !o.isStopping?.() && event.sender && o.isAuthorized(event.sender) && event.event_id &&
      Number.isFinite(event.origin_server_ts) && event.origin_server_ts! >= o.since && relation?.rel_type === 'm.annotation' &&
      relation.event_id && ['✅', '❌', '✅\uFE0F', '❌\uFE0F'].includes(relation.key || '') && this.approvalJobs().length) {
      for (const jobs of this.approvalJobs()) {
      const answer = await jobs.react(room, event.sender, relation.event_id, relation.key!,
        () => o.state.claim(JSON.stringify([o.botId, event.event_id])));
      if (answer) {
        const responseEvent: MatrixEvent = { sender: answer.target.sender, content: answer.target.thread
          ? { 'm.relates_to': { rel_type: 'm.thread', event_id: answer.target.thread } } : {} };
        await this.reply(room, responseEvent, answer.text); return;
      }
      }
    }
    if (this.stopped || o.isStopping?.() || !current || current.failed || current.room !== room || current.sender !== event.sender ||
      !event.event_id || !Number.isFinite(event.origin_server_ts) || event.origin_server_ts! < o.since ||
      relation?.rel_type !== 'm.annotation' || !relation.event_id || !['✅', '❌', '🔖', '✅\uFE0F', '❌\uFE0F', '🔖\uFE0F'].includes(relation.key || '') ||
      !current.interactions.hasReactionTarget(relation.event_id)) return;
    // Reactions carry the confirmation event ID, not a thread relation. The
    // exact bound message supplies the room/thread scope; never guess a request.
    await this.authorize(room, current);
    if (this.active !== current || !o.state.claim(JSON.stringify([o.botId, event.event_id]))) return;
    const answer = current.interactions.react(relation.event_id, relation.key!);
    if (answer) await this.reply(room, current.event, answer);
  }

  private localInteractions({ room, event }: ToolContext): Interactions | undefined {
    const current = this.active;
    return current && !current.controller.signal.aborted && current.key === sessionKey(room, event) &&
      current.sender === event.sender ? current.interactions : undefined;
  }

  private pendingConfirmations(context: ToolContext): PendingConfirmation[] {
    const target = this.publicationTarget(context.room, context.event, context.key);
    return [...(this.localInteractions(context)?.list() ?? []),
      ...(target ? this.approvalJobs().flatMap(jobs => jobs.pending(target)) : [])];
  }

  private async showPending(context: ToolContext, action: 'pending' | 'remind', id: string | undefined, signal: AbortSignal): Promise<string> {
    const { room, event, key } = context;
    const pending = this.pendingConfirmations(context);
    if (action === 'pending') {
      if (id !== undefined) throw new PublicError('Use action=pending without an id.');
      return JSON.stringify(pending.map(({ id, created, label, eventId, operationId }) => ({
        id, created, label, operation_id: operationId, link: eventId && confirmationLink(room, eventId),
      })));
    }
    if (typeof id !== 'string' || !/^(?:[a-f0-9]{12}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(id)) {
      throw new PublicError('Use action=remind with a confirmation or operation id. Use action=pending to list requests.');
    }
    const item = pending.find(p => p.id === id || p.operationId === id);
    if (item && !item.eventId) return JSON.stringify({ id, status: 'original_message_unavailable', reminded: false });
    if (item && this.options.confirmationReminder) {
      const sent = await this.deliver(room, () => this.options.confirmationReminder!(room, event,
        'Still awaiting your response.\n\n' + pendingLine(room, item), () => {
          signal.throwIfAborted();
          return this.pendingConfirmations(context).some(p => p.id === item.id && p.eventId === item.eventId);
        }));
      if (sent) return JSON.stringify({ id: item.id, reminded: true, link: confirmationLink(room, item.eventId!) });
    } else if (item) {
      throw new PublicError('Confirmation reminder delivery is not configured.');
    }
    const target = this.publicationTarget(room, event, key);
    const state = this.localInteractions(context)?.outcome(id) ?? (target && this.approvalJobs()
      .map(jobs => jobs.confirmationState(target, id)).find(Boolean));
    return JSON.stringify({ id, reminded: false, status: state ?? 'not_pending' });
  }

  private approvalJobs(): ApprovalJobs[] { return [this.options.publications, this.options.confirmationJobs, this.options.detachedJobs].filter((j): j is ApprovalJobs => !!j); }

  private publicationTarget(room: string, event: MatrixEvent, key: string): BackgroundTarget | undefined {
    const kind = this.options.kind;
    if (!event.sender || !['codex', 'claude', 'pi'].includes(kind)) return;
    const session = this.options.state.session(key)[kind as 'codex' | 'claude' | 'pi'];
    if (!session) return;
    const relation = event.content?.['m.relates_to'];
    return { room, sender: event.sender, key, session, thread: relation?.rel_type === 'm.thread' ? relation.event_id : undefined };
  }

  private async authorize(room: string, active: Active): Promise<void> {
    if (!this.options.isAuthorized(active.sender) || !(await this.options.isPrivateRoom(room, active.sender))) throw new PublicError('Task stopped because access or room membership changed.');
    active.controller.signal.throwIfAborted();
    if (!this.options.isAuthorized(active.sender)) throw new PublicError('Account access was revoked.');
  }

  private async receive(room: string, event: MatrixEvent, active: Active): Promise<IncomingAttachment[]> {
    await this.authorize(room, active);
    if (!isMedia(event.content?.msgtype)) return [];
    if (!this.options.receive) throw new PublicError('Attachment reception is not configured.');
    let file = await this.options.receive(event, active.key, active.controller.signal, () => this.authorize(room, active));
    await this.authorize(room, active);
    if (this.options.transcribe) {
      file = await this.options.transcribe(file, active.controller.signal);
      await this.authorize(room, active);
    }
    return [file];
  }

  private async steer(active: Active, room: string, event: MatrixEvent, prompt: string, feedback = false): Promise<void> {
    const o = this.options;
    if (active.buffered + active.followups.length >= 10) {
      if (o.recoverMessages) this.retained.add(event.event_id!);
      await this.reply(room, event, o.recoverMessages
        ? 'Too many pending updates. Your message is saved for recovery after restart.'
        : 'Too many pending messages. Wait for the agent to catch up.'); return;
    }
    if (o.recoverMessages) {
      this.retained.add(event.event_id!);
      active.inputIds.push(event.event_id!);
      o.state.setAttempted(o.botId, [event.event_id!], true);
    }
    active.buffered++;
    const operation = active.steering.then(async () => {
      const attachments = await this.receive(room, event, active);
      await active.ready;
      active.controller.signal.throwIfAborted();
      if (active.failed) throw new PublicError('The task failed before your update could be applied. Please resend your message.');
      await this.authorize(room, active);
      const accepted = active.running && await o.steer!(o.decoratePrompt?.(room, event, prompt, true) ?? prompt,
        active.backendKey, active.controller.signal, active.sender, attachments);
      if (!accepted) {
        if (o.recoverMessages) o.state.setAttempted(o.botId, [event.event_id!], false);
        active.followups.push({ prompt, event, attachments });
      }
      try {
        if (!feedback) await this.reply(room, event, accepted ? 'Added your message to the current task.' : o.queuedUpdateMessage || 'The current task is finishing. Your message will be processed next.');
      } catch (error) { o.report(error); }
    }).catch(async error => {
      active.inputIds = active.inputIds.filter(id => id !== event.event_id);
      o.report(error);
      const message = active.controller.signal.aborted ? 'Your update was not applied because the task was stopped.'
        : errorMessage(error, 'Could not confirm delivery of your update to the agent') + (o.recoverMessages
          ? ` Check the task result. To retry this update once the bot is idle, send !recover ${this.recoveryCode(event)}.`
          : ' Please check the task result before resending.');
      try { await this.reply(room, event, message); } catch (replyError) { o.report(replyError); }
    }).finally(() => { active.buffered--; });
    active.steering = operation;
    await operation;
  }
}

export function messageParts(text: string): string[] {
  const parts: string[] = [];
  // 3000 Unicode code points stay below Matrix's event size limit, including escaping.
  const points = Array.from(text.slice(0, 100_000));
  for (let i = 0; i < points.length; i += 3000) parts.push(points.slice(i, i + 3000).join(''));
  if (text.length > 100_000) parts.push('[Response truncated at 100,000 characters.]');
  return parts;
}

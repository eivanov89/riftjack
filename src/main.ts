import { CasePublications } from './case-publications.js';
import { bindCaseNotices, CaseHandoffs } from './case-handoffs.js';
import { publishVerifiedTask } from './publish.js';
import { loadTaskPolicies } from './task-policy.js';
import { TaskWorkflows } from './task-workflows.js';
import { ExecutorJobs } from './executor-jobs.js';
import { executorFileOutsideWorkspace, loadExecutorClients } from './executor-clients.js';
import { matrixSdkLogger } from './matrix-sdk-logger.js';
import { configureHostDiagnostics, configureOwnerDiagnostics, diagnosticOperation, reportDiagnostic, transportConfiguration } from './diagnostics.js';
import { linkedToolConversation } from './tool-conversation.js';
import { installMatrixTransport } from './matrix-transport.js';
import { DeliveryReceipts } from './delivery-receipts.js';
import type { ApprovalJobOptions } from './approval-jobs.js';
import { createConfirmationJobs, createRunApprovalJobs } from './decision-jobs.js';
import { PublicationJobs } from './publication-jobs.js';
import { DetachedRuns } from './detached-runs.js';
import { restartContext } from './restart-context.js';
import { StartupVersion } from './startup-version.js';
import { requestConfirmation } from './confirmation-mcp.js';
import { checkPi } from './pi-backend.js';
import { matrixTyping } from './matrix-typing.js';
import { GitHubSubscriptions, githubReader, loadGitHubPolicies } from './github-subscriptions.js';
import { linkedRoomMessages, roomMessageDelivery } from './room-messages.js';
import { sendCompactionNotice } from './compaction-notices.js';
import { DiagnosticDelivery } from './diagnostic-delivery.js';
import { OwnerDiagnosticDelivery } from './owner-diagnostics.js';
import { withEngineSettings } from './engine-settings.js';
import { parseBotSettingsRequest, manageBotSettings, showBotOptions } from './bot-settings.js';
import { BackgroundTasks, handoffNotice } from './background-tasks.js';
import { RunJournal } from './run-journal.js';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { InstanceBusyError, lockInstance } from './instance-lock.js';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { botStatus } from './bot-status.js';
import { publicationForRequest, publicationPolicyLoader } from './publication-grant.js';
import { operatorFileOutsideWorkspace } from './operator-file.js';
import { requestPullRequest } from './pull-request.js';
import { requestPublish } from './publish.js';
import { MatrixClient, SimpleFsStorageProvider, RustSdkCryptoStorageProvider, LogService, LogLevel } from '@vector-im/matrix-bot-sdk';
import { StoreType } from '@matrix-org/matrix-sdk-crypto-nodejs';
import { loadConfig, type Config } from './config.js';
import { State } from './state.js';
import { TurnReaction } from './turn-reaction.js';
import { prepareWorkerReply } from './worker-replies.js';
import { WorkerBridge, workerTaskAllowed, workerInitiative } from './worker-bridge.js';
import { WorkerMatrixClient } from './worker-matrix-client.js';
import { MessageMatrixClient } from './message-matrix-client.js';
import { RateLimitedMatrixClient } from './rate-limited-matrix-client.js';
import { WorkerQueue } from './worker-queue.js';
import { WorkerService } from './worker-service.js';
import { WorkerServer } from './worker-server.js';
import { Bridge, sessionKey, SERVICE, type MatrixEvent } from './bridge.js';
import { replyContent, replyRelation } from './message-format.js';
import { inlineCode, markdownText, managerBotList } from './manager-format.js';
import { createMatrixUser, parseUserCreation } from './matrix-users.js';
import { isPrivateRoom } from './private-room.js';
import { PeerDiscovery } from './peer-discovery.js';
import { SharedBacklog } from './shared-backlog.js';
import { ConversationLinks, mentionText } from './conversation-links.js';
import { sendConfirmation } from './confirmation-message.js';
import { createBackend } from './backends.js';
import { checkTaskBranchHelper, taskBranchAction } from './task-branch.js';
import { Accounts, parseManagerRequest, provision, PublicError, type Account } from './accounts.js';
import { errorMessage } from './errors.js';
import { Access, parseAccessRequest } from './access.js';
import { manageBotAccess, parseBotAccessRequest } from './bot-access.js';
import { BotInvitations } from './bot-invitations.js';
import { MatrixMedia } from './media.js';
import { AudioTranscriber } from './audio-transcription.js';
import { AudioConfigurationWarnings } from './audio-notice.js';
import { CONFIG_EXIT_CODE, RestartController } from './restart.js';
import { RestartNotice } from './restart-notice.js';
import { checkClaude, claudeUsage } from './claude-backend.js';
import { formatClaudeUsage } from './claude-usage.js';
import { codexUsage } from './codex-usage.js';
import { SshTunnel } from './ssh-tunnel.js';
import { ensureDeviceIdentity } from './device-identity.js';
import { configForWorkspace, creationWorkspace, resolveWorkspace } from './workspace.js';
import { MANAGER_HELP } from './manager-help.js';
import { resolveProfileTarget, parseProfileRequest, updateBotProfile } from './bot-profile.js';
import type { SupervisorMessage } from './supervisor.js';

process.umask(0o077);
// The supervisor's IPC channel must not keep a failed connector alive.
process.channel?.unref();
const notifySupervisor = (message: SupervisorMessage) => { process.send?.(message, undefined, undefined, () => {}); };
let tunnel: SshTunnel | undefined;
let matrixTransport: ReturnType<typeof installMatrixTransport> | undefined;
let stopConnector: ((code: number) => void) | undefined;

function diagnostics(error: unknown, operation = 'connector', bot?: string) {
  reportDiagnostic(error, { operation, bot });
}

function botDirectory(dataDir: string, id: string) {
  return join(dataDir, 'bots', createHash('sha256').update(id).digest('hex'));
}

function savedWorkspaces(config: Config, accounts: readonly Account[]) {
  const roots = new Set([config.workspace]);
  for (const account of accounts) {
    if (!account.workspace) continue;
    try { roots.add(resolveWorkspace(account.workspace, config.workspace)); }
    catch (error) { if (!(error instanceof PublicError)) throw error; }
  }
  return [...roots];
}

function configuredLinks(config: Config, accounts: Accounts, state: State, executorPolicies: ReturnType<typeof loadExecutorClients>, handoffs?: CaseHandoffs) {
  const local = accounts.list();
  const links = new ConversationLinks(join(config.dataDir, 'conversation-links.json'),
    join(config.dataDir, 'shared-room-history.json'), local, state, config.owner);
  const disabledWorkers = config.workerPort ? [] : local.filter(account => account.kind === 'grok').map(account => account.userId);
  const executionRooms = new Set([...executorPolicies].flatMap(([bot, policy]) =>
    links.agent(bot) ? [] : [...policy.routes.values()].map(route => route.room)));
  handoffs?.validateEvidence(links, { disabledWorkers, executionRooms });
  handoffs?.validateParticipants((id, room) => {
    const account = local.find(a => a.userId === id);
    return !!account && ['codex', 'claude', 'pi'].includes(account.kind) && !!links.agent(id) && !!links.room(id, room);
  });
  return { links, executionRooms };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !['--check-config', '--check-claude', '--bootstrap-codex', '--bootstrap-claude', '--bootstrap-grok', '--bootstrap-pi'].includes(arg))) {
    console.error('Use no arguments to start, or one of: --check-config, --check-claude, --bootstrap-codex, --bootstrap-claude, --bootstrap-grok, --bootstrap-pi.');
    process.exitCode = CONFIG_EXIT_CODE;
    return;
  }
  let config: Config;
  let handoffs: CaseHandoffs | undefined;
  let taskPolicies: ReturnType<typeof loadTaskPolicies>;
  let executorPolicies: ReturnType<typeof loadExecutorClients>;
  let loadPolicy: ReturnType<typeof publicationPolicyLoader>;
  const publicationPolicies = new Map<string, ReturnType<typeof loadPolicy>>();
  const protectedPublicationFiles = new Set<string>();
  let githubPolicies: ReturnType<typeof loadGitHubPolicies>;
  try {
    config = loadConfig();
    const accountFile = join(config.dataDir, 'accounts.json');
    handoffs = CaseHandoffs.load(config.dataDir);
    const saved = existsSync(accountFile) ? new Accounts(accountFile).list() : [];
    const roots = savedWorkspaces(config, saved);
    for (const workspace of roots) {
      handoffs?.assertOutsideWorkspace(workspace);
      if (config.executorClientsFile) executorFileOutsideWorkspace(config.executorClientsFile, workspace);
      if (config.taskBranchHelper) checkTaskBranchHelper(config.taskBranchHelper, workspace);
      if (config.taskContinuationFile) {
        operatorFileOutsideWorkspace(config.taskContinuationFile, workspace, 'TASK_CONTINUATION_FILE');
        operatorFileOutsideWorkspace(join(config.dataDir, 'bots'), workspace, 'Task journals');
      }
    }
    loadPolicy = publicationPolicyLoader(config.dataDir, roots);
    for (const file of loadPolicy().files) protectedPublicationFiles.add(file);
    for (const account of saved) {
      const policy = loadPolicy(botDirectory(config.dataDir, account.userId));
      publicationPolicies.set(account.userId, policy);
      for (const file of policy.files) protectedPublicationFiles.add(file);
    }
    taskPolicies = loadTaskPolicies(config.taskContinuationFile, config.workspace);
    executorPolicies = loadExecutorClients(config.executorClientsFile, config.workspace);
    if (args[0] === '--check-config' && handoffs?.evidenceEnabled) {
      configuredLinks(config, new Accounts(accountFile), new State(join(config.dataDir, 'sessions.json')), executorPolicies, handoffs);
    }
    githubPolicies = loadGitHubPolicies(config.githubSubscriptionsFile, config.workspace);
  } catch (error) { console.error((error as Error).message); process.exitCode = CONFIG_EXIT_CODE; return; }
  notifySupervisor({ type: 'connector-config', dataDir: config.dataDir });
  if (process.argv.includes('--check-config')) {
    if (config.audioTranscriptionWarning) console.warn(config.audioTranscriptionWarning);
    console.log('Configuration is valid. No network requests were made.'); return;
  }
  if (process.argv.includes('--check-claude')) { await checkClaude(config); console.log('Claude Code supports the required CLI options and reports a Claude account login. No model request was made.'); return; }
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  try { lockInstance(config.dataDir); }
  catch (error) {
    // Contention is not a crash: do not retry or roll back the running code.
    if (!(error instanceof InstanceBusyError)) throw error;
    console.error(error.message);
    process.exitCode = CONFIG_EXIT_CODE;
    return;
  }
  configureHostDiagnostics(join(config.dataDir, 'diagnostics'));
  const startupVersion = new StartupVersion(join(config.dataDir, 'startup-version.json'));
  const transport = installMatrixTransport(config.matrixHttpVersion, [config.homeserver, config.adminUrl], undefined, reportDiagnostic);
  matrixTransport = transport;
  console.log(JSON.stringify({ time: new Date().toISOString(), ...transportConfiguration(config.matrixHttpVersion, config.homeserver, config.adminUrl, !!config.sshTunnel, process.env) }));
  if (config.sshTunnel) tunnel = new SshTunnel(config.sshTunnel, { report: message => console.log(message),
    diagnostic: record => console.error(JSON.stringify({ time: new Date().toISOString(), event: 'ssh-tunnel', ...record })) });
  const accounts = new Accounts(join(config.dataDir, 'accounts.json'));
  const checkPublicationWorkspace = (workspace: string) => {
    for (const file of protectedPublicationFiles) operatorFileOutsideWorkspace(file, workspace, 'Publication policy files');
  };
  const audioWarnings = new AudioConfigurationWarnings();
  let audio = config.audioTranscription ? new AudioTranscriber(config.audioTranscription) : undefined;
  const checkAudio = (candidate: Config) => {
    if (candidate.audioTranscriptionWarning) {
      audio = undefined;
      audioWarnings.add(candidate.audioTranscriptionWarning, candidate.audioTranscriptionError);
      console.warn(candidate.audioTranscriptionWarning);
    }
  };
  checkAudio(config);
  // Check every saved workspace before any bot can invoke the shared recognizer.
  for (const account of accounts.list()) {
    try { checkAudio(configForWorkspace(config, account.workspace)); }
    catch { /* Invalid workspace is reported by startAccount; unrelated bots can still start. */ }
  }
  const access = new Access(join(config.dataDir, 'allowed-users.json'), config.owner);
  if (process.argv.includes('--bootstrap-codex') || process.argv.includes('--bootstrap-claude') || process.argv.includes('--bootstrap-grok') || process.argv.includes('--bootstrap-pi')) {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      void Promise.all([tunnel?.stop(), transport.destroy()]).finally(() => process.exit(0));
    });
    tunnel?.start();
    try {
      if (process.argv.includes('--bootstrap-grok') && !config.workerPort) throw new PublicError('Set WORKER_PORT before creating Grok bots.');
      const kinds = process.argv.includes('--bootstrap-pi') ? ['manager', 'pi'] as const : process.argv.includes('--bootstrap-grok') ? ['manager', 'grok'] as const : process.argv.includes('--bootstrap-claude') ? ['manager', 'claude'] as const : ['manager', 'codex'] as const;
      if (process.argv.includes('--bootstrap-pi')) await checkPi(config, AbortSignal.timeout(15000));
      if (process.argv.includes('--bootstrap-claude')) await checkClaude(config);
      for (const kind of kinds) {
        if (accounts.list().some(a => a.kind === kind)) continue;
        await tunnel?.waitUntilReady();
        const account = await provision(config, kind, kind === 'pi' ? 'Pi' : kind === 'manager' ? 'Bot Manager' : kind === 'claude' ? 'Claude' : kind === 'grok' ? 'Grok' : 'Codex', undefined, transport.fetch);
        accounts.add(account);
        console.log('Created ' + kind + ': ' + account.userId);
      }
      console.log('Initial accounts saved. Start the connector to bring them online and receive DM invitations.');
    } finally { await Promise.all([tunnel?.stop(), transport.destroy()]); }
    return;
  }
  if (!accounts.list().length) throw new PublicError('No bot accounts configured. Run bootstrap:codex, bootstrap:claude, bootstrap:pi or bootstrap:grok first (see README).');

  LogService.setLevel(LogLevel.WARN);
  LogService.setLogger(matrixSdkLogger());
  const state = new State(join(config.dataDir, 'sessions.json'));
  const { links, executionRooms } = configuredLinks(config, accounts, state, executorPolicies, handoffs);
  const caseTasks = CasePublications.load(config.dataDir,savedWorkspaces(config,accounts.list()),handoffs,bot => {
    const a = links.agent(bot);
    if (!a || a.owner !== access.owner || !access.has(a.owner,bot)) return;
    return {bot,room:a.home,sender:a.owner,thread:a.thread,session:a.session,key:links.key(bot,a.home,{sender:a.owner})};
  });
  handoffs?.startEvidence();
  const clients = new Map<string, { client: MatrixClient; bridge: Bridge | WorkerBridge; ownerDiagnostics: OwnerDiagnosticDelivery; privateRoom: (room: string, sender: string) => Promise<boolean> }>();
  const workerServer = new WorkerServer(undefined, () => startupVersion.releaseNotes);
  const workers = new Map<string, WorkerService>();
  const discoveries = new Map<string, PeerDiscovery>();
  const discoveryTimer = setInterval(() => { for (const [bot, discovery] of discoveries) void diagnosticOperation({ operation: 'discovery.pump', bot }, () => discovery.pump()).catch(error => diagnostics(error, 'discovery.pump', bot)); }, 30_000);
  discoveryTimer.unref();
  const startupId = randomBytes(16).toString('hex');
  const githubPumps = new Map<string, () => Promise<void>>();
  const githubLifetime = new AbortController();
  const githubTimer = setInterval(() => { for (const [bot, pump] of githubPumps) void diagnosticOperation({ operation: 'github.pump', bot }, pump).catch(error => diagnostics(error, 'github.pump', bot)); }, 2000);
  githubTimer.unref();
  const backlogPumps = new Map<string, SharedBacklog>();
  const backlogTimer = setInterval(() => { for (const [bot, pump] of backlogPumps) void diagnosticOperation({ operation: 'shared.backlog', bot }, () => pump.pump()).catch(error => diagnostics(error, 'shared.backlog', bot)); }, 1000);
  backlogTimer.unref();
  const backgroundPumps = new Map<string, () => Promise<void>>();
  const backgroundTimer = setInterval(() => { for (const [bot, pump] of backgroundPumps) void diagnosticOperation({ operation: 'background.pump', bot }, pump).catch(error => diagnostics(error, 'background.pump', bot)); }, 1000);
  backgroundTimer.unref();
  const workerTimer = setInterval(() => { for (const [bot, worker] of workers) void diagnosticOperation({ operation: 'worker.deliver', bot }, () => worker.deliver()).catch(error => diagnostics(error, 'worker.deliver', bot)); }, 2000);
  workerTimer.unref();
  const botInvitations = new BotInvitations(join(config.dataDir, 'bot-dms.json'));
  const restartNotice = new RestartNotice(join(config.dataDir, 'restart-notice.json'));
  let notifyingRestart = false;
  let restartNoticeTimer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  let creating = false;
  let starting = true;
  let markFirstOnline!: () => void;
  const firstOnline = new Promise<void>(resolve => { markFirstOnline = resolve; });
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  type StartupResources = { client?: MatrixClient; bridge?: Bridge | WorkerBridge; queue?: WorkerQueue };
  const startingAccounts = new Map<string, StartupResources>();
  const diagnosticDelivery = new DiagnosticDelivery();
  if (config.ownerDiagnosticSummaries) {
    configureOwnerDiagnostics((error, context) => diagnosticDelivery.record(error, context),
      (error, context) => diagnosticDelivery.observeDeliveryRequest(error, context));
  }
  const diagnosticTimer = setInterval(() => {
    if (stopping || starting) return;
    void diagnosticDelivery.flush(async report => {
      const targets = accounts.list().sort((a, b) => Number(b.kind === 'manager') - Number(a.kind === 'manager'));
      for (const account of targets) {
        const started = clients.get(account.userId);
        const room = links.agent(account.userId)?.home ?? account.roomId;
        if (!started || !room) continue;
        const allowed = (target: string) => isPrivateRoom(started.client, target, account.userId, access.owner,
          sender => sender === access.owner && access.has(sender, account.kind === 'manager' ? undefined : account.userId));
        try { if (!await allowed(room)) continue; }
        catch (error) { diagnostics(error, 'diagnostics.access', account.userId); continue; }
        await started.ownerDiagnostics.send(report, room);
        return true;
      }
      return false;
    });
  }, 5000);
  diagnosticTimer.unref();
  const shutdown = (code: number, interruptTurns = false) => {
    if (stopping) return;
    stopping = true;
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    clearInterval(restartNoticeTimer);
    clearInterval(diagnosticTimer);
    configureOwnerDiagnostics(undefined);
    clearInterval(workerTimer); clearInterval(discoveryTimer);
    clearInterval(backlogTimer); clearInterval(backgroundTimer); clearInterval(githubTimer); githubLifetime.abort();
    let failed = false;
    const stop = async (component: string, action: () => unknown) => {
      try { await action(); }
      catch (error) {
        failed = true;
        try { diagnostics(new PublicError(`Could not stop ${component} during shutdown.`, { cause: error })); }
        catch { /* A logging failure must not interrupt the remaining cleanup. */ }
      }
    };
    // Active coding backends escalate termination after two seconds. Keep the
    // process alive long enough for those timers when interrupting a turn.
    const shutdownGraceMs = interruptTurns ? 3000 : 1500;
    const cleanup = [...clients, ...startingAccounts].flatMap(([bot, { client, bridge }]) => [
      stop(`bridge for ${bot}`, () => bridge?.stop()), stop(`client for ${bot}`, () => client?.stop()),
    ]);
    void Promise.all([...cleanup, stop('SSH tunnel', () => tunnel?.stop()),
      stop('Matrix transport', () => transport.destroy()), stop('worker', () => workerServer.stop()),
      new Promise(resolve => setTimeout(resolve, shutdownGraceMs))])
      .then(() => process.exit(failed ? 1 : code));
  };
  const restart = new RestartController({
    supported: process.env.MATRIX_CONNECTOR_SUPERVISED === '1',
    supervisorSupported: process.env.MATRIX_CONNECTOR_SUPERVISOR_RESTART === '1',
    transitioning: () => starting || startingAccounts.size > 0 || creating || stopping || notifyingRestart,
    busy: () => [...clients.values()].some(({ bridge }) => bridge.busy),
    shutdown, notice: restartNotice,
  });
  stopConnector = shutdown;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => shutdown(0));
  tunnel?.start();

  function retryStart(userId: string) {
    if (stopping) return;
    // Keep this timer referenced even when every bot is offline.
    const timer = setTimeout(async () => {
      retryTimers.delete(timer);
      if (stopping) return;
      if (restart.pending) { retryStart(userId); return; }
      const account = accounts.list().find(item => item.userId === userId);
      if (!account) return;
      await startAccount(account);
    }, 30_000);
    retryTimers.add(timer);
  }

  async function startAccount(account: Account) {
    if (clients.has(account.userId) || startingAccounts.has(account.userId)) return;
    if (stopping) return { error: new PublicError('Connector is shutting down.') };
    const resources: StartupResources = {};
    startingAccounts.set(account.userId, resources);
    try {
      await diagnosticOperation({ operation: 'bot.start', bot: account.userId }, () => connectAccount(account, resources));
      markFirstOnline();
    } catch (error) {
      clients.delete(account.userId); discoveries.delete(account.userId);
      githubPumps.delete(account.userId); backgroundPumps.delete(account.userId); backlogPumps.delete(account.userId);
      workers.delete(account.userId); workerServer.remove(account.userId);
      const cleanup = (component: string, stop: () => void) => {
        try { stop(); }
        catch (cause) {
          try { diagnostics(new PublicError(`Could not stop ${component} after startup failure for ${account.userId}.`, { cause })); }
          catch { /* Preserve the original startup error even if logging fails. */ }
        }
      };
      cleanup('bridge', () => resources.bridge?.stop());
      cleanup('client', () => resources.client?.stop());
      cleanup('worker queue', () => resources.queue?.close());
      retryStart(account.userId);
      diagnostics(error, 'bot.start', account.userId);
      return { error };
    } finally { startingAccounts.delete(account.userId); }
  }

  async function connectAccount(account: Account, resources: StartupResources) {
    // Startup phase durations, logged once the bot is online.
    const startedAt = performance.now(), phases: Record<string, number> = {};
    let phaseStart = startedAt;
    const phase = (name: string) => { const now = performance.now(); phases[name] = Math.round(now - phaseStart); phaseStart = now; };
    const botConfig = configForWorkspace(config, account.workspace);
    checkPublicationWorkspace(botConfig.workspace);
    handoffs?.assertOutsideWorkspace(botConfig.workspace);
    checkAudio(botConfig);
    const currentConfig = () => withEngineSettings(botConfig, accounts.list().find(a => a.userId === account.userId) ?? account);
    const backend = createBackend(currentConfig, state);
    const dir = botDirectory(config.dataDir, account.userId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const policySnapshot = publicationPolicies.get(account.userId) ?? loadPolicy(dir, savedWorkspaces(config, accounts.list()));
    publicationPolicies.set(account.userId, policySnapshot);
    for (const file of policySnapshot.files) protectedPublicationFiles.add(file);
    const publication = policySnapshot.forWorkspace(botConfig.workspace);
    const background = account.kind === 'codex' || account.kind === 'claude' || account.kind === 'pi' ? new BackgroundTasks(join(dir, 'background-tasks.json'), botConfig.workspace) : undefined;
    // Also reject owner configuration placed inside a separately assigned bot workspace.
    loadGitHubPolicies(config.githubSubscriptionsFile, botConfig.workspace);
    const githubPolicy = githubPolicies[account.userId];
    const detached = background && ['darwin', 'linux'].includes(process.platform) && botConfig.sandbox !== 'read-only' ? new DetachedRuns(join(botConfig.workspace, '.riftjack', 'runs', createHash('sha256').update(account.userId).digest('hex')), botConfig.workspace, {
      notify: (id, target, message) => background.notify(id, target, message, { group: id, progress: false }, 'Detached process result'),
    }, botConfig.detachedApproval) : undefined;
    const github = background ? new GitHubSubscriptions(join(dir, 'github-subscriptions.json'), githubPolicy, background,
      githubPolicy ? githubReader(githubPolicy) : undefined) : undefined;
    const journal = account.kind === 'codex' || account.kind === 'claude' ? new RunJournal(join(dir, 'run-journal.json')) : undefined;
    const storage = new SimpleFsStorageProvider(join(dir, 'matrix.json'));
    const crypto = new RustSdkCryptoStorageProvider(join(dir, 'crypto'), StoreType.Sqlite);
    if (account.kind === 'grok' && !config.workerPort) throw new PublicError('Set WORKER_PORT to enable the Grok worker connection.');
    const recoverMessages = account.kind === 'codex' || account.kind === 'claude' || account.kind === 'pi';
    const client = recoverMessages || account.kind === 'grok' ? new MessageMatrixClient(config.homeserver, account.accessToken, storage, crypto)
      : new RateLimitedMatrixClient(config.homeserver, account.accessToken, storage, crypto);
    resources.client = client;
    client.diagnosticBot = account.userId;
    client.syncSucceeded = () => diagnosticDelivery.syncSucceeded(account.userId);
    client.diagnosticReport = reportDiagnostic;
    const report = (error: unknown) => diagnostics(error, 'bot.operation', account.userId);
    const media = new MatrixMedia(client, { workspace: botConfig.workspace, homeserver: config.homeserver,
      accessToken: account.accessToken, maxBytes: config.maxMediaBytes, scope: account.userId,
      uploadTimeoutMs: config.mediaUploadTimeoutMs,
      reportUpload: measurement => console.log(JSON.stringify({ time: new Date().toISOString(), ...measurement })) }, transport.fetch);
    phase('storage');
    const me = await client.getWhoAmI();
    phase('whoami');
    if (me.user_id !== account.userId || !me.device_id) throw new PublicError('Bot ' + account.userId + ' needs its own device-bound Matrix access token.');
    const authorized = (sender: string) => access.has(sender, account.kind === 'manager' ? undefined : account.userId);
    const linkedAgent = links.agent(account.userId);
    const ownerDiagnostics = new OwnerDiagnosticDelivery({
      allowed: target => isPrivateRoom(client, target, account.userId, access.owner,
        sender => sender === access.owner && authorized(sender)),
      stopping: () => stopping || restart.pending,
      prepare: (text, name, authorize) => media.prepareText(text, name, authorize),
      send: (target, content) => client.sendMessage(target, content),
      react: (target, eventId, key) => client.sendRawEvent(target, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key }, 'm.mentions': {}, [SERVICE]: true,
      }),
      remove: (target, eventId) => client.redactEvent(target, eventId),
    });
    const since = recoverMessages || account.kind === 'grok' ? state.messageSince(account.userId, Date.now()) : Date.now();
    if (client instanceof MessageMatrixClient) client.history = { since,
      heads: () => state.roomHeads(account.userId), save: heads => state.saveRoomHeads(account.userId, heads) };
    const policy = executorPolicies.get(account.userId);
    const taskFile = join(dir, 'continuation-tasks.json');
    const profiles = taskPolicies.get(account.userId);
    const workflows = (profiles || existsSync(taskFile)) ? new TaskWorkflows(taskFile, account.userId, access.owner,
      profiles ?? new Map(), policy, target => authorized(target.sender) && botConfig.sandbox !== 'read-only' &&
        state.session(target.key)[account.kind as 'codex' | 'claude'] === target.session,
      async (request, target, signal, recovery, check) => {
        await publishVerifiedTask(request,botConfig.workspace,publication,signal,async () => {
          if (stopping || restart.pending || !await isPrivateRoom(client,target.room,account.userId,access.owner,authorized))
            throw new PublicError('Task publication lost access to the owner conversation.');
          await check();
        },recovery);
      }) : undefined;
    const executorFile = join(dir, 'executor-jobs.json');
    const executor = !linkedAgent && (account.kind === 'claude' || account.kind === 'codex') && background && (policy || existsSync(executorFile))
      ? new ExecutorJobs(executorFile, account.userId, account.kind, policy, access.owner, {
        authorized: sender => botConfig.sandbox !== 'read-only' && authorized(sender),
        stopping: () => stopping || restart.pending,
        taskAllowed: (id, target) => !!workflows?.permitsJob(id, target),
        dmAllowed: target => isPrivateRoom(client, target.room, account.userId, target.sender, authorized),
        roomAllowed: route => isPrivateRoom(client, route.room, account.userId, route.recipient, () => true),
        encrypt: (room, content) => client.crypto.encryptRoomEvent(room, 'm.room.message', content),
        send: async (room, txn, ciphertext) => (await client.doRequest('PUT', '/_matrix/client/v3/rooms/' + encodeURIComponent(room)
          + '/send/m.room.encrypted/' + encodeURIComponent(txn), null, ciphertext)).event_id,
        notify: (id, target, text) => background.notify(id, target, text, { group: id, progress: false }),
      }) : undefined;
    const executionRoom = (room: string) => executionRooms.has(room) || !!executor?.executionRoom(room);
    const privateRoom = async (room: string, sender: string) => !executionRoom(room) && (linkedAgent
      ? authorized(sender) && await links.allowed(account.userId, room, sender, () => client.getRoomState(room)) && authorized(sender)
      : isPrivateRoom(client, room, account.userId, sender, authorized));
    const evidenceTag = linkedAgent && client instanceof MessageMatrixClient
      ? handoffs?.bindEvidence(client, account.userId, linkedAgent.owner, privateRoom) : undefined;
    const reactionTarget = async (room: string, eventId: string): Promise<MatrixEvent | undefined> => {
      try {
        // getEvent returns a RoomEvent wrapper for plaintext targets and a
        // processed raw event after decrypting encrypted targets.
        const target = await client.getEvent(room, eventId);
        return (target.raw ?? target) as MatrixEvent;
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode === 404) return;
        throw error;
      }
    };
    const threadRelation = (event: MatrixEvent) => {
      const relation = event.content?.['m.relates_to'];
      return relation?.rel_type === 'm.thread'
        ? { rel_type: 'm.thread', event_id: relation.event_id }
        : undefined;
    };
    const approvalOptions: Pick<ApprovalJobOptions, 'timeoutMs' | 'valid' | 'authorize' | 'send' | 'notify' | 'report'> = {
      timeoutMs: config.timeoutMs,
      valid: target => authorized(target.sender) && state.session(target.key)[account.kind as 'codex' | 'claude' | 'pi'] === target.session,
      authorize: async target => {
        if (stopping || !(await privateRoom(target.room, target.sender)) || !authorized(target.sender)) throw new PublicError('Operation stopped because access, membership or connector state changed.');
      },
      send: async (target, request, text, controls, markdown, signal) => {
        const relation = target.thread ? { rel_type: 'm.thread', event_id: target.thread } : undefined;
        const authorize = async () => {
          signal.throwIfAborted();
          if (stopping || !authorized(target.sender) || state.session(target.key)[account.kind as 'codex' | 'claude' | 'pi'] !== target.session ||
            !(await privateRoom(target.room, target.sender))) throw new PublicError('Publication confirmation is no longer authorized.');
          signal.throwIfAborted();
        };
        if (request.attachments?.length) await media.send(target.room, request.attachments, relation, signal, authorize);
        await sendConfirmation(text, controls, {
          authorize,
          sendMessage: content => client.sendMessage(target.room, { ...content, [SERVICE]: 'confirmation', 'm.relates_to': relation }),
          sendReaction: (eventId, key) => client.sendRawEvent(target.room, 'm.reaction', { 'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key } }),
          report,
        }, markdown);
      },
      notify: (id, target, message) => background!.notify(id, target, message, { group: id, progress: false }, 'Operation result'),
      report,
    };
    const publications = background && botConfig.sandbox !== 'read-only' ? new PublicationJobs(join(dir, 'publications.json'), {
      ...approvalOptions,
      execute: (input, signal, interact, authorize, target, humanRequest) => {
        const mode = publicationForRequest(publication, access.owner, linkedAgent?.home ?? account.roomId, target, humanRequest);
        if ('pull_request' in input) return requestPullRequest(input, botConfig.workspace, signal, authorize, mode.grants);
        return requestPublish(input, botConfig.workspace, botConfig.dataDir, botConfig.maxMediaBytes, signal, interact, authorize, mode);
      },
    }) : undefined;
    const confirmationJobs = background ? createConfirmationJobs(join(dir, 'confirmations.json'), approvalOptions) : undefined;
    const detachedJobs = detached ? createRunApprovalJobs(join(dir, 'run-approvals.json'), approvalOptions, detached) : undefined;
    const turnReaction = new TurnReaction(state, account.userId, {
      send: (room, eventId) => client.sendRawEvent(room, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: '🟦' },
      }),
      remove: (room, eventId) => client.redactEvent(room, eventId),
    }, linkedAgent?.home);
    const turnStarted = () => turnReaction.started();
    const turnCompleted = (room: string, eventId: string, sender: string, idle = () => bridge instanceof Bridge && !bridge.pendingTurns) =>
      turnReaction.completed(room, eventId, async target => {
        if (!config.turnCompletionReactions || stopping || restart.pending || !idle()) return false;
        const permitted = target === room ? await privateRoom(target, sender)
          : !!linkedAgent && await isPrivateRoom(client, target, account.userId, linkedAgent.owner, authorized);
        return permitted && !stopping && !restart.pending && idle();
      });
    const taskBranch = config.taskBranchHelper && executor && policy ? taskBranchAction(config.taskBranchHelper, botConfig.workspace, account.userId, access.owner) : undefined;
    let bridge: Bridge | WorkerBridge;
    let worker: { token: string; service: WorkerService } | undefined;
    if (account.kind === 'grok') {
      const workerDir = join(dir, 'worker');
      const queue = new WorkerQueue(join(workerDir, 'queue.sqlite'));
      resources.queue = queue;
      const tokenFile = join(workerDir, 'token');
      if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
      const token = readFileSync(tokenFile, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new PublicError('Invalid Grok worker token file.');
      const workerLinks = linkedAgent ? links : undefined;
      const receipts = new DeliveryReceipts(join(workerDir, 'room-receipts.json'));
      const workerAllowed = (task: import('./worker-queue.js').WorkerTask) => workerTaskAllowed(task, {
        bot: account.userId, links: workerLinks, state, stopping: () => stopping || restart.pending, allowed: privateRoom,
      });
      const service = new WorkerService(queue, join(workerDir, 'uploads'), config.maxMediaBytes, {
        initiative: config.workerInitiativeIntervalMs ? { intervalMs: config.workerInitiativeIntervalMs,
          prepare: (source, text, id) => workerInitiative(source, text, id, account.userId, workerLinks) } : undefined,
        transcribe: (file, signal) => audio ? audio.transcribe(file, signal) : Promise.resolve(file),
        allowed: workerAllowed,
        prompt: workerLinks ? task => workerLinks.prompt(account.userId, task.room, task.event, task.event.content?.body ?? '') : undefined,
        prompted: workerLinks ? () => workerLinks.acknowledge(account.userId) : undefined,
        roomAllowed: workerLinks ? (task, room) => privateRoom(room, task.event.sender!) : undefined,
        rooms: workerLinks ? async (task, input, signal, guard, outbox) => {
          const context = { room: task.room, event: task.event, key: task.context!.key };
          const roomAccess = async (room: string, sender: string) => {
            await guard();
            const allowed = await privateRoom(room, sender);
            queue.checkLease(task.id, task.lease!);
            return allowed;
          };
          const action = linkedRoomMessages(workerLinks, account.userId, context, {
            evidenceTag,
            stopping: () => stopping || restart.pending,
            allowed: roomAccess,
            send: async (room, content) => {
              if (!(await roomAccess(room, task.event.sender!))) throw new PublicError('Worker room message withheld because access changed.');
              return client.sendMessage(room, content);
            },
            read: async (room, id) => {
              if (!(await roomAccess(room, task.event.sender!))) throw new PublicError('Worker attachment withheld because access changed.');
              return reactionTarget(room, id);
            },
            receive: (event, key, signal, authorize) => media.receive(event.content!, key, signal, async () => { await guard(); await authorize(); }),
            maxBytes: config.maxMediaBytes,
            sendFiles: (room, files, signal, authorize) => media.send(room, files, undefined, signal, async () => { await guard(); await authorize(); }),
          });
          const relation = task.event.content?.['m.relates_to'];
          return roomMessageDelivery(action, () => receipts.scoped({ room: task.room, sender: task.event.sender!,
            key: context.key, session: task.context!.session, thread: relation?.rel_type === 'm.thread' ? relation.event_id : undefined }, 'rooms'),
            config.maxMediaBytes)(input, signal, outbox);
        } : undefined,
        receive: task => task.event.content?.file ? media.receive(task.event.content, task.conversation, AbortSignal.timeout(60_000), async () => {
          if (!(await workerAllowed(task))) throw new PublicError('Worker attachment withheld because access or room privacy changed.');
        }) : Promise.resolve(undefined),
        prepare: async task => {
          const authorize = async () => {
            if (!(await workerAllowed(task))) throw new PublicError('Worker reply withheld because access or room privacy changed.');
          };
          return prepareWorkerReply(task, account.userId, workerLinks, {
            authorize,
            file: file => media.prepareAttachment({ ...file, root: join(workerDir, 'uploads') }, AbortSignal.timeout(config.mediaUploadTimeoutMs), authorize),
            encrypt: content => client.crypto.encryptRoomEvent(task.room, 'm.room.message', content),
          });
        },
        send: async (task, transaction, encrypted) => {
          if (!(await workerAllowed(task))) throw new PublicError('Worker reply withheld because access or room privacy changed.');
          const result = await client.doRequest('PUT', '/_matrix/client/v3/rooms/' + encodeURIComponent(task.room) + '/send/m.room.encrypted/' + encodeURIComponent(transaction), null, encrypted);
          return result.event_id as string;
        },
        started: turnStarted,
        completed: (task, eventId) => turnCompleted(task.room, eventId, task.event.sender!,
          () => !queue.list().some(task => ['queued', 'leased', 'replied'].includes(task.status))),
        report,
      });
      worker = { token, service };
      bridge = new WorkerBridge({ botId: account.userId, authorized, privateRoom, queue, service, state, reactionTarget, links: workerLinks, since,
        reply: async (room, event, text) => {
          if (!(await privateRoom(room, event.sender!))) throw new PublicError('Worker control reply withheld.');
          await client.sendMessage(room, { msgtype: 'm.notice', body: text, 'm.relates_to': threadRelation(event) });
        },
      });
      (client as WorkerMatrixClient).inbox = (room, event) => bridge.handle(room, event);
      client.on('worker.inbox_failure', error => { diagnostics(error, 'message.inbox', account.userId); shutdown(1); });
      console.log(account.userId + ' worker token file: ' + tokenFile);
    } else bridge = new Bridge({
      taskBranch, resumeTaskBranch: taskBranch && workflows && executor ? (input, origin, signal) =>
        workflows.branch(executor, input, origin, origin.event, signal, (tip, lifetime) => taskBranch(input, origin, lifetime, tip)) : undefined,
      caseTask: caseTasks && linkedAgent && botConfig.sandbox !== 'read-only' ? {
        start:(target,event,input) => caseTasks.start({...target,bot:account.userId},event,input),
        revoke:target => caseTasks.revoke({...target,bot:account.userId}),
        publish:(target,delivery,input,signal) => caseTasks.publish({...target,bot:account.userId},delivery,input,signal,
          async (request,lifetime,context,recovery,check) => {
            await publishVerifiedTask(request,botConfig.workspace,publication,lifetime,async () => {
              const shared = handoffs?.noticeRoom(account.userId, delivery.slice('$timer-'.length));
              if (!shared || stopping || restart.pending || !await privateRoom(shared,target.sender) ||
                !await isPrivateRoom(client,target.room,account.userId,access.owner,authorized))
                throw new PublicError('Case publication lost its authorized conversation.');
              await check();
            },recovery,context);
          }),
      } : undefined,
      continuation: executor && workflows, executorJobs: executor, journal, publications, confirmationJobs, detachedJobs, maxMediaBytes: botConfig.maxMediaBytes, receipts: background ? new DeliveryReceipts(join(dir, 'delivery-receipts.json')) : undefined,
      botId: me.user_id, isAuthorized: authorized, kind: account.kind, isPrivateRoom: privateRoom, reactionTarget,
      owner: access.owner, isStopping: () => stopping || restart.pending, restart: (reply, target, mode) => restart.request(reply, target, mode),
      steer: backend.steer,
      ownerDiagnostic: async (error, { room, sender, summary }) => {
        const target = linkedAgent?.home ?? room;
        const delivered = await ownerDiagnostics.task(error, sender, access.owner, target,
          { operation: 'task.failure', bot: account.userId }, summary);
        return delivered && target === room;
      },
      compactionRoom: linkedAgent?.home,
      compaction: (phase, { room, sender }) => sendCompactionNotice(phase, room, {
          // Use the strict two-person check here, not privateRoom which also
          // authorizes linked shared rooms. No fallback to a shared destination.
          allowed: target => isPrivateRoom(client, target, account.userId, sender, authorized),
          stopping: () => stopping,
          send: (target, content) => client.sendMessage(target, content),
        }),
      queuedUpdateMessage: account.kind === 'pi' ? 'Your update is queued for Pi after the current task.' : account.kind === 'claude' ? 'Your update is queued for Claude Code in this conversation. It will run after the current step.' : undefined,
      since, recoverMessages, timeoutMs: config.timeoutMs, state, report,
      releaseNotes: () => startupVersion.releaseNotes,
      typing: matrixTyping({ homeserver: config.homeserver, userId: account.userId, accessToken: account.accessToken }, transport.fetch),
      typingMeasurement: (room, measurement) => console.log(JSON.stringify({ time: new Date().toISOString(),
        bot: account.userId, room, ...measurement })),
      toolConversation: linkedAgent ? (selection, source, signal) => linkedToolConversation(links, account.userId, source, selection, signal, {
        allowed: privateRoom, stopping: () => stopping || restart.pending,
      }) : undefined,
      linkedSession: linkedAgent ? (room, event) => links.key(account.userId, room, event) : undefined,
      decoratePrompt: linkedAgent ? (room, event, prompt, steering, supplemental) => links.prompt(account.userId, room, event, prompt, steering, supplemental) : undefined,
      promptDelivered: linkedAgent ? () => links.acknowledge(account.userId) : undefined,
      // Scoped exactly as the run_detached and background_tasks tools of that room would see them.
      restartContext: background ? (room, event, key, session) => {
        const relation = event.content?.['m.relates_to'];
        const target = { room, sender: event.sender!, key, session, thread: relation?.rel_type === 'm.thread' ? relation.event_id : undefined };
        return restartContext(detached?.unfinished(target) ?? [], background.unfinished(target));
      } : undefined,
      roomMessages: linkedAgent ? (request, context, signal, store) => linkedRoomMessages(links, account.userId, context, {
        allowed: privateRoom, stopping: () => stopping || restart.pending,
        continuePrivate: background ? (id, target, message) => {
          background.notify(id, target, message, { group: id, progress: false }, 'Private task continuation');
          context.onCancel(() => background.cancelNotifications(id, target));
        } : undefined,
        send: async (room, content) => {
          const eventId = await client.sendMessage(room, content);
          turnReaction.rememberReply(room, eventId);
          context.sent(room, eventId);
          return eventId;
        },
        handoffs, evidenceTag,
        sendHandoff: async (room, content, id, authorize) => {
          const eventId = await client.sendEncryptedTransaction(room, content, id, authorize);
          turnReaction.rememberReply(room, eventId);
          context.sent(room, eventId);
          return eventId;
        },
        read: reactionTarget,
        receive: (event, key, signal, authorize) => media.receive(event.content!, key, signal, authorize),
        maxBytes: botConfig.maxMediaBytes,
        sendFiles: (room, files, signal, authorize) => media.send(room, files, undefined, signal, authorize, eventId => { turnReaction.rememberReply(room, eventId); context.sent(room, eventId); }),
      })(request, signal, store) : undefined,
      mentions: linkedAgent ? (room, text) => links.mentions(account.userId, room, text) : undefined,
      shared: linkedAgent ? room => !!links.room(account.userId, room) : undefined,
      // A newly accepted human message to this agent restores its peer credit.
      accepted: linkedAgent ? () => links.credit(account.userId) : undefined,
      detached: detached ? async (input, { room, event, key }, signal, interact, authorize) => {
        const session = state.session(key)[account.kind as 'codex' | 'claude'];
        if (!session) throw new PublicError('The agent session is not ready for a detached run.');
        const relation = event.content?.['m.relates_to'];
        return detached.action(input, { room, sender: event.sender!, key, session,
          thread: relation?.rel_type === 'm.thread' ? relation.event_id : undefined }, signal, interact, authorize);
      } : undefined,
      requestConfirmation: (account.kind === 'codex' || account.kind === 'claude') ? requestConfirmation : undefined,
      publish: (account.kind === 'codex' || account.kind === 'claude' || account.kind === 'pi') && botConfig.sandbox !== 'read-only'
        ? (input, signal, interact, authorize) => {
          return requestPublish(input, botConfig.workspace, botConfig.dataDir, botConfig.maxMediaBytes, signal, interact, authorize,
            publicationForRequest(publication, access.owner));
        } : undefined,
      github: github ? async (input, { room, event, key }, signal) => {
        const session = state.session(key)[account.kind as 'codex' | 'claude' | 'pi'];
        if (!session) throw new PublicError('The agent session is not ready for a GitHub subscription.');
        const relation = event.content?.['m.relates_to'];
        return github.action(input, { room, sender: event.sender!, key, session,
          thread: relation?.rel_type === 'm.thread' ? relation.event_id : undefined }, signal);
      } : undefined,
      background: background ? async (input, { room, event, key }, signal) => {
        const session = state.session(key)[account.kind as 'codex' | 'claude' | 'pi'];
        if (!session) throw new PublicError('The agent session is not ready for a background watch.');
        const relation = event.content?.['m.relates_to'];
        return background.action(input, { room, sender: event.sender!, key, session,
          thread: relation?.rel_type === 'm.thread' ? relation.event_id : undefined }, signal);
      } : undefined,
      status: account.kind === 'codex' || account.kind === 'claude' || account.kind === 'pi'
        ? key => botStatus(account.kind as 'codex' | 'claude' | 'pi', currentConfig(), state.session(key)) + (background?.summary(key, state.session(key)[account.kind as 'codex' | 'claude' | 'pi']) || '') : undefined,
      tasks: background ? (room, event, key, options) => background.overview({ room, sender: event.sender!, key,
        session: state.session(key)[account.kind as 'codex' | 'claude' | 'pi'],
        thread: event.content?.['m.relates_to']?.rel_type === 'm.thread' ? event.content['m.relates_to'].event_id : undefined }, options) : undefined,
      usage: account.kind === 'claude' ? async signal => formatClaudeUsage(await claudeUsage(botConfig, signal))
        : account.kind === 'codex' ? signal => codexUsage(botConfig, signal) : undefined,
      resolveManagerAvatar: (prompt, sender) => {
        const request = parseProfileRequest(prompt);
        return request?.action === 'avatar' && 'set avatar ' + resolveProfileTarget(accounts, request.userId, sender, access.owner).userId;
      },
      async run(mode, prompt, key, signal, sender, attachments, interact, publish, hooks) {
        // Coding bots never interpret account-management commands.
        if (account.kind !== 'manager' || mode !== 'manager') return backend(mode, prompt, key, signal, sender, attachments, interact, publish, hooks);
        if (stopping || restart.pending) throw new PublicError('The connector is restarting or stopping. Retry the manager command after startup.');
        const profileRequest = parseProfileRequest(prompt);
        if (profileRequest) return updateBotProfile(profileRequest, {
          accounts, owner: access.owner, sender, signal, attachments: attachments ?? [], maxBytes: config.maxMediaBytes,
          client: userId => clients.get(userId)?.client,
        });
        if (attachments?.length) return 'Use set avatar <bot name> as the image caption.';
        const botAccessRequest = parseBotAccessRequest(prompt);
        if (botAccessRequest) return manageBotAccess(botAccessRequest, {
          accounts, access, sender, signal, revoke: (botId, userId) => clients.get(botId)?.bridge.revoke(userId),
          invite: async (botId, userId) => {
            const target = clients.get(botId);
            if (!target) throw new PublicError('The bot is disconnected.');
            return botInvitations.ensure(botId, userId, target.client, () => !stopping && access.has(userId, botId), signal);
          },
        });
        const settingsRequest = parseBotSettingsRequest(prompt);
        if (settingsRequest?.action === 'options') return showBotOptions(settingsRequest.target, { accounts, owner: access.owner, sender, config, signal });
        if (settingsRequest) return manageBotSettings(settingsRequest, { accounts, owner: access.owner, sender, config });
        const userCreation = parseUserCreation(prompt);
        if (userCreation) {
          if (creating) return 'Another account is being created. Retry when it finishes.';
          creating = true;
          try {
            return await createMatrixUser(config, userCreation, {
              sender, signal, interact, fetcher: transport.fetch, ready: () => tunnel?.waitUntilReady(signal) ?? Promise.resolve(),
            });
          } finally { creating = false; }
        }
        const accessRequest = parseAccessRequest(prompt);
        if (accessRequest?.action === 'users') return '### Shared access to all bots\n\n' + access.list().map(id => '- ' + inlineCode(id)).join('\n') + '\n\nPer-bot access list: `list access bot Bot Name`.';
        if (accessRequest) {
          if (sender !== access.owner) return 'Only the initial owner can change account access through this manager.';
          if (accounts.list().some(a => a.userId === accessRequest.userId)) return 'Bot accounts cannot be added as human users.';
          access.change(account.kind, sender, accessRequest.action, accessRequest.userId);
          if (accessRequest.action === 'remove') {
            for (const { bridge } of clients.values()) bridge.revoke(accessRequest.userId);
            return '**Access revoked:** ' + inlineCode(accessRequest.userId) + '\nA stop request was sent to this user’s active tasks.';
          }
          return '**Access granted:** ' + inlineCode(accessRequest.userId) + '\nThe user can chat with bots and create new ones. Start an encrypted DM; bot IDs are available through `list bots`.';
        }
        const request = parseManagerRequest(prompt);
        if (!request) return 'Command not recognized. Choose an example below and replace the name, path or Matrix ID with your own values.\n\n' + MANAGER_HELP;
        if (request.action === 'list') return managerBotList(accounts.list(), config.workspace);
        if (creating) return 'A bot is already being created. Try again shortly.';
        if (accounts.list().length >= 50) return 'The limit of 50 bot accounts has been reached.';
        creating = true;
        try {
          if (request.kind === 'grok' && !config.workerPort) throw new PublicError('Set WORKER_PORT on the host and restart before creating Grok bots.');
          if (request.kind === 'grok' && request.workspace) throw new PublicError('Grok runs on its external worker; configure its working directory there.');
          const workspace = request.kind === 'grok' ? undefined : await creationWorkspace(config, request.workspace, sender, interact, signal);
          if (workspace === null) return 'Bot creation cancelled. You can retry with a different folder.';
          signal.throwIfAborted();
          const requestedConfig = configForWorkspace(config, workspace);
          handoffs?.assertOutsideWorkspace(requestedConfig.workspace);
          if (caseTasks) CasePublications.protect(config.dataDir,requestedConfig.workspace);
          checkPublicationWorkspace(requestedConfig.workspace);
          if (request.kind === 'pi') await checkPi(requestedConfig, signal);
          if (request.kind === 'claude') await checkClaude(requestedConfig, signal);
          await tunnel?.waitUntilReady(signal);
          const created = await provision(config, request.kind, request.name, signal, transport.fetch);
          if (workspace !== undefined) created.workspace = workspace;
          created.inviteUserId = sender;
          accounts.add(created);
          const failure = await startAccount(created);
          if (failure) {
            return '**Bot created, but startup failed:** ' + inlineCode(created.userId) + '\nCredentials saved. ' + markdownText(errorMessage(failure.error, 'Bot startup failed')) + '\nStartup will be retried automatically in 30 seconds.';
          }
          return '**Bot created:** ' + markdownText(created.name) + '\n\n' + managerBotList([created], requestedConfig.workspace) + '\n\nAccept the encrypted DM invitation and send a task.';
        } finally { creating = false; }
      },
      receive: (event, key, signal, authorize) => media.receive(event.content!, key, signal, authorize),
      transcribe: (file, signal) => audio ? audio.transcribe(file, signal) : Promise.resolve(file),
      turnStarted,
      turnCompleted,
      sendAttachments: (room, event, files, signal, sent) => media.send(room, files, threadRelation(event), signal, async () => {
        if (!(await privateRoom(room, event.sender!))) throw new PublicError('Attachment withheld because this is no longer an encrypted DM with an allowed account.');
      }, eventId => { turnReaction.rememberReply(room, eventId); sent?.(eventId); }),
      async confirmationReminder(room, event, markdown, stillPending) {
        const [content] = replyContent(markdown, true, false, 'm.text');
        return client.sendGuardedEncryptedMessage(room, { ...content, [SERVICE]: 'confirmation-reminder', 'm.relates_to': threadRelation(event) }, {
          authorize: async () => {
            if (!event.sender || !(await privateRoom(room, event.sender)) || !authorized(event.sender)) {
              throw new PublicError('Confirmation reminder is no longer authorized.');
            }
          },
          stillPending,
        });
      },
      async confirmation(room, event, text, controls, markdown) {
        await sendConfirmation(text, controls, {
          authorize: async () => {
            if (!(await privateRoom(room, event.sender!))) throw new PublicError('Confirmation withheld because this is no longer an encrypted DM with an allowed account.');
          },
          // Marked as a service message: it is neither a peer observation nor a turn trigger.
          sendMessage: content => client.sendMessage(room, { ...content, [SERVICE]: 'confirmation', 'm.relates_to': threadRelation(event) }),
          // Standard Matrix annotations are unencrypted, even in encrypted rooms.
          // Keep only the target event ID and emoji in the reaction payload.
          sendReaction: (eventId, key) => client.sendRawEvent(room, 'm.reaction', {
            'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key },
          }),
          report,
        }, markdown);
      },
      async reply(room, event, text, markdown = false, msgtype = 'm.notice', mentions, sent, inReplyTo) {
        const replyTo = replyRelation(threadRelation(event), inReplyTo);
        const contents = replyContent(mentions?.length ? mentionText(text, mentions, id => links.displayName(id)) : text, markdown, true, msgtype);
        const replyId = randomBytes(9).toString('base64url');
        for (const [index, content] of contents.entries()) {
          if (!(await privateRoom(room, event.sender!))) throw new PublicError('Reply withheld because this is no longer an encrypted DM with an allowed account.');
          // Only the last part mentions a peer, after the complete reply is delivered.
          const eventId = await client.sendMessage(room, { ...links.outgoing(account.userId, room, content,
            index === contents.length - 1 ? mentions : undefined, replyId), 'm.relates_to': replyTo });
          turnReaction.rememberReply(room, eventId);
          sent?.(eventId);
        }
      },
    });
    resources.bridge = bridge;
    let incoming = Promise.resolve();
    const routeIncoming = async (room: string, event: MatrixEvent): Promise<boolean> => {
      if (executionRoom(room)) return false;
      const shared = links.room(account.userId, room);
      if (shared) {
        if (!Number.isFinite(event.origin_server_ts) || event.origin_server_ts! < since || !(await privateRoom(room, shared.owner))) return false;
        links.observe(account.userId, room, event);
        const result = background && links.executorResult(account.userId, room, event);
        if (result && linkedAgent && await privateRoom(result.target.room, result.target.sender)) {
          background!.notify('executor:' + createHash('sha256').update(result.id + account.userId).digest('hex'),
            result.target, result.body, { group: result.group, progress: result.progress });
        }
        // Other agents are heard as context, never impersonated as the controller.
        // Peer mentions paid with credit start a separate connector
        // notice turn, once per recipient. Executor results use the durable inbox above.
        if (event.sender !== shared.owner) {
          const mention = links.mention(account.userId, room, event);
          if (mention && bridge instanceof Bridge) void diagnosticOperation({ operation: 'agent.mention', bot: account.userId }, () => bridge instanceof Bridge ? bridge.handleAgentMention(room, mention) : Promise.resolve()).catch(report);
          return false;
        }
        if (!links.addressed(account.userId, room, event)) return false;
      }
      return true;
    };
    const prepareIncoming = async (room: string, event: MatrixEvent) => {
      if (!(await routeIncoming(room, event))) {
        if (recoverMessages && event.event_id) state.discardUnroutedMessage(account.userId, event.event_id);
        return;
      }
      // Serialize admission/observations, not model work: confirmations and
      // same-room steering must still get through while the agent is running.
      void diagnosticOperation({ operation: 'message.handle', bot: account.userId }, () => bridge.handle(room, event)).catch(report);
    };
    const inbox = (room: string, event: MatrixEvent) => {
      if (executionRoom(room)) return Promise.resolve();
      // Capture before the first await, including before room routing checks.
      if (bridge instanceof Bridge) bridge.capture(room, event);
      incoming = incoming.catch(() => {}).then(() => diagnosticOperation({ operation: 'message.admit', bot: account.userId }, () => prepareIncoming(room, event)));
      return incoming;
    };
    if (client instanceof MessageMatrixClient && bridge instanceof Bridge) {
      client.inbox = async (room, event) => { await inbox(room, event); };
      client.on('worker.inbox_failure', error => { diagnostics(error, 'message.inbox', account.userId); shutdown(1); });
    } else if (account.kind !== 'grok') client.on('room.message', (room, event) => { void inbox(room, event).catch(report); });
    if (executor && client instanceof MessageMatrixClient) client.protocol = (room, event) => executor.receive(room, event);
    if (linkedAgent && client instanceof MessageMatrixClient) {
      const discovery = new PeerDiscovery(links, account.userId, {
        allowed: privateRoom, stopping: () => stopping || restart.pending || !clients.has(account.userId),
        send: (room, type, content) => client.sendEvent(room, type, content), report,
      });
      discoveries.set(account.userId, discovery);
      client.protocol = (room, event) => discovery.receive(room, event);
    }
    const notices = client instanceof MessageMatrixClient
      ? bindCaseNotices(client, handoffs, links, account.userId, background, privateRoom) : undefined;
    client.on('room.event', (room: string, event: MatrixEvent) => {
      if (event.type === 'm.room.member') discoveries.get(account.userId)?.changed(room);
      if (account.kind !== 'grok' && !(client instanceof MessageMatrixClient) && event.type === 'm.reaction') void inbox(room, event).catch(report);
    });
    client.on('room.invite', (room: string, event: MatrixEvent) => {
      if (event.sender && authorized(event.sender)) void diagnosticOperation({ operation: 'room.join', bot: account.userId }, () => client.joinRoom(room)).catch(report);
    });
    client.on('room.failed_decryption', () => console.warn(account.name + ': message could not be decrypted. Check device trust and key sharing in Element.'));
    let online = false;
    if (linkedAgent) backlogPumps.set(account.userId, new SharedBacklog(links, account.userId, {
      idle: () => online && !starting && !stopping && !restart.pending && clients.has(account.userId) &&
        !bridge.busy && !bridge.pendingTurns && state.quotaRetryReady(account.userId),
      deliver: (room, event, session, admitted, ready) => bridge instanceof Bridge
        ? bridge.resumeBackground(room, event, session, admitted, ready, (_cancelled, failure) => {
          if (failure === 'usageLimit') links.retryBacklog(account.userId, room, event.event_id!);
        })
        : bridge.resumeBacklog(room, event, session, admitted, ready),
    }));
    if (background && bridge instanceof Bridge) {
      const codingBridge = bridge;
      if (github) githubPumps.set(account.userId, async () => {
        if (!online || starting || stopping || restart.pending || !clients.has(account.userId)) return;
        await github.pump(target => authorized(target.sender) && state.session(target.key)[account.kind as 'codex' | 'claude' | 'pi'] === target.session,
          githubLifetime.signal);
      });
      backgroundPumps.set(account.userId, async () => {
        if (!online || starting || stopping || restart.pending || !clients.has(account.userId)) return;
        void diagnosticOperation({ operation: 'message.drain', bot: account.userId }, () => codingBridge.drainQueued()).catch(report);
        if (executor) void diagnosticOperation({ operation: 'executor.client', bot: account.userId }, async () => { await workflows?.pump(executor); await executor.pump(); }).catch(report);
        publications?.pump(); confirmationJobs?.pump(); detachedJobs?.pump();
        github?.reconcile(target => authorized(target.sender) && state.session(target.key)[account.kind as 'codex' | 'claude' | 'pi'] === target.session);
        detached?.pump(target => authorized(target.sender) && state.session(target.key)[account.kind as 'codex' | 'claude'] === target.session);
        if (notices) void notices.flush().catch(report);
        await background.pump({
          quotaRetryReady: () => state.quotaRetryReady(account.userId),
          quotaExhausted: () => state.quotaExhausted(account.userId),
          valid: target => authorized(target.sender) && state.session(target.key)[account.kind as 'codex' | 'claude' | 'pi'] === target.session &&
            (!target.executorRoute || !!executor?.granted(target.sender, target.executorRoute)) &&
            (!handoffNotice(target) || (notices?.valid(target.id) ?? false)),
          deliver: async (target, event, admitted, ready, completed) => {
            if (handoffNotice(target) && !await notices?.sharedRoomAllowed(target.id)) return false;
            return codingBridge.resumeBackground(target.room, event, target.session, admitted, ready, completed);
          },
          // A room timer is the bot's own message: no turn, mentions or human origin.
          post: async (target, text, admitted, ready) => {
            if (stopping || !(await privateRoom(target.room, target.sender))) return false;
            // Cancellation, reset, revocation or shutdown during the privacy check wins.
            if (stopping || restart.pending || !ready()) return false;
            admitted();
            const relation = target.thread ? { 'm.relates_to': { rel_type: 'm.thread', event_id: target.thread } } : {};
            for (const content of replyContent(text, true, true, 'm.text')) {
              await client.sendMessage(target.room, { ...content, 'm.mentions': {}, ...relation });
            }
            return true;
          },
          report,
        });
        await codingBridge.resumeRestart();
      });
    }
    if (!account.roomId) {
      const recipient = account.inviteUserId || config.owner;
      if (!authorized(recipient)) throw new PublicError('The account that requested this bot no longer has access.');
      const roomId = await client.createRoom({
        is_direct: true, visibility: 'private', preset: 'private_chat', invite: [recipient],
        initial_state: [
          { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
          { type: 'm.room.history_visibility', state_key: '', content: { history_visibility: 'joined' } },
        ],
        power_level_content_override: { users: { [account.userId]: 100, [recipient]: 50 }, invite: 100 },
      });
      accounts.setRoom(account.userId, roomId);
      account.roomId = roomId;
    }
    phase('setup');
    await client.crypto.prepare();
    phase('cryptoPrepare');
    try {
      await ensureDeviceIdentity(client, account.userId, join(dir, 'device-recovery.json'));
      console.log(account.name + ': device cross-signing verified.');
    } catch (error) {
      console.warn(account.name + ': device verification incomplete; encrypted messaging remains available.');
      diagnostics(error, 'crypto.verify', account.userId);
    }
    phase('deviceIdentity');
    // Reserve the bridge before sync admits new input. Recovery runs without
    // blocking Matrix controls or startup of the other accounts.
    if (recoverMessages || bridge instanceof WorkerBridge) {
      const home = linkedAgent?.home ?? account.roomId;
      const sender = linkedAgent?.owner ?? account.inviteUserId ?? config.owner;
      if (home) {
        const key = sessionKey(home, { sender, content: linkedAgent?.thread
          ? { 'm.relates_to': { rel_type: 'm.thread', event_id: linkedAgent.thread } } : undefined });
        const session = state.session(key)[account.kind as 'codex' | 'claude' | 'pi' | 'grok'];
        if (session && (!linkedAgent || session === linkedAgent.session)) {
          await bridge.scheduleRestart(startupId, home, sender, session, linkedAgent?.thread, startupVersion.notice(bridge instanceof WorkerBridge));
        }
      }
      void diagnosticOperation({ operation: 'message.recover', bot: account.userId }, () => bridge instanceof Bridge ? bridge.recoverMessages(routeIncoming) : Promise.resolve()).catch(report);
    }
    await client.start();
    // start() launches the sync loop without waiting for the first /sync response.
    phase('clientStart');
    if (stopping) throw new PublicError('Connector is shutting down.');
    online = true;
    clients.set(account.userId, { client, bridge, privateRoom, ownerDiagnostics });
    if (worker) {
      workers.set(account.userId, worker.service);
      workerServer.add(account.userId, worker.token, worker.service);
    }
    void diagnosticOperation({ operation: 'discovery.pump', bot: account.userId }, async () => { await discoveries.get(account.userId)?.pump(); }).catch(report);
    console.log(account.name + ' (' + account.kind + ') online: ' + account.userId);
    console.log(JSON.stringify({ time: new Date().toISOString(), event: 'bot-startup', bot: account.userId,
      totalMs: Math.round(performance.now() - startedAt), phases }));
  }
  for (const account of accounts.list()) {
    await startAccount(account);
  }
  await firstOnline;
  if (stopping) return;
  starting = false;
  if (config.workerPort) await workerServer.start(config.workerPort);
  try { startupVersion.ready(); } catch (error) { diagnostics(error, 'startup.version.save'); }
  // Time since process start, including module loading.
  console.log(JSON.stringify({ time: new Date().toISOString(), event: 'connector-startup',
    bots: clients.size, elapsedMs: Math.round(performance.now()) }));
  notifySupervisor({ type: 'connector-ready' });
  const notifyRestart = async () => {
    if (stopping || restart.pending || notifyingRestart) return;
    notifyingRestart = true;
    try {
      const targets = accounts.list().sort((a, b) => Number(b.kind === 'manager') - Number(a.kind === 'manager'));
      await audioWarnings.deliver(targets.flatMap(account => {
        const started = clients.get(account.userId);
        const room = links.agent(account.userId)?.home ?? account.roomId;
        if (!started || !room) return [];
        const { client } = started;
        return [{
          allowed: async () => !stopping && !restart.pending &&
            await isPrivateRoom(client, room, account.userId, access.owner,
              sender => sender === access.owner && access.has(sender, account.kind === 'manager' ? undefined : account.userId)) &&
            !stopping && !restart.pending,
          send: (body: string) => started.ownerDiagnostics.text(body, room),
        }];
      }));
      await restartNotice.deliver({
        isOwner: sender => sender === access.owner && access.has(sender),
        manager: () => {
          const manager = accounts.list().find(account => account.kind === 'manager' && account.roomId);
          return manager && { botId: manager.userId, roomId: manager.roomId!, sender: access.owner };
        },
        body: `Connector restarted. This bot is online and ready. Bots online: ${clients.size}/${accounts.list().length}.` +
          (clients.size < accounts.list().length ? ' Offline bots retry startup automatically; check the connector log.' : '') + '\n' + startupVersion.summary,
        client: botId => {
          const started = clients.get(botId);
          if (!started) return;
          const { client, privateRoom } = started;
          return {
            isPrivateRoom: privateRoom,
            encrypt: (room, content) => client.crypto.encryptRoomEvent(room, 'm.room.message', content),
            async send(room, transactionId, encrypted) {
              if (stopping) throw new PublicError('Restart notification deferred because the connector is stopping.');
              await client.doRequest('PUT', '/_matrix/client/v3/rooms/' + encodeURIComponent(room) +
                '/send/m.room.encrypted/' + encodeURIComponent(transactionId), null, encrypted);
            },
          };
        },
      });
      // Host-side handovers can write a notice after startup has finished.
      // Keep polling even when the inbox is empty; shutdown clears the timer.
    } catch (error) { diagnostics(error, 'restart.notify'); }
    finally { notifyingRestart = false; }
  };
  restartNoticeTimer = setInterval(() => { void notifyRestart(); }, 30_000);
  restartNoticeTimer.unref();
  await notifyRestart();
}

main().catch(async error => {
  diagnostics(error, 'connector.start');
  // Startup can fail after bots have begun syncing (for example, a worker
  // listener bind failure). exitCode alone leaves their handles and work alive.
  if (stopConnector) { stopConnector(1); return; }
  await Promise.all([tunnel?.stop(), matrixTransport?.destroy()]);
  process.exitCode = 1;
});

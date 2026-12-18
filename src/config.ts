import { loadDrawioConfig } from './drawio.js';
import { compactionFiles } from './compaction-files.js';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { MAX_ARGUMENTS, MAX_ARGUMENT_LENGTH, validCommandArgv } from './command-argv.js';
import { loadTunnelConfig } from './ssh-tunnel.js';
import { loadFetchConfig } from './fetch.js';
import { optionalAudioConfig } from './audio-transcription.js';
import { codexNetworkDomains } from './codex-network.js';
import type { MatrixHttpVersion } from './matrix-transport.js';

export type DetachedApprovalPolicy = { owner: string; prefixes: string[][] };

const matrixUserId = /^@[^\s:]+:[^\s]+$/;
function detachedApprovalByBot(raw: string | undefined, owner: string) {
  const policies = new Map<string, DetachedApprovalPolicy>();
  if (!raw?.trim()) return policies;
  const message = `DETACHED_AUTO_APPROVE_ARGV must be a JSON object mapping full Matrix bot IDs to arrays of argv prefixes. Each prefix must start with an absolute executable and contain 1–${MAX_ARGUMENTS} entries of at most ${MAX_ARGUMENT_LENGTH} characters each.`;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(message); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  for (const [botId, prefixes] of Object.entries(value)) {
    if (!matrixUserId.test(botId) || !Array.isArray(prefixes) || !prefixes.every(validCommandArgv)) throw new Error(message);
    policies.set(botId, { owner, prefixes });
  }
  return policies;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Set ${name} in .env (see .env.example).`);
    return value;
  };
  const homeserver = new URL(required('MATRIX_HOMESERVER'));
  const matrixHttpVersion = env.MATRIX_HTTP_VERSION?.trim() || 'auto';
  if (matrixHttpVersion !== 'auto' && matrixHttpVersion !== '1.1') throw new Error('MATRIX_HTTP_VERSION must be auto or 1.1.');
  if (homeserver.protocol !== 'https:' || homeserver.username || homeserver.password || homeserver.search || homeserver.hash) {
    throw new Error('MATRIX_HOMESERVER must be an HTTPS URL without credentials, query, or fragment.');
  }
  const adminUrl = new URL(env.SYNAPSE_ADMIN_URL?.trim() || homeserver.toString());
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(adminUrl.hostname);
  if ((adminUrl.protocol !== 'https:' && !(adminUrl.protocol === 'http:' && loopback)) || adminUrl.username || adminUrl.password || adminUrl.search || adminUrl.hash) {
    throw new Error('SYNAPSE_ADMIN_URL must use HTTPS, or HTTP on loopback for an SSH tunnel, without credentials, query, or fragment.');
  }
  const owner = required('MATRIX_OWNER_ID');
  if (!matrixUserId.test(owner)) throw new Error('MATRIX_OWNER_ID must be your full Matrix user ID.');
  const workspace = realpathSync(resolve(required('RIFTJACK_WORKSPACE')));
  if (!statSync(workspace).isDirectory()) throw new Error('RIFTJACK_WORKSPACE must be a directory.');
  const sandbox = env.CODEX_SANDBOX?.trim() || 'workspace-write';
  if (sandbox !== 'workspace-write' && sandbox !== 'read-only') throw new Error('CODEX_SANDBOX must be workspace-write or read-only.');
  const codexNetworkAllow = codexNetworkDomains(env.CODEX_NETWORK_ALLOW);
  if (codexNetworkAllow.length && sandbox !== 'workspace-write') throw new Error('CODEX_NETWORK_ALLOW currently requires CODEX_SANDBOX=workspace-write.');
  const codexApprovalPolicy = env.CODEX_APPROVAL_POLICY?.trim() || 'on-request';
  if (codexApprovalPolicy !== 'on-request' && codexApprovalPolicy !== 'never') throw new Error('CODEX_APPROVAL_POLICY must be on-request or never.');
  const codexApprovalsReviewer = env.CODEX_APPROVALS_REVIEWER?.trim() || 'user';
  if (!['user', 'auto_review'].includes(codexApprovalsReviewer)) throw new Error('CODEX_APPROVALS_REVIEWER must be user or auto_review.');
  const piApprovalPolicy = env.PI_APPROVAL_POLICY?.trim() || 'on-request';
  if (!['on-request', 'never'].includes(piApprovalPolicy)) throw new Error('PI_APPROVAL_POLICY must be on-request or never.');
  const piReasoningEffort = env.PI_REASONING_EFFORT?.trim() || undefined;
  if (piReasoningEffort && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(piReasoningEffort)) throw new Error('PI_REASONING_EFFORT must be off, minimal, low, medium, high, xhigh, max or blank.');
  const claudePermissionMode = env.CLAUDE_PERMISSION_MODE?.trim() || 'acceptEdits';
  if (!['acceptEdits', 'auto'].includes(claudePermissionMode)) throw new Error('CLAUDE_PERMISSION_MODE must be acceptEdits or auto.');
  const claudeApprovalPolicy = env.CLAUDE_APPROVAL_POLICY?.trim() || 'on-request';
  if (claudeApprovalPolicy !== 'on-request' && claudeApprovalPolicy !== 'never') throw new Error('CLAUDE_APPROVAL_POLICY must be on-request or never.');
  const claudeSkillsEnabled = env.CLAUDE_SKILLS_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(claudeSkillsEnabled)) throw new Error('CLAUDE_SKILLS_ENABLED must be true or false.');
  const claudeDelegationEnabled = env.CLAUDE_DELEGATION_ENABLED?.trim() || 'false';
  if (!['true', 'false'].includes(claudeDelegationEnabled)) throw new Error('CLAUDE_DELEGATION_ENABLED must be true or false.');
  const claudeReasoningEffort = env.CLAUDE_REASONING_EFFORT?.trim() || undefined;
  if (claudeReasoningEffort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(claudeReasoningEffort)) throw new Error('CLAUDE_REASONING_EFFORT must be low, medium, high, xhigh, max or blank.');
  const claudeServiceTier = env.CLAUDE_SERVICE_TIER?.trim() || undefined;
  if (claudeServiceTier && !['default', 'fast'].includes(claudeServiceTier)) throw new Error('CLAUDE_SERVICE_TIER must be default, fast or blank.');
  const ownerDiagnosticSummaries = env.OWNER_DIAGNOSTIC_SUMMARIES?.trim() || 'true';
  if (!['true', 'false'].includes(ownerDiagnosticSummaries)) throw new Error('OWNER_DIAGNOSTIC_SUMMARIES must be true or false.');
  const turnCompletionReactions = env.TURN_COMPLETION_REACTIONS?.trim() || 'true';
  if (!['true', 'false'].includes(turnCompletionReactions)) throw new Error('TURN_COMPLETION_REACTIONS must be true or false.');
  const timeoutMs = Number(env.TASK_TIMEOUT_SECONDS || '86400') * 1000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 86_400_000) {
    throw new Error('TASK_TIMEOUT_SECONDS must be between 1 and 86400.');
  }
  const rawBallast = env.DISK_BALLAST_MIB?.trim() || '256';
  const diskBallastMiB = Number(rawBallast);
  if (!/^[0-9]+$/.test(rawBallast) || diskBallastMiB > 4096) {
    throw new Error('DISK_BALLAST_MIB must be a whole number from 0 to 4096.');
  }
  const maxMediaBytes = Number(env.MAX_MEDIA_BYTES || '536870912');
  if (!Number.isSafeInteger(maxMediaBytes) || maxMediaBytes < 1 || maxMediaBytes > 536_870_912) {
    throw new Error('MAX_MEDIA_BYTES must be between 1 and 536870912 (512 MiB).');
  }
  const mediaUploadTimeoutMs = Number(env.MEDIA_UPLOAD_TIMEOUT_SECONDS || '1800') * 1000;
  if (!Number.isSafeInteger(mediaUploadTimeoutMs) || mediaUploadTimeoutMs < 1000 || mediaUploadTimeoutMs > 86_400_000) {
    throw new Error('MEDIA_UPLOAD_TIMEOUT_SECONDS must be between 1 and 86400.');
  }
  const workerPort = Number(env.WORKER_PORT || '0');
  if (!Number.isInteger(workerPort) || workerPort < 0 || workerPort > 65535) throw new Error('WORKER_PORT must be 0 (disabled) or a port from 1 to 65535.');
  const workerInitiativeIntervalMs = Number(env.WORKER_INITIATIVE_INTERVAL_SECONDS || '0') * 1000;
  if (!Number.isSafeInteger(workerInitiativeIntervalMs / 1000) || (workerInitiativeIntervalMs !== 0 &&
      (workerInitiativeIntervalMs < 60_000 || workerInitiativeIntervalMs > 86_400_000))) {
    throw new Error('WORKER_INITIATIVE_INTERVAL_SECONDS must be 0 (disabled) or between 60 and 86400.');
  }
  return {
    workerPort,
    compactionFiles: compactionFiles(env.RIFTJACK_COMPACTION_FILES),
    workerInitiativeIntervalMs,
    ...(env.EXECUTOR_CLIENTS_FILE?.trim() && { executorClientsFile: env.EXECUTOR_CLIENTS_FILE.trim() }),
    githubSubscriptionsFile: env.GITHUB_SUBSCRIPTIONS_CONFIG?.trim() || undefined,
    ...(env.CHROMEHAUS_CONFIG?.trim() && { forumConfig: env.CHROMEHAUS_CONFIG.trim() }),
    homeserver: homeserver.toString().replace(/\/$/, ''),
    matrixHttpVersion: matrixHttpVersion as MatrixHttpVersion,
    adminUrl: adminUrl.toString().replace(/\/$/, ''),
    sshTunnel: loadTunnelConfig(env, adminUrl),
    owner,
    detachedApprovalByBot: detachedApprovalByBot(env.DETACHED_AUTO_APPROVE_ARGV, owner),
    registrationSecret: env.SYNAPSE_REGISTRATION_SHARED_SECRET?.trim(),
    adminToken: env.SYNAPSE_ADMIN_TOKEN?.trim(),
    codexModel: env.CODEX_MODEL?.trim() || undefined,
    codexReasoningEffort: env.CODEX_REASONING_EFFORT?.trim() || undefined,
    codexServiceTier: env.CODEX_SERVICE_TIER?.trim() || undefined,
    codexPath: env.CODEX_PATH?.trim() || 'codex',
    codexNetworkAllow,
    claudeModel: env.CLAUDE_MODEL?.trim() || undefined,
    claudeReasoningEffort,
    claudeServiceTier,
    claudeDelegationEnabled: claudeDelegationEnabled === 'true',
    claudeSkillsEnabled: claudeSkillsEnabled === 'true',
    piReasoningEffort,
    piApprovalPolicy: piApprovalPolicy as 'on-request' | 'never',
    piPath: env.PI_PATH?.trim() || 'pi',
    piModel: env.PI_MODEL?.trim() || undefined,
    claudePath: env.CLAUDE_PATH?.trim() || 'claude',
    claudePermissionMode: claudePermissionMode as 'acceptEdits' | 'auto',
    claudeApprovalPolicy: claudeApprovalPolicy as 'on-request' | 'never',
    workspace,
    sandbox: sandbox as 'workspace-write' | 'read-only',
    codexApprovalPolicy: codexApprovalPolicy as 'on-request' | 'never',
    codexApprovalsReviewer: codexApprovalsReviewer as 'user' | 'auto_review',
    dataDir: resolve(env.DATA_DIR || './data'),
    timeoutMs,
    turnCompletionReactions: turnCompletionReactions === 'true',
    ownerDiagnosticSummaries: ownerDiagnosticSummaries === 'true',
    diskBallastMiB,
    maxMediaBytes,
    mediaUploadTimeoutMs,
    fetch: loadFetchConfig(env, workspace),
    drawio: loadDrawioConfig(env, workspace),
    ...optionalAudioConfig(env, workspace),
  };
}
export type Config = ReturnType<typeof loadConfig>;

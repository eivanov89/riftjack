import { isAbsolute, relative, resolve } from 'node:path';
import { realpathSync } from 'node:fs';

export type ExecutorPolicy = {
  workspace: string; mode: 'limited' | 'full'; senders: string[]; rooms: string[];
  sudoActions: Record<string, string[]>;
};
export type RunRequest = { action: 'run'; id: string; argv: string[]; cwd: string; timeoutSeconds: number; wakeIntervalSeconds: number };
type ControlRequest = { action: 'status' | 'cancel' | 'log'; id: string };
export type Request = RunRequest | ControlRequest;
export type ExecutorRunOptions = { cwd?: string; timeoutSeconds?: number | null; wakeIntervalSeconds?: number | null } &
  ({ argv: string[]; sudo?: boolean; sudoAction?: never } | { sudoAction: string; argv?: never; sudo?: never });
type WireRun = { action: 'run'; id: string } & ExecutorRunOptions;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const validId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(v);
export const validExecutorArgv = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 128 &&
  v.every(x => typeof x === 'string' && x.length <= 8192 && !x.includes('\0')) && isAbsolute(v[0]);
export function executorPolicy(value: unknown): ExecutorPolicy {
  if (!record(value) || Object.keys(value).some(k => !['workspace', 'mode', 'senders', 'rooms', 'sudoActions'].includes(k)) ||
    typeof value.workspace !== 'string' || !isAbsolute(value.workspace) || !['limited', 'full'].includes(String(value.mode)) ||
    !Array.isArray(value.senders) || !value.senders.length || !value.senders.every(x => typeof x === 'string' && /^@[^\s:]+:\S+$/.test(x)) ||
    !Array.isArray(value.rooms) || !value.rooms.length || !value.rooms.every(x => typeof x === 'string' && /^![^\s:]+:\S+$/.test(x)) ||
    (value.sudoActions !== undefined && (!record(value.sudoActions) || !Object.entries(value.sudoActions).every(([k, v]) => validId(k) && validExecutorArgv(v))))) {
    throw new Error('Invalid executor policy: supply workspace, mode, senders, rooms and optional fixed sudoActions.');
  }
  return { workspace: realpathSync(value.workspace), mode: value.mode as ExecutorPolicy['mode'],
    senders: value.senders as string[], rooms: value.rooms as string[], sudoActions: value.sudoActions as Record<string, string[]> ?? {} };
}
// Decode the requested operation before applying host-owned command and workspace policy.
export function parseExecutorWire(body: string, bot: string): WireRun | ControlRequest | undefined {
  const prefix = `!exec ${bot} `;
  if (!body.startsWith(prefix)) return;
  if (body.length > 16_000) throw new Error('Executor request exceeds 16000 characters.');
  let v: unknown;
  try { v = JSON.parse(body.slice(prefix.length)); } catch { throw new Error('Supply one JSON object after !exec and the executor Matrix ID.'); }
  if (!record(v) || !validId(v.id)) throw new Error('Supply an id of 1–64 letters, digits, underscores or hyphens.');
  if (v.action === 'status' || v.action === 'cancel' || v.action === 'log') {
    if (Object.keys(v).some(k => !['action', 'id'].includes(k))) throw new Error('Unexpected control field.');
    return { action: v.action, id: v.id };
  }
  if (v.action !== 'run' || Object.keys(v).some(k => !['action', 'id', 'argv', 'cwd', 'timeoutSeconds', 'sudo', 'sudoAction', 'wakeIntervalSeconds'].includes(k))) throw new Error('Unknown executor action or field.');
  const { wakeIntervalSeconds, timeoutSeconds } = v;
  if (wakeIntervalSeconds != null && (typeof wakeIntervalSeconds !== 'number' || !Number.isInteger(wakeIntervalSeconds) ||
      (wakeIntervalSeconds !== 0 && (wakeIntervalSeconds < 10 || wakeIntervalSeconds > 86400)))) {
    throw new Error('wakeIntervalSeconds must be 0 (off) or 10–86400.');
  }
  if (timeoutSeconds != null && (typeof timeoutSeconds !== 'number' || !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 || timeoutSeconds > 86400)) throw new Error('timeoutSeconds must be 1–86400.');
  if (v.cwd !== undefined && typeof v.cwd !== 'string') throw new Error('cwd must be a workspace directory.');
  if (v.sudoAction !== undefined) {
    if (!validId(v.sudoAction) || v.argv !== undefined || v.sudo !== undefined) throw new Error('Use an owner-configured sudoAction without argv or sudo.');
  } else if (!validExecutorArgv(v.argv) || (v.sudo !== undefined && typeof v.sudo !== 'boolean')) {
    throw new Error('argv must start with an absolute executable path.');
  }
  return v as WireRun;
}

export function parseExecutorRequest(body: string, bot: string, policy: ExecutorPolicy, accepted?: RunRequest): Request | undefined {
  const request = parseExecutorWire(body, bot);
  if (request?.action !== 'run') return request;
  const path = resolve(policy.workspace, request.cwd ?? '.');
  // Older receipts kept only the canonical cwd. An exact match can compare
  // the saved run even after that directory disappears. New runs always resolve it.
  const cwd = accepted?.id === request.id && accepted.cwd === path ? accepted.cwd : realpathSync(path);
  const rel = relative(policy.workspace, cwd);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('cwd must be inside the workspace.');
  let command: string[];
  if (request.sudoAction !== undefined) {
    if (!Object.hasOwn(policy.sudoActions, request.sudoAction)) throw new Error('Use an owner-configured sudoAction without argv or sudo.');
    command = ['/usr/bin/sudo', '-n', '--', ...policy.sudoActions[request.sudoAction]];
  } else {
    if (request.sudo && policy.mode !== 'full') throw new Error('Arbitrary sudo is disabled by the owner.');
    command = request.sudo ? ['/usr/bin/sudo', '-n', '--', ...request.argv] : request.argv;
  }
  return { action: 'run', id: request.id, argv: command, cwd, timeoutSeconds: request.timeoutSeconds ?? 3600,
    wakeIntervalSeconds: request.wakeIntervalSeconds ?? 0 };
}

export function executorRoomAllowed(state: any[], bot: string, sender: string, policy: ExecutorPolicy): boolean {
  const get = (type: string) => state.find(e => e.type === type && e.state_key === '')?.content;
  return policy.senders.includes(sender) && get('m.room.encryption')?.algorithm === 'm.megolm.v1.aes-sha2' &&
    get('m.room.join_rules')?.join_rule === 'invite' && get('m.room.history_visibility')?.history_visibility === 'joined' &&
    [bot, sender].every(id => state.some(e => e.type === 'm.room.member' && e.state_key === id && e.content?.membership === 'join'));
}

export type ExecutorOperation = { jobId: string; token: string; action: Request['action'] };
export type ExecutorObservation = ExecutorOperation & { request: string; originalRequest?: string; sequence: number; state: string; code?: number | null; signal?: string | null; tail?: string; detail?: string };
export function executorOperation(v: unknown): v is ExecutorOperation {
  return record(v) && validId(v.jobId) && validId(v.token) && typeof v.action === 'string' && ['run', 'status', 'log', 'cancel'].includes(v.action);
}
export const executorTerminal = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'output_limit', 'rejected']);

export function executorObservation(v: unknown): v is ExecutorObservation {
  if (!record(v)) return false;
  return typeof v.request === 'string' && v.request.length > 0 &&
    (v.originalRequest === undefined || (v.action === 'run' && typeof v.originalRequest === 'string' && v.originalRequest.length > 0)) &&
    typeof v.sequence === 'number' && Number.isSafeInteger(v.sequence) && v.sequence > 0 &&
    typeof v.state === 'string' && (executorTerminal.has(v.state) || ['queued', 'starting', 'running', 'uncertain'].includes(v.state)) &&
    (v.tail === undefined || typeof v.tail === 'string') && (v.detail === undefined || typeof v.detail === 'string') &&
    (v.code == null || Number.isSafeInteger(v.code)) && (v.signal == null || typeof v.signal === 'string') && executorOperation(v);
}

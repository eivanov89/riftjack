import { AppServer } from './app-server.js';
import type { Config } from './config.js';
import { PublicError, UsageLimitError } from './errors.js';
import { formatUsageTable, USAGE_COLUMNS } from './usage-table.js';

type Window = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
type Limits = { limitId?: string | null; rateLimitReachedType?: string | null; primary?: Window | null; secondary?: Window | null };
export type CodexRateLimits = {
  rateLimits?: Limits | null;
  rateLimitsByLimitId?: Record<string, Limits> | null;
  rateLimitResetCredits?: { availableCount: number } | null;
};

function codexLimits(result: CodexRateLimits) {
  return result.rateLimitsByLimitId?.codex
    ?? (!result.rateLimits?.limitId || result.rateLimits.limitId === 'codex' ? result.rateLimits : undefined);
}

// A snapshot describes individual windows. A reset time does not guarantee that all
// account limits will clear, particularly when both windows have been exhausted.
export function codexQuotaError(result?: CodexRateLimits | null, now = Date.now()): UsageLimitError {
  const reason = 'Codex has reached its usage limit.';
  const limits = result && codexLimits(result);
  switch (limits?.rateLimitReachedType) {
    case 'workspace_owner_credits_depleted': return new UsageLimitError('Codex reports that the workspace owner’s credits are exhausted. Check the workspace billing settings.');
    case 'workspace_member_credits_depleted': return new UsageLimitError('The Codex workspace member has run out of credits. Ask the workspace owner to check the member’s credit allocation.');
    case 'workspace_owner_usage_limit_reached': return new UsageLimitError('Codex reports a workspace owner usage limit. Check the workspace usage settings.');
    case 'workspace_member_usage_limit_reached': return new UsageLimitError('Codex reports a workspace member usage limit. Ask the workspace owner to check the member’s limit.');
  }
  const windows = [limits?.primary, limits?.secondary];
  const resets: string[] = [];
  let retryAt: number | undefined;
  for (const [minutes, label] of [[300, '5-hour'], [10080, 'Weekly']] as const) {
    const window = windows.find(w => w?.windowDurationMins === minutes && w.usedPercent === 100);
    const timestamp = window?.resetsAt;
    if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp >= 1e10 || timestamp * 1000 <= now) continue;
    retryAt = Math.max(retryAt ?? 0, timestamp * 1000);
    const utc = new Date(timestamp * 1000).toISOString().slice(0, 19).replace('T', ' ').replace(/:00$/, '');
    resets.push(`${label} limit resets at ${utc} UTC.`);
  }
  return new UsageLimitError([reason, ...(resets.length ? resets : ['Reset time unavailable. Check !usage later.'])].join(' '), retryAt);
}

export function formatCodexUsage(result: CodexRateLimits, now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const limits = codexLimits(result);
  // Weekly limits may appear in either slot. Other model/product buckets are not Codex quota.
  const week = [limits?.primary, limits?.secondary].find(window => window?.windowDurationMins === 10080
    && Number.isFinite(window.usedPercent) && window.usedPercent >= 0);
  const resetsAt = typeof week?.resetsAt === 'number' && Number.isFinite(week.resetsAt)
    ? new Date(week.resetsAt * 1000) : undefined;
  const reset = resetsAt && Number.isFinite(resetsAt.getTime()) ? resetsAt : undefined;
  const periods = week ? [{ kind: 'week', used: week.usedPercent, resetsAt: reset }] : [];
  const resetDate = reset && reset > now ? new Intl.DateTimeFormat('en-US', {
    timeZone, dateStyle: 'long', timeStyle: 'short',
  }).format(reset) + ` (${timeZone})` : 'unavailable';
  // The count is authoritative: the service can omit or truncate individual credit details.
  const count = result.rateLimitResetCredits?.availableCount;
  const available = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? String(count) : 'unavailable';
  return ['### Codex usage limits', '', week
    ? formatUsageTable(periods, USAGE_COLUMNS.filter(spec => spec.kind === 'week'), now)
    : 'Weekly limit unavailable. Try !usage again later.',
    '', `Next weekly reset: ${resetDate}.`,
    `Additional resets available: ${available}.`,
    '', 'Shared ChatGPT account limit across all Codex bots.'].join('\n');
}

// Read account metadata only: no model turn, API-key fallback or quota reset.
export async function codexUsage(config: Config, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const server = new AppServer(config, () => {}, () => {});
  const abort = () => { void server.close(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    await server.initialize();
    const auth = await server.request<{ account?: { type: string } }>('account/read', { refreshToken: false });
    signal.throwIfAborted();
    if (auth.account?.type !== 'chatgpt') throw new PublicError('Sign in to Codex with your ChatGPT account to use !usage.');
    const result = await server.request<CodexRateLimits>('account/rateLimits/read', {});
    signal.throwIfAborted();
    return formatCodexUsage(result);
  } finally {
    signal.removeEventListener('abort', abort);
    await server.close();
  }
}

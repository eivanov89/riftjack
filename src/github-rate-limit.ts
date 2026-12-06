type CoreQuota = { limit?: number; used?: number; remaining: number; reset_at?: string; observed_at: string };
type Throttle = { reason: 'primary' | 'secondary' | 'retry_after'; http_status: number; observed_at: string; retry_at: string };

function count(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function deadline(ms: number): number | undefined {
  return Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

function coreQuota(limit: unknown, used: unknown, remaining: unknown, reset: unknown, observed_at: string): CoreQuota | undefined {
  const left = count(remaining);
  if (left === undefined) return;
  const resetMs = deadline((count(reset) ?? NaN) * 1000);
  return { limit: count(limit), used: count(used), remaining: left,
    reset_at: resetMs === undefined ? undefined : new Date(resetMs).toISOString(), observed_at };
}

function retryDeadline(value: string | undefined, now: number) {
  if (!value) return;
  const seconds = count(value);
  if (seconds !== undefined) return deadline(now + seconds * 1000);
  if (/^[A-Za-z]{3},/.test(value)) return deadline(Date.parse(value));
}

export class GitHubRateLimit {
  retryAt = 0;
  private failures = 0;
  private core?: CoreQuota;
  private lastThrottle?: Throttle;

  report(source: 'github' | 'cached') {
    return { source, core: this.core ?? null, paused: this.retryAt > Date.now(), last_throttle: this.lastThrottle ?? null };
  }

  observe(rawHeaders: string, status: number, data: any, inspecting: boolean) {
    const headers = new Map<string, string>();
    for (const line of rawHeaders.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
    const now = Date.now();
    const observed_at = new Date(now).toISOString();
    const ok = status >= 200 && status < 300;
    const bodyCore = inspecting && ok ? data?.resources?.core : undefined;
    const remaining = count(headers.get('x-ratelimit-remaining'));
    const reset = deadline((count(headers.get('x-ratelimit-reset')) ?? NaN) * 1000);
    const reportedCore = coreQuota(bodyCore?.limit, bodyCore?.used, bodyCore?.remaining, bodyCore?.reset, observed_at);
    if (reportedCore) {
      this.core = reportedCore;
    } else if (remaining !== undefined && (headers.get('x-ratelimit-resource') ?? 'core') === 'core') {
      this.core = coreQuota(headers.get('x-ratelimit-limit'), headers.get('x-ratelimit-used'), remaining,
        headers.get('x-ratelimit-reset'), observed_at);
    }

    // A status read is free against the primary quota, but still subject to secondary limits.
    const message = typeof data?.message === 'string' ? data.message : '';
    const primary = remaining === 0 || reportedCore?.remaining === 0 || (status === 403 && /API rate limit exceeded/i.test(message));
    const retry = retryDeadline(headers.get('retry-after'), now);
    const secondary = status === 429 || (status === 403 && (retry !== undefined || /secondary rate limit|abuse detection/i.test(message)));
    const reason = primary ? 'primary' : secondary ? 'secondary' : retry !== undefined ? 'retry_after' : undefined;
    if (!reason) {
      if (ok) this.failures = 0;
      return;
    }
    const coreReset = reportedCore?.remaining === 0 && reportedCore.reset_at ? Date.parse(reportedCore.reset_at) : 0;
    const until = Math.max(retry ?? 0, primary ? reset ?? 0 : 0, coreReset);
    if (primary || secondary) this.failures = Math.min(this.failures + 1, 7);
    const fallback = Math.min(3_600_000, 60_000 * 2 ** Math.max(0, this.failures - 1));
    this.retryAt = Math.max(now, until || now + fallback);
    this.lastThrottle = { reason, http_status: status, observed_at, retry_at: new Date(this.retryAt).toISOString() };
    return this.lastThrottle;
  }

}

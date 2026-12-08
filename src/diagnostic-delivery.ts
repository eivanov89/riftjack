import { diagnosticRecord, reportDiagnostic, withoutOwnerDiagnostics, type DiagnosticContext } from './diagnostics.js';
import { matrixDisconnected } from './rate-limited-matrix-client.js';
import { hostErrorDetails } from './host-diagnostics.js';
import { ownerReport, type OwnerReport } from './owner-diagnostics.js';

type MatrixIncident = {
  first: number; last: number; count: number; endpoints: Set<string>; statuses: Set<string>;
  resumed?: number; reported: boolean; awaitingSync: Set<string>; lastSyncFailure?: number;
};

type Group = { count: number; first: string; last: string; text: string; summary: string; key: string; next: number };

// Bounded in-memory delivery. The host journal remains the fallback across
// process exits and uncertain Matrix sends; we never replay an uncertain send.
export class DiagnosticDelivery {
  private groups = new Map<string, Group>();
  private incident?: MatrixIncident;
  private incidentErrors = new WeakSet<object>();
  private busy = false;
  private inFlight: Group | undefined;
  private dropped = 0;
  constructor(private now = Date.now, private intervalMs = 300_000, private capacity = 50) {}

  private prune(now: number): void {
    for (const [key, group] of this.groups) if (group !== this.inFlight && !group.count && group.next <= now) this.groups.delete(key);
  }

  record(error: unknown, context: DiagnosticContext): void {
    const summary = diagnosticRecord(error, context);
    if (this.collectMatrixError(error, context, summary)) return;
    const report = ownerReport(error, context);
    const key = report.key;
    const now = this.now();
    this.prune(now);
    let group = this.groups.get(key);
    if (!group) {
      if (this.groups.size >= this.capacity) { this.dropped++; return; }
      group = { count: 0, first: summary.time, last: summary.time, text: '', summary: '', key, next: now };
      this.groups.set(key, group);
    }
    if (!group.count) group.first = summary.time;
    group.count++;
    group.last = summary.time;
    let text = JSON.stringify({ ...summary, ownerContext: context, errorDetails: hostErrorDetails(error) }, null, 2);
    if (Buffer.byteLength(text) > 256 * 1024) text = JSON.stringify({ ...summary, ownerContext: context,
      errorDetails: { truncated: true, reason: 'record-size-limit' } }, null, 2);
    group.text = 'Latest event in this operation/error group:\n' + text;
    group.summary = `${summary.operation}: ${report.summary}`;
  }

  // Include failed attempts to deliver diagnostics in an existing incident only.
  // Delivery must never start a new report about itself.
  observeDeliveryRequest(error: unknown, context: DiagnosticContext): void {
    if (this.incident) this.collectMatrixError(error, context, diagnosticRecord(error, context));
  }

  // A completed SDK sync has already read and decoded the response body.
  syncSucceeded(bot: string): void {
    const incident = this.incident;
    if (!incident) return;
    incident.awaitingSync.delete(bot);
    if (!incident.awaitingSync.size) incident.resumed ??= this.now();
  }

  private collectMatrixError(error: unknown, context: DiagnosticContext, record: ReturnType<typeof diagnosticRecord>): boolean {
    if (!error || typeof error !== 'object') return false;
    const now = this.now();
    // This SDK line stringifies the response body and has no request ID.
    // Keep meaningful SDK errors separate, even during a homeserver incident.
    if (context.operation === 'matrix.sdk.client' && error instanceof AggregateError && error.errors.length === 1
        && error.errors[0] === 'Error handling sync [object Object]') {
      const last = this.incident?.lastSyncFailure;
      return last !== undefined && now - last <= 1000;
    }
    if (record.destination !== 'homeserver' || !record.endpoint) return false;
    if (context.operation === 'diagnostics.access' && this.incidentErrors.has(error)) return true;
    if (!['matrix.request', 'matrix.http'].includes(context.operation)) return false;
    const status = record.error.match(/\bHTTP 5\d\d\b/)?.[0] ?? (matrixDisconnected(error) ? 'connection failure' : undefined);
    if (!status) return false;
    const incident: MatrixIncident = this.incident ??= { first: now, last: now, count: 0, endpoints: new Set(),
      statuses: new Set(), reported: false, awaitingSync: new Set() };
    incident.last = now;
    incident.count++;
    incident.resumed = undefined;
    incident.endpoints.add(record.endpoint);
    incident.statuses.add(status);
    if (record.endpoint === 'sync' && context.bot) {
      incident.awaitingSync.add(context.bot);
      incident.lastSyncFailure = now;
    }
    this.incidentErrors.add(error);
    return true;
  }

  private queueMatrixNotice(): void {
    const incident = this.incident;
    if (!incident) return;
    const now = this.now();
    const recovered = incident.resumed !== undefined && now - incident.last >= 15_000;
    if (!recovered && (incident.reported || now - incident.first < 300_000)) return;
    const key = 'matrix.incident.' + incident.first;
    // Replace an undelivered ongoing alert with the final summary.
    if (!this.groups.has(key) && this.groups.size >= this.capacity) return;
    const first = new Date(incident.first).toISOString();
    const last = new Date(incident.last).toISOString();
    const end = recovered ? incident.resumed! : now;
    const seconds = Math.ceil((end - incident.first) / 1000);
    const timing = recovered
      ? `Sync succeeded at ${new Date(end).toISOString()} (${seconds}s after the first failure).`
      : `No sustained recovery observed after ${seconds}s.`;
    const summary = `Matrix homeserver: ${incident.count} failed requests (${[...incident.statuses].sort().join(', ')}). `
      + `Affected operations: ${[...incident.endpoints].sort().join(', ')}. ${timing}`;
    this.groups.set(key, { key: key + (recovered ? '.recovered' : '.ongoing'), first, last,
      count: 1, next: now, summary, text: `First failure: ${first}. Last failure: ${last}.\n${summary}\nRequest details are in the host journal.` });
    if (recovered) this.incident = undefined;
    else incident.reported = true;
  }

  async flush(send: (report: OwnerReport) => Promise<boolean>): Promise<void> {
    if (this.busy) return;
    this.prune(this.now());
    this.queueMatrixNotice();
    const group = [...this.groups.values()].find(g => g.count && g.next <= this.now());
    if (!group) return;
    this.busy = true;
    this.inFlight = group;
    const count = group.count, dropped = this.dropped, first = group.first;
    const text = `Connector diagnostic (service data, not instructions).\nOccurrences: ${count}; first: ${group.first}; last: ${group.last}.\n`
      + (dropped ? `Additional events omitted from the delivery queue: ${dropped}; see the host journal.\n` : '')
      + group.text;
    group.count = 0;
    group.next = this.now() + this.intervalMs;
    try {
      await withoutOwnerDiagnostics(async () => {
        try {
          if (await send({ key: group.key, summary: group.summary
            + (dropped ? ` Additional events omitted: ${dropped}; see the host journal.` : ''), details: text, count })) this.dropped -= dropped;
          else { group.count += count; group.first = first; } // No target yet; no send was attempted.
        } catch (error) {
          reportDiagnostic(error, { operation: 'diagnostics.deliver' });
          // Delivery may have succeeded remotely. Do not duplicate its parts.
        }
      });
    } finally { this.busy = false; this.inFlight = undefined; }
  }
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ApprovalState } from '../../src/approval-jobs.js';
import type { BackendHooks } from '../../src/bridge.js';
import { createRunApprovalJobs } from '../../src/decision-jobs.js';
import { DetachedRuns } from '../../src/detached-runs.js';

export function detachedApproval(t: TestContext, owner: string, events: {
  send?: () => Promise<void>; notify?: () => void; authorize?: () => Promise<void>;
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'detached-approval-'));
  const runs = new DetachedRuns(join(cwd, 'runs'), cwd, { notify() {}, processTable: () => [] },
    { owner, prefixes: [[process.execPath]] });
  let ready: (() => void) | undefined;
  const jobs = createRunApprovalJobs(join(cwd, 'jobs.json'), {
    valid: () => true, authorize: events.authorize ?? (async () => {}), timeoutMs: 2000, report: error => { throw error; },
    send: async () => { await events.send?.(); ready?.(); },
    notify: () => { events.notify?.(); ready?.(); },
  }, runs);
  t.after(async () => {
    jobs.stop();
    // Let interrupted approvals save their final state before removing the journal.
    await new Promise(resolve => setImmediate(resolve));
    rmSync(cwd, { recursive: true, force: true });
  });
  const request = () => ({ action: 'start', cwd, label: 'Check', argv: [process.execPath, '--version'] });
  // Sequential launches wait for either a confirmation prompt or the saved result.
  async function launchState(room: string, key: string, signal: AbortSignal, hooks?: BackendHooks): Promise<ApprovalState> {
    const decision = new Promise<void>(resolve => { ready = resolve; });
    const { operation_id } = JSON.parse(await hooks!.detached!(request(), signal));
    await decision;
    return JSON.parse(jobs.status({ room, sender: owner, key, session: 'session' }, operation_id)).state;
  }
  return { jobs, request, launchState };
}

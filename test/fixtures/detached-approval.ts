import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createRunApprovalJobs } from '../../src/decision-jobs.js';
import { DetachedRuns } from '../../src/detached-runs.js';

export function detachedApproval(t: TestContext, owner: string, events: {
  send: () => Promise<void>; notify: () => void; authorize?: () => Promise<void>;
}) {
  const cwd = mkdtempSync(join(tmpdir(), 'detached-approval-'));
  const runs = new DetachedRuns(join(cwd, 'runs'), cwd, { notify() {}, processTable: () => [] },
    { owner, prefixes: [[process.execPath]] });
  const jobs = createRunApprovalJobs(join(cwd, 'jobs.json'), {
    valid: () => true, authorize: async () => {}, timeoutMs: 2000, report: error => { throw error; }, ...events,
  }, runs);
  t.after(async () => {
    jobs.stop();
    // Let interrupted approvals save their final state before removing the journal.
    await new Promise(resolve => setImmediate(resolve));
    rmSync(cwd, { recursive: true, force: true });
  });
  const request = () => ({ action: 'start', cwd, label: 'Check', argv: [process.execPath, '--version'] });
  return { jobs, request };
}

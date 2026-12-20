import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Model one offline rotation of completed jobs, preserving unrelated receipts.
export function retire(file: string, match: (id: string) => boolean) {
  const jobs: { id: string; requestId: string; origin: unknown }[] = JSON.parse(readFileSync(file, 'utf8')).jobs;
  const ledger = JSON.stringify(jobs.filter(job => match(job.id)).map(({ id, requestId, origin }) =>
    ({ id, requestId, origin, generation: 'previous', outcome: 'failed' })));
  writeFileSync(file + '.retired', ledger);
  writeFileSync(file, JSON.stringify({ version: 2, jobs: jobs.filter(job => !match(job.id)),
    retiredSha256: createHash('sha256').update(ledger).digest('hex') }));
}

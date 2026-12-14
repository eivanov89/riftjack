import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveExecutorJson } from './executor-queue.js';
import type { FailedDecryption } from './worker-matrix-client.js';

// Only the executor holding the instance lock writes this database. A retry
// reads a bounded page, then commits its replacements after inbox admission.
export function executorDecryptionBacklog(dir: string) {
  const path = join(dir, 'decryption-backlog.sqlite');
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(`PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = EXTRA;
      CREATE TABLE IF NOT EXISTS pending (
        seq INTEGER PRIMARY KEY, room TEXT NOT NULL, event TEXT NOT NULL,
        fresh INTEGER NOT NULL, UNIQUE(room, event)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS fresh_pending ON pending(seq) WHERE fresh = 1;`);
    // Reserve up to half the requests for new arrivals, including commands
    // whose keys arrive in the next sync. Always advance the oldest entries.
    const page = db.prepare(`WITH recent AS (
      SELECT seq FROM pending WHERE fresh = 1 ORDER BY seq DESC LIMIT ?
    ), oldest AS (
      SELECT seq FROM pending WHERE seq NOT IN (SELECT seq FROM recent)
      ORDER BY seq LIMIT (? - (SELECT count(*) FROM recent))
    )
    SELECT room, event FROM pending
    WHERE seq IN (SELECT seq FROM recent UNION ALL SELECT seq FROM oldest) ORDER BY seq`);
    const exists = db.prepare('SELECT 1 FROM pending WHERE room = ? AND event = ?');
    const remove = db.prepare('DELETE FROM pending WHERE room = ? AND event = ?');
    const insert = db.prepare('INSERT INTO pending(room, event, fresh) VALUES (?, ?, ?) ON CONFLICT(room, event) DO NOTHING');
    const save = (entries: FailedDecryption[], processed: FailedDecryption[] = []) => {
      const retried = new Set(processed.map(entry => JSON.stringify([entry.room, entry.event])));
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { room, event } of processed) {
          if (remove.run(room, event).changes !== 1) throw new Error('Pending decryption page changed.');
        }
        for (const { room, event } of entries) insert.run(room, event, retried.has(JSON.stringify([room, event])) ? 0 : 1);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    };

    // A crash after the commit leaves two copies. The unique index makes
    // reimport safe, including after an older release appended new entries.
    const file = join(dir, 'decryption-backlog.json');
    let legacy: unknown = [];
    try { legacy = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!Array.isArray(legacy) || legacy.length > 10000 ||
        legacy.some(item => typeof item?.room !== 'string' || !item.room.startsWith('!') ||
          typeof item?.event !== 'string' || !item.event.startsWith('$'))) {
      throw new Error('Invalid failed-decryption journal. Restore the pending references.');
    }
    if (legacy.length) {
      save(legacy);
      saveExecutorJson(file, []);
    }
    return {
      load: (limit = 50) => page.all(Math.floor(limit / 2), limit).map(({ room, event }) => ({ room, event })),
      has: (room: string, event: string) => !!exists.get(room, event),
      save,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

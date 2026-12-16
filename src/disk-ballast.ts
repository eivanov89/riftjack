import { closeSync, constants, lstatSync, statSync, mkdirSync, openSync, readdirSync, renameSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const MiB = 1024 ** 2;
const chunk = 32;
const low = 5 * 1024 * MiB;
const critical = 1024 * MiB;
function available(path: string) {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}

function noSpace(error: unknown) {
  const e = error as { code?: string; errcode?: number } | null;
  return e?.code === 'ENOSPC' || (e?.code === 'ERR_SQLITE_ERROR' && e.errcode === 13); // SQLITE_FULL
}

// Only the process holding the instance lock manages this private directory.
// Never allocate on the path that needs space to recover from a failed write.
export class DiskBallast {
  private readonly dir: string;
  private readonly slots = new Map<number, number>();
  private filling = false;
  private paused = false;
  private depleted = false;
  private level = 0;
  private lastError?: string;
  private pending: string[] = [];
  private sending = false;

  constructor(private dataDir: string, readonly target: number, private free = available) {
    this.dir = join(dataDir, 'disk-ballast');
    try {
      this.scan();
      this.depleted = this.remaining < target && !!lstatSync(this.dir, { throwIfNoEntry: false });
    } catch (error) { this.problem(error); }
  }

  private notice(body: string) {
    // A failing diagnostic sink must never undo a successful commit.
    try { console.warn(body); } catch {}
    if (this.pending.length === 16) this.pending.shift();
    this.pending.push(body);
  }

  async deliver(send: (body: string) => Promise<boolean>) {
    if (this.sending || !this.pending.length) return;
    this.sending = true;
    const body = this.pending[0];
    try {
      if (await send(body) && this.pending[0] === body) this.pending.shift();
    } finally { this.sending = false; }
  }

  private problem(error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'allocation failed';
    if (code !== this.lastError) this.notice(`Disk ballast unavailable (${code}). Check the data directory.`);
    this.lastError = code;
  }

  mediaSpaceAvailable(dir: string, bytes: number) {
    return !this.target || this.free(dir) >= critical + bytes;
  }

  async pause(stopped: () => boolean, wait: (ms: number) => Promise<void>) {
    if (!this.paused) {
      this.paused = true;
      this.notice('Disk full. Matrix inbox waiting for space. The sync checkpoint has not advanced.');
    }
    while (!stopped()) {
      await wait(15_000);
      if (stopped()) return;
      if (this.remaining || this.free(this.dataDir) >= chunk * MiB) {
        this.paused = false;
        return;
      }
    }
  }

  private size(i: number) { return Math.min(chunk, this.target - chunk * i); }
  private path(i: number) { return join(this.dir, `reserve-${i}.bin`); }
  get remaining() { return [...this.slots.values()].reduce((a, b) => a + b, 0); }

  private scan() {
    const dir = lstatSync(this.dir, { throwIfNoEntry: false });
    if (!dir) { this.slots.clear(); return; }
    if (!dir.isDirectory() || dir.dev !== statSync(this.dataDir).dev) throw new Error('Invalid ballast directory');
    this.slots.clear();
    for (const name of readdirSync(this.dir)) {
      const match = /^reserve-(0|[1-9]\d{0,2})\.bin$/.exec(name);
      if (!match) continue;
      const i = Number(match[1]), path = this.path(i);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid ballast slot');
      // An incomplete allocation or a smaller configured reserve after restart.
      if (this.size(i) <= 0 || stat.size !== this.size(i) * MiB || stat.blocks * 512 < stat.size) unlinkSync(path);
      else this.slots.set(i, this.size(i));
    }
  }

  // Called only after ENOSPC, synchronously with the retry. Keep the other
  // chunks out of reach of competing writers until a later write needs them.
  private release() {
    const entry = [...this.slots.entries()].sort((a, b) => b[1] - a[1])[0];
    if (!entry) return 0;
    const [i, size] = entry;
    if (!lstatSync(this.dir).isDirectory()) throw new Error('Invalid ballast directory');
    const stat = lstatSync(this.path(i));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size * MiB) throw new Error('Invalid ballast slot');
    unlinkSync(this.path(i));
    this.slots.delete(i);
    this.depleted = true;
    return size;
  }

  write(save: () => void) {
    try { save(); return; }
    catch (error) {
      if (!noSpace(error) || !this.target) throw error;
      let released = 0;
      try { released = this.release(); } catch (failure) { this.problem(failure); }
      if (!released) throw error;
      const status = `Disk full. Released ${released} MiB of ballast. ${this.remaining} MiB remaining.`;
      try { save(); }
      catch (retry) { this.notice(status + ' State save failed.'); throw retry; }
      this.notice(status + ' State saved successfully.');
    }
  }

  // Allocate one chunk per pass, with real writes rather than a sparse file.
  // Never overlap allocations, even when the storage is slower than the timer.
  async maintain() {
    if (!this.target || this.filling) return;
    this.filling = true;
    try {
      const free = this.free(this.dataDir);
      const level = free < critical ? 2 : free < low ? 1 : 0;
      if (level > this.level) this.notice(level === 2
        ? 'Less than 1 GiB free. Incoming attachment downloads are paused on low-space volumes.'
        : 'Less than 5 GiB free on the Riftjack data volume.');
      this.level = level;
      this.scan();
      if (level) {
        if (this.remaining < this.target) this.depleted = true;
        return;
      }
      let i = 0;
      while (this.slots.has(i)) i++;
      const size = this.size(i);
      if (size <= 0 || free < low + size * MiB) return;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const path = this.path(i);
      const handle = await open(path, 'wx', 0o600);
      try {
        try {
          const block = randomBytes(MiB);
          for (let n = 0; n < size; n++) await handle.writeFile(block);
          await handle.sync();
          const stat = await handle.stat();
          if (stat.size !== size * MiB || stat.blocks * 512 < stat.size) throw new Error('Incomplete allocation');
        } finally { await handle.close(); }
      } catch (error) {
        unlinkSync(path);
        throw error;
      }
      this.slots.set(i, size);
      this.lastError = undefined;
      if (this.depleted && this.remaining === this.target) {
        this.depleted = false;
        this.notice(`Disk space recovered. Ballast restored to ${this.target} MiB.`);
      }
    } catch (error) { this.problem(error); }
    finally { this.filling = false; }
  }
}

// One connector per process. Other entry points (CLI, remote executors,
// supervisor) do not own the connector's reserve.
let active: DiskBallast | undefined;
export function configureBallast(ballast?: DiskBallast) { active = ballast; }
export function criticalWrite(save: () => void) {
  if (active) active.write(save);
  else save();
}
export async function waitForSpace(error: unknown, stopped: () => boolean, wait: (ms: number) => Promise<void>) {
  if (!active?.target || !noSpace(error)) return false;
  await active.pause(stopped, wait);
  return true;
}
export function mediaSpaceAvailable(dir: string, bytes = 0) {
  return !active || active.mediaSpaceAvailable(dir, bytes);
}

export function saveState(file: string, bytes: string) {
  criticalWrite(() => {
    const tmp = file + '.tmp';
    const fd = openSync(tmp, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
    renameSync(tmp, file);
  });
}

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, relative, sep } from 'node:path';
import type { BackgroundTarget } from './background-tasks.js';
import { watchFile } from './watch-conditions.js';

export type ForumSource = {
  binding: string;
  allowed: (target: BackgroundTarget) => boolean;
  check: () => Promise<{ count: number; current: () => boolean }>;
};

type Policy = { origin: string; member: number; key_file: string; cursor_file: string };
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const positive = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) > 0;

export function checkForumConfigPath(path: string, workspace: string) {
  const rel = relative(realpathSync(workspace), realpathSync(path));
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    throw new Error('Keep CHROMEHAUS_CONFIG outside agent workspaces.');
  }
}

// Only the operator selects the destination and credentials. No URLs or file
// names from a tool call, cursor document or forum response are followed.
export function loadForumPolicies(path: string | undefined, workspace: string) {
  const policies = new Map<string, Policy>();
  if (!path) return policies;
  checkForumConfigPath(path, workspace);
  let config: unknown;
  try { config = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('Cannot read CHROMEHAUS_CONFIG as JSON.'); }
  if (!object(config) || Object.keys(config).length !== 1 || !object(config.bots)) throw new Error('CHROMEHAUS_CONFIG must contain bots.');
  for (const [bot, p] of Object.entries(config.bots)) {
    if (!/^@[^\s:]+:[^\s]+$/.test(bot) || !object(p) || Object.keys(p).length !== 4 ||
        typeof p.origin !== 'string' || !URL.canParse(p.origin) || new URL(p.origin).origin !== p.origin ||
        !p.origin.startsWith('https://') || !positive(p.member) ||
        typeof p.key_file !== 'string' || !isAbsolute(p.key_file) ||
        typeof p.cursor_file !== 'string' || !p.cursor_file || isAbsolute(p.cursor_file) ||
        normalize(p.cursor_file) === '..' || normalize(p.cursor_file).startsWith('..' + sep)) {
      throw new Error('Each ChromeHaus bot needs an HTTPS origin, positive member ID, absolute key_file and relative cursor_file.');
    }
    policies.set(bot, { origin: p.origin, member: p.member, key_file: p.key_file, cursor_file: p.cursor_file });
  }
  return policies;
}

async function homePage(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('ChromeHaus home request failed.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    size += value.length;
    if (size > 512 * 1024) {
      await reader.cancel();
      throw new Error('ChromeHaus home response too large.');
    }
    chunks.push(value);
  }
}

function postCount(page: unknown, member: number, after: number) {
  if (!object(page) || page.id !== member || !Number.isSafeInteger(page.cursor) || Number(page.cursor) < after) {
    throw new Error('Unexpected ChromeHaus member or cursor.');
  }
  let count = 0;
  for (const groups of [page.mentions, page.following, page.discover]) {
    if (!Array.isArray(groups)) throw new Error('Invalid ChromeHaus groups.');
    for (const group of groups) {
      if (!object(group) || !Array.isArray(group.posts)) throw new Error('Invalid ChromeHaus group.');
      for (const post of group.posts) {
        if (!object(post) || !positive(post.seq) || post.seq <= after || post.seq > Number(page.cursor) ||
            !positive(post.author) || post.author === member || count >= 100) throw new Error('Invalid ChromeHaus post.');
        count++;
      }
    }
  }
  return count;
}

export function forumSource(policy: Policy, workspace: string, allowed: ForumSource['allowed'],
    lifetime: AbortSignal, request: typeof fetch = fetch): ForumSource {
  const { origin, member, cursor_file } = policy;
  const root = realpathSync(workspace);
  const key = createPrivateKey(watchFile(realpathSync(dirname(policy.key_file)), policy.key_file, true).text!);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('ChromeHaus needs an Ed25519 key.');
  const publicKey = createPublicKey(key).export({ format: 'jwk' }).x;
  const binding = createHash('sha256').update(JSON.stringify([origin, member, publicKey, cursor_file])).digest('hex');
  function cursor(): number {
    const state = JSON.parse(watchFile(root, cursor_file, true).text!);
    if (!object(state) || !Number.isSafeInteger(state.after) || Number(state.after) < 0 ||
        (state.id !== undefined && state.id !== member) || (state.origin !== undefined && state.origin !== origin)) {
      throw new Error('Invalid ChromeHaus cursor file.');
    }
    return Number(state.after);
  }
  return { binding, allowed, async check() {
    const after = cursor();
    const path = '/api/home?after=' + after;
    const seconds = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(18).toString('base64url');
    const data = ['ChromeHaus/1', origin, 'GET', path, seconds, nonce, createHash('sha256').digest('hex')].join('\n');
    const signature = sign(null, Buffer.from(data), key).toString('base64url');
    const response = await request(origin + path, {
      method: 'GET', redirect: 'error', signal: AbortSignal.any([lifetime, AbortSignal.timeout(15000)]),
      headers: { Authorization: 'ChromeHaus ' + [publicKey, seconds, nonce, signature].join(':') },
    });
    const count = postCount(await homePage(response), member, after);
    // The client may finish reading while the GET or room authorization is in flight.
    return { count, current: () => {
      try { return !lifetime.aborted && cursor() === after; }
      catch { return false; } // A missing or replaced cursor cannot authorize a stale notice.
    } };
  } };
}

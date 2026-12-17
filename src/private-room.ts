import { PublicError } from './errors.js';

type StateEvent = { type?: string; state_key?: string; content?: Record<string, unknown> };

// Inspect one current state response, including invitations, not just joined members.
export function isPrivateRoomState(state: StateEvent[], bot: string, sender: string): boolean {
  const content = (type: string) => state.find(e => e.type === type && e.state_key === '')?.content;
  if (bot === sender || content('m.room.encryption')?.algorithm !== 'm.megolm.v1.aes-sha2' ||
    content('m.room.join_rules')?.join_rule !== 'invite' ||
    content('m.room.history_visibility')?.history_visibility !== 'joined') return false;
  const members = state.filter(e => e.type === 'm.room.member');
  if (members.some(e => ['join', 'invite', 'knock'].includes(String(e.content?.membership)) &&
    e.state_key !== bot && e.state_key !== sender)) return false;
  return [bot, sender].every(id => members.find(e => e.state_key === id)?.content?.membership === 'join');
}

// An empty state denies access and clears discovered peers. Transient errors
// must reach the sync retry loop before it advances the inbox checkpoint.
export async function roomRead(read: () => Promise<StateEvent[]>): Promise<StateEvent[]> {
  try {
    return await read();
  } catch (error) {
    const response = error as { statusCode?: number; status?: number } | undefined;
    const status = response?.statusCode ?? response?.status;
    if (status !== 403 && status !== 404) throw error;
    return [];
  }
}

export async function isPrivateRoom(client: { getRoomAccessState: (room: string) => Promise<StateEvent[]> }, room: string,
  bot: string, sender: string, authorized: (sender: string) => boolean): Promise<boolean> {
  if (!authorized(sender)) return false;
  const state = await roomRead(() => client.getRoomAccessState(room));
  return authorized(sender) && isPrivateRoomState(state, bot, sender);
}

export async function sendReplyPart(allowed: () => Promise<boolean>, send: () => Promise<string>, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!(await allowed())) throw new PublicError('Reply withheld because this is no longer an encrypted DM with an allowed account.');
  signal?.throwIfAborted();
  return send();
}

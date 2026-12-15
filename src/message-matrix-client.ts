import { WorkerMatrixClient } from './worker-matrix-client.js';
import type { RoomState, RoomView } from './conversation-links.js';

const roomRequest = /^\/_matrix\/client\/v\d+\/(?:rooms|join)\/([^/]+)(?:\/(.*))?$/;
const roomSettings = new Set(['m.room.join_rules', 'm.room.history_visibility', 'm.room.encryption']);

async function observeRoomRead<T>(request: Promise<T>, check: (response: T) => boolean, invalidate: () => void) {
  let allowed = false;
  try {
    const response = await request;
    allowed = check(response);
    return response;
  } finally {
    if (!allowed) invalidate();
  }
}

export type MessageHistory = {
  since: number;
  heads: () => Record<string, string>;
  save: (heads: Record<string, string>) => void;
};

// The SDK normally advances /sync before emitting messages. Await durable
// inbox writes instead, and fill limited timelines before consuming next_batch.
export class MessageMatrixClient extends WorkerMatrixClient {
  history?: MessageHistory;
  roomAccess?: {
    rooms: readonly string[];
    allowed: (room: string, state: RoomState, view: RoomView) => boolean;
    invalidate: (room: string) => void;
  };

  // Observe denials before callers handle them. In particular, encryption can
  // catch a roster or room setting failure and still proceed to a send.
  override doRequest(...args: Parameters<WorkerMatrixClient['doRequest']>): ReturnType<WorkerMatrixClient['doRequest']> {
    const request = super.doRequest(...args);
    const [method, endpoint, query] = args;
    const access = this.roomAccess;
    if (!access || query?.at) return request;
    const match = roomRequest.exec(endpoint);
    if (!match) return request;
    const room = access.rooms.find(id => encodeURIComponent(id) === match[1]);
    if (!room) return request;
    const [resource, setting, key] = (match[2] ?? 'join').split('/');
    const state = resource === 'state' && (!setting || (roomSettings.has(setting) && key === ''));
    if (method !== 'GET' || (!state && resource !== 'members' && resource !== 'joined_members')) {
      return request.catch(error => {
        // A missing event or optional state key says nothing about room access.
        const status = error?.statusCode ?? error?.status;
        const roomTarget = resource === 'send' || resource === 'typing' || resource === 'join';
        if (status === 403 || (status === 404 && roomTarget)) access.invalidate(room);
        throw error;
      });
    }
    return observeRoomRead(request, response => {
      if (resource === 'members') {
        const includesJoined = (!query?.membership || query.membership === 'join') && query?.not_membership !== 'join';
        return access.allowed(room, response.chunk, includesJoined ? 'joined' : 'partial');
      }
      if (resource === 'joined_members') {
        const members = Object.keys(response.joined).map(state_key =>
          ({ type: 'm.room.member', state_key, content: { membership: 'join' } }));
        return access.allowed(room, members, 'joined');
      }
      if (setting) {
        const content = query?.format === 'event' ? response.content : response;
        return access.allowed(room, [{ type: setting, state_key: '', content }], 'partial');
      }
      return access.allowed(room, response, 'state');
    }, () => access.invalidate(room));
  }

  override async getJoinedRooms() {
    const joined = await super.getJoinedRooms();
    const access = this.roomAccess;
    if (access) for (const room of access.rooms) if (!joined.includes(room)) access.invalidate(room);
    return joined;
  }

  protected override async processSync(raw: any, emitFn?: (type: string, ...args: any[]) => Promise<any>) {
    // Invalidate pending checks before the first await. The SDK can omit
    // room.leave on a short timeline and does not emit state-only changes.
    const access = this.roomAccess;
    if (access) {
      for (const room of access.rooms) {
        const data = raw.rooms?.join?.[room];
        if (raw.rooms?.leave?.[room] || raw.rooms?.invite?.[room] ||
            changesAccess(data?.state?.events) || changesAccess(data?.timeline?.events)) access.invalidate(room);
      }
    }
    const heads = this.history?.heads() ?? {};
    for (const [room, data] of Object.entries<any>(raw.rooms?.join ?? {})) {
      const timeline = data.timeline;
      if (!Array.isArray(timeline?.events)) continue;
      if (timeline.limited && this.history) {
        timeline.events = await fillTimeline(timeline, heads[room], this.history.since, async from => {
          const page = await this.doRequest('GET', '/_matrix/client/v3/rooms/' + encodeURIComponent(room) + '/messages',
            { from, dir: 'b', limit: 100 });
          if (access?.rooms.includes(room) && (changesAccess(page.chunk) || changesAccess(page.state))) access.invalidate(room);
          return page;
        });
      }
    }
    await super.processSync(raw, emitFn);
    for (const [room, data] of Object.entries<any>(raw.rooms?.join ?? {})) {
      const id = data.timeline?.events?.at(-1)?.event_id;
      if (typeof id === 'string') heads[room] = id;
    }
    this.history?.save(heads);
  }
}

// A redaction can remove eligibility-defining state without naming its type.
const accessEvents = new Set([...roomSettings, 'm.room.member', 'm.room.redaction']);
function changesAccess(events: unknown) {
  return Array.isArray(events) && events.some(event => accessEvents.has(event?.type));
}

export async function fillTimeline(timeline: { events: any[]; prev_batch?: string }, head: string | undefined,
  since: number, page: (from: string) => Promise<{ chunk: any[]; end?: string }>): Promise<any[]> {
  const events = [...timeline.events];
  const ids = new Set(events.map(e => e.event_id));
  if (head && ids.has(head)) return events;
  let from = timeline.prev_batch;
  const tokens = new Set<string>();
  while (from) {
    if (tokens.has(from)) throw new Error('Matrix history pagination made no progress. Restart to retry recovery.');
    tokens.add(from);
    const result = await page(from);
    if (!Array.isArray(result.chunk)) throw new Error('Invalid Matrix history page.');
    const earlier: any[] = [];
    let reached = false;
    for (const event of result.chunk) {
      if (event.event_id === head || (!head && Number.isFinite(event.origin_server_ts) && event.origin_server_ts < since)) {
        reached = true; break;
      }
      if (event.event_id && !ids.has(event.event_id)) { earlier.push(event); ids.add(event.event_id); }
    }
    events.unshift(...earlier.reverse());
    if (reached || !result.chunk.length) break;
    from = result.end;
  }
  return events;
}

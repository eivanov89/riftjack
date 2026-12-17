import type { APIRoomEvent, APIRoomStateEvent } from '@vector-im/matrix-bot-sdk';

type Room = Map<string, APIRoomStateEvent>;
type Batch = { events?: APIRoomEvent[] };
type JoinedRoom = { state?: Batch; state_after?: Batch; timeline?: Batch & { limited?: boolean } };
export type AccessSync = {
  next_batch: string;
  rooms?: { join?: Record<string, JoinedRoom>; leave?: Record<string, unknown>; invite?: Record<string, unknown> };
};

const accessTypes = new Set(['m.room.member', 'm.room.encryption', 'm.room.join_rules', 'm.room.history_visibility']);

function applyEvents(id: string, room: Room, events: APIRoomEvent[] = []) {
  for (const event of events) {
    if (accessTypes.has(event.type) && typeof event.state_key === 'string') {
      room.set(JSON.stringify([event.type, event.state_key]), { ...event, state_key: event.state_key, room_id: id });
    }
  }
}

// One view per syncing bot. Never mix a /state response with deltas from a
// different point in the timeline. Only an unfiltered full sync seeds the view.
export class SyncedRoomAccess {
  private rooms = new Map<string, Room | null>();
  private token?: string;
  private expires = 0;
  private needsFull = true;

  reset() {
    this.rooms.clear();
    this.token = undefined;
    this.needsFull = true;
    this.expires = 0;
  }

  fullSyncNeeded(since: unknown) {
    return this.needsFull || !since || since !== this.token || performance.now() >= this.expires;
  }

  read(room: string): APIRoomStateEvent[] | undefined {
    if (performance.now() >= this.expires) return;
    const state = this.rooms.get(room);
    if (state === null) return []; // Left or invited, not joined.
    return state && Array.from(state.values());
  }

  apply(sync: AccessSync, full: boolean, maxAgeMs: number) {
    if (!sync?.next_batch) { this.reset(); return; }
    if (full) this.reset();
    this.needsFull = false;
    for (const [id, update] of Object.entries(sync.rooms?.join ?? {})) {
      const timeline = update.timeline?.events ?? [];
      const previous = this.rooms.get(id);
      // A limited incremental timeline can omit state changes. Redactions
      // may also change existing events in place. Rebuild at a sync boundary.
      if (!full && (!previous || (!update.state_after && update.timeline?.limited))) {
        this.rooms.delete(id);
        this.needsFull = true;
        continue;
      }
      const room = previous ?? new Map<string, APIRoomStateEvent>();
      if (update.state_after) {
        applyEvents(id, room, update.state_after.events);
      } else {
        applyEvents(id, room, update.state?.events);
        applyEvents(id, room, timeline);
      }
      if (!(full && update.state_after) && timeline.some(e => {
        if (e.type !== 'm.room.redaction') return false;
        const target = e.content?.redacts ?? (e as { redacts?: string }).redacts;
        return !target || Array.from(room.values()).some(state => state.event_id === target);
      })) {
        this.rooms.delete(id);
        this.needsFull = true;
        continue;
      }
      this.rooms.set(id, room);
    }
    // A former member's /state may describe the room as of the bot's last
    // departure. The live sync explicitly says the bot is no longer joined.
    for (const id of [...Object.keys(sync.rooms?.leave ?? {}), ...Object.keys(sync.rooms?.invite ?? {})]) {
      this.rooms.set(id, null);
    }
    this.token = sync.next_batch;
    this.expires = performance.now() + maxAgeMs;
  }
}

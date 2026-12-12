import { EncryptedRoomEvent, type MatrixClient } from '@vector-im/matrix-bot-sdk';
import { AGENT_TRIGGER, NOTICE, SERVICE, messageBody, sessionKey, type MatrixEvent } from './bridge.js';
import { isPrivateRoomState, roomRead } from './private-room.js';
import type { TaskScope } from './task-continuation.js';

type StateEvent = {room_id?:string; type?:string; state_key?:string; event_id?:string; content?:Record<string, unknown>};
type OriginalTask = {scope:TaskScope; profile:string; branch:string; revision:string};

function privateMembership(state: StateEvent[], room: string, bot: string, owner: string) {
  if (!Array.isArray(state) || state.some(e => e?.room_id !== room) || !isPrivateRoomState(state, bot, owner)) return;
  const members = state.filter(e => e.type === 'm.room.member' && e.state_key === bot);
  const id = members.length === 1 && members[0].event_id;
  return typeof id === 'string' && id.length > 1 && id.startsWith('$') ? id : undefined;
}

export function taskRoomMembership(client: MatrixClient, bot: string, authorized: (sender: string) => boolean) {
  const current = async (room: string, owner: string) => {
    if (!authorized(owner)) return;
    // After leaving, the state endpoint may still return the last visible state.
    const joined = await roomRead(() => client.getJoinedRooms());
    if (!Array.isArray(joined) || !joined.includes(room)) return;
    const state = await roomRead(() => client.getRoomState(room));
    return state && authorized(owner) ? privateMembership(state, room, bot, owner) : undefined;
  };
  const atStart = async (room: string, owner: string, event: string, original?: OriginalTask) => {
    if (!authorized(owner)) return;
    // With no surrounding events, the returned state is at this exact owner command,
    // including for a limited timeline filled from before a leave and rejoin.
    const context = await roomRead(() => client.doRequest('GET', '/_matrix/client/v3/rooms/' +
      encodeURIComponent(room) + '/context/' + encodeURIComponent(event), {limit:0}));
    if (context?.event?.event_id !== event || context.event.type !== 'm.room.encrypted' ||
        context.event.sender !== owner || context.event.room_id !== room || !Array.isArray(context.events_after) || context.events_after.length) return;
    const membership = privateMembership(context.state, room, bot, owner);
    if (!membership) return;
    if (original) {
      // Older local records can supply a candidate event ID. Only a verified
      // encrypted owner command for the recorded scope and request recovers it.
      let input: MatrixEvent;
      try { input = (await client.crypto.decryptRoomEvent(new EncryptedRoomEvent(context.event), room)).raw; }
      catch { return; } // The original command cannot establish an owner grant without its plaintext.
      const relation = input.content?.['m.relates_to'];
      const thread = relation?.rel_type === 'm.thread' ? relation.event_id : undefined;
      if (thread !== original.scope.thread || input.event_id !== event || input.sender !== owner || input.type !== 'm.room.message' || input.content?.msgtype !== 'm.text' ||
          input.content[NOTICE] || input.content[SERVICE] || input.content[AGENT_TRIGGER] || input.content['m.relates_to']?.rel_type === 'm.replace' ||
          sessionKey(room, input) !== original.scope.key || messageBody(input) !== ['!task start', original.profile, original.branch, original.revision].join(' ')) return;
    }
    return membership === await current(room, owner) ? membership : undefined;
  };
  return {current, atStart};
}

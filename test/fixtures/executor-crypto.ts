import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { DeviceId, DeviceLists, EncryptionSettings, KeysUploadRequest, OlmMachine, RoomId, UserId } from '@matrix-org/matrix-sdk-crypto-nodejs';

// Exchange the two test devices' SDK-generated keys in memory, then use the same
// Rust timeline encrypt/decrypt methods as the connector's Matrix CryptoClient.
export async function executorCrypto(t: TestContext, bot: string, host: string, room: string) {
  const agent = await OlmMachine.initialize(new UserId(bot), new DeviceId('AGENT'));
  t.after(() => agent.close());
  const executor = await OlmMachine.initialize(new UserId(host), new DeviceId('HOST'));
  t.after(() => executor.close());
  const upload = (await executor.outgoingRequests()).find(request => request instanceof KeysUploadRequest);
  assert.ok(upload);
  const keys = JSON.parse(upload.body);
  const query = agent.queryKeysForUsers([new UserId(host)]);
  await agent.markRequestAsSent(query.id, query.type, JSON.stringify({ device_keys: { [host]: { HOST: keys.device_keys } } }));
  const claim = await agent.getMissingSessions([new UserId(host)]);
  assert.ok(claim);
  const oneTimeKey = Object.entries(keys.one_time_keys).slice(0, 1);
  await agent.markRequestAsSent(claim.id, claim.type, JSON.stringify({ one_time_keys: { [host]: { HOST: Object.fromEntries(oneTimeKey) } } }));
  const roomId = new RoomId(room);
  const shares = await agent.shareRoomKey(roomId, [new UserId(host)], new EncryptionSettings());
  for (const share of shares) {
    const content = JSON.parse(share.body).messages[host].HOST;
    await executor.receiveSyncChanges(JSON.stringify([{ sender: bot, type: share.eventType, content }]), new DeviceLists(), {}, []);
    await agent.markRequestAsSent(share.id, share.type, '{}');
  }
  return {
    encrypt: async (content: object) => JSON.parse(await agent.encryptRoomEvent(roomId, 'm.room.message', JSON.stringify(content))),
    decrypt: async (event_id: string, content: unknown) => {
      const event = { type: 'm.room.encrypted', sender: bot, room_id: room, event_id, origin_server_ts: Date.now(), content };
      return JSON.parse((await executor.decryptRoomEvent(JSON.stringify(event), roomId)).event);
    },
  };
}

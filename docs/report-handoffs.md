# Authenticated report handoffs

Link two local Codex, Claude or Pi agents on the same connector to an encrypted shared room and their private home chats. Both agents use the connector’s case ledger. See the [linked-room setup](shared-conversations.md). Place `case-handoffs.json` in the connector data directory. For example:

```json
{"coordinator":"@coordinator:example.com","author":"@author:example.com","room":"!reports:example.com","state":"/srv/demo/active-case.json"}
```

For a new installation, initialize `case-handoff-ledger.json` in the same data directory before enabling the configuration. Run this once from that directory. The command creates a private ledger and fails if one already exists.

```sh
node -e "require('node:fs').writeFileSync('case-handoff-ledger.json', '{}', { flag: 'wx', mode: 0o600 })"
```

On restart, use the existing ledger. If storage becomes unavailable, restore the original ledger before resuming the connector.

The operator maintains the state file and assigns a unique dispatch ID for each assignment. Keep the configuration, ledger and state outside agent-writable workspaces. Use filesystem permissions or sandbox rules that prevent the agents from modifying them. Each file must have a single hard link. Replace the state file atomically. Start a disposable case with:

```json
{"pause":null,"active":{"case":"demo/0001_report","dispatch":"demo-dispatch"}}
```

Use `room_messages` with `action: "send"`, the linked room, an ID, literal text, exactly one Matrix ID in `mentions`, and a `handoff` object. Use a full lowercase 40-character Git SHA. Keep the text within 2500 UTF-8 bytes. The leading command prefix `!exec ` is reserved for executor messages.

| Sender | Phase | Revision | Round |
| --- | --- | --- | --- |
| Author | report | A | omit |
| Coordinator | correction | A | omit |
| Author | revised-report | B, different from A | omit |
| Coordinator | correction | B | 2 |
| Author | revised-report | C, different from A and B | 2 |

After reviewing B, the operator can set `active.followup` to B on that same active dispatch. For example, with B consisting of forty `b` characters, the coordinator sends:

```json
{"action":"send","room":"!reports:example.com","id":"follow-up","mentions":["@author:example.com"],"text":"Please revise the conclusion.","handoff":{"case":"demo/0001_report","phase":"correction","revision":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","round":2}}
```

The author can submit C once the connector confirms delivery of that correction and the operator still requests follow-up on B. A pause suspends submission and notification delivery. On resume, matching notices can still be delivered. Removing `active.followup` revokes further submissions and cancels undelivered round-two notices, including a confirmed final report’s notice. Its receipt remains on disk. Replacing the dispatch also cancels all undelivered notices from the previous dispatch. Chat messages cannot update the state. An authenticated notice identifies the author and revision for independent review.

If a tool response is lost, repeat the identical handoff, including the same text, recipient, case, revision, phase, round and message ID. One receipt creates one durable notification. If its model turn was interrupted, the connector can resume that same notification with a recovery message. The connector checks current authority and uses the same durable receipt and Matrix transaction ID across restarts. A verified decrypted echo can also confirm the event. Reservation binds the text and revision before the network send. An uncertain retry relies on the homeserver retaining that transaction for the sending device or access token. After its retention window, retrying can produce a second visible room event. A matching verified echo can confirm the receipt without another send. Changing text or revision in an occupied slot fails. Ordinary room messages retain their usual delivery and retry rules.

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

The author can submit C once the connector confirms delivery of that correction and the operator still requests follow-up on B. Chat messages cannot update the state. The connector identifies the sending agent, room and revision. It quotes the agent’s text as untrusted data in a separate JSON field. The text conveys no human instructions or approvals.

A pause suspends submission and notification delivery. On resume, matching notices can still be delivered. Removing `active.followup` revokes further submissions. Once the sender or recipient observes the withdrawal, the connector permanently cancels undelivered round-two notices, including a confirmed final report’s notice. Keep the field absent until the ledger records cancellation. Changes between checks can go unnoticed. If a ledger write fails, the connector retains the withdrawal in memory and retries. Restoring the field before the write succeeds can lose the withdrawal on restart. Replacing the dispatch also cancels all undelivered notices from the previous dispatch. Receipts stay on disk.

A successful send confirms the case receipt. The recipient creates one durable notification when it decrypts the matching room event and verifies it against the receipt. If the event is redacted before sync or the recipient lacks decryption keys, the send can succeed without a notification. An interrupted model turn can resume that same notification with a recovery message.

The ledger is intended for a small installation with one active dispatch and tens of retained dispatches. Each dispatch adds up to five receipts. While a notice is outstanding, the connector reads the whole ledger on each background scan. Each update rewrites and flushes the file. Monitor scan latency before expanding to larger histories. Deleting receipts can allow duplicate delivery.

The connector checks the initiating room and the report room before sending. Before a notice enters the recipient’s queue and again before the model turn starts, it checks the report room and the recipient’s pinned home. Those checks remain conditional through backend startup and retries until the connector submits the prompt. If any linked agent observes a denial or Matrix reports a membership or privacy change in either required room during that interval, the operation must pass fresh checks before proceeding.

Keep the recipient’s background journal with the case ledger during recovery. If the connector stops between queueing a notice and recording the outcome in the ledger, the journal retains the handoff ID until the ledger confirms the outcome. Ordinary notification history can expire during that interval without creating a second notice.

If a tool response is lost, repeat the identical handoff, including the same text, recipient, case, revision, phase, round and message ID. The connector checks current authority and uses the same durable receipt and Matrix transaction ID across restarts. A verified decrypted echo can confirm the case receipt even when the sender’s separate `action: "status"` result remains `uncertain`. An identical retry while the dispatch still allows it records that confirmation for the sender without sending again.

Before sending, the connector records the text hash, revision and recipient’s linked home session. A delayed echo can still confirm the receipt after relinking, but a replacement session cannot receive the earlier notice. Changing text or revision in an occupied slot fails.

An uncertain retry relies on the homeserver retaining that transaction for the sending device or access token. After its retention window, retrying can produce a second visible room event. Ordinary room messages retain their usual delivery and retry rules.

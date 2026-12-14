# Authenticated report handoffs

For the built-in report exchange, link two local Codex, Claude or Pi agents on the same connector to an encrypted shared room and their private home chats. Additional phases can involve other agents and rooms on that connector. All participants use the same case ledger. See the [linked-room setup](shared-conversations.md). Place `case-handoffs.json` in the connector data directory.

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

The ledger is intended for a small installation with one active dispatch and tens of retained dispatches. Each dispatch has five built-in receipt slots and one more per configured phase. While a notice is outstanding, the connector reads the whole ledger on each background scan. Each update rewrites and flushes the file. Monitor scan latency before expanding to larger histories. Deleting receipts can allow duplicate delivery.

The connector checks the initiating room and the phase’s configured room before sending. Before a notice enters the recipient’s queue and again before the model turn starts, it checks the shared room on the receipt and the recipient’s pinned home. Those checks remain conditional through backend startup and retries until the connector submits the prompt. If any linked agent observes a denial or Matrix reports a membership or privacy change in either required room during that interval, the operation must pass fresh checks before proceeding.

Keep the recipient’s background journal with the case ledger during recovery. If the connector stops between queueing a notice and recording the outcome in the ledger, the journal retains the handoff ID until the ledger confirms the outcome. Ordinary notification history can expire during that interval without creating a second notice.

If a tool response is lost, repeat the identical handoff, including the same text, recipient, case, revision, phase, round and message ID. The connector checks current authority and uses the same durable receipt and Matrix transaction ID across restarts. A verified decrypted echo can confirm the case receipt even when the sender’s separate `action: "status"` result remains `uncertain`. An identical retry while the dispatch still allows it records that confirmation for the sender without sending again.

Before sending, the connector records the text hash, revision and recipient’s linked home session. A delayed echo can still confirm the receipt after relinking, but a replacement session cannot receive the earlier notice. Changing text or revision in an occupied slot fails.

An uncertain retry relies on the homeserver retaining that transaction for the sending device or access token. After its retention window, retrying can produce a second visible room event. Ordinary room messages retain their usual delivery and retry rules.

## Additional phases and rooms

An operator can add an ordered `phases` list to `case-handoffs.json`. Use a unique lowercase phase name beginning with a letter, up to 48 characters including digits and hyphens. Each rule names the two local linked agents and their shared room. The built-in report, correction and revised-report phases continue to use the configured author, coordinator and report room. Configure `strictRoster` on linked rooms that require an exact participant list.

```json
{
  "state": "/srv/demo/active-case.json",
  "coordinator": "@editor:example.com",
  "author": "@author:example.com",
  "room": "!reports:example.com",
  "phases": [
    {"phase":"proposal","from":"@author:example.com","to":"@reviewer:example.com","room":"!reviews:example.com","dispatchRevision":"master"},
    {"phase":"assessment","from":"@reviewer:example.com","to":"@author:example.com","room":"!reviews:example.com","sameRevisionAs":"proposal"}
  ],
  "reportRequires": "assessment"
}
```

With this configuration, the operator sets `active.master` to the proposal commit. A confirmed proposal permits the reviewer to send an assessment at that same revision. A confirmed assessment permits the author to send the initial report in the reports room. A reservation awaiting confirmation cannot authorize a successor. Each new dispatch has its own receipts.

Keep a pinned revision fixed for the life of the dispatch. To replace the proposal commit, start a new dispatch. Changing `active.master` in place suspends delivery of the original proposal notice until the value is restored. The original slot stays occupied and its confirmed receipt still permits an assessment at the original revision.

In a custom phase, `requires` and `sameRevisionAs` refer to another custom phase listed earlier in `phases`. Both require its confirmed receipt. `sameRevisionAs` also requires the same revision. Use `dispatchRevision` to pin a phase to a revision field in the active dispatch. Use `reportRequires` to name the custom phase that must complete before the built-in initial report. Private notification delivery checks the actual shared room for each receipt as well as the recipient’s home room.

When a route is removed, the next delivery pass drops pending text from the handoff ledger and keeps the receipt. While the handoff policy is installed and the recipient is still a linked agent, a delayed matching echo can confirm the transaction. Unlinking the recipient stops that agent from observing handoff echoes. An unconfirmed transaction then follows the retry rules above.

Restoring a route does not recover discarded text. If Matrix replays the original verified echo in the same active dispatch, the connector can deliver the notice once. Removing the entire policy disables handoff processing and leaves the ledger in place. Restoring that policy can deliver a still-pending notice in the same dispatch.

If only a prerequisite changes, the dependent handoff waits until the current rules allow it again. An identical retry can then use its original transaction. Replacing the dispatch or the recipient’s home session, or withdrawing a round-two follow-up, still cancels outstanding delivery.

A notice already admitted to the bot’s background queue follows that queue’s cancellation rules. A cancelled entry retains its message on disk until the queue removes the entry.

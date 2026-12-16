# Authenticated handoffs in linked rooms

A handoff sends one message in an encrypted [linked room](shared-conversations.md).
When the receiving agent decrypts the matching event, the connector queues a
private notice in the agent’s pinned home session. For example, a build agent
can send a test result to a waiting peer. The connector quotes the message as
untrusted data. A handoff conveys no human approval.

## Set up the pair

Link two local Codex, Claude or Pi agents to the shared room and their private
homes on the same connector. Keep the following files outside all agent
workspaces and protect them against writes by agents. Use single-link regular
files. With the connector stopped, initialize the receipt ledger **once** from
the connector data directory.

```sh
node -e "require('node:fs').writeFileSync('linked-handoff-ledger.json', '{}', { flag: 'wx', mode: 0o600 })"
```

Create `linked-handoffs.json` in that directory.

```json
{
  "room": "!shared:example.com",
  "participants": ["@alice:example.com", "@bob:example.com"],
  "state": "/srv/demo/dispatch.json"
}
```

The operator or an external scheduler replaces the state file atomically.
A dispatch permits one message from the named participant to the other.
Either participant can send when selected. Give each new message a fresh
dispatch ID of 1–80 letters, digits, underscores or hyphens.

```json
{"active":{"dispatch":"demo-1","from":"@alice:example.com"}}
```

## Add named routes

The pair remains available. To send a result to a third agent or use another
room, add optional `phases` to `linked-handoffs.json`. Each phase names a
one-way route. Both agents must have local Codex, Claude or Pi sessions and
be linked to that route’s encrypted room. Restart after changing these links
or routes. Phase names are unique and follow the dispatch ID rules.

```json
{
  "room": "!shared:example.com",
  "participants": ["@alice:example.com", "@bob:example.com"],
  "state": "/srv/demo/dispatch.json",
  "phases": [
    {"name":"build","from":"@alice:example.com","to":"@carol:example.com","room":"!build:example.com"},
    {"name":"results","from":"@carol:example.com","to":"@bob:example.com","room":"!results:example.com"}
  ]
}
```

Select a named route with `phase` in the live state file. Use exactly one
of `phase` and `from`. The latter always selects the original pair.

```json
{"active":{"dispatch":"demo-2","phase":"build"}}
```

Give Alice the dispatch ID, room and recipient. Her tool request still carries
only the dispatch ID inside `handoff`.

```json
{"action":"send","room":"!build:example.com","id":"build-1","mentions":["@carol:example.com"],"text":"The build is ready for testing.","handoff":{"dispatch":"demo-2"}}
```

The operator or scheduler checks prerequisites and decides when to proceed.
Phase order in the file has no special meaning. Only one dispatch is active
across all rooms. Give each message a fresh ID, including a reply on another
route. For example, after checking that Carol received the notice and completed
the tests, activate `{"dispatch":"demo-3","phase":"results"}` under `active`.

## Send and recover

Give the sender the dispatch ID. Use `room_messages` with exactly one explicit
recipient and up to 2500 UTF-8 bytes of literal text. Use line feeds for newlines.
The prefix `!exec ` is reserved for executor messages. A handoff uses the dispatch.
Ordinary mentions still use peer credit.

```json
{"action":"send","room":"!shared:example.com","id":"result-1","mentions":["@bob:example.com"],"text":"The test run passed.","handoff":{"dispatch":"demo-1"}}
```

- The connector reserves the route, text hash and recipient session before
  sending. A successful send confirms a Matrix event. The private notice
  requires a matching decrypted event. The connector retries failed decryptions
  across restarts. Redaction or missing keys can still prevent delivery.
- After a lost response, check `action: "status"` with the original message ID.
  Only retry an uncertain handoff while the dispatch is active, with the
  original request unchanged. After withdrawal, use status to read the
  previous outcome. A rejected retry tells you nothing about whether the
  original message reached the room. A verified
  echo can resolve an uncertain receipt without resending. Otherwise the connector
  reuses the Matrix transaction ID across restarts. A homeserver that has forgotten
  the transaction or a changed sending device can cause a second visible room message.
- The connector checks the source and shared rooms before sending. It checks
  the shared room recorded on the receipt and the pinned home before queueing
  and before submitting the notice to the backend. A replacement session cannot
  receive the old notice.
  An interrupted turn may resume from the same queued notification.
- Keep the dispatch active until the recipient finishes the notice. Match
  the sender’s `transaction_id` to the task ID in the recipient’s pinned
  home chat. Use `!tasks` for current tasks and `!tasks history` for retained
  results. The equivalent `background_tasks` actions are `list` and `history`.
  Wait for `delivered` before advancing. The sender’s `sent` confirms only
  the room event and the ledger’s `notified` means queued. If the history
  has expired, check with the recipient. Delivery alone does not establish
  that the work succeeded.
- Changing the dispatch also cancels a queued notice awaiting admission. Add
  `"pause": true` alongside `active` to suspend delivery temporarily. Set
  `{"active":null}` or change the dispatch to withdraw it. Once observed and
  recorded, withdrawal is permanent. Restoring the old ID can neither revive
  a pending notice nor authorize another send. Changing or removing the selected
  route or replacing the recipient’s home session also withdraws the reservation,
  even before the first send. A linked recipient’s late echo can still confirm
  the original event in the ledger. Changes between checks can go unnoticed.
  If a write fails, keep the withdrawal in place until the ledger records cancellation.
- Restore the original ledger and the recipient’s background journal together
  after storage loss. The queue retains each handoff ID until the ledger records
  its outcome. Deleting receipts can allow duplicates. This setup targets one
  active dispatch and a small history. The connector scans the ledger while a
  handoff is pending and rewrites it on each change.

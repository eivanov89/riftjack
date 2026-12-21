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

## Record executor work for a dispatch

An operator or scheduler can collect evidence for **one** linked
[executor](executor.md) request per dispatch. This is optional. It grants no
approval, sends no notice and never advances the dispatch. The executor checks
its own policy before accepting work.

For example, a Codex agent can run two builds of the same revision and receive
both ordinary executor notifications. A trusted scheduler can share the
selected build’s outcome with an authorized coordinator outside the build room
without disclosing the command or output.

Add this field to `linked-handoffs.json`, keeping the existing pair or named routes.

```json
{
  "executorEvidence": {
    "room": "!compute:example.com",
    "executor": "@runner:example.com",
    "requesters": ["@alice:example.com"]
  }
}
```

Every allowed requester must be a local linked agent in this shared, encrypted
room. List the executor in the room’s `observers` and `executors` in
`conversation-links.json`. Use a room separate from dedicated execution rooms.
The requester can be a different agent from either handoff participant. Codex,
Claude and Pi requesters retain ordinary background notifications. Grok
requesters need `WORKER_PORT` and can submit evidence, but do not receive
those notifications. Private notice restrictions still apply.

After a lost send response, the connector sends a notice to the configured
private home only if it finds a matching decrypted request echo when it
processes the completion. Decrypting the request later, even in the same
sync, can confirm dispatch evidence but does not replay the completion or
send a notice. Replaying the whole batch can trigger a notice if the
connector processes the request first. Evidence does not recover the
originating thread.

Stop the connector and initialize the private evidence ledger **once** in the
connector data directory. Keep it outside every agent workspace. Only the
running connector should write it.

```sh
node -e "require('node:fs').writeFileSync('dispatch-evidence.json', JSON.stringify({requests:{},pending:{},retired:[]}), {flag:'wx',mode:0o600})"
```

Before restarting, return to the instance directory containing `.env` and
run `npm --prefix riftjack run check:config` with the standard layout.

Before sending, select the exact request alongside `active` in the live state
file. Omit `executorRequest` for ordinary dispatches.

```json
{
  "active": {"dispatch":"demo-4","from":"@alice:example.com"},
  "executorRequest": {
    "sender":"@alice:example.com",
    "room":"!compute:example.com",
    "id":"check-4",
    "requestedRevision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "text":"!exec @runner:example.com {\"action\":\"run\",\"id\":\"test-4\",\"argv\":[\"/usr/bin/git\",\"show\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"]}"
  }
}
```

Give Alice the exact `room`, `id` and `text` for a normal `room_messages` send
without mentions. Use fresh IDs for both the delivery (`check-4`) and job
(`test-4`). The entire rendered command must match, including JSON spacing,
argument order and options. For a revision summary, set `requestedRevision`
to a full 40- or 64-digit hexadecimal Git object ID. Include it exactly as
a separate `argv` argument. Only the scheduler selects which argument names
the revision. Omit this field for other requests, including named actions.

```json
{"action":"send","room":"!compute:example.com","id":"check-4","text":"!exec @runner:example.com {\"action\":\"run\",\"id\":\"test-4\",\"argv\":[\"/usr/bin/git\",\"show\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"]}"}
```

You can edit or remove the selection until the first matching send. At that
point the connector saves the selection and a unique tag together, before
sending. The handoff itself remains available. Another send cannot claim
the same dispatch. A missing or mismatched selection leaves normal messages
untagged. After an uncertain send, check delivery status and inspect the room.

Keep the dispatch active and unpaused until the result appears. After verified
decryption, `requests` records the original Matrix event ID as the key, along
with the dispatch, room, sender, executor, delivery ID, job, requested options
and timestamp. The first matching threaded completion adds `result` with its
event ID, timestamp and any recognized terminal state. The connector keeps
captions and logs out of the evidence ledger. Ordinary requester notifications
still carry details where supported.

### Share only the selected outcome

On the operator side, pass the parsed private ledger and the assigned dispatch
ID to `dispatchOutcome(snapshot, dispatch)` from `src/dispatch-evidence.ts`.
Run the importing script with `node --import tsx` from the repository directory.
This read-only function validates the snapshot and returns only these fields.

```json
{"dispatch":"demo-4","requestedRevision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","outcome":"failed"}
```

A confirmed completion can carry `succeeded`, `failed`, `cancelled`,
`timed_out` or `output_limit`. A reported cancellation needs no exit code.
Executors that send only the completion reason and job ID give `unknown`,
as does an unrecognized state. An `uncertain` wake leaves the request open. Never
infer success from a caption. A malformed ledger raises an error.

Without a confirmed completion for a selected revision, the lookup returns
`undefined` (no summary). After the selected send, wait only if the ledger's
`active.dispatch` matches the assigned dispatch ID. A send during a pause or
after handoff cancellation can be untagged. Stop waiting if the dispatch is
withdrawn, replaced or listed in `retired`, even if the live file still names
it. A recorded outcome remains readable in history. Two dispatches for the
same revision can have different outcomes. The requested revision does not
prove which revision ran.

The scheduler must check the current assignment and recipient before sharing
only this object. Keep the ledger private. No room tool exposes this lookup
and no outcome authorizes further work.

### Recover and withdraw

A completion can arrive before the original or its decryption key. Until
the connector verifies the tagged original, `pending` retains the first
matching completion per thread for up to 1,000 threads. Extra threads are
skipped. Confirming the original clears these provisional entries. Restart
and replay preserve the first matching result. The authenticated thread
links the events even when the homeservers' clocks disagree.

The connector uses ordinary verified decryption and its existing missing-key
recovery. It checks room access and the live assignment before recording an
event. A denial skips that observation. Repeated changes during the access
check make that bot retry from its last checkpoint after a delay.
Pausing or removing the live file, or leaving it unreadable, suspends
collection. Resuming does not replay a checkpointed batch or reconstruct
a lost notification destination.

If the evidence ledger becomes unavailable after tagging, the connector can
continue ordinary delivery by saving verified facts in one private file,
`dispatch-evidence.json.pending`. This bounded snapshot contains the tag,
event IDs, timestamps and any recognized outcome. Keep it alongside the
ledger and outside every workspace. After restoring storage, restart with
the same active assignment or let the next matching observation apply the
snapshot. Applying it requires no repeated retrieval of the Matrix events.
The observer checks live room access separately. A pause preserves the
snapshot. Withdrawal discards it. A delayed ledger update or retirement
produces a `dispatch.evidence` host diagnostic once per outage.
If both writes fail or a directory flush cannot be confirmed while
processing a relevant event, sync stops before advancing the checkpoint.
Restore storage and restart. Startup requires
readable, valid ledgers and checks any recovery facts for the active tag
against the ledger.

After tagging, changing or withdrawing the route or request permanently
retires collection for that dispatch once recorded. After a handoff has
been reserved, replacing the recipient's home session also retires collection.
The connector checks live state at startup, during handoff checks, on
eligible sends and on relevant verified events. It does not poll the file.

**Keep the withdrawal in place through a successful connector restart.**
Then verify that the dispatch appears in `retired`. When withdrawing a
reserved handoff, also verify cancellation in the handoff ledger. Changing
only `executorRequest` leaves the handoff valid. A configuration check or
a visible file replacement alone cannot confirm durability. Unrelated work
can continue during evidence storage failures.

Keep the ledger available outside every agent workspace, even after removing
`executorEvidence` or `linked-handoffs.json`. Even without a live state file,
the next connector startup retires a binding whose route or executor policy
no longer permits it. Configuration checks leave the ledger unchanged. After
storage loss, stop the connector and restore the evidence ledger, its
pending file if present, the handoff ledger and Matrix storage together.

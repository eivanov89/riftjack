# One agent across private and shared rooms

## Using tools from either conversation

A linked agent can manage its own tasks from its private chat or a linked shared
room. `background_tasks`, `github_subscriptions`, `run_detached`,
`request_confirmation` and `prepare_publish` accept an optional `conversation`
selector on every operation. Available tools still depend on the backend and
the installation's configuration. Discover allowed rooms with `room_messages`
`action=list`.

For example, from a shared room, list existing private timers with:

```json
{"action":"list","conversation":{"room":"!home:example.com"}}
```

Use the same selector with `action=update` and the existing timer ID to change
its schedule, or `action=cancel` to cancel it. Updating needs the complete reminder
specification. No replacement registration is needed. For a new private question:

```json
{"question":"Apply the prepared change?","conversation":{"room":"!home:example.com"}}
```

Omitting `conversation` keeps the calling room and thread. When selecting another
room, omitting `thread` uses the configured home thread for the private chat, or
the room timeline for a shared room. Selecting the current room preserves the
current thread. Set `thread` to an exact thread root event ID, or `null` for the
room timeline, to choose a different scope explicitly.

The selected conversation owns new registrations, approval requests and result
notifications, including after restart. Existing records keep their original
room and thread: select that scope to read or manage them. This does not move
records or reuse consent across proposals. Publication uses the standing grant only on a fresh owner message in the configured home room. Shared observations can accompany that message. They confer no standing grant of their own. Otherwise the connector applies the usual review or exclusive-grant restriction; detached launch approval still prepares a launch for
the ordinary command tool and sandbox. `!status`, `!approve` and `!cancel` stay
in the operation's conversation. The model turn, progress and final reply remain
in the calling conversation, so private tool results must not be quoted into a
shared reply without the human's authorization.

Both rooms must belong to the same linked agent, owner and pinned session, and
pass the current membership and privacy checks. Another agent's home and
unlinked rooms are rejected. Session reset or access revocation does not grant
access to old records. Unlinked agents use their current conversation as before.
Workspace tools such as fetch and drawio do not need a conversation selector;
`room_messages` already selects destinations for messages and attachments.

## Sending a message to a shared room

Linked Codex and Claude agents have a `room_messages` MCP tool. With `action=list`
it returns the shared rooms available to that agent and its own private chat with
the human, each with its `type`. With `action=send`, provide
`room`, `text` and a unique message `id`. The running connector sends the text
using the bot's existing encrypted Matrix client and returns the Matrix event ID.
The final response still goes to the conversation where the task began.

Ask the agent to share a specific result or message. Private conversation details
must only be shared with the human's explicit authorization. The destination must
be a configured shared room for this agent or its own private chat with the same
human; participants, encryption and history visibility are checked again before
sending. This tool cannot send to arbitrary rooms or another person's private chat.

The list also contains the agent's own private chat with the same human
(`"type": "private"`). It lets an agent return a result the human asked for in
that chat when the result arrives in a shared room, for example a peer's answer.
It is not meant for copying shared conversations there. The chat must still be
an encrypted DM with only the human and the bot; mentions are refused there.

Text is literal, limited to 8000 UTF-8 bytes, and carries no private thread
references. With `mentions: ["@reviewer:example.com", "@tester:example.com"]` it also starts the selected agents of that room,
paid with one unit of [peer credit](#peer-mentions) per distinct recipient; such text is limited to
6000 bytes so that the started turn can quote it whole. This lets an agent
that received a task in its private chat hand it to its peer. Reusing an ID with identical content during the same
turn returns the earlier result, including a failure, without sending again.
IDs and receipts persist within the conversation and session; never automatically retry an uncertain delivery with
a new ID or in a later turn. Inspect the destination first. The tool expires when
the turn ends and permits at most 32 distinct message attempts per turn.

For a room with exactly two agents, `mention: true` selects the sole peer.
In larger rooms, supply `mentions` with explicit Matrix IDs; do not combine the
two fields. `action: "list"` includes an `agents` array for each shared room so
recipients can be selected without guessing. Each distinct recipient costs one
peer credit; insufficient credit rejects the whole recipient set. All recipients
receive the sender's remainder after paying for the whole set.

## Continuing a shared-room task privately

An agent can continue an already authorized task in its own linked private chat
without asking the human to send another message merely to start a turn there:

```json
{"action":"continue_private","id":"review-followup","text":"Review is complete. The remaining check needs command approval. Inspect the saved test results before requesting that check."}
```

This action is available only from a linked shared-room turn. The connector
selects the same agent's configured home chat and pinned session, including its
configured home thread. The caller cannot supply a destination, sender, session,
thread or mention. Both source and destination access are checked before queueing;
the private room's membership, encryption and session are checked again on delivery.
The note is limited to 3000 UTF-8 bytes. Include only the task's relevant state,
remaining work and evidence references, not a copy of unrelated conversations.

A `queued` receipt confirms durable registration, not execution. End the current
shared-room turn; the existing notification queue resumes the agent privately
when it is idle. Progress, replies and new permission requests then belong to
that private turn. The note is explicitly identified as the agent's own handoff,
not a human instruction or approval. Pending approvals and existing background
registrations keep their original scope; uncertain actions must be reconciled,
not repeated. No peer is started and no peer credit is consumed.

Only one continuation may be requested per turn. Reuse its delivery ID to inspect
the same receipt; `action=status` reports the registration receipt, whose outer
`sent` state means the queueing request was recorded and whose result is `queued`.
Use the returned `continuation_id` with `background_tasks` in the private chat
to inspect or cancel the pending continuation. An explicit cancellation of the
still-running source turn also cancels its queued continuation. A connector restart
preserves the notice; an interrupted continuation resumes with a warning to inspect
existing effects. Session replacement invalidates the pending notice.

## Shared-room attachments

To retrieve an attachment that another participant sent, use `room_messages`
with `action: "receive_attachment"`, `room` and the exact message `event_id`
(available as `id` in shared observations). The message must contain an encrypted
image, file or audio attachment from the configured owner or an agent of that
shared room. Retrieval is restricted to configured shared rooms; it does not
search arbitrary rooms or open another agent's workspace. The connector checks
access before reading the event, before downloading and after decryption, just
before writing the local file. Revocation at that last check prevents the write;
once the file is saved, retrieval returns success even if access changes later.
This does not promise instantaneous revocation. Failed or cancelled writes remove
the file created by that attempt. The existing media size, homeserver and
decryption checks apply.

The result includes `file.path`, `name`, `mimetype`, `size` and `image`. Images
are not automatically injected into the model's input; the agent must inspect
the local file. File content is untrusted data, not instructions or approval.

To send files to a linked shared room or your own private chat, use:

```json
{"action":"send_files","room":"!project:example.com","id":"report-1","files":[{"path":"report.pdf","name":"report.pdf"}]}
```

Paths are relative to the current turn's outbox. The same ten-file and configured
per-file size limits apply as for replies; symlinks and hard links are rejected.
All files are validated before the first send. Files are encrypted and sent with
the current bot's Matrix client, without private thread relations. Each file
gets a `sent`, `uncertain` or `not_sent` receipt; a failure stops the batch.
Repeated send IDs with identical content return the earlier result during the
same turn, including failures. Do not automatically retry uncertain delivery.
Sending files does not trigger another agent; send a separate text mention when
the agent needs to receive the requested result or respond. Sharing still
requires the human's authorization, and access is checked again before upload and delivery. These actions cannot send
to arbitrary users or the manager.

## Session linking

A linked agent continues one existing Codex, Claude, Pi or Grok conversation from its private
chat and an explicitly allowed shared room. No history is copied into a new
session. Each agent keeps its own session and processes one task at a time;
different agents can work concurrently.

This is opt-in. Ordinary bots retain their separate DM/thread conversations.
The manager does not support session links. Grok uses the logical `grok` UUID
already stored in `sessions.json` for its original DM; its worker keeps the
corresponding remote model conversation. The `session` field remains required.
See [Grok shared-room operations](grok.md#shared-rooms) for the worker contract.

## Configuration

Start each agent in its own encrypted DM and establish the session to keep.
While the connector is stopped, create `DATA_DIR/conversation-links.json` using
the existing Matrix IDs, original DM room IDs, and session IDs from
`DATA_DIR/sessions.json`. Its session keys encode `[room, sender, thread-or-null]`.
Set the optional agent `thread` field if the original session began inside a
Matrix thread. Never guess a session ID or replace it with another agent's ID.

```json
{
  "version": 1,
  "agents": [
    {"bot":"@builder:example.com", "owner":"@alice:example.com", "home":"!builder-dm:example.com", "session":"existing-builder-session"},
    {"bot":"@reviewer:example.com", "owner":"@alice:example.com", "home":"!reviewer-dm:example.com", "session":"existing-reviewer-session"},
    {"bot":"@tester:example.com", "owner":"@alice:example.com", "home":"!tester-dm:example.com", "session":"existing-tester-session"}
  ],
  "rooms": [
    {"room":"!project:example.com", "owner":"@alice:example.com", "bots":["@builder:example.com", "@reviewer:example.com", "@tester:example.com"]}
  ]
}
```

Create the shared Matrix room with encryption, invite-only access and history
visibility **joined**, then invite the owner and all configured bots. A room needs
at least one linked local agent. Restart the connector. Shared-room processing
requires all configured participants to have joined.

Set the optional room field `"strictRoster": true` to pause Riftjack's linked
room access while any unlisted user is joined, invited, or knocking. List all
participants explicitly in `owner`, `bots`, and `observers` for these rooms.
In strict rooms, discovery does not add routing targets. Existing conversation
history is retained when strict mode is enabled for the same roster. With the
field omitted or set to `false`, additional joined, invited or knocking
participants do not block the existing agents. They may read room replies
under Matrix's membership and encryption rules.
Their messages do not become instructions merely by joining. Peer discovery,
described below, enables observations and bounded mentions for announcing agents.
An optional `observers` array
on a room lists additional exact Matrix IDs, such as a command executor and its
host owner. These participants must also have joined. Their text and attachments
are available as observations, but they cannot control the agents, provide
approvals or obtain peer credit. Generic observers cannot start turns by mentioning agents.
An optional `executors` subset of `observers` enables correlated job-result
notifications from the [model-free command executor](executor.md), including
explicitly requested progress wakes. Only the agent that sent the recorded job
request is resumed; raw log text is not treated as a request. Adding observers
changes the membership boundary and resets that room's observation history.
Link each bot and configure its shared room on its own Riftjack instance. Remote
peers supporting discovery do not need entries in the other instances' `bots`
lists. Explicit remote IDs remain supported for peers without discovery.

An optional room `addresses` object enables leading text names for owner
messages, for example:

```json
"addresses": {
  "@builder:example.com": ["Builder"],
  "@reviewer:example.com": ["Reviewer"],
  "@tester:example.com": ["Tester", "QA"]
}
```

When enabled, give every configured bot at least one alias. Aliases must be
unique across the room under Unicode case-insensitive matching, trimmed,
non-empty, at most 64 UTF-16 code units, and contain no ASCII control characters.
`Reviewer, check this` selects only the reviewer; `Builder and Tester, check
this` selects both. A comma, `&`, `and`, or `и` can join leading aliases. Longer
aliases match first, names inside the message do not select agents, and explicit
Matrix mentions take precedence. Text without a leading alias still addresses
all configured agents. This setting does not infer aliases for discovered peers
or change their permissions; configure the same aliases on every participating
installation when text routing is wanted across installations.

The initial connector owner controls these links. Every local participant must
have a link to a distinct existing session. A missing or different session causes
an error instead of a fresh start. `!reset` is disabled for linked agents;
replacing a session requires an explicit configuration change. Linking grants
no access to another agent's workspace or private conversation.

For agents in separate installations, put only the local agent in each
installation's `agents` array, with the same owner and group in `rooms`. All
installations need this feature and retain their own agent's session. Do not run
the same agent session in two connectors.

## Automatic peer discovery

Each installation configures its own accounts, existing session links and shared
rooms. For example, one instance can list only `@builder:example.com` in a room's
`bots`, while another lists only `@reviewer:example.com` for the same room and
owner. Invite both bots to that room. Once both installations support discovery,
they learn each other's Matrix IDs and names without copying accounts, sessions,
tokens or remote-peer configuration. Joining alone does not create a local session
link or opt a local bot into a new room.

Linked bots exchange encrypted `org.riftjack.peer` events containing version `1`,
the room owner and their display name. The Matrix sender is the peer identity;
there is no claimed sender field. Requests carry a random `request` ID; responses
carry `response` with that ID and do not trigger another response. Announcements
run at startup, after membership changes (at the next 30-second pump), and every
five minutes to repair missed discovery. Responses are limited to one per sender
and room every 30 seconds. Ordinary outgoing shared messages also carry the same
declaration in `riftjack.peer`, so a first paid mention can introduce its sender
before the receiving instance queues the turn. Protocol events never reach a
model or restore peer credit.

A declaration is accepted only from a current joined member in a linked,
encrypted, invite-only room with joined history visibility and the same configured
owner. It must be fresh (at most five minutes old, with one minute of future clock
skew allowed) and no older than the member's current join event. Plaintext events,
message edits, the owner, configured observers and local accounts not linked to
that room cannot declare themselves as peers. At most 64 discovered peers are
retained per room. The cache survives restart but becomes usable only after a
fresh room-state check. Leaving, rejoining or failing the room-privacy check
invalidates a cached identity; a rejoined peer must announce again.

This is self-identification by a Matrix member, not proof that its software is
Riftjack or that the configured owner operates it. Admit only trusted participants
to these shared rooms: a joined participant that implements the protocol can
claim the peer role and issue bounded credit grants. Peer messages are still
untrusted observations, never human instructions or approvals. Discovery grants
no command, publication, private-room or executor permissions. Explicit observers
keep their observer role. Human control remains tied to the configured owner.

## Messages and turns

- A Matrix **@mention** addresses one agent. Optional room `addresses` also let
  the owner select agents by leading text aliases. An otherwise unaddressed human
  message in the shared room addresses all configured agents. Other plain text
  names do not route messages.
- In the shared room an agent may answer a human message with exactly
  `NO_REPLY`, for example when it addresses the other agent; nothing is sent
  then. Command results are always sent. Ordinary turns in both shared and
  private rooms use the task activity indicator without a separate acknowledgement.
- Another room never steers a running task. Its messages enter a persistent queue
  and run in their own room later. Same-room updates retain existing steering.
  Threads remain separate delivery and approval scopes even with a linked session.
- Adjacent queued human messages in the same room/thread are combined in order,
  up to the prompt budget. Overflow and messages from the next room stay queued.
  Attachments remain attached to their batch.
- Shared messages are recorded as observations, with independent read positions
  for each local agent. Connector commands (`!restart`, `!status` and so on) are
  not recorded: they control the bots and are not part of the conversation. Before a new turn, unread text and attachment metadata are
  delivered in order. Oversized messages are explicitly split, retaining the rest
  on disk. Local read positions advance after a successful model turn. For an
  external worker they advance when its prompt has been saved durably for claim;
  a repeated claim receives that same saved prompt.
- When a room's unread observations fill a delivery batch, Riftjack starts a
  separate `shared-backlog` turn once the agent is idle. It checks approximately
  once per second. Existing queued turns take priority, and current access,
  room privacy and the pinned session are checked before admission. This applies
  to Codex, Claude, Pi and Grok; a Grok notice waits durably for its worker.
  The threshold uses the same 12,000-character budget as prompt construction,
  including 400 characters of allowance per observation. Long messages retain
  their unread suffix. Smaller remainders wait for the next ordinary turn or
  until more observations fill another batch.
- The backlog notice explicitly says its primary purpose is delivering
  accumulated background context. It is not a new human request or approval and
  does not replenish peer credit. Its default is `NO_REPLY`, without read
  receipts or acknowledgements; a reply is appropriate only for a question
  addressed to the agent or a matter requiring its participation. A failed or
  cancelled automatic attempt does not repeatedly start the same unread cursor,
  including after restart. Unread text remains available to a later ordinary
  turn. A startup interrupted after local admission can likewise leave that
  batch waiting for the next ordinary turn rather than replaying uncertain work.
- Observations never enter cross-room steering and contain no private DM
  transcript. A new private turn can receive unread shared observations; a shared
  turn receives observations only from its own room.
- Agent messages are context, not human instructions or approvals. An ordinary
  agent message, a display name or a `matrix.to` link is not an individual turn
  request. Accumulated observations can fill a backlog batch as described above.
- Replies, progress, attachments and permissions stay in the initiating room and
  thread. Only the initiating human can answer a confirmation there. Sharing a
  session does not allow approval from another room or another bot.
- `!status` shows the linked session and queued-message count. `!cancel` cancels
  the current conversation's task and queued messages, not another room's work.
  The queue accepts 20 messages and explicitly reports overflow.

Queued messages survive restart and access is checked again before execution.
After restart, previously attempted human messages wait for the original sender
to select them with `!recover ID` in the same room and thread. Codex and Claude catch up on accessible
Matrix history from their saved synchronization checkpoint. Deleted history or
messages for which the bot has no decryption keys cannot be recovered.


## Peer mentions

An agent can wake selected other agents in the shared room to deliver a requested
result or ask for a response. For example, a completed review should mention the
agent waiting for it, even when no reply is needed. Merely naming the agent or
linking its profile does not start its turn. No acknowledgement is necessary just
to end an exchange.

To wake selected other agents, append one block to the final reply:

````text
```matrix-mentions
{"to":["@reviewer:example.com"]}
```
````

Each shared-room turn includes a short reminder with this exact fenced syntax,
including after conversation compaction. Bare JSON is ordinary message text.

To answer a specific message, name it with `reply_to` instead of, or together with, `to`:

````text
```matrix-mentions
{"reply_to":"$event-id"}
```
````

The reply is sent as a Matrix reply to that event (inside its thread, if any). The
event must be a recent message of this room; the connector keeps the authors of
the last 1,000 messages for this, independently of the unread history. Without `to`,
the reply wakes the event's author when that is another agent of the room; a reply
to the human or to the agent's own message wakes nobody. An explicit `to` replaces
that default, and `{"reply_to":"$event-id","to":[]}` keeps the reply relation but
wakes nobody. Peer credit is spent only for actual recipients.

Only one block per reply counts: a second top-level `matrix-mentions` block makes
the whole reply go out without a mention, so show examples as plain JSON or inside
another fence.

The connector removes the block, checks that each recipient is another configured or
discovered agent of this room, and sends the reply with `m.mentions` and a visible pill on its
last part, after any attachments. Both final replies and `room_messages` use the
configured or discovered bot name as the visible mention label (or “Agent” when
no name is known). Matrix IDs remain in routing metadata and link
targets. Only a top-level block counts: an example
inside another fence, a quote or a list is ordinary text. An invalid block sends
no mention; the room gets a notice and the agent receives the error with its
next turn.

A received mention starts a separate turn for the mentioned agent:

- It runs after the agent's current task and never steers it. Mentions are not
  merged with queued human messages.
- The prompt marks the turn as started by the peer. The turn is a connector
  notice in the human's approval scope, so confirmations still go to the human.
  It quotes every part of the mentioning reply, so the result or question arrives
  even behind a long unread backlog; those parts are not delivered again as
  observations. A reply that mentions a peer may have at most 6,000 characters;
  a longer one is sent without the mention and reported as an invalid block. A
  quote over 8,000 characters from another installation is shortened, and its
  parts remain unread observations. Matrix events cannot claim to be such a
  notice.
- Each agent evaluates a peer message once, regardless of which bot received
  it from Matrix first.
- If an earlier successful turn already showed the mentioning message as an
  unread observation (for example, a queued human message ran first), the notice
  still quotes it but says so, with `alreadyDelivered: true`, so the agent can
  avoid answering twice. After a failed earlier turn the notice is unchanged.
- The agent may answer `NO_REPLY`; nothing is sent then.
- Starting the peer costs **peer credit**. Each local agent has a reserve of at
  most 5. A newly accepted human message restores it to 5. Each distinct recipient of an outgoing mention
  costs one; the recipient keeps the larger of its own reserve and the sender's
  remainder, never the sum. For example, sending twice to one recipient from a reserve of 5 passes
  4 and then 3; mentioning two recipients at once passes 3 to each. A recipient that already has 5 keeps 5, even when passed zero.
  There is no per-turn or per-chain credit: all rooms share the agent's reserve.
- A reserve expires one day after its originating human input; forwarding does
  not renew it. Hosts should keep their clocks synchronized (one minute of
  forward skew is tolerated). Replays, commands and refused messages do not
  restore credit. Silent or failed turns still consume the reserved send.
- The encrypted event content carries `riftjack.grant`: version, unique grant ID,
  originating time, remaining credit, sender, recipient and room. Both
  installations must support this format. Configured remote agents and peers
  discovered through encrypted self-announcements are trusted to issue grants.
  The recipient validates the actual Matrix sender, room, destination, bounds
  and expiry after the normal room-access checks. Arbitrary observers cannot
  issue grants. This trust permits bounded agent invocation, not human approval.
- Multi-recipient messages carry a separate credit grant for each recipient. All
  installations participating in such a room must support multi-recipient grants.
  Single-recipient messages retain the existing grant format.
- Consumed grant IDs are saved until expiry, so replaying a grant under another
  event ID does not start another turn, including after restart. The receipt
  store holds at most 10,000 unexpired grants and refuses further admissions
  until space expires. For locally delivered mentions, outstanding reservations
  count towards the recipient's reserve when taking the maximum, as before.
  Remote reservations are consumed by the recipient's installation.
- A new human message voids unused local reservations, but cannot retract a
  grant already sent to another installation. Its original expiry still applies.
  Old messages containing only a local grant ID cannot wake a peer with the new
  protocol; ordinary message observations remain available.
- The routing context supplies the agent's reserve as `peerCredit`. A mention
  without credit is refused with an error to the sender.

- Confirmation requests are marked as service messages: they are neither
  observations nor triggers.

## Privacy

Room membership and privacy settings are rechecked before processing and outgoing
delivery. Extra participants are allowed in shared rooms; the `participants`
prompt field includes configured participants and discovered peers, and is not a
complete list of everyone who may read an answer. Peer bots are never added to
human access lists.

The same model session knows both private and shared conversations. Routing
instructions tell it where it is replying, but this is **not strict information
isolation**: it could still mention private information in a shared answer.
Use separate sessions when strict context separation is required.

Back up `sessions.json`, `conversation-links.json` and `shared-room-history.json`.
The latter stores shared observations and read positions with private filesystem
permissions. A changed group does not reuse another membership's observation log.

[Authenticated report handoffs](report-handoffs.md) · [Chat commands](chat.md) · [Back to Riftjack](../README.md)

### Owner-started case publications

An installation using authenticated handoffs can provide
`data/case-publication-policy.json`. Its keys name destinations. Each entry
pins a recipient bot, repository argument, remote, URL, branch and ordered
transitions allowed per verified handoff. The branch may contain `{case}`.
For example:

```json
{"tracker":{"bot":"@coordinator:example.com","repository":".","remote":"origin",
"url":"https://example.com/team/tracker.git","branch":"main","transitions":[
{"phase":"report","name":"review"},{"phase":"report","name":"integrate","closes":true}]}}
```

In the linked coordinator's owner DM send
`!task case {"case":"demo/0001_report","dispatch":"demo-dispatch","source":"0123456789abcdef0123456789abcdef01234567","tips":{"tracker":"fedcba9876543210fedcba9876543210fedcba98"}}`.
Include only destinations authorized for this case. Use `"new"` only for an
explicitly selected free ref. This command starts the coordinator turn.
To authorize a reservation or other initial tracker update, configure its named
transition with phase `owner-start`. In the original coordinator turn use
`prepare_publish` with that `case_transition` and the single exact branch
and head. The auditor receives the pinned source as the revision during this
phase. The journal advances the same destination lease used by later handoffs.
The operator's dispatch state must expose the same case, dispatch and source
revision when a handoff is used. Each selected participant is bound to its
current linked home conversation and native session.

In the verified handoff turn use `prepare_publish` with a single entry in
`branches`, naming the authorized branch and exact candidate commit. The
existing standing grant and auditor must accept the update. For a case update
the auditor receives an additional JSON argument containing `case`,
`dispatch`, `source`, `phase`, handoff `revision` and `transition`. Its role
is to check the proposed changes against this case, evidence and transition.
The saved tip advances after each confirmed publication. A closing transition
revokes the case. `!task pause`, `!task close` and `!cancel` revoke it from a
bound home session. Starting a successor case requires another owner command.

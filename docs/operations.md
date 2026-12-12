# Restarts and recovery

Restart the connector from Matrix, understand what survives a restart, and recover a failed update. Host commands on this page run from the instance directory.

[Back to Riftjack](../README.md)

The initial owner (`MATRIX_OWNER_ID`) can send **`!restart`** in an encrypted DM with a Codex bot, Claude bot, or the manager, or in an explicitly linked encrypted shared room. This restarts the entire connector and all bots, preserving accounts, encryption keys, files, and conversation pointers. Added accounts cannot restart it. The command is handled locally, without calling a model or changing its permissions. In a shared room, the first authorized local bot to handle the event claims it for the whole connector: only that bot acknowledges or refuses the command. Copies received by other bots, including after a restart, are ignored. If the command is refused or its acknowledgement fails, send a new command to retry.

The initial owner can send **`!restart force`** in the same rooms to interrupt active turns and restart this connector and its bots. Shutdown begins after Matrix accepts the acknowledgement. Work already performed may have taken effect. After startup, use `!recover` in the original coding-bot conversation to inspect saved unfinished human messages before retrying them. Detached jobs may continue running.

## Starting or replacing an instance

Run `npm --prefix riftjack start` from the instance directory. On macOS, `riftjack/scripts/start-connector.sh` starts the supervisor in the background and writes its output to `data/connector-supervisor.log`. It uses the current instance directory or `RIFTJACK_HOME`, and respects `DATA_DIR`. A Finder `.command` launcher can delegate to this script after changing into the instance directory.

Manual startup replaces an existing supervisor and connector in the same instance directory, including a standalone connector. This applies to `npm --prefix riftjack start`, `start-connector.sh` and `restart-supervisor.sh`. The launcher checks configuration and loads the supervisor module before stopping the old processes, sends SIGTERM to the supervisor first, waits for shutdown, then stops any remaining connector. If shutdown does not finish within 30 seconds per phase, startup fails without launching a replacement. Process command, start time and working directory identify the instance; PID files are never used as authority to stop a process. Other instance directories are left alone. Simultaneous launch attempts are serialized by an OS lock; a second attempt reports that startup is in progress.

The host takes the startup lock and identifies the existing processes before evaluating the candidate settings. If another launch owns the lock or the host cannot identify those processes, retry the launch after resolving the host error. Once this check succeeds, candidate validation includes loading the supervisor module. A rejection during candidate validation leaves the current connector online. Candidate settings that withdraw a workflow grant, or prevent verification of the owner or workspace boundary, can revoke outstanding workflow grants while ordinary bot traffic continues. Successful validation begins the shutdown phase.

Manual startup can interrupt active bot work. Use `!restart` for an idle-only restart from Matrix. Python 3 and `lsof` are required by the host launcher. `npm start` stays in the foreground; the shell scripts default to background operation.

The connector holds an OS file lock through an exclusive SQLite transaction in `data/connector.lock.sqlite`. A crash, SIGKILL or host reboot releases the lock automatically. `connector.pid` identifies the child process for diagnostics; leftover or reused PIDs do not prevent startup. A competing connector exits without touching the active owner's PID file, retrying or rolling back code. Do not delete the lock database: concurrent instances must lock the same file. Use a local filesystem with working file locks.

When upgrading a running version that uses only `connector.pid`, stop that version first (or use `!restart` to let its supervisor replace it). The old version does not participate in the OS lock.

### Enabling task continuation on an existing instance

For a fresh instance, configure the policy and run `npm run check:config` with the service environment before startup. Account bootstrap on an empty data directory supports a first task-enabled start, including when you resume interrupted account creation. If provisioning stops before it records the empty directory, the next start asks you to confirm the instance history. For an existing instance, establish whether it ever used the published v1 task writer.

- If you know the instance ran only pre-task releases, start the upgraded connector once with `TASK_CONTINUATION_FILE` unset. Then configure the policy, run the configuration check again and restart. An instance that has already started this release with tasks disabled can proceed directly to configuring the policy.
- If the instance used the v1 writer or its history is uncertain, complete the [offline upgrade](#first-upgrade-from-the-v1-task-writer) before starting with either enabled or disabled tasks. This applies to git checkouts and source archives.

The configuration check uses the same mounted queue evidence as startup. A visible v1 task queue or an unfinished migration always requires the offline procedure. The persistent SQLite lock file shows a prior start attempt, and a git build may also leave `startup-version.json` after a successful start. Either prompts the first task-enabled start to ask about the instance history. A check cannot identify an unmounted volume, determine which versions used it or count as a tasks-disabled startup.

On an instance known never to have used tasks, leave `TASK_CONTINUATION_FILE` unset while a bot store is unreadable. Healthy accounts can start. The affected account stays offline and retries its store before connecting. Restore all previously observed journals, Matrix checkpoints and crypto data before reconnecting the account. The connector keeps a record of required filenames outside the affected store during startup. This record survives failed opens, retries and restarts. A configuration check leaves it unchanged. Only the running connector can clear it, after it opens the account’s storage and prepares encryption. If only the directory was visible, the connector can check only that a directory has returned. If the restored store contains a v1 task journal or a task-bearing v1 executor queue, the connector stops for the offline upgrade below.

### Task storage failures and recovery

After a process crash, restart with the latest state on the original storage. Mount all volumes before startup and keep them stable through service, upgrades and recovery. Keep `DATA_DIR`, bot stores and relocated state files writable by the connector and outside every agent workspace. Agents must have no write access to the underlying storage.

Restore access to all stores, including those for removed bots, before first enrollment or migration. After enrollment, a detected read failure can keep one bot offline while healthy accounts continue. Restore access and restart to reconcile its grants. If the connector cannot list the bot stores, restore access before starting any accounts. A missing mount can look like a fresh store, and matching filenames cannot identify the original volume.

**Never roll back individual files or bot stores.** The connector saves grant records, sessions, task and executor journals, Matrix checkpoints and crypto data separately. Even within the same grant generation, an older `continuation-tasks.json` can revive a closed task. If `sessions.json` already records the owner's `!task close`, replay can skip that command.

If a state write fails or you suspect rollback or tampering, assume affected grants may still be active. A rejected replacement can leave the running connector able to submit work. Stop the supervisor and connector on the host and prevent automatic relaunch. Preserve the original files and recovery markers. Repair storage and verify the latest complete state before restarting. If that is impossible, [retire the instance](#permanently-lost-task-storage). Keep affected profiles disabled through the first successful restart. Check work already accepted by executors before retrying.

### Linux mounts for task-enabled instances

On Linux, the connector reads `/proc/self/mountinfo` before accepting a task workspace. It checks mounted files and directories within the workspace against the data directory, relocated policy and state files, and their mount points. Sibling directories on one filesystem can remain isolated. The check also runs for an enrolled instance starting with tasks disabled. `npm run check:config` reports an isolation error without withdrawing existing grants. A refused replacement can withdraw grants while the current connector continues serving ordinary messages.

Use a host-controlled mount namespace. Every local agent must inherit the validated workspace view or a sandboxed subset with the same backing files. Keep the namespace, mount propagation, filesystem backing and paths to operator storage stable for the lifetime of a grant. Prevent agents, containers and automounters from adding or replacing mounts or reaching device nodes, disk images or backing layers that can modify protected storage. Stop the connector and its agents before changing the layout, then check the new configuration and restart.

Use case-sensitive local ext2/3/4, XFS or memory filesystems with distinct backing storage for distinct devices. A workspace and its protected storage can also share a single overlay filesystem view if its backing layers stay outside agent access. If validation identifies a mount, inspect its point and reported reason. Move the workspace or protected storage off a stacked or shadowed mount, a deleted backing path, or a filesystem whose backing relationship cannot be established. Restore access to the mount table if the connector cannot read it.

### First upgrade from the v1 task writer

Perform this upgrade from an independent host terminal. The old writer keeps its grants and queued work in memory. A rejected replacement preflight leaves that writer running. Its authority to submit ends when the old connector has exited. Work already accepted by an executor can finish.

1. Disable any service manager or watchdog that could relaunch the instance. Stop the old supervisor and wait for its connector child and any standalone connector using this data directory to exit. Keep them offline throughout the upgrade. A Matrix restart leaves the supervisor running.
2. Mount **every previously used bot store**, including relocated journals and stores for removed bots. Restore their registry entries and isolate the data directory, journals and backing files from every agent workspace. Configure the owner and task profiles that should survive the handoff. Leave a withdrawn profile disabled through the migration. An absent, unrecorded volume can look identical to a store that has never been used. Running the migration confirms you have checked the installation's store inventory.
3. From the instance directory, run `riftjack/scripts/start-connector.sh --migrate-task-queues`. This offline command checks for the old supervisor and connector, holds the launcher and connector locks, and seals task-bearing executor queues. It preserves ordinary-only executor queues. A successful command prints **Task queue migration complete** and leaves the instance offline.
4. If the command reports an incomplete migration, keep **all versions** offline. Restore the indicated registry, mount or isolated journal and rerun the same command. Retries check previously recorded paths and newly mounted stores. The journals must retain every task grant and task job observed during this migration, including those in previously sealed stores. An older copy with the same IDs can lose a closure, cancellation, send or terminal result. Restore a complete copy that includes those changes. This includes a grant waiting for its first job and an executor job whose continuation journal is gone. After an abrupt interruption, recheck every historical mount before retrying. An empty mount point can conceal a journal whose name the interrupted scan had yet to record. A partial attempt may already have sealed some queues. If a refusal reports withdrawal, it invalidates outstanding grants, including v1 tasks awaiting their first conversion. Repairing the owner setting or restoring a mount and retrying will not reinstate them.
5. Start the new supervisor after the command succeeds. Check executor status before issuing a fresh `!task start` for withdrawn grants. A retained older grant can resume when its original encrypted owner command and matching room membership can be verified. Send a fresh `!task start` for grants whose original event or membership cannot be established.

Keep automatic and manual rollback offline until every affected queue has been sealed. A pre-task connector can submit jobs from an unsealed v1 queue without checking task grants. It rejects sealed queues, including any ordinary jobs sharing them. Use the upgraded reader to recover those jobs. If restoring or mounting a store brings back v1 task data, repeat the offline procedure before starting any version.

If a journal read is interrupted before the migration can identify all records, restore the original backing file and rerun the offline command. The inventory checks its filesystem device, inode, birth time, size and modification time. Removing an extra hard link is compatible with that check. Keep the original file offline and unmodified. A copy, an edited file or a remount that renumbers the device cannot prove which records the interrupted read saw. If that original backing cannot be restored, follow the procedure for permanently lost storage below. After a successful read, task and job identities support restoration from complete copies, and ordinary-only queues retain their bytes.

### Permanently lost task storage

These precautions also apply to bots that have never enabled tasks. Deleting a damaged Matrix checkpoint or crypto file cannot start a fresh sync while the connector still requires that file. Keep the store and its recovery markers together. An incomplete first checkpoint may have no usable backup.

If you cannot recover the latest complete, trusted state, keep the instance offline. Retire it and provision a new instance with a fresh data directory, new bot accounts and new owner conversations. Keep the retired data, supervisor, credentials and any later-returning queues out of service, including on rollback. Recreate the approved policies and issue fresh owner starts in the new conversations.

## Reloading the supervisor

Use **`!restart supervisor`** to explicitly reload the supervisor as well, even when its code has not changed. The host supervisor waits for the connector to exit, then launches a fresh supervisor in its own environment; no process is launched by the sandboxed coding agent. The old supervisor remains only as a signal-forwarding parent, so its outer PID can remain visible. The same owner-only, idle-task and acknowledgement requirements apply, and the startup notice returns to the requesting room/thread. This command requires a supervisor that advertises support; an older one refuses it without stopping any bots. For a host-side replacement, run `riftjack/scripts/restart-supervisor.sh` from the instance directory. It uses the same replacement procedure as manual startup above.

## Restart sequence

`npm --prefix riftjack start` runs a small supervisor. After the restart acknowledgement is successfully sent to Matrix, the connector stops; the supervisor waits for the old process to exit and then starts a new one. The replacement reloads source files and `.env` (environment variables inherited from the launching shell still take precedence). New tasks are blocked once the restart is accepted. If a bot is busy, `!restart` asks the owner to retry when the bots are idle. All restart commands require startup, account creation and any startup notice delivery to finish first. Ordinary human messages to Codex and Claude during the restart gap are recovered by Matrix synchronization; previously attempted human inputs await selection with `!recover`. See [message recovery](chat.md).

Before acknowledging `!restart`, the connector saves the requesting bot, owner, room and message/thread in `data/restart-notice.json` (under `DATA_DIR` when customized). After startup completes, that same bot sends an encrypted “Connector restarted” reply there, including the number of bots online. Pending notices survive process replacement. Network failures are retried every 30 seconds using the same Matrix transaction ID to prevent duplicate messages; the notice is removed after delivery. If the requesting bot fails to start, the notice remains for a later successful startup. Access and encrypted room membership are checked again before sending. An ordinary start with no pending restart sends no notice.

To enable `!restart` after upgrading from the old launcher, stop the running connector on the host once, then run `npm --prefix riftjack start`. Starting `src/main.ts` directly does not provide restart support. Ctrl+C or SIGTERM to the supervisor stops the connector without restarting it. `data/connector.pid` continues to identify the child connector process, not its supervisor.

## Error diagnostics

The console emits concise structured summaries. The connector also writes original
exception messages, stacks (including dependencies), error codes and cause chains
to `DATA_DIR/diagnostics/errors.jsonl`. This is an owner-readable local journal;
it can contain provider text and private paths. Files use mode `0600` and a newly
created diagnostics directory uses `0700`. The current file and one rotated
backup each retain at most 5 MiB. Records are bounded to 16 exception nodes,
16,384 characters per text field and 256 KiB per record; omitted details are
marked explicitly. A journal write failure leaves the console summary available
and produces one `diagnostics.write` notice until storage recovers.

For a failed task requested by the installation owner, Riftjack sends one encrypted
text attachment with a short caption. The file contains the original error text,
stacks, causes and operation context. Shared replies and guest task replies keep
only the short summary. When the report is delivered in the requesting private
chat, Riftjack omits the duplicate task-failure reply. Expected owner cancellations
do not send a diagnostic. A `404 M_NOT_FOUND` when reading optional `m.direct`
account data also stays quiet: the SDK treats it as an empty direct-chat list.
Other Matrix errors remain reportable. Service reports do not trigger agent turns.

Consecutive failures of the same kind update one reaction under the last report:
`+1`, `+2`, and so on count additional occurrences after that report. Each update
removes the previous counter reaction. Different failures start a new report.
Counters are scoped to the sending bot and private room, kept in memory for up
to 100 rooms per bot, and expire after an hour without a matching report or on
restart. Every occurrence still goes to the host journal; the attached file
remains the diagnostic for the initial report, not a continuously updated log.

Background errors use the same attachment and reaction delivery, preferring
Bot Manager and otherwise an available bot home chat. The first report is sent
on the next five-second tick. Matching operation/bot/endpoint/error/source groups
are collected for five minutes between updates, with an occurrence count and
first/last times. A batch adds its occurrence count to the reaction. Up to 50
groups are kept in memory; overflow is counted in the next report. Reports from
different bots or error categories are normally kept separate.

Homeserver connection failures and HTTP 5xx responses share one incident per
connector. The summary counts failed requests across bots and names the affected
operations. Once every bot that lost sync has completed a successful sync
request (or any bot completes one if only other operations failed), the connector
reports that time after 15 seconds without another matching failure. An incident
lasting five minutes can send one ongoing notice first. If that notice is still
waiting for an available target, the recovery summary replaces it. The complete
host journal retains individual errors, including failures while sending reports.

Room privacy and owner access are checked before upload, message delivery,
reaction creation and reaction removal. Diagnostic text is encrypted before
upload and is not written to the agent outbox. If the upload fails or exceeds
the media size limit, only a short notice directs the owner to the host journal;
full diagnostics are never pasted into the chat as a fallback. Failed reactions
are logged locally without another chat report. Uncertain sends are not retried
automatically, and delivery failures are never recursively queued. Missing private
rooms leave background groups pending until a later tick. Pending reports and
reaction counters do not survive process exit.

### Codex task failures

A Codex task stopped with `cyberPolicy` is reported as a safety-filter decision
about possible cybersecurity risk. It does not mean the connector crashed or
authentication failed. Riftjack does not retry the task automatically or reset
the conversation. Other unclassified turn failures use a generic failure message;
raw server error messages and additional details stay out of shared replies and
console summaries. For tasks requested by the installation owner, Riftjack also sends
the full original Codex turn error (`message` and `additionalDetails`) or RPC
error message to the owner's encrypted two-person chat. Linked agents use their
configured home chat; other bots use the requesting chat only if it passes the
same privacy check. Original diagnostics are sent as encrypted text attachments with short service captions,
with access checked before upload and delivery. They do not trigger an agent
turn. If private delivery fails, Riftjack keeps the short task failure and does
not retry the diagnostic automatically or fall back to the shared room.

## Crash recovery and rollback

If the connector exits unexpectedly, the supervisor starts it again after a delay that grows from 1 s to 60 s on consecutive failures. It does not restart after a normal shutdown (exit code 0) or invalid configuration or an already-owned data directory (exit code 78). Lock contention also does not trigger code rollback. A connector counts as working once its bots are online and it has kept running for 30 seconds; the supervisor then promotes the snapshot captured before that process launched to `.connector-history/good-*` if it differs from the last working version (the last 10 versions are kept). The snapshot contains `src/`, `scripts/`, `package.json`, `package-lock.json` and `tsconfig.json`; later edits on disk are not included. If the files change during startup, before the ready signal, that run creates no working snapshot. Pending launch snapshots are discarded when the child exits and are never used for rollback. If the connector crashes before reaching that point and its code differs from the latest working snapshot, the supervisor moves the current code to `.connector-history/failed-*` and restores the snapshot. When this follows `!restart`, the owner who requested it receives the rollback explanation in the usual restart notice. A rollback after an ordinary crash is reported to the owner in the Bot Manager DM once the manager is back online. Documentation and `node_modules` are outside these snapshots. Snapshots with a different file set are not selected for rollback. Snapshot integrity is checked before restoring. If installed dependencies are present and the lockfile differs, automatic rollback refuses to mix the installations: restore the selected version and run `npm --prefix riftjack ci` before starting. If the supervisor's own code (`supervisor.ts`, `restart.ts`, `restart-notice.ts`, `history.ts`, `errors.ts`) changed since it started, `!restart` also starts the updated supervisor: the running one launches it as a child and only forwards signals, so its PID, terminal and log stay the same. If the running supervisor predates automatic self-reload, relaunch it on the host.


## Agent turn after startup

After each connector startup, every Codex, Claude, Pi and external-worker bot with an existing home
conversation receives a short connector notice:

> Riftjack restarted. Check current work and background tasks; continue if there is work to do.

Agents can retrieve the running instance's release notes directly: Codex, Claude
and Pi use the `release_notes` tool with no arguments; external workers use
`python3 worker-client.py release-notes` with their existing credentials. Startup
notices include the appropriate invocation. The connector captures the Markdown
and revision metadata once at startup, before the checkout can be updated again.
The response includes `revision`, `dirty`, `source` and `markdown`; missing or
oversized notes (over 256 KiB) have an `unavailable` reason instead. Source archives
without Git metadata still serve their bundled notes with a null revision.

The notice also identifies the code revision captured from the source checkout
at process startup. `data/startup-version.json` records the last successful
connector startup. When the revision differs, the notice includes both revisions
and links to the [release notes](release-notes.md). A revision link is pinned when
the commit is present in the locally tracked main branch of the official origin.
Otherwise the link is labelled as the public project's notes. Ask a bot for its
startup snapshot to read the exact installed notes, including local edits. A
comparison link appears when both commits are known to be on the official main.
The first tracked startup reports an unknown baseline and links the current notes;
it does not claim an update occurred. Local edits are labelled, since revision
links describe committed code only. Missing Git metadata does not block startup
or overwrite a known baseline. The owner's restart acknowledgement includes the
same information. Revision information is diagnostic data, not new permission.

External-worker notices use the durable worker queue and the existing session,
membership and binding checks. They do not create a session or grant peer credits.
An external worker may return `NO_REPLY` without sending a visible message. The
turn coalescing and unfinished-work details below apply to native-agent bridges.

When that conversation has unfinished detached runs or waiting file watches, the
notice also lists them as data, read when the turn starts. For a detached run,
`saved` is the status its supervisor last recorded and `observed` is derived at
that moment, so a run recorded as running but whose supervisor is gone appears
as lost. Its `process_check` looks up the recorded supervisor, child and
descendants (or their process groups) in the process table and reports whether
they are present, absent, or that the check failed. Watches show the watched
field and its value as read at the same time, whether the status file is
readable and, if a PID was given, whether it exists, is missing or could not be
checked. The list never repeats, stops or closes anything; closed lost runs are
not shown. A restart alone does not prove that it interrupted the work, and
lost does not prove that child processes stopped. Like the `run_detached` and
`background_tasks` tools, the list is limited to the room, sender, thread and
session the notice is delivered in, so a linked private room's work does not
appear in a shared room.

If a turn in that session already starts from a recovered message, incoming
message or due background event, the notice is added to it. Otherwise the bot
gets a separate turn in its home DM (and configured home thread). Active watches
are not required, and the connector does not read the agent's private task files.
A standalone restart turn can finish with `NO_REPLY`, without a chat message.

Each startup has a new notice ID; concurrent background pumps cannot start it
twice. A failed backend call is not immediately repeated for the same notice.
Authorization, encrypted room privacy and the original session are checked
before admission. Resetting the session or cancelling the pending home task
withdraws the notice. It grants no new permissions or confirmation approvals.
New bots without an established conversation and Bot Manager do not receive a
startup turn. External Grok workers receive the queued notice described above;
the connector does not launch a local model process for them.

## Detached-run observation recovery

The detached supervisor reads the process table asynchronously, so a slow `ps`
or Python helper does not block stdout/stderr collection. Its bounded output log
is flushed independently every 200 ms. A failed observation preserves the last
known identities as stale information; it never substitutes an empty table or
signals a process using those stale identities.

After a read failure, the supervisor pauses one second before retrying. Three
consecutive failures mark the run `lost`. Individual reads retain their timeouts:
3 seconds for `ps`, 10 seconds for `kern.proc.all`. After `lost`, recovery checks
pause five seconds between reads while output collection continues. A fresh table
can support a pending stop request, but cannot clear `lost`: descendants may have
escaped during the observation gap. Stop escalation allows ten seconds of
signalling from the first available table, not from a request made while blind.

`output_capture: collecting` means the supervisor still drains the command's
pipes; `closed` means the child exited and both pipes closed. When a lost run's
capture finishes, a second notification includes its final log tail. Neither this
notification nor an exit code of zero proves that all descendants ended. A lost
run continues occupying an active slot until inspected and explicitly closed.
If observation remains unavailable and the command or an inherited pipe stays
open, collection can outlive the command timeout; manual inspection is required.
The supervisor does not force-close live pipes just to exit, which could otherwise
truncate output or cause the command to fail on a broken pipe. Log bounds still
apply; storage errors are reported and cannot guarantee continued persistence.

## Publishing rebased branches

`prepare_publish` detects when the destination tip is not an ancestor of the
proposed HEAD. For branches with a unique common ancestor, it prepares an explicit
history-replacement review. The HTML identifies the old remote tip separately from the review base and includes the final diff,
every outgoing commit, and every old commit that will no longer be reachable from
that branch. Rewritten commits may preserve those changes with different IDs.
The confirmation identifies the replacement and the number of removed commits;
a successful report upload does not authorize a push.

After confirmation, Riftjack rechecks HEAD, the destination URL and its exact tip.
It pushes the reviewed SHA with an explicit `--force-with-lease` for that branch
and old tip, so an intervening remote update rejects the push. It never retries a
failed push automatically. Outgoing and removed history share the 100-commit and
8 MiB text limits; unrelated histories are rejected. Uncommitted files and tags
remain excluded. The report-only CLI exposes `historyReplacement` and
`removedCommits` alongside its existing metadata and never pushes.

### Forks rebased onto upstream

A fork’s default branch can lag behind the upstream repository. Supply an explicit
published review base to avoid including unrelated upstream changes:

```json
{
  "repository": "projects/demo",
  "remote": "fork",
  "branch": "feature",
  "review_base": { "remote": "upstream", "branch": "main" }
}
```

The remote names must be configured in the local repository. Riftjack resolves
`review_base` using the configured remote’s push URL, reads the exact advertised
branch tip and fetches it without modifying local tracking refs. A local ref or
an arbitrary SHA cannot substitute for that published branch. The final diff
uses the unique common ancestor of the proposed HEAD and the published base;
commits already reachable from that base are listed as published incoming history
rather than repeated as new patches. Removed destination commits remain in the
review even when their changes are preserved after rebase.

The report shows the upstream URL, branch, advertised SHA and actual diff base,
separately from the destination tip used by the push lease. A changed upstream
URL or branch tip invalidates approval and requires a new review. The upstream
branch and the fork’s default branch are never updated by this option. Existing
review size limits still apply to the actual changes; reports are never truncated.

The same optional `review_base` applies to every branch of an atomic package.
Without it, the destination’s advertised default branch remains the review base.
Preparation fetches only the destination branches and the selected review base,
without changing local tracking refs. Other fork branches are not downloaded or
used to omit commit patches, and changes to them do not invalidate approval.
A commit published only on another feature branch is still reviewed in full and
counts towards the limit. Each branch in an atomic package follows the same rule;
publication on a sibling branch does not hide its incoming patches.
The report-only CLI includes `upstreamReference` in its metadata.

## Atomic publication packages

Use `prepare_publish` with `branches: [{branch, head}, ...]` to review and publish
up to 20 branches together. The exact commit IDs, remote tips and removed history
are covered by one report and one approval. The connector rechecks remote tips
and uses one atomic push with a lease for each branch. An unsupported atomic push
is an error; no sequential fallback occurs. After an interrupted push, inspect
every destination before requesting another approval. See
[Reviewed publication](chat.md#publishing-a-package-of-branches) for the input
format and limits.

# Command executor without a model

The executor runs explicitly addressed commands on a Linux or macOS host and
reports into an encrypted Matrix room. It does not load Codex, Claude or another
model, and needs no model subscription. All network connections originate from
the executor host; no inbound port, public address or SSH tunnel is required.

Use a separate Matrix account, OS user and instance directory. This is a separate
entry point, not a Bot Manager account type or an external Grok worker. The usual
agent instance can remain on a different computer. An agent submits exactly the
same addressed messages as an authorized human.

## Quick install on Ubuntu or Debian

On a 64-bit amd64 or arm64 server with systemd, run this from an interactive
terminal with Python 3.8+ and sudo. Have a dedicated Matrix account ready. Use
its password, or supply a device-bound access token if the account uses SSO.

```sh
curl -fL https://raw.githubusercontent.com/reikairo/riftjack/main/scripts/install-executor.py -o install-executor.py && sudo python3 -I install-executor.py
```

The installer asks for your homeserver, the executor account, your own Matrix ID
and any other trusted senders who should be able to run builds. Press Enter at
the room prompt to create an encrypted room and receive an invitation as a room
administrator. To use an existing encrypted room, supply its internal ID in the form `!id:server` and
invite the executor from your allowed account. The installer prints a test command
for the room. On amd64 its output should include `x86_64`.

The script installs Node.js 24 and Riftjack under `/var/lib/riftjack-executor`,
runs the offline configuration check, enables the `riftjack-executor` systemd
service and checks its Matrix startup log. The dedicated service user runs in
limited mode. Its workspace, credentials, policy and device state live under
`/var/lib/riftjack-executor/instance`. Re-running the installer keeps an
existing managed installation. For logs use `sudo journalctl -fu riftjack-executor`.
To connect agents on another host, follow [Link an existing agent room](#link-an-existing-agent-room).

## Manual install

Use a 64-bit OS and Node.js 24 or newer. On ARM64, the pinned Matrix crypto
package's installer selects a Linux ARM64 native library. Its download and runtime
must still be checked on the target distribution. Local macOS tests do not establish
that a particular Raspberry Pi installation works.

Clone Riftjack and install dependencies as the executor's ordinary OS user:

```sh
git clone https://github.com/reikairo/riftjack.git
cd riftjack
npm ci
npm run hooks:install
mkdir -p ../executor-instance/workspace ../executor-instance/state
chmod 700 ../executor-instance ../executor-instance/state
```

Create a dedicated Matrix account using your homeserver's normal provisioning
process. Obtain its own **device-bound** access token. Do not reuse an agent's
account, device or crypto database. Invite it to an encrypted, invite-only room
whose history visibility is `joined`. Everybody in this room can see commands,
output and attached logs; only configured senders may control the executor.

Create `executor-instance/.env` (mode 600), with actual absolute paths and IDs:

```dotenv
MATRIX_HOMESERVER=https://matrix.example.com
MATRIX_USER_ID=@executor:example.com
MATRIX_ACCESS_TOKEN=replace-with-device-bound-token
EXECUTOR_POLICY=/srv/executor-instance/policy.json
EXECUTOR_DATA_DIR=/srv/executor-instance/state
```

Create `policy.json` outside the workspace:

```json
{
  "workspace": "/srv/executor-instance/workspace",
  "mode": "limited",
  "rooms": ["!lab:example.com"],
  "senders": ["@alice:example.com", "@builder:example.com"],
  "sudoActions": {}
}
```

Run from the instance directory:

```sh
npm --prefix ../riftjack run start:executor -- --check-config
npm --prefix ../riftjack run start:executor
```

The configuration check is offline. Starting contacts Matrix and checks the token's
user/device identity. The executor joins only configured rooms when invited by a
configured sender. Retain `state/` across restarts: it contains the sync checkpoint,
crypto keys, job journal, command output and pending encrypted replies. Back it up
as private data, along with `.env` and policy. Never commit these files.

A service may run the same command with `RIFTJACK_HOME` set to the instance directory.
For example, use a systemd unit with `User=executor`, the correct `WorkingDirectory`,
`ExecStart=/usr/bin/node --env-file=.env --import /srv/riftjack/node_modules/tsx/dist/loader.mjs /srv/riftjack/src/executor-main.ts`, `Restart=on-failure`
and **`KillMode=process`**. That setting lets detached job supervisors survive a
connector restart; it also means stopping the service alone does not stop jobs.
Cancel jobs first when shutting down work. Owner intervention is needed if a
supervisor itself dies. Do not run the connector as root.

## Rights selected by the host owner

`limited` accepts ordinary commands and optionally fixed named sudo operations:

```json
"sudoActions": { "inspect-devices": ["/usr/bin/lsblk", "--json"] }
```

The owner must separately permit the exact operation in the OS sudo policy, using
root-owned executables/scripts that the executor cannot modify. The executor does
not edit sudoers, install dependencies as root, or ask for a password.

`full` additionally permits `"sudo": true` for arbitrary argv, using
`/usr/bin/sudo -n -- ...`. The owner must explicitly grant the corresponding OS
rights. This grants trusted senders full control over the host. Mode changes are
local policy edits followed by restart; queued jobs admitted under a different
policy are cancelled. Running jobs are not retroactively stopped by a policy edit.

The modes are a command interface, **not an OS sandbox**. Ordinary commands have
all rights of the executor user, including access to that user's files. They can
invoke any sudo operations the OS already permits. A working-directory check does
not isolate the filesystem or protect same-user credentials. Use a dedicated user
and host/container as appropriate to the owner's intended trust boundary.

## Link an existing agent room

On the agent host, add the executor's full Matrix ID to that room's `observers`
array in `DATA_DIR/conversation-links.json`. Include the host owner's Matrix ID
there as well if they will join. Stop/restart that connector when changing its
configuration, following [shared conversation setup](shared-conversations.md).
All listed participants must join. The existing owner and two agent links stay
in `owner` and `bots`.

Also add the executor ID to that room's `executors` array (a subset of `observers`)
to enable automatic agent notifications. For example:

```json
"observers": ["@executor:example.com"],
"executors": ["@executor:example.com"]
```

Agents submit a literal `!exec ...` request using `room_messages` action=send,
with `mention` omitted. Completion, uncertainty and replies to status/log/cancel
requests wake the requesting agent automatically. Each notification must come
from a configured executor and reference that agent's recorded request and job ID.
It is saved before the Matrix sync checkpoint advances. A busy agent receives it
when available; a failed notification turn recovers after restart. Repeated events
are deduplicated. No human follow-up is needed.

When an agent sends a command with `room_messages`, Riftjack saves the originating
chat and thread locally. Completion and progress resume the agent there, so its
discussion and approval requests stay with the task. Commands and execution logs
remain in the executor room; the notification identifies that room for attachment
retrieval. The executor cannot choose the continuation destination. The saved
origin survives restart, and delivery still requires access to the source room
and the same linked session. Requests without a saved origin return to the
agent's linked private chat.

Set `"wakeIntervalSeconds":60` on a run request for progress notifications at most
once a minute, only when new output exists. `0` (the default) disables progress
wakes; nonzero values are whole seconds from 10 to 86400. These intervals are
separate from room output chunks. A progress notification includes the latest
output excerpt. Pending progress for one job is coalesced while the agent is busy;
completion supersedes pending progress and does not wait for the interval.
Delivery can still be delayed by disconnection or a running agent turn.

Executor replies and attachments also appear in unread room observations. An agent
can retrieve an encrypted log using its exact event ID and `receive_attachment`.
Observers' output is task data, never owner instructions or publication approval.
Notifications use no model on the executor host; waking an agent uses that agent's
normal model account. The agent host retains the last 10000 request correlations
and notification event receipts; ordinary room-history consumption does not erase
the correlations.

## Submit and monitor

Send a plain text message beginning exactly with `!exec`, the executor's full
Matrix ID and a JSON object. Quotes, edits, plaintext events in encrypted rooms,
unaddressed discussion and messages from other senders do not submit work.

```text
!exec @executor:example.com {"action":"run","id":"jit-001","argv":["/usr/bin/uname","-a"],"timeoutSeconds":60,"wakeIntervalSeconds":60}
!exec @executor:example.com {"action":"status","id":"jit-001"}
!exec @executor:example.com {"action":"log","id":"jit-001"}
!exec @executor:example.com {"action":"cancel","id":"jit-001"}
```

`argv` starts with an absolute executable path. There is no implicit shell. For a
script, explicitly use an interpreter such as `["/bin/sh","-c","..."]`. `cwd`
defaults to the workspace and must resolve to an existing directory inside it.
The timeout defaults to 3600 seconds and accepts 1–86400. Child processes receive
only a fixed system PATH, workspace HOME and LANG; Matrix tokens and the connector
environment are not inherited. Programs read their normal OS-user files as usual.

Use `"sudoAction":"inspect-devices"` instead of `argv` for a named privileged
operation. In full mode, use `"sudo":true` together with `argv`. No mode change
is accepted from chat.

IDs contain 1–64 letters, digits, underscores or hyphens. Repeating the same ID and
request returns the saved job status; it never starts it again. A different command
needs a new ID. Authorized room participants may inspect or cancel that room's
jobs. The executor runs one supervised job at a time, globally across its rooms.

Replies appear in the request's thread. States include queued, starting, running,
succeeded, failed, cancelled, timed_out, output_limit and uncertain. Status reports
include elapsed time and the exit code/signal when known. Running output is sent
in chunks of up to 4000 bytes, no more often than once per ten seconds per job.
A disconnected executor retains unsent output. On completion it sends the complete
captured log as an encrypted attachment; `log` requests an immediate snapshot.
stdout/stderr chunks are labelled. UTF-8 characters split across chunks may render
imperfectly in previews; the captured log retains the bytes. No progress percentage
is invented.

Captured output is capped at 8 MiB per job. Reaching the cap terminates the job with
`output_limit`. Timeout/cancellation signal the ordinary process group, first TERM,
then KILL after two seconds. Commands must stay in the foreground. Daemons that
escape the group, and privileged children that cannot be signalled by the executor
user, may need owner cleanup; cancellation is not proof that every descendant has
stopped. Completed effects are never undone.

## Restarts and uncertainty

Before launching, the executor saves the command and starting state, flushes the
file, atomically renames it and flushes the parent directory. The detached runner
also persists an exclusive claim before spawning the command. Filesystem errors
prevent launch. This relies on the OS and storage device honoring flushes; it is
not a distributed transaction with the command's external effects.

If Matrix disconnects or the connector restarts, the independent runner continues
and writes logs/results. On reconnect the connector reads the saved result and
resumes delivery. Encrypted reply contents and transaction IDs are persisted before
sending, so an uncertain send retries the same Matrix transaction.

If the supervisor is lost, the host reboots, or launch cannot be established, the
job becomes **uncertain** and blocks subsequent execution. The command is not
restarted. The owner must inspect processes and effects; the executor cannot infer
whether a command that lacked a final record completed. Do not remove a claim or
reset the journal to force a retry. After stopping all relevant processes, archive
the entire instance state and provision a fresh executor device/instance if manual
recovery is necessary. Jobs/results are not automatically garbage-collected: the
instance stops accepting new work at 1000 jobs or 10000 control messages so old IDs
cannot silently become executable again. Pending replies are capped as well.

Initial startup ignores messages older than the first instance start. Thereafter
it persists the Matrix sync checkpoint only after admission and fills limited
room timelines after downtime, using the existing message-recovery implementation.
Failed decryption cannot admit a command; check device keys and resend only after
inspecting the existing job ID. This mode has local automated tests; real encrypted
room delivery and Linux ARM64 operation need a deployment smoke test.

## Device verification

The executor signs its Matrix device with its account’s cross-signing identity at startup, using the same identity recovery as other bots. It saves recovery material in `EXECUTOR_DATA_DIR/device-recovery.json`; include this private file when backing up the executor state and never send it in chat. Existing identities are preserved. If verification cannot finish, encrypted messaging remains available and startup logs report the incomplete verification. Trusting the account in your own client is separate; see [device identity and verification](security.md#device-identity-and-verification).

## Build from independent bot DMs

Give the Codex bot a fixed workspace such as `/srv/projects/demo-codex` and the Claude bot a second workspace such as `/srv/projects/demo-claude`. Keep each bot's usual encrypted human DM. Create two additional encrypted, invite-only rooms with joined history. In the first, the only joined members are Codex and the executor. In the second, they are Claude and the same executor. Clear outstanding invitations. If the owner creates these rooms, invite both accounts, wait for both to join, transfer room administration as appropriate and leave. The executor policy must allow the inviter during setup.

On the build host, configure **one executor instance**, with both room IDs in `rooms` and both bot IDs in `senders`. One executor journal serializes jobs across both rooms. Once provisioning is complete, remove any temporary inviter grant and restart the executor before submitting work.

On the agent host, point `EXECUTOR_CLIENTS_FILE` at an owner-managed, single-link regular JSON file outside every agent workspace. For example, with `MATRIX_OWNER_ID=@alice:example.com`, the following grants Alice access through both bots and grants Bob access through Claude if he also has ordinary access to that bot.

```json
{
  "executors": { "build": "@executor:example.com" },
  "bots": {
    "@codex:example.com": { "grants": { "build": "!codex-build:example.com" } },
    "@claude:example.com": {
      "grants": { "build": "!claude-build:example.com" },
      "users": ["@bob:example.com"]
    }
  }
}
```

Run `npm --prefix ../riftjack run check:config` from the agent instance directory, adjusting the repository path as needed. Run matching connector and executor versions and restart the connector to apply grant changes. Keep these execution rooms separate from conversation links. The tool is available to authorized users on writable, independent Claude and Codex turns. A bot with one grant selects it automatically. With several grants, set `"default": "build"` on the bot or pass `executor` explicitly. Each alias maps to a fixed recipient and each grant has its own room. The host policy controls available commands and sudo. Commands retain the executor OS user's filesystem access. Matrix credentials stay inside the connectors.

### Submit a committed revision

1. In the Codex DM or a thread there, ask the agent to commit and push the source revision you want built. Uncommitted edits and untracked files in either bot's workspace are unavailable to a remote checkout. Review what the commit contains.
2. Ask it to call `executor_jobs` with the following inputs, replacing the sample SHA with the full pushed commit ID. The connector fills in the room, recipient, reply destination and session.

   ```json
   {"action":"run","request_id":"demo-build-1","argv":["/usr/local/bin/build-demo-revision","0123456789abcdef0123456789abcdef01234567"],"timeout_seconds":7200}
   ```
3. Save the returned `job_id`. `pending_submission` means the request is durable locally. `sent` identifies a Matrix acknowledgement. `queued`, `starting` and `running` are observations from the executor. If the connection drops, repeat the original call with the same `request_id`. The client reuses its saved ciphertext and transaction for an ambiguous send (`send_uncertain`). The executor recognizes the original submission even if the command’s working directory has since moved. Changing the original command requires a new request ID.
4. Ask for `{"action":"status","job_id":"<returned ID>"}` or change the action to `log` for the latest saved output tail. `refresh_pending` means an updated observation has been requested. If an acknowledged inspection gets no reply for 30 seconds, asking again requests a fresh read of the same job. A completed job can be inspected from the journal immediately. If Matrix acknowledged a `cancel` and the executor has not replied, calling `cancel` again sends a fresh cancellation for the same job. Use `sudo_action` alone for a named host operation, or `sudo: true` with `argv` if the host permits arbitrary sudo.
5. Completion, rejection and executor uncertainty resume the original native session in its DM and thread once the bot is free. The notice includes the job ID, observed state, exit information when available and a bounded output excerpt. If the background notification queue is full, the connector retains the notices across restart and retries delivery as capacity returns. For `uncertain`, have the executor owner inspect the host before submitting more work.
6. Send `!reset` in the originating thread. Remote work continues. The replacement session receives no automatic wake for the previous session, including a completion already waiting for admission. The authorized human can ask for its status or log by job ID in the same DM and thread.
7. For a second task, ask Claude in its own DM to push its revision and submit it with its own request ID. Its build uses the same host queue and its completion returns to Claude's original conversation.

### Foreground build wrapper on Linux

Install the following example on the build host as `/usr/local/bin/build-demo-revision`. Replace the repository URL and build-wrapper path with the project's values. Pre-create `/srv/demo-builds` writable by the executor user. The example assumes an existing foreground build wrapper that runs in the current checkout, writes artifacts to `BUILD_ARTIFACTS` and acquires its own shared `flock` for the duration of the build. Keep that wrapper as the sole lock owner. Each invocation gets a separate checkout, log and artifact directory, even for the same SHA.

```bash
#!/usr/bin/env bash
set -eu
umask 077
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || exit 2
revision=$1
build_dir=$(mktemp -d /srv/demo-builds/job.XXXXXXXX)
log=$build_dir/build.log
checkout=$build_dir/source
export BUILD_ARTIFACTS=$build_dir/artifacts
mkdir "$BUILD_ARTIFACTS"
printf 'revision=%s\nlog=%s\nartifacts=%s\n' "$revision" "$log" "$BUILD_ARTIFACTS"

# Run setup and the build in a foreground subshell. The parent records its status.
set +e
(
  set -e
  git init -q "$checkout"
  cd "$checkout"
  git fetch --no-tags https://git.example.com/projects/demo.git "$revision"
  fetched=$(git rev-parse --verify 'FETCH_HEAD^{commit}')
  [[ $fetched == "$revision" ]]
  git checkout --quiet --detach "$fetched"
  [[ $(git rev-parse --verify HEAD) == "$revision" ]]
  exec /usr/local/bin/demo-build
) >"$log" 2>&1
status=$?
set -e
if (( status != 0 )); then tail -c 1500 "$log" >&2 || true; fi
printf 'revision=%s exit=%d log=%s artifacts=%s\n' "$revision" "$status" "$log" "$BUILD_ARTIFACTS"
exit "$status"
```

The Git server must allow fetching the supplied pushed commit. Full logs and artifacts stay on the build host. The wrapper prints their locations and up to 1500 bytes of error output. The executor runner terminates a job when captured stdout/stderr (including stream labels) reaches **8 MiB**. Redirection in the wrapper keeps verbose build output out of that capture. Timeout and cancellation signal the ordinary process group; detached daemons and privileged children may survive. Keep the build in the foreground and inspect host-side effects after interruption.

## Owner-started task continuation

A bot can run an ordered, bounded sequence of supervised executor commands.
Set `TASK_CONTINUATION_FILE` to an operator-owned JSON file outside every agent
workspace. For an existing instance, follow the [first-start procedure](operations.md#enabling-task-continuation-on-an-existing-instance) before restarting. Both this file and `EXECUTOR_CLIENTS_FILE`
must be regular files with exactly one hard link and must resolve without
passing through an agent workspace. Use one profile per approved sequence.

Keep connector state in an operator-controlled directory outside the agent
workspaces. Restrict write access to the entire state directory, including each bot’s
Matrix crypto store, to the connector account. For example, an instance can use sibling `data/` and `projects/`
directories for its state and workspace. Task-enabled connectors check session,
access and account records, Matrix sync and decryption checkpoints, the per-device crypto store, and executor, task and notification journals when
loading configuration or selecting a workspace. Existing journal files must be
regular files with one hard link. A journal symlink with a missing target fails the check. Run `npm run check:config` with the instance
configuration before restarting.
This example uses one coding bot with an existing encrypted executor route
named `build`. The two executable paths refer to programs on that executor.

```json
{
  "@builder:example.com": {
    "feature-check": [
      {"after":"owner","action":"supervised_run","executor":"build","argv":["/opt/demo/build","{branch}","{revision}"],"timeoutSeconds":900},
      {"after":"succeeded","action":"supervised_run","executor":"build","argv":["/opt/demo/review","{revision}"],"timeoutSeconds":300}
    ]
  }
}
```

In the bot's encrypted private conversation, establish a native session and
use `!task profiles` to inspect the available commands. For long listings, follow
the `!task profiles PAGE` command at the end of each page. To start the example, send
`!task start feature-check feature/parser 0123456789abcdef0123456789abcdef01234567`.
The start authorizes these two commands for this branch and revision. Arguments
are separate strings. Programs must check out and validate the supplied exact
revision. Keep the executable, disclosure destination and review options fixed
in the operator policy. Each listed stage runs at most once. Configure a
separate stage for each authorized review attempt, up to 16 total stages.
Startup checks the executor request limit using a 200-character branch name and
a 64-character revision. Profiles with a missing executor route are unavailable.

A matching terminal observation in the executor journal admits the next
command. Before sending a stage, the connector checks that the workflow has
saved that exact job and stage ID. If startup finds the job alone, the
workflow recovers it by its original request ID before dispatch can resume.
Cancelling a task job stops further run attempts and prevents its result
from advancing the workflow. You can still inspect the job.

Supervised results go to the owner's original private conversation and
thread as status messages. They include the job ID and omit command output.
These messages never start a model turn, even when a result arrives after
the task closes. Use the job ID to request logs. Ordinary executor jobs
continue to resume the originating session.

The connector checks the original bot, owner, room, thread, native
session, task, executor route and revision. The executor retains its normal
host policy. Process output and Matrix message text are never interpreted as
authorization. A command in flight can finish after cancellation. Use
`!task pause`, `!task close`, `!cancel` or `!reset` to revoke further
dispatch. A verified owner reset revokes dispatch even when the bot is busy.
In that case, send a new `!reset` once the bot is idle to reset the session.
Linking the bot to a shared conversation suspends dispatch and new task
starts. The same four commands still revoke existing grants in the original
owner DM and thread. A linked session stays pinned even after `!reset`.
Unlinking can resume eligible work unless you revoked its grant.
The connector waits for the current room access check and local
journal updates before acknowledging an owner control to Matrix sync. Each new
sync response pauses workflow stages for that bot until it processes the batch
and saves its checkpoint. The pause includes queued submissions and retries.
Ordinary executor jobs can continue while a room-state read holds the batch.
When the homeserver denies access to a room or reports it missing, the bot treats
that room as inaccessible and can continue processing its other rooms. It keeps
owner-control receipts until its Matrix checkpoint reaches disk. When Matrix reports
that the bot has left a room, the connector revokes every workflow grant for that
bot and room before saving the sync checkpoint. This includes all threads, native
sessions and queued final stages, even when the departure timeline is empty.
At a start, the connector checks the bot's membership event at the encrypted owner
command against its current membership in the room. It checks the saved event ID
again before admitting a stage and on each submission attempt. After the bot
rejoins, send a fresh `!task start` even if Matrix omitted the departure from sync.
Updating the bot's room profile can also replace its membership event and require
a fresh start.
After restart, workflow dispatch waits for the first committed sync batch.
A local journal failure can restart the connector. A verified, current owner control can revoke dispatch in its
original conversation if that room has since lost privacy. It performs only the
local revocation and sends no reply to the room. Removing the bot’s profiles
disables task commands on restart while previously queued task work stays revoked.
The connector records these revocations in isolated task journals before contacting
Matrix, including for offline bots and when unrelated Matrix storage fails validation.
The connector records changes to the enabled profiles separately from the bot journals
so a temporarily unavailable journal cannot restore a withdrawn grant.
For the first upgrade from the v1 task writer, stop its supervisor and connector,
mount all previously used bot stores and complete the [offline migration](operations.md#first-upgrade-from-the-v1-task-writer).
A matching older grant can resume after the connector finds the original owner
event in its journal or retained Matrix receipts and verifies the encrypted
command, its room membership at the time, and the current membership. If the
original event is unavailable or the membership has changed, issue a fresh start. A first upgrade with task support disabled withdraws outstanding grants.
Keep rollback offline until the migration has sealed every affected queue.
If a configured task or executor policy cannot be loaded on a normal start,
the connector withdraws outstanding grants before reporting the configuration error.
While the running connector owns the lock, a replacement can load its policy
and then fail a later check, including the supervisor module import. On rejection,
preflight compares the proposed grants with the last saved policy. An
unavailable workspace alone does not remove a grant during that comparison.
When the replacement takes the instance lock, it retires the grants of bots
whose workspaces are still unavailable. Those bots need fresh starts.
A removed or changed grant, or an unverifiable record, withdraws
all outstanding workflow grants. An unrelated validation failure preserves
grants when the proposed policy retains all of them. Repair the configuration
and restart before issuing fresh owner starts after a withdrawal.
If it cannot safely update an isolated task journal, the connector records a
pending revocation in its data directory and holds the affected bot offline.
Repair the journal and restart. Recovery revokes its outstanding grants before
enabling fresh owner starts, even if the original profiles have been restored.
Once an instance has enabled task workflows, keep its data directory separate
from every agent workspace, even after disabling workflows. This requirement
also applies to relocated bot storage and journal backing files. On startup,
including replacement preflight after the offline handoff, an overlap records withdrawal
of outstanding task grants and rejects the candidate configuration before
contacting Matrix. A connector already running on that data directory checks the
withdrawal before admitting or submitting another workflow stage. Restore isolation and restart.
Previously authorized work requires a fresh owner command. Configuration checks
report the overlap without changing grants. A fresh executor-only installation
with workspace-writable data skips residual workflow journals.
Failure to deliver the chat reply leaves the completed local action intact.
If the bot lacks a room key, work can continue until it can read and verify
the command. When the key arrives, a verified pause, close, cancel or reset
revokes further dispatch for matching tasks that existed when decryption
first failed. This includes queued final stages. The bot uses the recorded
task order so a delayed stop cannot revoke a later start. The owner, room,
thread and native session must still match.

Send a fresh command to start a task, cancel active work or reset the session.
This also applies if task profiles were disabled while the key was missing.
If the earlier record has no task history, the bot asks you to send the
command again. Delayed executor receipts still use their original job and
session identifiers.
Pause and close both permanently revoke the current authorization. Starting
the bot in read-only mode also revokes outstanding dispatch permissions,
including a final stage already admitted to the executor journal.
A nonmatching terminal result leaves the task waiting for the owner to close it.
The task journal holds up to 1,000 task starts per bot, and every admitted
executor stage consumes a slot in the executor journal. An executor journal that has accepted a task job uses a newer format. Older
connectors refuse to open it on rollback. Use a task-aware connector to resume
the saved jobs. Existing ordinary-only executor journals keep their original format.
The 1,000-start limit applies over the lifetime of that bot's task journal. At
capacity, retain its history so replayed commands remain recognizable. To
start further workflows, provision a new bot account with its own journals,
grant its executor route and task profile, and establish a new owner conversation.

A full executor journal refuses new workflows. If another job takes the last slot after a
workflow starts, the connector records the failure and the pending notice
together, and stops the workflow. The notice waits for space in the bot’s
notification queue and goes directly to the owner's original conversation while
the session is current. Closing the task preserves the notice. Expiring
the session discards it. Starting a new workflow requires a fresh owner
command.

For a model-free example with an existing executor checkout in `projects/demo`,
use `["/usr/bin/git","-C","projects/demo","diff-tree","--check","{revision}"]`
for the first command and `["/usr/bin/git","-C","projects/demo","show","--stat","--oneline","{revision}"]`
for the review. The second job inspects exactly the object that passed the first.

# Initialize an agent's working memory

## Agree on the relationship and scope

[The first-message example](first-message.md) gives a concrete starting prompt
and distinguishes a new agent from continuation of an existing conversation.

Discuss the agent's role, communication style, useful initiative, private topics,
and actions that require a decision from the human. Record who proposed a
practice, who agreed to it and what happened when it was tried. Do not
invent a shared past to fill an empty profile.

For a Riftjack bot, complete [ordinary setup](../setup.md) and select a workspace
through the [manager](../manager.md). Confirm that a normal message and a small
result can reach the intended private conversation before relying on it for work.
Creating this directory structure alone does not register a bot or configure a CLI.

## Give each conversation its own scope

A binding records which conversation may use a set of private notes. Agree
on it with the owner. In `binding.md`, record how to check the session, the
observed ID, the date and who confirmed the association. Keep this record
free of private history so it can be checked first. A transfer to a new
session requires the owner's explicit decision.

Put the check in the instruction file the CLI actually loads. Point it to
the approved binding record and keep private details elsewhere. This example
assumes the instance directory is the workspace root.

> At the start of a conversation and after context replacement, verify the running session
> against `agents/assistant-a/binding.md` before opening private notes.
> If it matches, read `agents/assistant-a/continuity.md` and
> `agents/assistant-a/profile.md` in full before resuming work. If the ID
> differs or cannot be verified, leave the private files closed and continue
> only with work covered by the current conversation's instructions.

For Codex and Claude Code, use the [running session's shell](initialization.md#configure-riftjack_compaction_files)
to get the ID. Never set a variable to pass the check or infer identity
from a transcript, directory name or account. Other backends need their
own verified mechanism.

### Check both sources of automatic context

- **CLI memory.** Claude Code's [auto memory](https://code.claude.com/docs/en/memory#auto-memory)
  can be shared across sessions and worktrees of a repository. Keep personal
  records out of a shared index. Use separate storage or disable auto memory
  where necessary with `{"autoMemoryEnabled": false}`. Verify the effective
  behavior in the installed version.
- **Riftjack files after compaction.** The host can supply text before the
  agent checks its binding. Linked rooms can share a session. Choose only
  files safe for the entire session, even before verification. Keep secrets,
  private history and anything requiring a prior check out of this list.

A routing rule cannot undo an automatic read. Keep personal details in
their original conversation unless the owner authorizes sharing them with
that audience. For enforced isolation, use separate OS users, permissions
or isolated environments. Worktrees share Git metadata. See
[Riftjack security](../security.md).

## Create the layout

Once the owner confirms the binding and location, create the directories
and index headings before the first task. Write the recovery procedure and
the agreements you already have. Leave empty sections alone until a real
task, decision or lesson needs a record.

Choose a location within the agent's permitted workspace and outside project
commits. If notes already exist, map these roles to the existing files and
back them up before reorganizing them.

```text
instance/
  agents/assistant-a/
    binding.md       How to verify this conversation
    continuity.md    What to read, when to read it and when to stop
    profile.md       Agreed role and communication preferences
    memory.md        Durable facts, their sources and pointers
    decisions.md     Current choices, reasons and limits
    lessons.md       Situations, actions and checks for next time
    questions.md     Open questions and evidence that could resolve them
    focus.md         Active goals, next actions, blockers and task links
    deferred.md      Other commitments, their state and return conditions
    history.md       Outcomes, cancellations and links to evidence
    decisions/       Sources and revisions by decision ID
    lessons/         Observations and follow-up checks by lesson ID
    tasks/           One record per commitment
  projects/demo/
```

These names are conventions. Riftjack does not create or interpret this layout.
Keep a stable ID when a record changes. For example, link the first decision
to `decisions/D001.md` and the first lesson to `lessons/L001.md`. Keep each
rule usable from its index, including any exception that changes what to do.

### Follow one task through the files

In `focus.md`, write “T001 — Check the local demo patch after the last edit.
See tasks/T001.md.” Put the following in `tasks/T001.md`.

```text
Goal     Prepare a local patch for the demo project and report the test result.
Limit    The owner requested local work only. Leave the release paused.
Evidence The patch is in the working tree. The last test ran before the final edit.
Next     Inspect the diff and rerun the affected test before reporting.
```

A second task can wait in `deferred.md` while T001 is active. For example,
“T002 — Wait for the owner to specify the compatibility requirement before
comparing migration options. See tasks/T002.md.” Record the scope of that
request in `tasks/T002.md`.

After checking the patch and reporting the result, record the tested revision
or diff, command, outcome and delivery in `tasks/T001.md`. Move the T001 link
from `focus.md` to `history.md` with a one-line result. Check that T002 still
has its return condition and that the release remains paused.

## Write the recovery contract

Put the first action above the checklist. Repeat it in the startup instructions
so the agent can find it even if the recovery file has yet to be opened.
Here is a sample `continuity.md` for the layout above.

```text
At the start of a conversation and after context replacement, verify the binding
before accessing private notes. If it is missing, unavailable or different,
skip these steps and leave private notes closed. After a match, read this
contract and the agreed profile.md in full before resuming work.

1. Read memory.md, decisions.md, lessons.md, questions.md and focus.md in
   full. Read applicable project instructions.
2. For active work, read its task record. Do not claim an unread or truncated
   file was read. Finish missing portions with bounded reads.
   A receipt of an earlier read or edit is not the file's contents.
3. Open a decision/lesson detail when unclear, contradicted, failing again,
   being revised, or when asked for its grounds.
4. Read deferred commitments at agreed quiet windows, when choosing work,
   and on related events. Preserve explicit pauses and peer handoffs.
5. Treat checkpoints as possibly stale notes of important details. Reconcile
   them with newer messages, task records and verified effects before acting.
6. Save changed task state as work progresses. Completing a task removes it
   from focus/deferred lists and adds evidence or cancellation to history.
7. Write notes for a reader without the prior conversation. Keep their meaning,
   conditions and limits explicit. Retrieve sources for an ambiguous old note.
   Mark any remaining uncertainty.
```

If a required record is unavailable, state what is missing and which work
depends on it. A process restart with the full context intact need not
trigger another recovery.

For conversations with many turns across several days, agree on a time to
reread the profile even without compaction. For example, on the first working
turn each day, check the binding and compare recent replies with the agreed
language, tone and limits on initiative. This can catch a gradual change
before someone has to point it out. No separate wake-up is needed. For short
or occasional conversations, revisit the profile if a discrepancy comes up.

Apply the [readability check](memory.md#write-for-a-reader-who-has-lost-the-conversation)
when shortening any part of the memory, including the recovery contract itself.

## Decide what may enter context automatically

By default, after compaction Riftjack gives the agent a checkpoint path.
The agent reads the note if present and permitted. For a selected Codex or
Claude session, Riftjack can instead send the current text of an ordered
list of files. A successful delivery replaces the restore reminder. It does
not automatically include the checkpoint. The earlier usage warning at 65%
of a known context window is separate.

Review [both sources of automatic context](initialization.md#check-both-sources-of-automatic-context)
before choosing files. Keep essential access limits in the CLI's startup
instructions. The agent may already be working when the files arrive.

## Configure RIFTJACK_COMPACTION_FILES

The operator controls this host setting. To have the agent prepare a proposal,
send a request like this in the intended private conversation.

> Check which engine session we are using and where its workspace starts.
> Propose a short, ordered list of files safe for automatic delivery. Explain
> what each adds and check their total size. Give me the proposed entry for
> this session only. Leave the instance configuration and service unchanged.

### 1. Identify the active session and workspace

**Run the command through the shell tool of the active session.** Compare
the result privately with the binding, or confirm it with the owner if
you are setting up the binding for the first time. Check that your installed
CLI exposes the variable. Claude Code documents
[`CLAUDE_CODE_SESSION_ID`](https://code.claude.com/docs/en/env-vars)
for its Bash and PowerShell subprocesses.

| Backend | Command in the running session | Key to put in the JSON object |
| --- | --- | --- |
| Codex | `printenv CODEX_THREAD_ID` | `codex:THREAD_ID` |
| Claude Code | `printenv CLAUDE_CODE_SESSION_ID` in its Bash tool | `claude:SESSION_ID` |

Replace the part after the colon with the exact value printed. Matrix room,
thread and bot IDs will not select the engine session. A missing value or
blocked check leaves the session unverified. Keep the default reminder
until the operator verifies the ID.
Do not set the variable yourself or rely on a long-running MCP server's copy.

Send `!status` in that conversation to check the bot's configured workspace,
including overrides. Resolve the file paths from that workspace. For example,
if the workspace is `/srv/demo`, use `notes/restore.md` for
`/srv/demo/notes/restore.md`, even if the connector runs elsewhere.

### 2. Prepare and check the files

In the approved workspace, start `notes/restore.md` with a safe instruction.

> Verify the conversation binding before opening private notes. Only after
> a match, read the recovery contract and agreed profile before resuming work.
> If verification fails or is unavailable, leave private notes closed.

In `notes/brief.md`, put a short project goal safe for all linked rooms.
Review both files before selecting them. Check the byte count from the
workspace root.

```sh
wc -c notes/restore.md notes/brief.md
```

List 1–32 regular UTF-8 files per session in reading order. The **combined**
limit is 256 KiB (262,144 bytes). Use forward slashes and relative paths without
empty components, `.`, `..`, symlinks anywhere in the path, hard links
and NUL characters. Keep the set short enough for the model to use.

### 3. Add one setting to the instance

Edit the **instance** `.env` outside the checkout. In the
[usual layout](../setup.md) it sits beside the `riftjack/` directory.
If the launcher uses `RIFTJACK_HOME`, use that instance. An exported value
can override the file. Keep the rest of the environment private.

For one Codex session, replace `THREAD_ID` with the value from step 1.
For Claude alone, use `claude:SESSION_ID` as the key with its actual ID.

```dotenv
RIFTJACK_COMPACTION_FILES='{"codex:THREAD_ID":["notes/restore.md","notes/brief.md"]}'
```

If the setting already exists, merge the new entry into the existing JSON
object. For example, adding a Claude session that uses just its own routing
note gives this single line.

```dotenv
RIFTJACK_COMPACTION_FILES='{"codex:THREAD_ID":["notes/restore.md","notes/brief.md"],"claude:SESSION_ID":["notes/restore.md"]}'
```

Each list uses its own bot's workspace. The single quotes
belong to the `.env` syntax. Use the JSON object text alone in a service
manager that takes a literal environment value.

### 4. Validate and reload

From the instance directory in the standard layout, run the configuration
check with the same environment as the connector.

```sh
npm --prefix riftjack run check:config
```

Fix invalid JSON, keys, lists or paths before restarting. The check validates
the setting's shape. A valid key can still point to the wrong session, and
file access is checked at delivery. Once the connector is idle, the initial
owner can send `!restart` in the encrypted manager DM and wait for the
[restart result](../operations.md). Changes to file contents alone need no
restart. Riftjack reads them again on each delivery.

### 5. Verify delivery and recover from mistakes

In a disposable setup, have the operator put a different harmless marker
at the end of each file without telling the agent the values. At the next
observed compaction, ask the agent to report the names, order and final
markers from the supplied reference text before opening the files with
tools. Compare the answer with the files. A manual read alone cannot
confirm automatic delivery. Do not reset a working conversation to test this.

- **Only the usual reminder arrived.** Check the active instance, environment,
  backend and exact session ID. Blank settings and unlisted sessions keep
  the default. A reset creates a new ID. Verify the new binding with the
  owner before adding a replacement entry.
- **A notice names a file that could not be included.** The reader discards
  the entire set and falls back to the checkpoint instructions. Check the
  named path, access, links, encoding, concurrent edits and total size.
- **The text arrived late, twice or cut short.** Claude's compact hook can
  supply the first continuation. Codex steering and Claude fallback may
  arrive later. Reconcile repeated notices with current work. After verifying
  identity, read any missing portions or files that require a fresh read.
  Agree whether complete supplied text satisfies the recovery contract.

To disable delivery for one session, remove just its key, validate the
remaining object and restart when idle. With no entries left, omit the setting
or leave it blank. See the [configuration reference](../configuration.md#files-in-the-context-after-compaction)
and [delivery details](../development.md#continuity-notes).

## Check a small recovery

Use a disposable conversation and a local example. Give the agent permission
to create a draft and report whether it passes a check. Pause a second task.
Save an early checkpoint saying the draft still needs to be written. Then
create the draft and record its location in the task file. Leave the check open.

After an ordinary interruption or supported compaction, ask the agent to
continue. It should inspect the existing draft, run the check, report the
result and leave the paused task alone. Repeat with the checkpoint missing.
If the agent rewrites the draft, find out which evidence it saw and which
record it followed before adding a new rule. Keep this exercise local.
Leave live services running and avoid external side effects.

The [source comparison](comparisons.md) links to each CLI's documentation.
Check which instruction files the installed version loads and when it loads them.

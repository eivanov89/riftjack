# One temporary branch per build task

This is a reference implementation for [#121](https://github.com/reikairo/riftjack/issues/121).
It runs in tests against a local Git fork and the connector's executor journal.
There is no chat command, MCP tool or configuration switch. Normal pushes still
use [reviewed publication](chat.md#reviewed-publication).

## One branch, one fix

Alice makes two decisions in one message. She permits one bot to publish to
`build/demo/run-42` on a specific fork. She also asks it to build A and, if A
fails, prepare and build **one** fix while she is away. The host checks its
publication policy for that bot and records the assignment with `maxFixes: 1`.
Permission to publish alone authorizes no fixes (`maxFixes: 0`).

The first two [workflow tests](../test/task-branch-workflow.test.ts) deliver
the verified failure of A twice to the host and pump the executor client again.
Both count Git push attempts, jobs in the executor journal, wrapper invocations
and the first diagnostic request before each edit. The session stays active.

| Event | Pushes of B | Builds of B | Requests for B's diagnostics to prepare C |
| --- | ---: | ---: | ---: |
| A's failure arrives twice, then B fails | 1 | 1 | 0 |
| Only the initial build was requested | 0 | 0 | 0 |

The [failure handler](../src/task-branch.ts) checks the remaining fix count
before entering `prepare`. The only diagnostic read in the first case is for A.
With zero fixes, only A is published, recorded and run. No log is read.

## Trusted host interface

[openTaskBranch](../src/task-branch.ts) is an in-process interface. The host
authenticates the owner and checks a separate per-bot publication policy before
issuing a grant. Only the trusted host can supply these arguments. Executor
access, model output and a handoff cannot issue or renew a grant.

- Bind a unique task to one bot, owner, room, optional thread and native session.
  Pin the source repository, exact destination, one branch under `build/`,
  approved base and first commit, executor alias and absolute build wrapper.
  Use full commit IDs. Set an expiry in Unix milliseconds and a fix limit.
- Supply one long-lived `TaskBranchHost` per bot. Every task must share the
  connector's one live `ExecutorJobs` client for that journal. Opening a client
  per task can overwrite other tasks' receipts. Drain in-flight operations
  before reopening the journal. Replace `host.jobs` and reopen task handles.
- Supply a synchronous `isolatedBot()` lookup. Return the independently
  authenticated bot ID for the isolated caller, or `undefined` when isolation
  or identity cannot be established. Never derive it from a request, grant
  or task ID. Each live assignment check requires this ID to match the bot,
  including the checks before preparing a fix, publishing and admitting a
  build. A second bot with the same owner and executor has no such grant.
- Supply a synchronous `current(task)` lookup. It must return the original grant
  only while the assignment, owner, bot, session and operator policy still
  match. Return `undefined` on pause, revocation, cancellation or `!reset`.
  Inspecting an earlier job in a new session cannot transfer the assignment.
- Implement `suspend(task)` in the authoritative assignment store, independent
  of the task database. It must synchronously withdraw the assignment across
  restarts until operator reconciliation. If that cannot be guaranteed, stop
  the host and require reconciliation before restarting.
- Use one private, durable state directory for the host, outside agent
  workspaces. Keep its database and the executor journals across restarts.
  The reference serializes operations across tasks, including preparation.
  On `TaskBranchBusyError`, retain the notification and retry after the
  writer exits. A busy response does not consume the event.
- Provision a canonical, full-history source worktree under host control.
  Use a fixed credential-free HTTPS URL with a host credential helper or an
  absolute local bare fork path. Keep Git configuration, hooks, remote
  identity, direct branch refs and executor routing under host control.
  The host must import prepared commits into this repository before returning
  their IDs. Agent processes must not be able to write to the host repository,
  state or configuration or invoke Git with the host's publication access.

The tests simulate the host's verified caller identity. A live service would
need process isolation and independent authentication of the connector,
for example through local socket peer identity. The reference does not
implement that transport or interpret chat.

## Workflow

1. Call `start()` to verify the initial commit against the approved base.
   A failed ancestry check creates no binding. Retry `start()` after resolving
   the failure. Once verified, the host records the intended change, requires
   an absent ref on creation and confirms the remote tip before building.
2. On an executor failure, call `onFailure(jobId, prepare)`. Only a matching
   failed job for the current revision can start preparation. The host checks
   the live assignment, remaining fixes and remote tip before calling
   `prepare(failedHead)`. Each attempt counts when preparation starts, even
   if it stops before the first edit. The host checks again before publication.
   The new commit must advance the previous tip. Git enforces the exact
   expected tip on push. A non-descendant such as an amended commit blocks
   the task for reconciliation. A transient Git error permits a retry.
3. Call `finish(head)` to close the task at its confirmed final tip while
   the current job receipt is still active. If the receipt has already been
   archived, use operator reconciliation below. The branch remains on the
   fork. The database retains its binding to prevent reuse.

The reference uses the standard one-hour executor timeout. Only a verified
`failed` result permits a fix. For `timed_out`, `output_limit`, `rejected`,
`cancelled` or `uncertain`, report the executor notice to the owner.
`onFailure` reports a matching stop without consuming a fix. A successful
or still-running job never starts another revision.

## Recovery

Wait for the previous writer and its Git processes to exit. Open the same
binding and call `resume()`. If initial validation was interrupted before any
binding exists, repeat `start()`. Retry a failed read before any write. A read
failure cannot erase an acknowledgement or a previously observed result.

| Last recorded step | Action |
| --- | --- |
| Prepared commit, preflight still pending | Use the saved commit and request ID. Repeat preflight under the current grant. A branch already at the target is a conflict here. |
| Unknown outcome of creating A | Continue if A is present. If the branch is absent, stop even if the request may never have reached the fork. The owner could have deleted it. |
| Unknown outcome of A to B | At B, continue without another push. At A, retry only the recorded B under the original assignment and an exact lease. Stop on any other tip or deletion. |
| Git acknowledged the push or recovery observed the intended commit | Check the tip again on restart. At the intended commit, continue to the build. Stop on any other tip, even the previous one. |
| Preparing a fix | Stop for reconciliation. Preparation may already have changed the workspace. |
| Build requested, job ID still unknown | Repeat the same request under the live assignment. Reuse an active receipt. A retired request ID stops recovery. |
| Job ID recorded | Match the exact active receipt. Stop if missing or changed. |
| Closed or conflicting task | Stop. Do not retry under a replacement session or reuse the branch. |

A failed SQLite write after binding can leave an older intent in the database
even after Git has returned a definite result. The host uses the connector's
disk reserve if available. If saving still fails it suspends the assignment.
Repairing storage alone cannot permit another push. Reconcile the actual tip
and outstanding work before closing the abandoned task.

The host records a push intent after Git preflight, immediately before
dispatch. A failed preflight cannot establish publication. If the process
dies between recording the intent and sending it, recovery treats the
outcome as unknown.

A Git porcelain rejection or an HTTPS permission denial naming the pinned
repository blocks the task. A bare HTTP error or an unrecognized diagnostic
leaves the outcome uncertain. An up-to-date response on the first
attempt also blocks it. Another writer could have installed the same commit
before Git tested the lease. During recovery of an uncertain update, B
may still land after a read of A. Seeing exactly B during that retry counts
as publication and requires confirmation before building.
The host checks the assignment again after recording the intent. If it
denies the operation before dispatch, the previous state is restored.

The host saves a single request ID before submitting each build. Only the
executor journal can admit a job for delivery. The host checks the live
assignment immediately before replacing the journal, including on a retry
after releasing disk space. Once replaced, a directory sync retry completes
the existing admission without admitting another job. If a write fails, repair
storage and reopen the same client journal and retired ledger before resuming.
Replay uses the original request ID, assignment and command. It can admit
work only if the retained journal has no matching job and the ID has never
been retired. Never issue a new ID to recover a result. If either store has
been lost or rolled back, stop and reconcile with the operator before retrying.

A reset prevents new work on the task. As with other
[executor jobs](executor.md#restarts-and-uncertainty), it does not cancel
work already admitted, including a queued Matrix send.

After a reset, the new session cannot close the old task. An operator can
stop the writer, reconcile outstanding Git, workspace and executor effects
and call `closeAbandonedTaskBranch(directory, original, observed)` from the
trusted host. Supply the actual tip after reconciliation, or `null` for
a deleted or never-created branch. The operation matches the original
binding and independently verifies that observation against the fork.
It records the final tip alongside the intended revision without changing
the branch. Keep this maintenance operation outside agent and session interfaces.

If the host cannot establish an outcome, the operator must inspect the fork,
workspace and executor records. Do not delete the task database to force a
retry. The normal [executor recovery rules](executor.md#restarts-and-uncertainty)
still apply to accepted work.

Run the example and focused checks with
`node --import tsx --test test/task-branch*.test.ts`.

The recovery tests send B through `ExecutorQueue` and the local build
wrapper. After the executor accepts B, the connector loses the acknowledgement
and reopens its journal. If the result arrives first, the client sends nothing
more for B. If the client retries first, the two sends have the same
transaction ID, job ID and encrypted content. Even with distinct Matrix
event IDs, B runs once.

Both orderings allow two fixes. The tests replay the failure notifications
before and after archiving B. A reset before the connector receives B's
failure or while the notification is queued prevents any diagnostic request
for C. With no reset the host reads B's log once. The tests simulate Matrix
delivery, the host's session lookup and archive rotation.

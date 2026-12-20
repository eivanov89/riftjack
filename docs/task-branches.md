# One temporary branch per build task

This is a reference implementation for [#121](https://github.com/reikairo/riftjack/issues/121).
It runs in tests against a local Git fork and the connector's executor journal.
There is no chat command, MCP tool or configuration switch. Normal pushes still
use [reviewed publication](chat.md#reviewed-publication).

Alice asks a bot to publish commit A to `build/demo/run-42` on a specific fork
and build it. She can also ask it to fix failures and rebuild while she is away.
A single assignment can cover both requests. For example, with `maxFixes: 1`
the bot may prepare B after A fails. Preparing C after B fails would require
further permission. With `maxFixes: 0` it must stop after the initial build.

## Trusted host interface

[openTaskBranch](../src/task-branch.ts) is an in-process interface. The host
authenticates the owner and checks a separate per-bot publication policy before
issuing a grant. Only the trusted host can supply these arguments. Executor
access, model output and a handoff cannot issue or renew a grant.

- Bind a unique task to one bot, owner, room, optional thread and native session.
  Pin the source repository, exact destination, one branch under `build/`,
  approved base and first commit, executor alias and absolute build wrapper.
  Use full commit IDs. Set an expiry in Unix milliseconds and a fix limit.
- Supply a synchronous `current()` lookup. It must return the original grant
  only while the assignment, owner, bot, session and operator policy still
  match. Return `undefined` on pause, revocation, cancellation or `!reset`.
  Inspecting an earlier job in a new session cannot transfer the assignment.
- Use one private, durable state directory for the host, outside agent
  workspaces. Keep its database and the executor journals across restarts.
  The reference serializes operations across tasks, including preparation.
  A concurrent caller must defer until the writer exits.
- Provision a canonical, full-history source worktree under host control.
  Use a fixed credential-free HTTPS URL with a host credential helper or an
  absolute local bare fork path. Keep Git configuration, hooks, remote
  identity, direct branch refs and executor routing under host control.
  The host must import prepared commits into this repository before returning
  their IDs. Agent processes must not be able to write to the host repository,
  state or configuration or invoke Git with the host's publication access.

This interface assumes an isolated host and trusted callers. An external
service would need to authenticate the connector independently, for example
through local socket peer identity. A task identifier cannot authenticate a
caller. The reference does not implement that transport or interpret chat.

## Workflow

1. Call `start()` once. The initial commit must descend from the approved base
   and the ref must be absent. The host records the intended change before
   pushing and confirms the remote tip before submitting the build.
2. On an executor failure, call `onFailure(jobId, prepare)`. Only a matching
   failed job for the current revision can start preparation. The host checks
   the live assignment, remaining fixes and remote tip before calling
   `prepare(failedHead)`. It checks again before publication. The new commit
   must advance the previous tip. Git enforces the exact expected tip on push.
3. Call `finish(head)` to close the task at its confirmed final tip. The
   branch remains on the fork. The database retains its binding to prevent
   reuse.

## Recovery

Wait for the previous writer and its Git processes to exit. Open the same
binding and call `resume()`. A failed read leaves the outcome unknown.
Retry the read before any write.

| Last recorded step | Action |
| --- | --- |
| Initial push of A | Continue if A is present. If the branch is absent, stop even if the request may never have reached the fork. The owner could have deleted it. |
| Update from A to B | At B, continue without another push. At A, retry only the recorded B under the original assignment and an exact lease. Stop on any other tip or deletion. |
| Preparing a fix | Stop for reconciliation. Preparation may already have changed the workspace. |
| Submitting a build | Recover the exact active receipt using the saved request ID and inputs. Never invent another ID to recover a missing result. |
| Closed or conflicting task | Stop. Do not retry under a replacement session or reuse the branch. |

An explicit refusal or an up-to-date response during a live push leaves the
task blocked. Another writer can install the same commit before Git tests
the lease. Only an unknown outcome calls for the tip comparison above.
If the assignment expires while saving an intent, the next operation may
be stopped with that intent still on disk.

After a reset, the new session cannot close the old task. An operator can
stop the writer, reconcile outstanding Git, workspace and executor effects
and use `closeAbandonedTaskBranch(directory, original, head)` from the trusted
host. It matches the original binding and checks that the fork still points
to the recorded revision. It only closes the record. Keep this maintenance
operation outside agent and session interfaces.

If the host cannot establish an outcome, the operator must inspect the fork,
workspace and executor records. Do not delete the task database to force a
retry. The normal [executor recovery rules](executor.md#restarts-and-uncertainty)
still apply to accepted work.

Run the example and focused checks with
`node --import tsx --test test/task-branch*.test.ts`. The
[workflow test](../test/task-branch-workflow.test.ts) uses real local pushes and
a local build wrapper and the executor journal. It drops the reply after the
wrapper runs, reopens the journal and replays both failure notifications
before and after a simulated archive rotation. One invocation of B must
appear in the wrapper log. Only the original assignment can start reading
diagnostics for C. The test simulates Matrix delivery and the host's session
lookup, including resets before and after the failure reaches the connector.

# Development and validation

Run development commands from the repository directory, unlike the instance commands used for normal operation.

[Back to Riftjack](../README.md)

## Local checks

```sh
npm run check
npm test
python3 -m unittest discover -s test -p '*_test.py'
```

`npm test` runs the tests in `test/` without opening HTTP listening ports. They use local files, child-process stubs and mocked transports; start them in the normal sandbox without requesting network or port access. The launcher tests also inspect and signal their own temporary processes using `ps` and `lsof`; a sandbox that denies those operations requires a separately approved rerun of `node --test test/connector-launcher.test.mjs`. Detached-runner tests read the process table with `/bin/ps` or, where a macOS sandbox refuses it, with the `kern.proc.all` helper and `/usr/bin/python3`. `RIFTJACK_TEST_PROCESS_TABLE=ps` or `sysctl` makes launched supervisors use only that source; the tests use it to exercise the sysctl path and fail-closed observation. A process test is skipped only when the environment refuses its source with EPERM; any other error fails it. Set `RIFTJACK_TEST_REQUIRE_PROCESS_TABLES=1` for a strict run, outside a sandbox, that fails instead of skipping when `ps` or, on macOS, `kern.proc.all` is refused.

`npm run test:http` runs `test/http/*.test.ts`. These tests bind an ephemeral port on `127.0.0.1` and make loopback requests, including from the Python worker client. They use no live Matrix service or model account. A sandbox that blocks listening ports may require permission for this command.

Run the HTTP suite when changing the publication, background-task, attachment, room-message, executor-jobs, diagram or fetch MCP transport or its Codex/Claude integration, the worker HTTP server, API authentication/routing, long polling, request/response or attachment handling, `scripts/worker-client.py`, or queue/service behavior exposed through that API. Also run it when changing its fixtures, suite layout, or relevant dependencies. Changes confined to chat commands, formatting, documentation, or Codex/Claude adapters normally need only the relevant ordinary tests and type checking. Queue and worker-status unit tests remain in `npm test`. Publication logic tests use temporary local bare Git repositories and need no listening port or live GitHub access. MCP integration tests in `test/http/` open loopback ports and use CLI doubles plus local bare repositories; they make no model requests or live GitHub calls.

Use `npm run test:all` when a full validation is intended; it runs both suites and requires permission to open a loopback port in restricted environments. Put future port-opening tests under `test/http/`; keep tests that need no listener in `test/`. Type checking includes both directories. Run `npm audit` separately when checking dependencies; it contacts the package registry.

Tests use mocked backends and registration responses: routing, authorization, manager-only access changes, persistence, cancellation, replay prevention, and provisioning. A fake App Server executable verifies ChatGPT-only authentication, credential filtering, session resumption, image/file inputs and replies, active-turn steering, startup/completion races, rejected updates, child-process failure, cancellation, and denial of unsolicited approvals. Confirmation tests cover command decisions, forms and questions, parallel RPC IDs, request withdrawal, stale/replayed answers, Matrix reply quotations, sender/room/thread isolation, revocation, timeout, and fail-closed delivery. Plugin tests verify owner-only access, explicit confirmation before installation, no model turn, no automatic retry, and browser-auth links. Bridge tests also check steering order, pending limits and attachments. Media tests use real attachment encryption/decryption with a mocked Matrix transport, including tampering, byte limits, cancellation, and outbox path restrictions. Restart tests cover owner-only commands and acknowledgement failures; real child-process tests verify sequential replacement, `.env` reload, and signal forwarding. Background-watch tests cover restart recovery, expired/malformed files, path checks, cancelled/reset sessions, busy delivery and uncertain admissions. HTTP tests exercise background registration and resumed delivery through both backend adapters. Live progress messages, background completions, confirmations, plugin/OAuth flows, steering, restart acknowledgement, attachment delivery, and rendering in Element require a separate check after upgrading the running connector. The Codex adapter was developed against the 0.159.1 App Server protocol. Codex is installed and updated independently of Riftjack; mock tests do not establish compatibility with every CLI release. Check the installed CLI’s generated App Server schemas when changing the protocol adapter, and verify a real task after a CLI upgrade.

References: [Codex App Server](https://developers.openai.com/codex/app-server/), [Codex authentication](https://learn.chatgpt.com/docs/auth), [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference), [Element Matrix bot SDK](https://github.com/element-hq/matrix-bot-sdk), [Synapse user administration](https://element-hq.github.io/synapse/latest/admin_api/user_admin_api.html), [Synapse shared-secret registration](https://element-hq.github.io/synapse/latest/admin_api/register_api.html).

## Commit policy

Install the repository-local hook after cloning:

```sh
npm run hooks:install
```

Commit messages describe the change and its purpose without AI attribution trailers or signatures. The hook and CI check this policy. See [commit policy](commit-policy.md) for its scope, checks, and server enforcement.

## Before publishing

Review the staged files and scan for credentials. Runtime data and real deployment details do not belong in this repository. See [access and encryption](security.md#keep-runtime-data-private).

## Documentation

Keep the README focused on the first successful conversation. Put command details in chat.md or manager.md, installation details in setup.md, and lifecycle behavior in operations.md. Describe current behavior and known limitations; release-specific migration notes should identify the affected version.

When changing user-visible behavior, check all descriptions of that behavior in the README, relevant guides, built-in help and agent-facing tool instructions in the same change. Verify defaults, limits and exceptions against the implementation; do not copy an older guide as the source of truth.

Built-in messages, help and documentation use English; agent conversations can use any supported language. Use neutral examples such as `projects/demo` and `@alice:example.com`, without personal conversation details or real deployment paths. Unicode names, paths and messages remain valid test inputs. Tests should check behavior and data rather than incidental wording or whitespace, except when the displayed text or layout is the behavior being tested.


For a local outgoing-media benchmark, create a regular test file and run:

```sh
node --import tsx scripts/benchmark-media.mts streamed /absolute/path/test.bin /absolute/path/streamed.json
node --import tsx scripts/benchmark-media.mts buffered /absolute/path/test.bin /absolute/path/buffered.json
```

Each command runs a separate Node process with a loopback HTTP receiver and verifies the received ciphertext hash. The report records elapsed time and kernel peak RSS, including the receiver. `buffered` reproduces the former whole-file encryption and SDK upload for comparison. These measurements do not include a Matrix homeserver or recipient download. Benchmark inputs and result files are local data; keep them outside the checkout.

## Model-free executor checks

`test/executor.test.ts` uses real short-lived child processes and mocked Matrix delivery. It checks admission, owner-selected policy, serial execution, cancellation, timeout, output limits, durable launch ordering, restart uncertainty and reuse of encrypted reply transactions. Companion conversation/background tests check request correlation, progress intervals, coalescing, and recovery of failed Codex/Claude notification turns. These checks open no listening ports and run in the ordinary suite. Run it sequentially; do not exercise sudo on the development host. See [executor setup](executor.md) for live encrypted-room and ARM64 smoke checks still required on deployment.

## Routing context

Stable Matrix routing rules live in `routing-instructions.ts`. Codex receives them
as developer instructions on thread start; resumed histories retain them, and
the instruction hash adds an update only when they change. Claude receives them through
`--append-system-prompt` on every process start, including resume. When the CLI
advertises `--system-prompt-snapshot`, the backend sets it to `off` so an old
snapshot cannot silently override updated connector instructions. They are not
copies in successive user messages and do not rely solely on a history summary.
Each routed message still identifies its current room, visibility, author and
trigger, including live steering. Shared participants and credit, unread messages
and connector notes are included when applicable; empty observation fields are omitted.

Backend tests verify instruction delivery on start and resume, not the model's
compaction implementation. A live compaction check must use a disposable session,
never an active user's conversation.
## Context compaction notices

Codex `contextCompaction` item lifecycle events and Claude `compacting` status /
`compact_boundary` stream events produce service notices in the human's encrypted
DM with that bot. Linked shared conversations use the linked home DM. The
destination must still have exactly the bot and the human; there is no fallback
to the shared room. Notices contain no conversation content and do not trigger
agent turns or mentions.

Repeated starts/completions are suppressed within a backend call. Only an
observed completion is reported as successful; a run ending while compaction is
pending reports that completion was not confirmed. A hard connector crash cannot
send that final notice. Delivery failures are reported without interrupting the
agent, and uncertain sends are not retried.

## Continuity notes

The Codex and Claude adapters send a separate agent reminder when the latest
reported context usage reaches 65% of a known model window. This is an early
warning, not a promise that compaction is imminent or can be delayed. A large
tool response or a CLI-specific threshold can still cause compaction first.
Codex uses `thread/tokenUsage/updated.last.totalTokens` and `modelContextWindow`,
not cumulative usage. Claude uses a main-agent assistant message's input tokens,
including cache reads and creation, and the matching model's `contextWindow`
reported in `result.modelUsage`. It does not guess capacity from model names.
Claude's first run may have no known window until the result; a needed reminder
then accompanies the next ordinary input. Older CLIs without usage/capacity
fields cannot provide an early warning.

The reminder supplies a session-specific file under
`<workspace>/.riftjack/checkpoints/`. The agent chooses the content and writes it
with its own tools, subject to existing sandbox and approval rules. The
connector never reads or writes note content, grants filesystem access, or
asserts that a note was actually saved. Read-only agents must respect their
write restriction. Notes can refer to existing personal memory, but are not
new instructions or authorization and should stay out of project commits.
Preserve details that would be costly to lose: constraints, reasons for
decisions, unresolved questions, evidence and operation IDs, and memory
references. A note is not a snapshot to resume from: it may be saved well
before compaction, become stale, or never be saved. Keep current task records
up to date as work progresses, independently of these reminders.
Separate backend/session identifiers give separate paths; resetting a session
does not adopt the previous session's note. Files remain until the agent or
human removes them. A shared workspace is not filesystem privacy isolation.

After compaction, the adapter asks the agent to read its note if present within
its memory access boundaries, reconcile it with current task records, newer
messages and verified action results, and then choose the next step. A note
alone is not a reason to repeat an action. If it is absent, the agent uses the
available conversation and current records. Claude uses a synchronous
`SessionStart` hook matching `compact`: its `additionalContext` reaches the
first model request after compaction. By default the hook constructs the note
path. With [host-selected files](configuration.md#files-in-the-context-after-compaction),
the adapters deliver the complete configured set in place of this reminder.
The file reader runs in a separate Node process (the hook itself for Claude)
and reads fresh content on each delivery. Pending state stores the session
and notice metadata only. The helper is included in code snapshots.

An observed start/completion pair also records a pending restore reminder.
On CLIs advertising `--include-hook-events`, Riftjack requests hook events;
matching output with exit code zero and outcome `success` clears the reminder.
Without those events delivery remains uncertain and the fallback may repeat it.
If hooks are disabled or fail,
Claude falls back to live steering after the next assistant event (which can
be later than the first continuation), or the next ordinary input. Codex uses
live steering, without a first-continuation ordering guarantee. Unaccepted or
uncertain delivery remains pending; there is no autonomous extra model run or
retry loop. State survives connector restarts. Replayed completion events
alone do not enqueue another reminder. Unobserved compaction during a
connector crash cannot enqueue the fallback reminder.
The existing human-facing private compaction notices are unchanged.


## Error diagnostics

The connector writes structured JSON diagnostics to its existing host log.
`operation` names the reporting boundary; `failedOperation` and `operations`
identify the observed nested operation. `trace`, `span` and `parentSpan` correlate
requests without logging conversation contents. Bot and task identifiers are
hashed; `taskAttempt` is a worker lease attempt, whereas `attempt` is an HTTP
request attempt. `elapsedMs` measures the failed instrumented operation, not
necessarily the entire task or time spent waiting in a queue.

Matrix records use endpoint categories such as `sync`, `room-state`, `room-send`
and `media`, plus the method, configured destination role and transport policy.
They never contain raw URLs, query strings, room IDs, request/response bodies or
authorization headers. The request boundary covers SDK response-body failures
as well as connection/header failures. Explicit fetch diagnostics cover fetching
response headers; subsequent streaming failures are reported by the consuming
operation. HTTP error statuses can be expected protocol responses; their presence
does not prove an unhandled task failure. Instrumented SDK requests emit one
`matrix.request` error per attempt; their transport and SDK HTTP loggers defer
to that boundary. It includes body-reading failures and preserves the transport
failure context. Direct HTTP calls retain their own diagnostics. A caller may
also report the effect on a larger operation, so use trace/span and operation
fields rather than counting log lines as failed tasks.

`matrix-transport-config` records whether the admin API uses the configured SSH
tunnel, whether its origin equals the homeserver origin, and whether proxy
environment variables are present. It does not print their values. This is
configuration evidence, not a socket-route measurement or proof that a proxy was
used. The admin tunnel and ordinary homeserver traffic can use different routes.
`ssh-tunnel` records readiness and unexpected exits, connection attempt, lifetime,
retry delay and a bounded reason/category. It never prints verbose SSH output.

Unknown exceptions retain up to eight locations in Riftjack source files when
available. Raw stack text, function labels, absolute paths and third-party frames
are excluded. Connector-authored `PublicError` context retains its existing
public-message policy. A diagnostic recorder failure must not replace the primary
error, change retry policy, resend a response or prevent recovery.

When investigating, preserve a short log interval around the first error and the
next recovery, the running revision, and the relevant operation/trace identifiers.
Do not enable raw SDK trace logging to obtain this context: it can include private
request data. Diagnostics cannot reconstruct a request before instrumentation,
an OS kill, or a failure while the host log itself is unavailable. Existing
component-specific status files remain useful alongside this log; deliberately
ignored cleanup errors are not all promoted to connector failures.

Keep the operation and its safe cause together when an error crosses a boundary.
Use `PublicError(message, { cause })` for connector-authored context and
`errorMessage(error, context)` at delivery boundaries. Do not replace an exception
with a generic message before the formatter can inspect its cause. The formatter
follows a bounded cause/aggregate chain and retains only allowed error names,
system and Matrix codes, HTTP status, process exit code, signal and syscall.
Unknown exception text, command arguments, paths, environment, response bodies
and stderr are not public diagnostics. Original exception text, stacks and causes,
including retained provider details, use the separate owner journal and private
chat delivery described in [operations](operations.md#error-diagnostics). Preserve
the original exception as a cause even when a public summary is already available;
formatting the summary alone loses evidence needed by the owner.

| Failure surface | Where to inspect the diagnostic |
| --- | --- |
| MCP tool calls and transport | The error response includes the operation context and safe cause. Cancellation remains a separate result. |
| GitHub reads and subscription polling | The response or `last_error` distinguishes HTTP authentication, permission, missing-resource, server and rate-limit failures. Rate-limit messages include the shared retry deadline. |
| Git publication | The error identifies the Git operation and safe process cause. A failed push still has an uncertain remote outcome; inspect the destination before retrying. |
| Codex, Claude and SSH subprocesses | Startup, pipe and exit errors retain available system codes or exit/signal information. RPC and authentication classifiers remain in place. |
| Detached runs | `status.json`, `run_detached status` and completion notices include `diagnostic.stage` and safe process metadata. `log_error` explains why no log tail could be read. |
| Watches and reminder delivery | `list`, retained history and `!tasks` show `last_error`; structured results also include its time and stage. Read errors clear after the status file recovers; delivery errors clear after confirmed successful delivery. |
| Worker HTTP API | Unexpected service failures return HTTP 503 with a safe cause; expected protocol and authorization errors keep their specific statuses. |
| Audio and diagram subprocesses | Audio metadata identifies decoding, transcription or file-reading failures. Diagram export failures retain exit/signal information. Original audio remains available when transcription fails. |
| Connector supervision | Snapshot, launch and rollback failures include safe filesystem/process diagnostics in the supervisor log. |

A detached supervisor copies its diagnostic formatter into the approved run along
with the launcher, so changes affect newly prepared runs only. `lost` means that
observation or containment is uncertain; a diagnostic code does not prove that
all descendants stopped. Missing `output.log` can be normal before command start.

Regression checks should inject errors with sensitive messages and assert both
that the useful code survives and that the sensitive text does not. Include
failure followed by recovery and cancellation races. A successful test does not
establish that every third-party failure exposes a structured code: unknown
errors can still report a generic type, and some deliberately ignored cleanup
errors do not change the primary operation's result.

## Continuous integration

The Code checks workflow runs TypeScript validation, the ordinary Node suite,
Python tests and the separate local-HTTP suite on Linux and macOS with Node 24.
It uses fixture services, not production credentials. Tests requiring optional
installed model CLIs may skip when those CLIs are absent. Commit-policy checks
run independently; passing them alone does not establish code correctness.

Backend connector tools are assembled in `src/backend-tools.ts`. Common permission
gates, instructions and endpoint cleanup live there; adapters only translate the
connections for their CLI. Setup failure closes endpoints already opened. The
support matrix is `src/backend-capabilities.ts` and is shown in `!status`; support
does not imply the owner configured or permitted a tool. Pi currently supports
background watches, GitHub, room messages, attachments and publication. Its shell
approval and steering semantics remain specific to Pi.

## Release notes

For user-visible changes, update [release notes](release-notes.md) with the new
behavior and any action users or agents need to take. Keep entries self-contained;
do not describe draft history or claim capabilities that a backend does not expose.
Startup notices pin this document to the running revision and link the exact
revision comparison. GitHub release tags are not required.

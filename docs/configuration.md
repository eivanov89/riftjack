# Configuration reference

This covers every host option in [`.env.example`](../.env.example). Values are
case-sensitive unless stated otherwise. “Blank” means unset or empty; use an
empty value, not whitespace, for numeric options and paths. Relative paths are
relative to the connector's working directory unless noted. Secrets belong in
the instance configuration, outside the source repository.

Restart an idle connector after changing host options. Per-bot model overrides
instead apply on the next task, without restarting. Their precedence is: bot
override, shared host value, then CLI configuration/default. Resetting an override
restores inheritance; it does not reset conversation history.

## Files in the context after compaction

`RIFTJACK_COMPACTION_FILES` accepts a JSON object in the instance environment.
For example, replace the placeholders with the actual engine session IDs:

```dotenv
RIFTJACK_COMPACTION_FILES='{"codex:THREAD_ID":["notes/profile.md","notes/current.md"],"claude:SESSION_ID":["project/brief.md"]}'
```

Each key selects one existing conversation by backend and session ID. A reset
creates a new ID. Blank, omitted and unlisted sessions use the usual reminder.
List 1–32 regular UTF-8 files relative to the bot workspace, in reading order.
Use ordinary files without symlinks, hard links, absolute paths or parent traversal. The
combined limit is 256 KiB per delivery. The connector reads the current files
after compaction and sends their full text to the selected model. Choose files
appropriate for everyone with access to that conversation and its history.
If the complete set cannot be read, the model receives a failure notice and
the ordinary checkpoint instructions. Earlier usage warnings still work.

Claude supplies the text in its compact hook. Codex steers it into the active
turn and may already have started its first continuation. See the
[delivery details](development.md#continuity-notes).

## Models, reasoning effort and service tiers

In the manager DM:

```text
show options bot Builder
show settings bot Builder
set model bot Builder to MODEL
set reasoning bot Builder to EFFORT
set tier bot Builder to TIER
reset model bot Builder
reset reasoning bot Builder
reset tier bot Builder
```

Use a bot name or full Matrix ID. The owner or that bot's creator can use these
commands. Codex discovery queries the installed CLI/account for available model
IDs, supported efforts **for each model**, default effort and, when reported,
service tiers. It does not start a model turn or change settings. A model missing
from discovery may still be accepted by a newer CLI; Riftjack validates identifier
syntax and leaves model availability to the CLI. There is no timeless list of
model IDs or universal effort list.

Claude discovery reads the CLI initialization catalog, including model aliases,
resolved IDs and model-specific effort/Fast mode support where reported. Missing
capability metadata is shown as unknown, not replaced with an invented list.
Pi discovery reads `get_available_models`, `get_state` and
`get_available_thinking_levels`. Pi reports exact levels for the selected model;
select another model and query options again to see its levels. Discovery never
sends `set_model`, saves a conversation or sends a model prompt. Grok configuration
belongs to its external worker. See [manager commands](manager.md#model-settings).

| Option | Accepted values | Default / blank |
| --- | --- | --- |
| `CODEX_MODEL` | Model ID from `show options bot NAME` or another ID supported by the installed Codex CLI/account | Inherit CLI model |
| `CODEX_REASONING_EFFORT` | Effort identifier supported by the selected model, as reported by `show options bot NAME` | Inherit CLI effort |
| `CODEX_SERVICE_TIER` | CLI-supported tier identifier; commonly `default` (standard), `priority` (priority processing); use discovery when the CLI reports tiers | Inherit CLI tier |
| `CLAUDE_MODEL` | Claude Code aliases such as `sonnet`, `opus`, `haiku`, or an account-supported full model ID | Inherit CLI model |
| `CLAUDE_REASONING_EFFORT` | `low`, `medium`, `high`, `xhigh`, `max`; selected model/CLI must support it | Inherit CLI effort |
| `CLAUDE_SERVICE_TIER` | `default` (Fast mode off), `fast` (request Fast mode) | Inherit CLI setting |
| `PI_MODEL` | Provider/model identifier from Pi discovery | Inherit CLI model |
| `PI_REASONING_EFFORT` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; use discovery for the selected model’s supported subset | Inherit CLI thinking level |
| `CODEX_PATH` | Executable name on PATH or path to Codex CLI | `codex` |
| `CLAUDE_PATH` | Executable name on PATH or path to Claude Code | `claude` |
| `PI_PATH` | Executable name on PATH or path to Pi CLI | `pi` |

Per-bot model, reasoning and tier identifiers are 1–128 characters: start with an
ASCII letter or digit, followed by letters, digits, `.`, `_`, `:`, `/` or `-`.
Model IDs additionally allow `[` and `]` for aliases such as `sonnet[1m]`.
Claude effort/tier and Pi effort overrides additionally use the exact lists above. Pi supports
`model` and `reasoning`, with no service tier. Saving a setting does not guarantee the account can use it; the
CLI validates availability at task start. Fast/priority service can have separate
billing or plan requirements. See [Claude Fast mode](claude.md).

## Permissions and network

These are host settings, not per-bot model commands.

| Option | Accepted values | Default / blank |
| --- | --- | --- |
| `CODEX_SANDBOX` | `workspace-write`, `read-only`; shared access intent, applied by each backend's own permission mechanism | `workspace-write` |
| `DETACHED_AUTO_APPROVE_ARGV` | JSON array of argv prefixes for owner-requested detached launches | `[]` |
| `CODEX_APPROVAL_POLICY` | `on-request` (permit escalation requests), `never` (deny escalations) | `on-request` |
| `CODEX_APPROVALS_REVIEWER` | `user` (Matrix review), `auto_review` (Codex automatic review / “Approve for me”) | `user` |
| `CLAUDE_PERMISSION_MODE` | `acceptEdits` (default edits + Matrix permissions), `auto` (Claude classifier) | `acceptEdits` |
| `CLAUDE_APPROVAL_POLICY` | `on-request` (Matrix permissions in writable mode), `never` (deny requests beyond existing sandbox/edit permissions) | `on-request` |
| `CLAUDE_DELEGATION_ENABLED` | `true` enables the native Agent tool for writable Claude bots, including host, plugin and workspace agent definitions. | `false` |
| `CLAUDE_SKILLS_ENABLED` | `true` enables installed Claude Code skills and custom slash commands for writable bots, including those from the workspace. Read-only bots always have skills disabled. | `false` |
| `PI_APPROVAL_POLICY` | `on-request` (Matrix confirmation for shell/file writes), `never` (disable those tools) | `on-request` |
| `CODEX_NETWORK_ALLOW` | Up to 32 exact public DNS hostnames, separated by whitespace; no URLs, IPs, wildcards or ports; normalized to lowercase | Sandbox command network disabled |

`CODEX_NETWORK_ALLOW` requires `workspace-write` and a CLI with network-proxy
support. This allows domains for all sandboxed commands, not just read-only
operations. [Network setup](setup.md#optional-codex-command-network-access)
explains limits. Pi does not provide an OS sandbox.

`auto_review` uses Codex's own reviewer and requires CLI/policy support.
`never` still denies escalations. Publication uses a matching audited grant or Matrix confirmation. Detached launches require confirmation unless covered by host policy. Explicit confirmations require Matrix approval. Questions and login
prompts remain interactive. [Automatic approval setup](setup.md#configuration-values-and-automatic-approval)
explains how to select it. `CLAUDE_PERMISSION_MODE=auto` requests Claude Code's classifier with writable
mode, `CLAUDE_APPROVAL_POLICY=on-request`, and a confirmation channel. Read-only
bots keep `dontAsk`; `never` and calls without a confirmation channel keep the
existing restricted behavior. Explicit user/managed ask and deny rules still
apply. `!status` separates the requested mode from the last CLI-reported mode;
account, model or organization restrictions may prevent auto mode from starting.

## Matrix, storage and limits

| Option | Accepted values | Default / blank |
| --- | --- | --- |
| `MATRIX_HOMESERVER` | HTTPS URL without credentials, query or fragment | Required |
| `MATRIX_HTTP_VERSION` | `auto` or `1.1`; Matrix transport protocol policy | `auto` |
| `MATRIX_OWNER_ID` | Full Matrix ID, e.g. `@alice:example.com` | Required |
| `SYNAPSE_ADMIN_URL` | HTTPS URL, or loopback HTTP URL; no credentials, query or fragment | `MATRIX_HOMESERVER` |
| `SYNAPSE_ADMIN_TOKEN` | Synapse administrator access token | No token; account creation needs this or shared-secret registration |
| `SYNAPSE_REGISTRATION_SHARED_SECRET` | Synapse registration shared secret | No shared-secret registration |
| `RIFTJACK_WORKSPACE` | Existing local directory, absolute or relative path | Required |
| `DATA_DIR` | Local directory path for instance state | `./data` |
| `TASK_TIMEOUT_SECONDS` | 1–86400 seconds, representable as whole milliseconds; includes confirmation waits | `86400` |
| `TURN_COMPLETION_REACTIONS` | `true`, `false` | `true` |
| `OWNER_DIAGNOSTIC_SUMMARIES` | `true`, `false` | `true`. Set `false` to keep aggregated background error reports in the host logs. Task reports, audio configuration warnings, and restart notices use their own delivery paths. |
| `MAX_MEDIA_BYTES` | Integer 1–536870912 bytes | `536870912` (512 MiB) |
| `MEDIA_UPLOAD_TIMEOUT_SECONDS` | 1–86400 seconds, representable as whole milliseconds | `1800` |
| `WORKER_PORT` | Integer `0` (disabled), or listening port 1–65535, e.g. `8788`; loopback only | `0` |
| `WORKER_INITIATIVE_INTERVAL_SECONDS` | `0` disables worker-created background turns; integer 60–86400 enables them with this minimum interval per bot, and at most one pending initiative per bot | `0` |

Do not share administrator credentials with agents. See [setup](setup.md),
[attachments](chat.md) and [external workers](grok.md) for the corresponding behavior.

## Optional SSH tunnel

| Option | Accepted values | Default / blank |
| --- | --- | --- |
| `SYNAPSE_SSH_TARGET` | SSH host alias or `user@hostname`; no flags, spaces or shell commands | Automatic tunnel disabled |
| `SYNAPSE_SSH_PORT` | Integer 1–65535 | `22` |
| `SYNAPSE_SSH_REMOTE_PORT` | Integer 1–65535 | `8008` |
| `SYNAPSE_SSH_IDENTITY` | Private-key file path accepted by SSH | SSH's usual key/agent selection |

When enabled, the admin URL must be `http://127.0.0.1:PORT` with no path. The
local port comes from that URL. Remote host login is noninteractive and requires
a verified host key. Tunnel sub-options are unused when target is blank.

## Optional tools

| Option | Accepted values | Default / blank |
| --- | --- | --- |
| `AUDIO_TRANSCRIBE_MODEL` | Absolute readable GGUF model file path outside all agent workspaces | Transcription disabled |
| `AUDIO_TRANSCRIBE_PATH` | Absolute executable `transcribe-cli` file path outside all agent workspaces | Required when transcription enabled |
| `AUDIO_FFMPEG_PATH` | Absolute executable `ffmpeg` file path outside all agent workspaces | Required when transcription enabled |
| `AUDIO_MAX_SECONDS` | Integer 1–1800 seconds | `300` |
| `AUDIO_TIMEOUT_SECONDS` | Integer 1–600 seconds | `120` |
| `FETCH_ALLOW` | HTTPS URL prefixes ending in `/`, separated by whitespace or commas; `https://*.example.com/` allows subdomains; no credentials, query or fragment | Fetch disabled |
| `FETCH_AUTH` | Whitespace-separated `prefix\|token-file` entries; prefix must be inside an allowed prefix and cannot use a wildcard; file contains a nonempty bearer token without whitespace | No attached bearer tokens |
| `FETCH_PYTHON` | Python 3 executable path, outside the workspace, with `dir_fd` support; use an absolute path | Find `python3` on PATH |
| `FETCH_MAX_BYTES` | Integer 65536–268435456 bytes | `20971520` (20 MiB) |
| `EXECUTOR_CLIENTS_FILE` | Owner-managed JSON file outside every agent workspace. [Fixed execution rooms and human grants](executor.md#build-from-independent-bot-dms) | Executor jobs disabled |
| `TASK_BRANCH_HELPER` | Absolute path to the executable for [host-managed task branches](executor.md#host-managed-task-branches) | Task branches disabled |
| `GITHUB_SUBSCRIPTIONS_CONFIG` | Owner-managed policy JSON path, outside all agent workspaces | GitHub subscription tools disabled |
| `DRAWIO_PATH` | Absolute draw.io Desktop 32.5.5+ executable path outside all agent workspaces; macOS/Linux | Diagram tool disabled |

Audio sub-options are unused when the model is blank. Invalid audio configuration
disables transcription with a warning; original attachments remain usable. Fetch
sub-options are unused when `FETCH_ALLOW` is blank. Its helper rejects non-public
addresses; token files must be kept outside agent-readable locations. See
[fetch tool](security.md), [GitHub policy format](github-subscriptions.md),
[diagrams](diagrams.md) and [audio transcription](audio-transcription.md).

### Matrix HTTP version

`MATRIX_HTTP_VERSION=auto` preserves the SDK and Node fetch defaults. To work
around an HTTP/2 connection that stops recovering behind a proxy, set
`MATRIX_HTTP_VERSION=1.1` and restart the connector. This forces HTTP/1.1 for
Matrix SDK traffic and direct Matrix requests (typing, media, account creation)
to `MATRIX_HOMESERVER` and `SYNAPSE_ADMIN_URL`. TLS verification remains enabled.
Other HTTP clients and the global dispatcher are unchanged.

In `1.1` mode, long-running `/sync` requests have a separate connection pool so
they cannot exhaust the pool used for messages. Idle keep-alive is 10 seconds,
capped at 30 seconds by the client; these are not deadlines for active requests.

Ordinary Matrix SDK requests default to 15 seconds. A 30-second sync poll allows
45 seconds for the response. The initial full sync retains its longer SDK timeout.
After a connection reset or transport timeout, Riftjack retries a GET twice on
fresh connections, waiting one second and then two seconds. A third consecutive
failure produces a request diagnostic. If a room-state or history read interrupts
inbox processing, the affected bot resumes from its last committed sync token.
Other bots continue polling. A failed inbox or checkpoint write still stops the
connector so its supervisor can recover the durable state. Riftjack does not
automatically repeat a Matrix write after a lost response.

### Detached launch approval

Set `DETACHED_AUTO_APPROVE_ARGV='[["/opt/tools/review","check"]]'` in the
instance environment to prepare matching owner requests automatically. Each
prefix matches complete argv entries starting with the absolute executable.
A prefix can contain up to 128 entries, each at most 8192 characters long.
A prefix containing only the executable accepts all of its arguments. Include
a subcommand to narrow the match. The grant applies across bot workspaces,
working directories within each workspace and supported run timeouts.

The operator is responsible for placing the wrapper and its dependencies
outside every agent-writable directory. Recheck placement when adding or
changing a bot workspace. The connector matches paths and arguments without
pinning file contents. The launcher inherits selected environment variables
from the command tool, including `PATH` and `HOME`. A wrapper that relies on
these variables should set its own trusted values.

The connector tracks Matrix inputs delivered to the turn. Fresh linked-room
observations, connector notes, reaction feedback, a merged restart notice
and replay of previously attempted work require ordinary confirmation.
An owner's follow-up keeps the request eligible whether it reaches the
running turn or waits in the queue. Reaction feedback queued for a later
turn also leaves the current request eligible. Content obtained through
tools, session history and operator-selected compaction files does not
change this decision.

Requests with environment overrides or script snapshots require Matrix
confirmation. Launching a prepared command still uses the ordinary command
tool and its sandbox. The saved result records the approval source.

### Audited Git publication

The bot’s private directory is `DATA_DIR/bots/<hash>`, where `<hash>` is the lowercase hexadecimal SHA-256 of its full Matrix user ID. Store one grant in `publication-grant.json`, an array in `publication-grants.json`, or both. The loader combines entries from both files. Per-bot grants take an absolute repository path.

To share defaults, place an array in `DATA_DIR/publication-defaults.json`. Each default’s workspace is a nonempty relative path without `..` components. Use `.` for the bot workspace itself. For both per-bot grants and defaults, the loader resolves the repository path inside the bot workspace. A broken or out-of-workspace alias disables that route for the bot and preserves its exclusive restriction. If a configured route unexpectedly requests confirmation or rejects a destination, check the bot’s current workspace and the resolved repository path.

```json
[{
  "workspace": "projects/demo",
  "remote": "origin",
  "url": "https://github.com/example/demo.git",
  "branchPrefix": "tasks/",
  "auditor": "/opt/demo/bin/audit-publication",
  "allowBatch": true
}]
```

A model turn can use the standing grant when its triggering Matrix message and
any batched or accepted steering messages are fresh messages from the owner
in the bot's home room. A connector notice, reaction or replay of an attempted
request requires a fresh owner turn. While the backend is acknowledging mixed
feedback, new publication requests use the ordinary policy for ineligible
turns. If the backend queues that feedback for later, subsequent calls in
the original turn regain its eligibility. Linked observations, connector context, session history
and tool output can influence the model's proposal. Every proposed ref must
still pass the configured grant, audit and lease checks.

This example is an instance default. Place the grant files and auditor outside all agent workspaces, in operator-controlled directories where agent processes cannot modify or replace them. A shared writable temporary directory is unsuitable. The connector reads instance defaults at startup and applies that snapshot to bots created later. It reads per-bot files at startup for saved accounts with accessible stores, even when their workspaces are offline. For new bots and missing or unavailable stores it reads the files on the first connection attempt that can open the store. A malformed declaration in an accessible store fails validation. Restart to apply edited declarations to all bots. Background and peer-triggered turns require a new owner message in the private chat to use a standing grant. An exclusive grant cannot configure history replacement to prompt. Grant evaluation trusts the host account’s Git installation, repository configuration, credential helpers and hooks. This includes operator-configured transfer sources used by Git itself when handling the URLs and object IDs selected by the connector. Only enable it for repositories and workspaces managed under that trust boundary.

Keep the checkout at the same canonical location throughout a standing publication. The connector checks the worktree directory identity before starting each audit and Git operation. The connector checks clone completeness during preparation and after all audits, and rechecks the reviewed destination before final authorization. Keep operator-managed Git configuration stable during publication. Standing grants require a full clone. The connector refuses a matching package if the effective Git configuration contains `extensions.partialClone`, `remote.<name>.promisor` or `remote.<name>.partialCloneFilter`. Use a complete repository without these settings so rendering the review cannot fetch missing objects from a promisor.

A standing grant requires a saved native session. In a new chat or after `!reset`, send a normal message before using `!publish` with that grant. The original request and selected publication conversation must both belong to the owner in the bot’s home room. The repository, remote name, push URL and branch must match the grant. Use the URL reported by `git remote get-url --push <remote>`. For a standing grant, that literal must not match another Git read or push URL rewrite prefix. Ordinary interactive publication and the report-only CLI allow a matching rewrite that preserves the reviewed URL for both reads and pushes. A prefix ends with a slash. An empty prefix covers branches other than `main` and `master`. A grant with `branch` and `exclusive: true` selects one exact branch. An exclusive policy restricts `prepare_publish` and `!publish` to the bot’s exclusive entries. The [task branch helper](executor.md) has its own configuration.

The connector checks instance defaults in array order, then the single per-bot grant, then the per-bot array in order. Within the eligible entries, the first grant covering every ref of a new or fast-forward publication selects the auditor. A more specific grant later in the list does not override it. For history replacement, any covering grant that refuses replacement blocks the update, even if another would prompt.

Publishing more than one ref without Matrix confirmation requires `allowBatch: true` on a single grant covering the whole batch. A one-ref request needs no batch permission. Exact branch grants must be exclusive and cannot enable batch publication, set `upstreamUrl` or request a prompt for history replacement.

Before pushing, the connector runs the auditor in the repository once per destination. Its arguments are the branch, full reviewed commit ID and expected old tip (or `new`). A nonzero exit stops the complete operation. A permitted batch uses a single atomic push with an exact lease on each destination. Subsequent local changes cannot substitute another commit. The connector rechecks authorization before pushing.

Each audit has a 120-second deadline. Its output is discarded. The auditor receives the same reduced host environment as publication Git commands, including the host path, home directory and SSH agent socket when set. Cancellation or expiry terminates the auditor and its foreground process group on macOS and Linux. Run checks in that group. The auditor manages the lifetime of any work it starts in a separate session or on another host.

Set `reviewBaseBranch` to allow a published review base. Its remote must match the grant’s destination or `upstreamUrl`. The branch’s own published destination is also eligible. The auditor can decide whether to admit the actual old and new tips. History replacement is refused by default. Set `historyReplacement` to `"prompt"` to require interactive approval for such updates. Every matching route must satisfy the grant’s full-clone and URL requirements before Git reads history to determine whether the update needs that prompt. Requests outside a nonexclusive grant use the existing interactive review.

### Opening a GitHub pull request

After publishing, a qualifying owner request can use `prepare_publish` with `repository`, `remote` and a `pull_request` object containing `branch`, `head`, `base_repository`, `base`, `title`, and optionally `body` and `draft`.

Setting `upstreamUrl` on a nonexclusive grant also authorizes eligible owner sessions to open PRs for its covered branches. The fork must use an HTTPS GitHub repository URL ending in `.git`. Select the fork as the base, or select the configured upstream if its URL also has that form. The owner can choose any valid base branch in the permitted repository. The auditor receives only the source branch and commit IDs.

PR creation uses the host’s default GitHub CLI profile with prompting disabled. The connector ignores inherited GitHub CLI token, profile directory, host and repository overrides. GitHub subscription profiles remain separate.

To disable PR creation while retaining upstream review bases, configure the auditor to return a nonzero status whenever its two commit arguments are equal. Alternatively, remove `upstreamUrl` from the grant. This also removes the grant’s coverage of review bases on the separate upstream remote. Apply the chosen restriction to every matching grant and restart the connector after editing declarations.

The connector fetches the published tip and verifies its commit in the local repository before invoking the auditor. For a PR, the auditor receives the branch followed by the same commit ID twice because the branch is already published. When those IDs match, the auditor must check the commit itself, including commits first published from another clone. A check limited to the range between the two IDs sees an empty range. Return a nonzero status to decline the PR. After the audit, the connector rechecks the published tip and submits the PR once. It verifies the head commit and both repository and branch names in the GitHub response before reporting success. The saved job retains repository and branch details, the requested SHA, the title and the verified PR URL. The description is used only for the live submission. If the CLI cannot start, the connector reports a local launch failure. If it starts but creation cannot be confirmed, inspect the base repository for a PR from that branch before requesting another one.

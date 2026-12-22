# Claude Code

Claude bots use the host’s Claude account and their own conversation sessions. Claude alone is sufficient to run Riftjack; no ChatGPT account or Codex login is required. This page covers setup and the behavior that differs from Codex.

[Back to Riftjack](../README.md)

Install [Claude Code](https://code.claude.com/docs/en/setup) on the connector host and sign in with your Claude account using `claude auth login`. Claude uses its own account limits, separately from ChatGPT. The connector does not forward Anthropic API keys, OAuth-token environment variables, cloud-provider credentials, or Matrix credentials to Claude. At first use, the backend checks CLI compatibility and requires `claude auth status --json` to report a logged-in `claude.ai` account. A successful check is cached for that backend instance; a failed task clears it so the next attempt checks again. Provisioning and `check:claude` also perform the check.

Set `CLAUDE_PATH` in `.env` to the executable's absolute path if `claude` is not on the connector's PATH. `CLAUDE_MODEL` is the shared default; leave it blank for the CLI default. Override it for one bot with `set model bot Research to MODEL` in the manager DM (see [model settings](manager.md#model-settings)). `CLAUDE_SERVICE_TIER` optionally selects `fast` or `default` (fast mode off); blank inherits CLI settings. Use `set tier bot Research to fast`, `set tier bot Research to default`, or `reset tier bot Research` for one bot. Fast mode uses the CLI `fastMode` launch setting; availability and premium pricing follow [Claude Code fast mode](https://code.claude.com/docs/en/fast-mode). Set `CLAUDE_REASONING_EFFORT` to `low`, `medium`, `high`, `xhigh` or `max` for a shared effort default, or leave it blank to inherit CLI settings. In the manager DM, use `set reasoning bot Research to high` or `reset reasoning bot Research` for one bot. Riftjack passes an explicit value through `--effort`; the installed Claude Code version and model must support it. Changes apply on the next task, including resumed conversations. No new npm dependency is required. Verify the installation and login without a model request:

```sh
npm --prefix riftjack run check:claude
```

For a new installation, follow the shared [configuration steps](setup.md#accounts-and-first-startup), then bootstrap with the connector stopped:

```sh
npm --prefix riftjack run bootstrap:claude
npm --prefix riftjack start
```

This creates **Bot Manager** and **Claude**, skipping bot types already present. Accept their encrypted DM invitations and send your first task to Claude. No Codex bot is created.

To add more Claude bots to an existing installation, send `create a Claude bot called Research` to Bot Manager. It checks CLI compatibility and login before provisioning the Matrix account. Accept the encrypted invitation, then message the new bot normally.

The owner can inspect account limits with `!usage`; see [account usage](chat.md#account-usage).

## Skills and subagents

Delegation is off by default. To enable the native `Agent` tool for writable Claude bots, set `CLAUDE_DELEGATION_ENABLED=true` in the instance’s `.env` and restart the connector. For an independent check, ask for a fresh `general-purpose` subagent and give it the files and question it needs. A fresh subagent receives that assignment without the parent conversation history. Riftjack instructs the parent to wait for the result and answer in the originating chat or thread. A follow-up there resumes the parent session. Riftjack filters the child's stream output. The child can still use MCP tools it inherits from the parent, including Matrix tools available to that conversation. [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)

Riftjack collects the parent’s results and sends the final Matrix reply after the CLI exits and its stdout and stderr reach EOF. A descendant that inherits either output stream can delay delivery. If Claude backgrounds a subagent, including a custom agent with `background: true`, the conversation can stay busy after the parent has produced an answer. Riftjack expires open approvals when it closes stdin or detects that the input pipe closed. If the CLI closes its end of the pipe while it keeps running, Riftjack may detect that only on its next write. The CLI normally caps continuous idle waiting for background subagents at ten minutes. A background command started by the main conversation can extend that wait. Riftjack’s task timeout applies throughout and can expire before delivery. On success, Riftjack includes any additional parent results from that process in the same reply. [Claude Code background tasks at exit](https://code.claude.com/docs/en/headless#background-tasks-at-exit)

Skills and custom slash commands are off by default. To enable them for all writable Claude bots, set `CLAUDE_SKILLS_ENABLED=true` in the instance's `.env` and restart the connector. Claude Code discovers skills installed for the host account and its enabled plugins, as well as project skills. Existing Markdown commands in `~/.claude/commands/` and the project's `.claude/commands/` are also available as skills. When the bot's workspace is a repository subdirectory, Claude searches for project skills from that directory up to the repository root. Claude Code’s sandbox limits automatic discovery below the starting directory. To use a package-local skill, start the bot in that package. Ask for the skill by name in Matrix, for example, “Use the read-marker skill and tell me what it finds.” Read-only bots always have skills disabled.

The delegation and skills settings independently enable `Agent` and `Skill`. Calling either remains subject to Claude Code's permission rules. A local skill's `allowed-tools` frontmatter can pre-approve matching calls for the turn that invokes it. Other available tools still use the normal permission settings. A child permission request that reaches Riftjack uses the same Matrix approval and withdrawal flow as a parent's. With approval policy `never`, calls that require confirmation can be denied. The installed CLI must support the tools you request. [Claude Code skill permissions](https://code.claude.com/docs/en/skills#pre-approve-tools-for-a-skill)

To check the full path in a dedicated bot workspace, enable both settings, put a fresh value in `marker.txt` and save this test skill as `.claude/skills/read-marker/SKILL.md` before starting a conversation.

```markdown
---
name: read-marker
description: Independently read the workspace marker for a connector test.
---
Delegate to a fresh general-purpose subagent. Ask it to read marker.txt in
the current workspace and return the value. Wait for its result and report
the value to the user.
```

Send the example request in a Matrix thread, keeping the value out of the message. Check the CLI transcript for the skill and subagent calls, compare the thread reply with the file, then ask “What value did you just report?” in the same thread. To check exit timing on the installed CLI, repeat with a test agent configured with `background: true` and compare the parent’s result time, process exit and Matrix delivery in the same thread. Remove the test definitions and marker afterward.

## Files and follow-up messages

When Claude Code handles a background notification after its first result,
it can still use the task’s MCP tools, including `send_attachments` and
`background_tasks`. The same conversation and permissions apply. Closing
stdin ends interactive CLI approvals. The [MCP connections](operation-lifetimes.md)
close when the CLI exits or the task is stopped.

Claude supports encrypted images, files and audio, `!reset`, `!cancel`, and owner-only `!restart`. Riftjack sends PNG, JPEG, GIF and WebP images up to 5 MiB each as inline image inputs. For larger images within `MAX_MEDIA_BYTES`, Claude receives the original file's local path, size and media type. The attachment metadata marks these images with `"delivery":"local_file"`. This also applies to updates during a running task. The caption and other images keep their usual order.

Documents and audio are also available as local files. Optional [local audio transcription](audio-transcription.md) adds transcript metadata and is disabled by default. Results use the same outbox manifest as Codex.

**Updates while Claude is busy steer the current task** when the installed Claude Code supports `--replay-user-messages`. The connector writes the message into the running turn's `stream-json` input; Claude reads it at its next step, after a running tool call finishes. For a foreground Agent call, that can take the whole delegated run. The update is confirmed only when Claude echoes it back with its UUID, and only then does Matrix report it as added to the current task. If the turn ends without that echo, delivery is reported as unconfirmed and the message is not resent automatically; check the reply and resend if needed. An update written just before the turn's result may start one more turn in the same process, whose answer is appended. Without replay support, updates are queued and run in the same Claude session after the current step. `!cancel` stops the current Claude process group on POSIX hosts and discards pending follow-ups. Codex keeps native `turn/steer` behavior.

Both engines use their bot’s configured workspace, defaulting to `RIFTJACK_WORKSPACE`. Bots can run tasks in parallel, including in the same directory; there is no shared execution lock. Their session IDs are stored separately as `claude` and `codex`; existing Codex sessions and bot credentials need no migration. The owner and globally allowed accounts can create Claude bots using the host’s Claude login. Access granted only to a specific bot does not include bot creation.

## Local CLI diagnostics

Riftjack saves Claude's raw stderr and process start/exit metadata in
`DATA_DIR/diagnostics/claude/stderr.jsonl`. Each invocation has a diagnostic ID;
authentication and process-failure messages include that ID and the host log
location, never stderr contents. Prompts, command arguments, environment values
and stdout are not added to this journal. However, Claude itself may write
sensitive information to stderr, so treat these files as private credentials
and conversation data when copying or backing them up.

The directory is owner-only (`0700`), files are `0600`, and rotation retains the
current file plus three archives (`.1` through `.3`), each at most 1 MiB. The
oldest records expire as new data arrives, including during long-running tasks.
Concurrent Claude processes share the journal and are distinguished by ID.
Logging failures do not stop Claude; an affected failure message reports that
local diagnostics could not be saved. No log contents are automatically posted
to Matrix, even when a task fails. This journal does not enable Claude debug
mode or change its login, Keychain access, or permissions.

## Permissions

By default, Claude runs with `acceptEdits`, its own Bash sandbox enabled, and unsandboxed retries available with `CLAUDE_APPROVAL_POLICY=on-request`. Ordinary commands stay sandboxed. If a required command fails because of the sandbox, Claude can request `dangerouslyDisableSandbox: true`; every unsandboxed Bash command requires one-time confirmation, even if an existing rule allows the command. Riftjack supplies a blanket Bash ask rule, which sandboxed auto-allow skips but unsandboxed execution must obey. This also covers commands excluded from the sandbox. Writable bots have Read, Glob, Grep, Edit, Write and Bash. Delegation adds Agent and skills add Skill.

Set `CLAUDE_PERMISSION_MODE=auto` with `CLAUDE_APPROVAL_POLICY=on-request` to delegate eligible actions to Claude Code's classifier. In writable sessions with a confirmation channel, Riftjack omits its own blanket Bash ask rule while preserving sandboxing and existing user/managed rules. Remaining prompts still require a human response. `!status` shows both the requested and last CLI-reported mode; CLI/account/model restrictions may prevent auto mode. See [automatic review setup](setup.md#claude-automatic-review).

When Claude needs permission beyond those rules (for example, an edit outside the workspace), the request is sent to the encrypted conversation as a confirmation with an ID, answered with `!approve [ID]` or `!deny [ID]` exactly as for Codex. The message shows the tool and its full input; approval applies to that one request and creates no permanent rule. Unanswered requests expire when the task stops or Claude withdraws them.

Set `CLAUDE_APPROVAL_POLICY=never` to disable unsandboxed retries and deny permission requests without prompting. Retries are also disabled when no confirmation handler is available. With `CODEX_SANDBOX=read-only`, Claude uses `dontAsk` and only Read, Glob and Grep. Claude's permission system is independent of the Codex sandbox; it must be supported and configured correctly on the host. No `--dangerously-skip-permissions` option is used.

A detached run (`run_detached`) is launched by Claude's ordinary sandboxed command and keeps that sandbox. On macOS the sandbox refuses to execute the setuid `/bin/ps`, so the supervisor reads the same process table through the `kern.proc.all` sysctl, which the Claude Code sandbox profile allows. Each read runs a short helper with `/usr/bin/python3` from the Xcode Command Line Tools; without it, the launch fails before the command starts. A read usually takes 0.15–0.5 s; one that exceeds 10 s fails that observation. The supervisor retries temporary failures and keeps collecting output independently; see [observation recovery](operations.md#detached-run-observation-recovery). Such a supervisor pauses 1 s instead of 200 ms after each observation, so its observation period is that pause plus the read and its processing, and a stop reads the table once more before signalling escaped descendants. Completion and stop requests are therefore noticed later than with `ps`, and a descendant that leaves its process group is tracked only if its whole parent chain to an observed process is alive at some observation. The run's `status.json` records the source and the pause as `process_table`.

`check:claude` checks advertised CLI flags and authentication, not a full model round trip. After connecting Claude, send a small task and verify its result and any permission request in Matrix. See [development and validation](development.md).

## Startup failures

Before its first task and after a failed task, each backend checks `claude --help` and `claude auth status --json`. Each command has a separate 60-second deadline; caller cancellation and any shorter caller deadline still apply. These checks do not start a model turn. A failed command reports its stage, elapsed milliseconds, deadline, and safe error details in the chat and connector log. Slow host startup can consume this budget, especially when several bots restart together.

Other unexpected backend errors identify the stage: input preparation, tool server startup, CLI startup before its first protocol message, model execution/tool handling, or output preparation. `TimeoutError` and `AbortError` are JavaScript exceptions; their DOM codes are not process exit statuses. An actual child-process exit code is still reported as `exit N`. Check the reported stage and retained task state before restarting; a model-stage failure may have already performed actions.

# Access and encryption

Matrix encryption protects transport between chat devices and the bots. The host decrypts messages before passing them to Codex or Claude Code; model inference is outside Matrix encryption. Agents run with the host’s configured permissions.

[Back to Riftjack](../README.md)

## Keep runtime data private

Keep the instance directory outside the repository: real `.env` files, account tokens, Matrix crypto/recovery keys, SSH keys, conversations, logs, attachments and backups belong there. The repository includes only `.env.example` with placeholders and empty credentials. Never paste a real login, password, token, private key or deployment address into source files, documentation, test fixtures or image metadata. Tests use synthetic values and generate temporary crypto keys.

`.gitignore` excludes instance data, environment variants, local agent/cloud settings, key files, databases and backup archives. It does not inspect source contents or remove previously tracked files; `git add -f` bypasses it. Before the first commit and before publishing, review `git status --short` and `git diff --cached --stat`, and scan the staged content for secrets (for example with Gitleaks). If a real secret ever enters Git history, removing the working file is insufficient: revoke or rotate the secret and clean the history before sharing it.

## Credentials and backups

`.env` and `data/` are gitignored. Bot credentials, session mappings, sync positions, and encryption keys live in `data/`, using private filesystem permissions. Preserve and back up that directory together. Never run two instances against the same data directory. An exclusive SQLite transaction in `data/connector.lock.sqlite` holds an OS file lock for the connector lifetime. The OS releases it after a crash or reboot; stale `data/connector.pid` contents do not block startup. The PID file is diagnostic only. Keep the data directory on a local filesystem with working file locks, and never delete or replace the lock database while a connector may be running.

The admin provisioning path creates a non-admin Synapse account and signs in with a generated password to obtain a device-bound token. It does not use the admin impersonation endpoint, which lacks a device. Shared-secret registration is also supported. These provisioning methods require Synapse's native authentication; Matrix Authentication Service requires a different adapter. Check that your homeserver supports native password login before provisioning accounts.

If account creation succeeds but a subsequent login/network request fails, a server account may exist without a saved token. The connector does not delete it or reset its password automatically; recover or remove that account using your server administration tools. The manager never upgrades bot accounts to admins.

## Device identity and verification

At startup, the connector sets up cross-signing for bot accounts that do not already have an identity, then signs each bot's device with its account's self-signing key. This addresses Element's “encrypted by a device not verified by its owner” warning. Recovery material is saved locally in each bot's `data/bots/<hash>/device-recovery.json` with mode 600 before publishing keys; encrypted recovery secrets are also stored in Matrix Secret Storage. Back up the whole data directory, including these files, and never send recovery files in chat. Initial cross-signing is supported without password reauthentication by compatible Synapse servers; if the server requires interactive authentication, setup reports a failure and leaves messaging available.

The connector reuses signing keys after network failures and restarts. It can restore a replacement device from its saved recovery material, but never resets an external identity or overwrites unrelated recovery settings. Verification failures are logged without stopping encrypted messaging. The adapter uses the existing crypto engine from the pinned Matrix SDK; no second machine opens its live database. Interactive emoji verification with a human is still not implemented. Trusting the bot's account from your own Element session is separate from its device being signed by its owner. Old messages may keep their previous warning until the client refreshes trust information; inspect a new message after restarting. Matrix E2EE does not extend through model inference: the bot decrypts messages and sends their content to the selected engine.

## Private rooms

In ordinary private conversations, bots process messages and send replies,
confirmations, attachments and restart notices only after checking the room
state known to the bot. The room must use Megolm
encryption, invite-only joining and `joined` history visibility, with exactly
the bot and the allowed conversation partner joined. A third joined, invited or
knocking member blocks the conversation. Rooms with `shared`, `invited` or
`world_readable` history are not accepted. Set history visibility to “since they
joined” in the Matrix client, or use a new DM created by the bot manager.

On connection each bot requests full room state through Matrix `/sync`, including
when resuming from a saved message position. It keeps membership, encryption,
join rules and history visibility in memory. Requests check this view locally.
The encryption SDK also uses it to find current recipients. Changes take effect
as soon as the bot receives the sync batch, before it dispatches messages from
that batch. A server-side change can precede its arrival at the bot.

A stopped or failed sync discards the view. An overdue sync, an incomplete
room timeline with missing state, or a redacted access setting triggers fresh
server reads until synchronization restores a complete view. Historical member
queries still use the requested Matrix position. Bots configured for linked
handoffs or executor routes and remote executors keep live room and recipient
lookups for their access checks.

[Configured shared rooms](shared-conversations.md) are an explicit exception to
the two-person rule: they require the configured human, agents and observers
to have joined, with the same encryption, join and history settings. Additional
joined, invited or knocking participants do not block shared-room processing.
They may read replies. Joined members can self-identify as peer agents through
[encrypted discovery announcements](shared-conversations.md#automatic-peer-discovery),
enabling shared observations and bounded peer mentions without manual remote-ID
registration. This authenticates the Matrix sender, not its software or operator:
room operators must trust members allowed into the room. Peers never gain human
control or approval authority. Configured observers cannot promote themselves to
peers, and local agents still require explicit session and room links. Ordinary
DMs enforce the strict two-person rule.

These checks do not retract messages or encryption keys already delivered to
other devices. Matrix membership changes and sends are separate server requests;
keep sensitive conversations in dedicated private rooms.

## Shared resources

Ordinary conversation histories are scoped by bot, account, room, and thread. Session links intentionally reuse one agent history across its private and shared rooms; routing rules do not provide strict separation of what that model knows. Bots still share the host OS account and the corresponding provider login. Bots assigned the same workspace can read and change the same files. Separate chats and per-bot access lists are not filesystem isolation. Use a separate OS account or container when you need that boundary.

Codex uses a workspace-write or read-only sandbox; command network access is disabled by default. Optional `CODEX_NETWORK_ALLOW` allows exact domains through the Codex network proxy for workspace-write commands; it is a domain allowance for all such commands, not a Git-only or read-only permission. See [configuration and limits](setup.md#optional-codex-command-network-access). The default on-request policy with reviewer `user` forwards exceptions to Matrix. The host can select `CODEX_APPROVALS_REVIEWER=auto_review` to delegate eligible exceptions to Codex’s automatic reviewer; sandbox and managed policies remain in force, and `never` still denies escalation. Connector-owned confirmations use their own policy, including [host-approved detached commands](configuration.md#detached-launch-approval). See [automatic approval configuration](setup.md#configuration-values-and-automatic-approval). Claude has its own permission model, described in [Claude Code](claude.md#permissions). Connector credentials are filtered from both backends’ subprocess environments.

[Confirmation handling](chat.md#confirmations-and-answers) describes sender checks, request expiry, and reaction metadata. [Attachments](chat.md#images-files-and-audio) describes encrypted file transfer and workspace storage.

Enabling `CLAUDE_DELEGATION_ENABLED` lets writable Claude bots run custom agent definitions from the host user's `~/.claude/agents/`, the project's `.claude/agents/`, and enabled plugins. For a workspace inside a repository, check every `.claude/agents/` directory from the workspace up to the repository root. Treat those definitions as trusted configuration even when skills are off. For example, a project agent can declare hooks and MCP servers with their own commands. Subagents can also use task-scoped MCP tools inherited from the parent, with the connector's usual access checks. [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)

Enabling `CLAUDE_SKILLS_ENABLED` also trusts skills installed for the host account, skills from enabled plugins, and project skills discovered in `.claude/skills/` directories from the workspace up to the repository root. Include Markdown commands from `~/.claude/commands/` and the project's `.claude/commands/` in that review. Claude can invoke these commands as skills. Check package-local skill directories too. Starting a bot in a package includes its skills. With the Claude Code sandbox off, reading or editing a file in a nested directory can also load its skills for the rest of the session. Riftjack requests the sandbox for its Claude runs. In a linked Git worktree without a root `.claude/skills/` directory, Claude Code 2.1.277 and later can load skills from the main checkout. A repository update can change a project skill for every bot sharing that checkout. Its frontmatter can pre-approve tools for the invoking turn, and its content can include commands evaluated during loading. Review these when choosing workspaces for a skills-enabled instance. [Claude skill discovery](https://code.claude.com/docs/en/skills#load-skills-in-monorepos-and-subdirectories)

## External worker access

Grok workers authenticate with a separate per-bot token. They receive only tasks
for that bot and can reply only to the task's saved destination. Matrix credentials
and encryption keys stay on the connector. Worker transfers carry decrypted
conversation data; use SSH or HTTPS between machines. The listener is disabled
by default and binds to loopback when enabled. Worker tools and approvals are
controlled by the remote environment, not by Riftjack's local sandbox. See
[worker setup and delivery guarantees](grok.md).

## Authentication diagnostics

Codex `account/read` internal errors and Claude's structured
`authentication_failed` events include a fixed `Diagnostic` category in chat
and the existing connector error log. Known messages distinguish loading auth,
refresh-token failures, an account change, a missing Claude login, and Claude
HTTP 401/403 responses. These are classifications of what the CLI reported,
not independently verified causes. Unknown, malformed or oversized messages
report `unclassified`; a generic RPC -32603 does not establish an auth failure.

Original Codex RPC error messages are retained for the owner journal and sent
separately to the installation owner’s encrypted two-person chat. Public replies
and console summaries use the classifications above. Arbitrary RPC error data
is not retained. See [error diagnostics](operations.md#error-diagnostics) for
private delivery checks and retention limits. Claude CLI stderr is retained
only in a bounded owner-only host journal; see
[local Claude diagnostics](claude.md#local-cli-diagnostics). It may contain
credentials or private text and is never automatically forwarded to Matrix.
Categories contain no account identifiers, paths, tokens or response bodies.
There is no automatic retry, token refresh, logout or conversation reset.
An unclassified summary does not establish the cause; inspect the owner diagnostic
when available. A restart restoring service is not proof of a permanent fix.


With `CLAUDE_PERMISSION_MODE=auto`, writable Claude sessions using `on-request`
and a confirmation channel delegate eligible actions to Claude Code's classifier.
The sandbox and existing user/managed permission rules still apply. Riftjack
omits its own blanket Bash ask rule only in this mode. It does not automatically
answer remaining permission prompts or connector-owned confirmations.

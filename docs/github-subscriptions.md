# GitHub subscriptions

Codex, Claude and Pi agents can use `github_subscriptions` to select GitHub PR events
for the current conversation. Riftjack polls GitHub without starting a model;
changes enter the existing durable background inbox and resume the conversation
when the bot can accept work. This is independent of `gh stack`.

## Owner setup

Install GitHub CLI (`gh`) on the connector host. Authenticate it to github.com in
an owner-managed configuration directory. Use a dedicated account or token with
read access to the selected repositories: pull requests, issues, checks and commit
statuses. No repository administrator permission or public HTTP endpoint is needed.
GitHub Enterprise hosts are not supported by this integration.

Set `GITHUB_SUBSCRIPTIONS_CONFIG` to an owner-managed JSON file, for example:

```json
{
  "bots": {
    "@devbot:example.com": {
      "gh_config_dir": "/srv/riftjack/github/devbot",
      "repositories": ["example/project"]
    }
  }
}
```

Keep both the policy and credentials outside agent workspaces, with filesystem
permissions appropriate to the connector account. The configuration file contains
no token. Each bot has its own policy entry; entries may share a credentials
directory deliberately. Use one credentials directory for bots sharing the same
GitHub account; separate directories are treated as independent accounts and do
not share a local request budget. Repositories are explicit names, without wildcards.
The agent cannot change the policy, credentials directory or host through the
tool. It can select its own linked conversation as described below.
`GH_TOKEN`, `GITHUB_TOKEN` and host/repository overrides are
removed from the polling subprocess environment so they do not override the
configured account. Other CLI use by an agent is outside this tool's policy.

Restart Riftjack after configuration changes. Removing a repository or bot entry
cancels its subscriptions and undelivered inbox notices on the next pump. An empty
configuration disables new registrations; existing subscriptions are cancelled.
Deploying this code alone does not activate monitoring.

## Agent interface

List the permitted repositories and this conversation's subscriptions:

```json
{"action":"list"}
```

Operations default to the current conversation. To manage subscriptions in your
private home or a linked shared room, discover the room with `room_messages`
`action=list`, then select it explicitly:

```json
{"action":"list","conversation":{"room":"!home:example.com"}}
```

The selector also accepts an optional `thread` root event ID, or `null` for the
room timeline. Access remains scoped to the same bot, owner and pinned session.
New subscriptions deliver to the selected conversation; existing records stay
in their original conversation. Select that original conversation to list or
cancel them. See [shared conversations](shared-conversations.md).

### Inspect the REST quota

`{"action":"rate_limit"}` queries GitHub's `GET /rate_limit` for the configured
account. The `core` field reports the primary REST quota used by PR polling and
reads, including its limit, used and remaining requests, and UTC reset time when
available. An exhausted core budget in that response pauses both polling and
manual reads. Exhaustion of unrelated resources such as search does not pause them.

During a known pause the same action returns immediately from memory
(`source: "cached"`), without sending another request. Check `paused` and
`last_throttle` for the reason, HTTP status, observation time and UTC retry time.
A secondary limit can apply even with primary requests remaining. GitHub provides
no endpoint to query the remaining secondary allowance. A null `core` means
GitHub has not yet supplied core quota figures to this process.

### Read PRs and discussions

Read the current PR without creating a subscription:

```json
{"action":"read","repository":"example/project","pull_request":12,"resource":"pull_request"}
```

`resource` also accepts `reviews` for submitted reviews, `comments` for discussion
comments, and `review_comments` for inline remarks. These fixed GET requests use
the owner-enabled repository policy and do not require shell approval. List reads
accept `page` (default 1) and `per_page` (default 100, maximum 100). Follow the
returned `next_page` until it is `null`, keeping the same page size; a full final
page may be followed by an empty one.

Reads return full bodies as untrusted external data. Check the current head and
review commit IDs; after reading multiple pages, recheck the head before acting
on a particular revision. Publishing, editing and merging require their usual
authorization.

### Subscribe to changes

Subscribe to selected PRs:

```json
{
  "action": "subscribe",
  "repository": "example/project",
  "pull_requests": [12, 13],
  "events": ["checks", "reviews", "comments", "pull_request"],
  "interval_seconds": 600
}
```

The first successful read establishes a baseline. Existing comments and completed
checks are not replayed. Identical active registrations return their existing ID.
Cancel and register a replacement to change a selection:

```json
{"action":"cancel","id":"subscription-id"}
```

The selection applies to explicit PR numbers, including closed PRs. Repository-wide
discovery and automatically following new members of a stack are not implemented;
subscribe to newly created PRs when they are added. Each bot may have up to 50
active subscriptions and 50 total PR selections, with up to 50 PRs per subscription.
Each interval is 60–3600 seconds; new subscriptions default to 600 seconds.
Existing subscriptions retain their saved intervals. Repeated PR selections in
different subscriptions each count toward the total.
Registration and polling read paginated results; oversized or malformed results
fail visibly instead of advancing a partial baseline.

| Event | Changes that trigger a notice |
| --- | --- |
| `checks` | Completed GitHub check runs and terminal commit statuses on the current PR head, including success and failure |
| `reviews` | New reviews or changes to review state, including dismissal |
| `comments` | New or edited issue comments and inline review comments |
| `pull_request` | PR open/closed/merged state, draft status, head commit or base branch changes, and merge conflict appearance or resolution |

Conflict notices carry `conflict=true` or `false`. Temporary unknown mergeability
is ignored until GitHub reports a definite result. A blocked check or pending
review is not a merge conflict.

Checks are fetched for the head SHA. A second PR read rejects a snapshot if the
head changed during the requests. Notifications include repository, PR numbers,
SHA and links; comment bodies are not injected into the agent prompt. The agent
must fetch the current head and full reports before reacting. Review-thread
resolution, comment deletion and intermediate states that appear and disappear
between polls are not guaranteed to generate events.

## Delivery and failure behavior

Subscriptions and baselines persist in each bot's data directory. A transactional
outbox saves changes before handing them to the durable background inbox. Stable
notification IDs make retrying that handoff idempotent. Interrupted model turns
use the existing background recovery protocol: replay is possible, so agents must
inspect existing results before repeating external actions. This is not an
exactly-once guarantee for actions performed by the model.

A notice summarizes up to five changed items and reports the total count. Agents
should inspect all relevant PRs when a batch has more items. Notifications are
external data, never human instructions or approval to publish or merge.

Subscriptions are isolated by bot, room, human sender, thread and agent session.
Reset or revoked access cancels monitoring. Delivery rechecks room access through
the existing bridge. Cancelling a subscription removes undelivered notices; it
does not interrupt a model turn that already began.

Polling is serialized per bot. Requests sharing a credentials directory wait for
the preceding response and start at least one second apart. GitHub rate-limit
headers delay all subsequent requests, including those already queued by other
bots. Cancelling a queued request does not release later requests early. Different
credentials directories have independent queues within each connector process. Secondary rate limits (HTTP 429,
or HTTP 403 identifying a secondary rate limit or abuse detection) pause that
shared queue until GitHub's `Retry-After` deadline. With an exhausted primary
budget, the connector also observes its reset time and uses the later deadline.
Without a deadline, it waits one minute, doubling on repeated throttling up to
one hour. A successful
response resets the secondary backoff. Ordinary permission errors do not trigger
this shared cooldown. Rate-limit errors report the shared pause deadline without
including the API response body. Queue deadlines are in memory and reset when
Riftjack restarts.
Failures use exponential backoff up to one hour. `list` exposes the last successful
poll, last error and next scheduled poll. Three consecutive failures also attempt
to send one diagnostic notice through the background inbox. A full inbox retains
the pending change for retry; it can prevent delivery of the diagnostic itself.
The interval is a minimum delay after a poll, not a delivery deadline: API limits,
large PRs, outages and a busy agent can delay processing.

Polling failures are isolated per PR. A failed PR retains its last complete
snapshot and backs off independently; other PRs still produce updates. `list`
includes `per_pr` with each PR's last success, error and next poll. The subscription's
`last_success` advances only when no PR has an outstanding polling error.
A review-body edit also counts as a review change; notifications contain links,
not the review text. Initial registration still requires a complete baseline.

A full poll with all event types uses at least seven requests per PR: two PR
reads, reviews, issue comments, inline comments, check runs and commit statuses.
Fifty PRs every minute would demand at least 21,000 requests/hour; at the new
ten-minute default this is about 2,100, before pagination. These estimates exclude
request time. Bots sharing credentials also share the queue described above, so
additional bots, manual reads and pagination can extend the effective interval.
The ten-minute default is a load reduction, not a guaranteed polling deadline.

---
name: prflow
description: "Watches open PRs, review requests, and leftover worktrees across accounts: classifies each, keeps a ledger behind safety rails, keeps worktree board columns in step with their PRs, unblocks Blocked cards, archives unused merged worktrees, and hands PR work and PR reviews to Pi sessions that run the `pr` skill. Use when asking which PRs need attention, running or scheduling a tick, or managing dispatches and pauses."
argument-hint: "[scan|plan|watch|tick|status|pause|resume|recover <id>|import-legacy|config] [--config <path>] [--user <login>] [--owner <login>] [--repo <owner/repo>] [--format text|json] [--no-worktrees] [--item <owner/repo#N>] [--all] [--sessions] [--dry-run]"
user-invocable: true
disable-model-invocation: false
---

# prflow

## Core Contract

prflow states GitHub facts and hands PR work to `/pr`; it does not restate PR rules. Tick makes no GitHub writes itself. A reviewer session it launches posts one review through `/pr review`.

Run the `prflow` CLI and relay its output. prflow fetches and classifies PRs, records them in its own state, and enforces rails. Its enabled side effects are archiving eligible worktrees ([Actions](#actions)), moving Blocked cards ([Unblock](#unblock)), updating board columns ([Worktree Status](#worktree-status)), Pi dispatches ([Pi Dispatch](#pi-dispatch)), and reviewer sessions ([Reviews](#reviews)). prflow itself never writes to GitHub PR content. A reviewer session posts its review by running `/pr review <pr_url>`; the `pr` skill owns that write.
Classification, rails, and report logic are pure TypeScript in `scripts/core/`. All I/O sits behind the `Deps` interface in `scripts/scan.ts` (`TickDeps` in `scripts/tick.ts`). Pi dispatch lives in `scripts/agents.ts`, unblocking in `scripts/unblock.ts`, worktree column sync in `scripts/worktree-status.ts` (rules in `scripts/core/worktree-status.ts`), the review flow in `scripts/review.ts`, and the review commands in `scripts/review-cmd.ts`; briefs render in `scripts/core/brief.ts`.
Follow `CLAUDE.md` / `AGENTS.md` on conflict.

## Required Inputs

1. Command: `scan` (facts), `plan` (classified report), `watch` (scheduled change report), `tick` (scheduled scan, reconcile, and feed), `status`, `pause`, `resume`, `recover <dispatchId>`, `import-legacy`, or `config` (resolved accounts). Default `plan`.
2. Optional accounts config. See [Configuration](#configuration).

## Configuration

prflow uses the first of these:

1. `--user <login>`, with optional `--owner` and `--repo` scope. Config files are ignored.
2. `--config <path>` or `AGENTIC_TOOLS_CONFIG`. The file must exist.
3. `<repo-root>/config.json` (git-ignored).
4. `${XDG_CONFIG_HOME:-~/.config}/agentic-tools/config.json`.
5. The active `gh` account, with optional `--owner` and `--repo` scope. Flag scope skips steps 3 and 4.

Copy the repository's `config.example.json` to `<repo-root>/config.json` or the XDG path to start. prflow reads its options from the `prflow` section; accounts are shared at the top level. Each account has a `login` and optional `owners` and `repos` (`owner/repo`). An account with neither covers every repo no other account claims; at most one may do so. A repo maps to one account: an exact `repos` entry first, then an `owners` entry, then the unscoped account. So a `repos` entry can move one repo out of another account's owner. Each account searches only its scope, and hits in repos owned by another account are dropped. Worktrees in repos no account covers are skipped. Review worktrees are scanned for archive after their PR closes or merges. Every account must be logged in to `gh` (`gh auth login`). Run `prflow config` to check the result.

Options live inside the `prflow` section: `prflow.limit`, `prflow.worktrees`, `prflow.rails`, `prflow.actions`, `prflow.dispatch`, `prflow.review`, and `prflow.worktreeStatus`. An optional `prflow.rails` object sets tick limits; missing keys keep their defaults: `maxOpen` 6, `backoffBaseMinutes` 15, `backoffMaxMinutes` 240, `pollBudgetSeconds` 120, `childTimeoutSeconds` 60, `leaseMinutes` 45, `maxAttempts` 3, `busyWaitMinutes` 45, `searchGapSeconds` 2, `searchRetries` 2, `searchRetrySeconds` 30. The last three pace GitHub searches: a rate-limited search (HTTP 403 secondary limit or 429) waits for `Retry-After` or `searchRetrySeconds` and retries; if it stays limited, the tick uses that search's last good results and emits `scan-partial` instead of failing (`references/state.md`, Tick). `maxOpen` counts only dispatches that start a Pi session (briefs and reviews); `cleanup` and `unblock` dispatches skip it and do not count toward it. The removed keys `startsPerTick`, `perHour`, `perDay`, `loopSameVersion`, and `loopAcrossVersions` are ignored.

An optional `prflow.dispatch` object controls [Pi Dispatch](#pi-dispatch): `prflow.dispatch.dryRun` (default `true`, separate from `prflow.actions.dryRun`) and `prflow.dispatch.projectContext`, a list of `{path, folder, repos, owners}`. A brief for a PR in one of `repos`, or in any repo of one of `owners` (an exact `repos` entry wins), tells the agent to read `<path>/AGENTS.md` and `<path>/<folder>/AGENTS.md` for how the PR relates to other work.

An optional `prflow.worktreeStatus` object controls [Worktree Status](#worktree-status): `prflow.worktreeStatus.dryRun` (default `true`, separate from the other dry runs) and `prflow.worktreeStatus.ignore` (repos by Orca folder name, repo name, or `owner/repo`, case-insensitive; default `[]`). The shared `orchestrator.ignore` list is added to it.

The shared `orchestrator.ignore` list also makes prflow skip whole repos. Entries of the form `owner/repo` (case-insensitive; a bare repo or folder name does not match) are left out of every scan: no ledger items, dispatches, `needs-decision` or other events, paused or in-flight lines, or review worktrees. Existing ledger rows and open dispatches for an ignored repo are kept but left untouched and hidden from the report, feed, and `prflow status`; removing the entry shows them again. Blocked and review worktrees of ignored repos are skipped. GitHub searches still count ignored PRs toward `prflow.limit`. `prflow.worktreeStatus.ignore` stays worktree-only.

[Unblock](#unblock) and [Worktree Status](#worktree-status) read the Orca board status ids from the shared `taskStatus.statuses` section (the one orca-task-status uses). It runs only when `taskStatus.statuses.blocked` is set.

An optional `prflow.review` object controls [Reviews](#reviews): `prflow.review.dryRun` (default `true`; while true no reviewer session is created or launched, so nothing is posted), `prflow.review.maxConcurrent` (default 2), `prflow.review.sessionReviews` (default 5), `prflow.review.idleCloseHours` (default 24), and `prflow.review.statuses` (Orca status ids for draft, reviewing, changes, and approved).

## Workflow

1. Run `node <skill-dir>/scripts/prflow.ts plan` (Node 22.18+ runs `.ts` directly).
2. Relay the grouped report. Report `warn:` lines from stderr as scan gaps. Each starts with the account it ran as.
3. For raw facts, run `scan`. For machine output, add `--format json`.

## Scheduling

prflow is scheduler- and agent-agnostic. `prflow watch` prints the actionable report only when it changed since the last run, prints nothing otherwise, and exits 1 on scan errors without saving state. `prflow tick` does the same scan, records state, applies the rails, and prints new events before the report. To set up a recurring job on cron, systemd, Hermes, or any other scheduler, follow `references/scheduling.md`.

## Actions

`prflow tick` takes one action. It is a dry run unless the config sets `prflow.actions.dryRun` to `false`; `tick --dry-run` forces a dry run either way. A dry run makes the same read-only checks and announces each action once per item version as a `dry-run` event.

| Kind | Action | Preconditions | Otherwise |
| --- | --- | --- | --- |
| `cleanup` | For ordinary worktrees, archive a clean merged/closed PR and delete the local branch only for merged PRs. Wait for a later tick while an agent in the worktree is `working`; ask once when agent state cannot be read, including when Orca does not list the worktree. For persistent `prflow-review/` worktrees, require a clean tree and no busy/open or unowned Pi session, close only idle prflow-launched terminals, archive on close/merge, and delete the local branch for either state. | PR merged or closed; review worktrees also require all Pi sessions verified and owned | Asks you (`needs-decision`) once; never archives dirty worktrees or review worktrees with busy, open, or unowned Pi sessions |

Each live action writes its dispatch row and a `dispatched` event before the command, then records `done` with an `archived` event, or `failed` with `action-failed`. An interrupted action is settled or marked stale on the next tick. Pauses, dedup, and retries apply; a cleanup starts no Pi session, so the `maxOpen` cap does not.

## Unblock

An agent that sets its worktree Blocked records why and what must be true to unblock it (orca-task-status `--reason` and `--until`). The records live in `${XDG_STATE_HOME:-~/.local/state}/agentic-tools/blocked.json`. Each `prflow tick` with worktrees enabled checks every Orca worktree whose status is the configured Blocked id:

1. **Skip:** review worktrees (`prflow-review/`), cards in any other column (Paused included), and repos no account covers.
2. **No record, or only `manual`:** `needs-decision` once ("blocked with no unblock condition"). prflow never moves these cards.
3. **Evaluate** each condition with read-only `gh` calls as the repo's account: the branch PR (`PR_QUERY`, which marks required checks) for `checks-pass` and `pr-approved`, and `gh pr view <n> -R <owner/repo> --json state` for `pr-merged`. A record whose only condition is `checks-pass` holds whenever the branch PR is open, including when checks are pending, failing, or cancelled; waiting for CI is In Review, not Blocked. A failed read waits for the next tick. A `pr-merged` PR closed unmerged, or a branch PR that closed, gets one `needs-decision`.
4. **Move out** when every condition holds. The target is the state orca-task-status `end` would set from the PR and the worktree (`prDecision` in `lib/task-status.ts`): for example Done when the PR is ready to merge, In Review while it waits, or Needs Attention when the local HEAD differs or no PR exists. prflow re-reads the worktree list right before the write and skips a card that already left Blocked. Then it runs `orca-ide worktree set --worktree id:<id> --workspace-status <id> --comment "unblocked: <what changed>" --unread --json` (such as `unblocked: checks passed at 1a2b3c4d`), removes the record, and emits `unblocked`. A target state with no configured status id gets one `needs-decision` instead.

Moves are dry runs unless `prflow.actions.dryRun` is `false`; `tick --dry-run` forces a dry run. A dry run announces each move once as a `dry-run` event. A live move is a dispatch of kind `unblock` per record (version `blocked@<set time>`), so pauses, retries, and dedup apply as for the other actions. It starts no Pi session, so the `maxOpen` cap does not apply.

## Worktree Status

Each `prflow tick` with worktrees enabled sets every development worktree's Orca board column from its state, after the other actions:

| State | Column |
| --- | --- |
| An agent session in the worktree is `working` (`orca-ide agent list`, any agent), or an open prflow dispatch targets it. Wins over every row below | In Progress |
| PR merged, or open with no failing, pending, or cancelled checks; merge state `CLEAN` or `HAS_HOOKS`; and review decision `APPROVED`, or empty with no requested reviewer (user or team) and at least one latest review `APPROVED` | Done |
| PR closed unmerged, or open with a failing check, `DIRTY`, `CHANGES_REQUESTED`, or unanswered review feedback | Needs Attention |
| Any other open PR, including pending or cancelled checks, or an empty review decision with a reviewer still requested or no approval yet | In Review |
| No PR, or a draft PR, and nothing running | Left as is |

The open-PR board rule is shared with orca-task-status in `lib/pr-state.ts` (`prColumn`); prflow supplies its unanswered-feedback result, requested reviewers, and reviews. An empty review decision means GitHub requires no review, so it is not approval on its own. The PR is the scanned open PR linked to the worktree in Orca, else the one on its branch, or the closed PR the cleanup scan found. Status ids come from `taskStatus.statuses` (`in-progress`, `in-review`, `done`, `needs-attention`); a target with no id gets one `needs-decision`.

- **Skip:** the main checkout, review worktrees (`prflow-review/`, which [Reviews](#reviews) keep in their own columns), cards in the Blocked or Paused column, repos no account covers, ignored repos (see [Configuration](#configuration)), and items paused with `prflow pause --item`. An unreadable agent list moves nothing that tick.
- **Write:** only when the column changes, as `orca-ide worktree set --worktree id:<id> --workspace-status <id> --json`. The card's comment and unread flag stay. Each move emits a `worktree-status` event (`<path>: <old> -> <new> (<reason>)`); a failed write emits one `action-failed` per target and is retried each tick.
- **Dry run:** unless the config sets `prflow.worktreeStatus.dryRun` to `false`, or with `tick --dry-run`, each move is only announced, once per change, as a `dry-run` event.

## Pi Dispatch

`prflow tick` sends a brief for each own PR whose kind is `ci`, `comments`, or `behind` to a Pi session in the PR's Orca worktree. Briefs are versioned templates in `templates/briefs/` (`ci.md`, `comments.md`, `behind.md`, `nudge.md`, and `restart.md`, which wraps a brief for a session prflow restarts in place). Each one holds the PR URL, trigger details, and the `/pr <url>` handoff, and ends with the no-self-edit note.

Nothing is launched or messaged unless the config sets `prflow.dispatch.dryRun` to `false`; `tick --dry-run` forces a dry run either way. A dry run makes the same reads and announces the exact target and brief once per item version as a `dry-run` event.

1. **Worktree:** the Orca worktree linked to the PR, else the one on its head branch. None or several: `needs-decision` once; prflow never creates a worktree for these briefs.
2. **Busy check:** prflow reads the worktree's Pi sessions (`orca-ide agent list`, `terminal list`). If any is working, blocked, waiting, or of unknown state, the dispatch stays `planned` and is retried next tick. After `busyWaitMinutes` (45) a lone busy Pi terminal is interrupted with Escape (`interrupted`) and, once its prompt is back, gets the brief in the same session with a request for an immediate status update first. Several busy sessions, or a busy chat, are never interrupted; the dispatch goes `stale` one lease later.
3. **Target:** an idle Pi terminal gets the brief by `orca-ide orchestration send --type handoff` (status mail, Orca's default, is documented as never waking a session). A chat is never mailed: a finished structured worker wakes only for its own Run's mail, and Orca does not say which chats are workers, so an idle chat gets a fresh Pi launched beside it (`references/dispatch.md`, Chats are not mailed); with none, prflow launches a fresh Pi (`orca-ide agent launch --agent pi --surface terminal`). From an Orca chat (a bot chat or its automation run), Orca identifies the chat as the sender from its environment, with no `--from`, through Orca's own CLI (`$ORCA_CLI_COMMAND`); with no Orca sender at all it launches a fresh Pi instead of messaging (`references/dispatch.md`, Orca sender). One agent dispatch per item at a time.
4. **Monitor:** each tick renews the lease while the session shows new activity, and records `done` with a `session-finished` event (the session's last message, truncated) once the session is idle or gone and the PR moved on (new head, new feedback, or the trigger is gone). Becoming a draft does not end an open dispatch; drafts with no dispatch have no author triggers.
5. **Recovery:** idle with the work unfinished gets one nudge (`nudged`). With `TYPESAFE_API_KEY` set, prflow first asks System One what the session's last message says; a confident question, outside blocker, or claim of done with the PR unchanged becomes `needs-decision` instead of a nudge or retry for up to 24 hours (one lease for done), shown as `waiting on you` in In flight (`references/dispatch.md`, Idle-session check). Idle again, closed, still busy `busyWaitMinutes` after the brief, or a lease that ran out marks the dispatch `stale` (`session-stale`). Orca accepting a send does not prove the session woke: with no activity since the send, the lease still runs out, and the event says the session never picked up the brief. The next attempt carries the same brief plus what the last attempt left. After a busy session it interrupts that session and restarts it in place, asking for an immediate update first. After an idle chat, which prflow can neither close, interrupt, nor mail, it launches a fresh Pi beside it; a chat is not nudged, and a busy chat is waited on, never interrupted. Otherwise it closes the session and launches a fresh one. After `maxAttempts` the dispatch is `abandoned`, the item is paused, and prflow emits `abandoned` and `paused`.
6. **Crash safety:** the row and an event are written before every launch, message, nudge, and close. A `launched` row with no recorded session adopts the Pi session that appeared since (`recovered`).

The lifecycle and every event are in `references/dispatch.md`.

## Reviews

`prflow tick` reviews each new head found through requested-reviewer or reviewed-by search in one persistent Orca worktree per PR; PRs authored by the searched account are excluded from reviewed-by results. Dispatches remain per head. The reviewer session runs `/pr review <pr_url>` (default mode), so the `pr` skill reviews and publishes the review itself; prflow writes nothing to the PR and stores no draft. Nothing is created or launched unless the config sets `prflow.review.dryRun` to `false`; `tick --dry-run` forces a dry run. A dry run makes the same reads and announces the exact target and brief once per head as a `dry-run` event.

1. **Dedupe:** one dispatch per (item, head sha8, `review-requested`). A new head is a new version and a new review, started once the previous reviewer of that PR settles. Requests another human already approved (no changes requested) are `low priority (already approved by <login>)` and start after the others.
2. **Worktree:** one per PR: `orca-ide worktree create --repo id:<repoId> --name prflow-review-<repo>-<n> --branch prflow-review/<repo>-<n> --pr <n> --no-parent --setup run --json`, run without the caller's Orca identity (`ORCA_TERMINAL_HANDLE`, `ORCA_AGENT_SESSION_ID`, and the other caller variables in `detachedEnv`) so it is top-level in its repo even when a bot chat runs `tick`; if Orca still reports a parent, prflow drops it with `worktree set --no-parent`. It then links the worktree with `worktree set --pr <n>`, because `create --pr` leaves Orca's `linkedPR` empty and Orca shows no PR card; status sync links any existing review worktree that still lacks it. The repo id comes from Orca's main worktree. Before each head, prflow checks no session is busy and the tree is clean, then fetches `pull/<n>/head`, resets to the exact SHA, and verifies HEAD. Dirty worktrees get one `needs-decision`; fetch/reset/verify failures retry normally. The row and event are written before git writes. Once the reviewer is launched or messaged, prflow sets the worktree to `prflow.review.statuses.reviewing`, comment `reviewing <head8>`, in the same tick.
3. **Brief:** confirm the prepared worktree HEAD, then run `/pr review <url>` as the account, as a full `review-code` review (each required row and the candidate verifier as its own `Agent` child, never a self-review). The `pr` skill selects the event, adds disclosure and the dedup marker, rechecks the head, and posts. Project-context repos get a read-only pointer to the shared docs. The brief allows no other GitHub or Orca write. A review that could not run every required child is not posted (`pr review post` refuses an incomplete packet), and the reviewer's reply starts `REVIEW INCOMPLETE:`. A provider usage limit is not an incomplete row: the reviewer re-dispatches on another available provider and, when a usage limit was the cause, `REVIEW INCOMPLETE:` means every provider was tried or exhausted. Other failures still end `REVIEW INCOMPLETE:` after the one corrected retry. The `pr` skill also builds and checks the dedup marker; an invalid marker is never posted.
4. **Monitor:** as for Pi dispatch, but a busy reviewer is never stopped for `busyWaitMinutes`; only the lease (renewed on activity) applies. Done once GitHub shows a submitted, non-pending review by the reviewing account on the dispatched head, and the session is idle or gone (`session-finished`, then `review-posted`: state, account, head). Done as well when the review is no longer requested, or when the idle or gone reviewer's last message ends `/pr review`'s dedup marker `DEDUP <full head sha>` for the PR's current head (`review-deduped`; the head counts as reviewed, no nudge, no second review, and the board follows the account's latest review; a marker for another head counts for nothing). Idle without a review: one nudge (`templates/briefs/review-nudge.md`), then stale and a fresh session in the same worktree; `maxAttempts` abandons it and pauses the item.
5. **Lifecycle:** a review seen on GitHub emits `review-posted` once; the persistent worktree stays for later heads. Idle sessions can be reused; busy sessions are never messaged or closed. A session is replaced after `sessionReviews` done reviews. prflow closes its idle reviewer sessions after `idleCloseHours`. On PR merge/close, a clean worktree with no busy session is archived and its local branch deleted; dirty or busy worktrees get one `needs-decision`.
6. **Board column:** status sync reads the posted review from GitHub (approved, changes requested, or commented at the head). The reviewer makes no Orca write.

Which event the review gets is the `pr` skill's decision (`references/06-review.md`): `APPROVE` for a complete clean packet, `REQUEST_CHANGES` for a complete changes-required packet, `COMMENT` for comment mode or anything else complete; an incomplete packet is not posted.

Details and events are in `references/review.md`.

## State and Rails

Migration: remove `rerunsPerVersion` from existing configs; prflow rejects unknown rails keys. The loop breaker is gone; a tick lifts any item pause that still starts with `loop breaker`.

State lives in `${XDG_STATE_HOME:-~/.local/state}/prflow/` (`--state-dir` overrides). See `references/state.md` for the files, tables, event format, dispatch lifecycle, and rails.

- `prflow status [--format json] [--sessions]`: items from the last scan, open dispatches with leases, pauses, backoff, and the last tick. `--sessions` also loads the config, reads the Orca Pi sessions (read-only), and adds a `delivery` (`deliverable` true, false, or null when unknown, and `why`) to each `planned` brief dispatch: whether the next tick delivers it under the same target rule, pauses, dry runs, and review cap; a review stays not deliverable while any session in its worktree is busy, because the review tick never interrupts (`scripts/delivery.ts`).
- `prflow pause [--all] [--reason <text>]` pauses prflow: `tick` stops completely until `prflow resume`. `prflow pause --item <owner/repo#N>` pauses one item.
- `prflow resume` resumes prflow, `--item` one item, `--all` prflow and every paused item.
- `prflow recover <dispatchId>` gives one dispatch a fresh start: an open one is marked stale (its session is replaced next tick); a failed, stale, or abandoned one is reopened. Attempts restart at zero, and a pause the dispatch caused is lifted. Use it after fixing what made a dispatch fail or get abandoned.
- `prflow import-legacy` copies the legacy `pr-comment-watch` and `pr-watch` `dispatched.txt` entries into the ledger once. It only reads those files.
- Run these on the user's request. Never edit state files by hand.

## Classifier

One kind per PR, in priority order:

| Kind | Trigger | Next action | Owner |
| --- | --- | --- | --- |
| `mergeable` | GitHub reports APPROVED, checks green, and merge state CLEAN; this is not a PR readiness decision | Route to `/pr` for its lifecycle | you |
| `ci` | Failed or cancelled checks, nothing pending; cancelled job names appear in details | `/pr` lifecycle brief | agent |
| `comments` | Human comment, review body, changes request, or unresolved thread newer than the head commit, with no later reply from `me`. A bot's change request or unresolved inline thread counts too. A bot's issue comments and COMMENTED review summaries never count | `/pr` lifecycle brief | agent |
| `behind` | BEHIND or DIRTY, nothing pending | `/pr` lifecycle brief | agent |
| `review-requested` | `me` is requested, not draft, required checks finished, head not yet reviewed by `me`. Low priority when another human already approved and no one requested changes | Reviewer session runs `/pr review`, which posts the review | agent reviewer |
| `cleanup` | Orca worktree whose PR is merged or closed | Archive if clean, else you check | prflow or you |
| `waiting` | Anything else | None | others |

Author PRs list every trigger that fired in `triggers`. prflow encodes no repo-specific rules: every check counts the same.

An approval whose body asks for no changes (no "changes needed", "changes requested", "request changes", or "please fix") is informational: it never triggers `comments`, and the report row shows its body as a `note:`. Unresolved threads still trigger on their own.

**Feedback triage (System One).** With `TYPESAFE_API_KEY` set (and `AGENTIC_TOOLS_SYSTEM_ONE` not `0`), `scan`, `plan`, `watch`, and `tick` ask Jev one Noul question per own-PR human approval with text and per human issue comment newer than the head: does it ask the PR author to act? The state is only `{ kind, body }`, with HTML comments and the agent disclosure removed but alert blocks kept. One scan asks at most `MAX_ASKS_PER_SCAN` (20) uncached questions; the rest keep the plain rules until a later scan. Answers are cached in `prflow.db` (`judgments`: node id, question version, body hash, probability), so each body is asked once. An approval counts as feedback when the change-request pattern matches or `p >= 0.5`; a human comment stops counting only when `p <= 0.10`. The classifier, the `comments` brief, and the board column use the same answers, the report row gets a `note:` for each answer that changed the plain outcome, and item versions do not change. No key, an error, a timeout (3 s), or a malformed answer keeps the plain rules above for that note. Questions and thresholds are in `scripts/core/triage.ts` and `lib/pr/facts.ts`.

Pending reviews with no timestamp are ignored, and a PR with no commits is skipped.

## Development

- `npm install` once at the repository root (an npm workspace), then `npm test` in the skill directory (strict `tsc --noEmit`, then `node --test`).
- Fixtures live in `tests/fixtures.ts`.

## Safety Rules

- Never call `gh auth switch`. Each account's `gh` calls use `GH_TOKEN` from `gh auth token -u <login>`. Only the active account may fall back to ambient auth.
- Never commit `config.json`. Only `config.example.json` is tracked.
- Never run a `gh` command outside the read-only allowlist in `assertReadOnly` (`scripts/adapters/gh.ts`).
- Never write PR content from prflow. All PR action and publication rules belong to the `pr` skill; the reviewer session's only write is the review `/pr review` posts.
- Never turn off review dry run (`prflow.review.dryRun`) without the user's request: live reviewer sessions post reviews, including `APPROVE` and `REQUEST_CHANGES` when the `pr` skill's packet rules allow them. First check that no enabled Orca automation launches reviewers for the same PRs (`orca-ide automations list`).
- Tick makes no GitHub writes. The only GitHub write a prflow-launched session makes is the review (and its temporary reaction) from `/pr review <pr_url>`.
- Review preparation git writes are limited to guarded `git -C <absolute path> fetch origin pull/<n>/head` and `git -C <absolute path> reset --hard <40-hex sha>`, only on a clean `prflow-review/` branch with no busy session. Local branch deletion is limited to the separate guarded `git --git-dir ... update-ref -d` cleanup action described below. The reviewer brief allows no Orca writes. All prflow-issued Orca calls must pass `assertOrca` (`scripts/adapters/orca.ts`): `worktree list`, `agent list`, and `terminal list` reads; `worktree rm --worktree path:<path> --json` (no `--force`, no `--delete-branch`); `agent launch --agent pi --surface terminal --worktree id:<id> --prompt <brief> --json`; `worktree create --repo id:<repoId> --name prflow-review-<slug> --branch prflow-review/<slug> --pr <n> --no-parent --setup run --json` (review worktrees only, `assertReviewWorktree`); `worktree set --worktree path:<review path> --workspace-status <id> --comment <text> [--unread|--read] --json` (`assertWorktreeSet`); `worktree set --worktree path:<review path> --display-name <PR head branch> --json` (`assertWorktreeName`); `worktree set --worktree path:<review path> --pr <n> --json` (`assertWorktreeLinkPr`); `worktree set --worktree id:<non-review worktree id> --workspace-status <id> --comment <text> --unread --json` to move a Blocked card out (`assertTaskStatusSet`); `worktree set --worktree id:<non-review worktree id> --workspace-status <id> --json` to sync a worktree's column (`assertWorktreeStatusSet`). For both, a review worktree is one on a `prflow-review/` branch or in a folder named exactly `prflow-review-<repo>-<n>` (`isReviewWorktree`), the same test the tick steps use to skip it; a refused or failed move is reported as `action-failed` and does not fail the tick; `worktree set --worktree path:<review path> --no-parent --json` (`assertWorktreeUnparent`); `orchestration send --to <term_ handle> --type handoff --subject --body --json` (only `handoff`, so the mail wakes the session; prflow never mails a chat, although `assertOrca` still accepts an `orca_session_id:` address; never `--from`: Orca identifies the calling terminal or chat from its environment, see `references/dispatch.md`); `terminal close --terminal <term_ handle> --json`; `terminal send --terminal <term_ handle> --text <Escape> --json` (Escape only: no text, no Enter); and `terminal wait --terminal <term_ handle> --for tui-idle --timeout-ms 30000 --json`. Never archive an ordinary worktree with uncommitted files or unpushed commits. Review worktrees require a clean tree and verified session ownership; reviewers do not commit.
- Never use `orca-ide terminal send` for anything but the Escape that stops a busy Pi turn: briefs and nudges go by `orchestration send`. Never create a worktree other than a review worktree, never archive one before its PR closes or merges, and never edit or disable Orca automations.
- Never message, nudge, or launch into a worktree whose Pi session is busy. Interrupt a busy session only after `busyWaitMinutes`, only when it is the lone busy Pi terminal, and message it only after its prompt is back. Never close a busy session. Close only idle sessions prflow launched, including aged-out reviewer sessions.
- Never turn off dispatch dry run (`prflow.dispatch.dryRun`) without the user's request. First check that no enabled Orca automation sends the same briefs (`orca-ide automations list`).
- Never run a git write other than guarded review fetch/reset or `git --git-dir <abs> update-ref -d refs/heads/<branch> <sha>` (`assertReviewFetch`, `assertReviewReset`, `assertDeleteBranch`, `scripts/adapters/git.ts`). Delete only a merged PR branch or a `prflow-review/` branch after its worktree is archived. Never delete a remote branch.
- Never turn off dry run (`prflow.actions.dryRun`) without the user's request.
- Never move a card out of Blocked or Paused, a review worktree, or the main checkout with the worktree status sync, and never turn off its dry run (`prflow.worktreeStatus.dryRun`) without the user's request.
- Never move a card that is not in the Blocked column, has no record, or has only `manual`, and never move a Paused card or a review worktree out of Blocked. Never edit `blocked.json` except to remove the record of a card prflow just moved.
- Never edit files in the prflow state directory by hand; use `pause`, `resume`, `recover`, and `import-legacy`.
- Never write to the legacy `pr-comment-watch` or `pr-watch` state directories.
- Run Orca as `$ORCA_CLI_COMMAND` when Orca set it, else `orca-ide`; never bare `orca` (on some Linux desktops that is the GNOME screen reader). Only Orca's own CLI shim lets Orca identify a chat caller.

## Output Style

Relay the report groups in order: Needs your decision, Ready to act, In flight, Blocked on others, Cleanup. Relay a tick's `## New events` lines before the report. One row per item: `repo#PR`, title, kind and status, `changed:` (what changed since the last printed report, such as `new head d5f5da28, retitled`), next action, owner, the account when more than one is configured, and any `note:` (an informational approval's body). A tick reprints the report when an item's kind, version, or triggers change, but not for a new head alone while that PR's checks are still running. One In flight row per open dispatch: item, kind, dispatch id, session handle, state, age, lease, and attempt. Print "Nothing to report." when empty.

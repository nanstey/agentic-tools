# prflow reviews

How `prflow tick` turns a `review-requested` PR into a reviewer session that posts its review with `/pr review <pr_url>`, and how it sees that the review reached GitHub. Code: `scripts/review.ts` (flow), `templates/briefs/review.md` and `review-nudge.md` (briefs).

## Switch

| Config | Default | Effect |
| --- | --- | --- |
| `prflow.review.dryRun` | `true` | No reviewer dispatch or Orca status or display-name write, so no review is posted; each target is announced once per head |
| `prflow.review.maxConcurrent` | `2` | Reviewer dispatches open at once |
| `prflow.review.sessionReviews` | `5` | Completed reviews per Pi session before replacing it |
| `prflow.review.idleCloseHours` | `24` | Idle time before closing a prflow-launched reviewer session |
| `prflow.review.statuses` | `review-draft`, `reviewing`, `review-changes`, `review-approved` | Orca workspace status ids; `draft` is for a PR still in draft, the others follow the posted review |
| `tick --dry-run` | off | Forces dry run for actions, Pi dispatch, and reviews |

`prflow.review.dryRun` is separate from `prflow.dispatch.dryRun` and `prflow.actions.dryRun`. Keep it
on while the "Bryce PR review watch" Orca automation still launches reviewers.

## Full review

The review brief (`templates/briefs/review.md`, v10) makes every reviewer a full
`review-code` coordinator: it dispatches each row the chosen depth requires,
the candidate verifier, and the advisory validator as separate foreground
`Agent` children, never `skip` depth, and at least `standard` unless a later
head's delta over its own earlier complete review is trivial. The reviewer must
not do a row's work itself. A measuring-tool crash or timeout on a single file does not
count: the reviewer records the file as `not measurable (tool error: ...)`, the packet states that limit, and,
provided every required row and the verifier finish, the review is posted with it. If a row or the verifier still cannot run after one
corrected retry, the `pr` skill's packet is `incomplete`: nothing is posted
(`pr review post` refuses it), and the reviewer's reply starts `REVIEW INCOMPLETE:`.
The dispatch then follows the normal ladder (nudge, stale, fresh session,
`maxAttempts` abandons and pauses the item), so a review that cannot finish
stops loudly instead of leaving a partial `COMMENT` on the PR.

A provider usage limit (for example Codex "The usage limit has been reached") is
not a failed row. The brief tells the reviewer to re-dispatch that row on the
next available provider, preferring the opposite family from the producer of the code and
otherwise any available family, and to skip the exhausted provider for the
remaining rows. The reply names the provider/model that ran each row.
`REVIEW INCOMPLETE:` for usage limits means every available provider was tried
or exhausted, and the reply lists them. The fallback order itself lives in the
harness routing policy (`harness/pi/APPEND_SYSTEM.md`), not in prflow.

## Posting

The reviewer runs `/pr review <pr_url>` as the configured account, with no mode argument. The
`pr` skill owns freshness checks, event selection, disclosure, deduplication, and the GitHub write (its
`references/06-review.md`). prflow adds no step and no packet of its own.

When the `pr` skill's dedup rule skips publication (no new findings, no thread
state change, same event as the account's latest review), it ends the run with
the line `DEDUP <full head sha>`, and the brief has the reviewer keep that line
last in its reply. Once the reviewer is idle (or gone, using its recorded last
message) and the marker names the PR's current head, prflow records that head
as reviewed (ledger `review-deduped:<dispatch id>`), closes the dispatch `done`
with a `review-deduped` event, and does not nudge, mark stale, or start another
review for that head. The report shows the item as waiting (`head already
reviewed (no new findings)`). A marker naming any other head counts for
nothing: the dispatch follows the normal ladder. A later push starts a new
round as usual.

Event policy (set by the `pr` skill, not by prflow): `APPROVE` for a complete clean packet,
`REQUEST_CHANGES` for a complete changes-required packet, `COMMENT` for comment mode or anything else complete. An incomplete packet is not
posted. Required CI never changes the event. So a live reviewer session can approve or request changes on its own.

The reviewer's only GitHub write is that review and its temporary `eyes` reaction. It makes no Orca write:
tick sets the board column from the review GitHub shows. prflow's own `gh` calls stay on the read-only
allowlist (`assertReadOnly`, `scripts/adapters/gh.ts`).

Done detection reads the PR's review snapshot. A head is reviewed when the reviewing account has a submitted,
non-pending review whose commit starts with the dispatch's head8 (`reviewOnHead`, `scripts/review.ts`).
Reviews by other accounts, pending reviews, and reviews of another head do not count.

`review-posted` is reported only while the PR is still in the tick's scan (open). A review posted just before the PR closes or merges finishes its dispatch (the request is gone) but emits no `review-posted`.

## Lifecycle

```
(item review-requested, head8 not yet dispatched)
  another reviewer of this PR open  -> wait (one reviewer per PR)
  maxConcurrent reviewers open      -> wait
  no Orca clone of the repo         -> needs-decision once
  no review worktree yet            -> create persistent worktree, reset cleanly,
                                       reuse idle Pi or launch one (review-started)
  existing worktree                 -> busy waits; idle Pi terminal gets orchestration send --type handoff
                                       (no Orca sender: fresh reviewer launched)
launched|working:
  new activity                      -> working, lease renewed (no busy limit)
  own review on this head on GitHub,
    session idle/gone               -> done (session-finished)
  review no longer requested        -> done
  idle/gone, last message ends
    DEDUP <current head sha>        -> done (review-deduped), head reviewed
  idle, no review on this head      -> nudged once (review-nudge)
  idle again, or session closed     -> stale -> retry, attempts + 1
  lease expired                     -> stale
attempts = maxAttempts              -> abandoned, item paused
done:
  review seen on GitHub             -> review-posted once; worktree kept
  after idleCloseHours              -> close prflow-launched idle reviewer
closed or merged PR:
  clean and no open/busy session     -> close only idle prflow-launched terminals,
                                       archive, delete local prflow-review/ branch
  unowned Pi session, dirty or busy  -> needs-decision once
```

The dispatch version is the head sha8, so new comments on the same head do not
start another review, and a new head does. Legacy `pr-watch/dispatched.txt`
entries for a head (`prflow import-legacy`) count as done.

## Worktree and status

| Field | Value |
| --- | --- |
| Folder (`--name`) | `prflow-review-<repo>-<n>` |
| Display name | The PR's head branch (`headRefName`, e.g. `c/t219-converted-giftcert-followup`) |
| Branch | `prflow-review/<repo>-<n>` (local only, never pushed) |
| Base | Before each review, prflow fetches `pull/<n>/head`, resets to the exact PR SHA, and verifies HEAD |
| Link | `--pr <n>`, `--no-parent`, `--setup run`, then `worktree set --pr <n>` so Orca's `linkedPR` shows the PR card |
| Lineage | Top-level in the repo, never under the caller (see below) |
| Status at start | `prflow.review.statuses.reviewing`, `reviewing <head8>`, as soon as the reviewer is launched or messaged |

Orca files a new worktree under the calling bot's folder when the create call
carries the caller's terminal handle or agent session id, even with
`--no-parent` (the host reads `ORCA_TERMINAL_HANDLE` and `ORCA_AGENT_SESSION_ID`
from the CLI and re-parents creates from a bot chat). So prflow runs `worktree
create` without the caller's Orca identity (`detachedEnv`, `scripts/adapters/orca.ts`:
`ORCA_TERMINAL_HANDLE`, `ORCA_AGENT_SESSION_ID`, `ORCA_AGENT_SESSION_SPAWN_TOKEN`,
`ORCA_BOT_TOOLS_TOKEN`, `ORCA_WORKSPACE_ID`, `ORCA_WORKTREE_ID`); the connection
variables, including `ORCA_CLI_COMMAND`, stay, and the create runs through the
same Orca CLI as every other call (`$ORCA_CLI_COMMAND`, else `orca-ide`). If the create reply still reports a parent (`lineage`,
`workspaceLineage`, or `crossStoreLineage`), prflow drops it with `orca-ide
worktree set --worktree path:<review path> --no-parent --json`
(`assertWorktreeUnparent`: a `prflow-review-` folder only). A failure is
reported once and does not stop the review. prflow creates no other worktrees;
Pi dispatch uses existing worktrees.

`worktree create --pr <n>` records the PR only in Orca's `linkedItems`; Orca
shows the PR card from `linkedPR`. So right after the create, prflow links the
worktree with `orca-ide worktree set --worktree path:<review path> --pr <n>
--json` (`assertWorktreeLinkPr`: a `prflow-review-` folder and a positive PR
number only). Status sync does the same for any open PR's review worktree whose
`linkedPR` is empty, which repairs worktrees created before this step. A failed
link is reported once, does not stop the review, and is retried next tick.
Review dry run announces `would link <path> to PR #<n>` instead.

Status sync runs before new reviewers start, so prflow sets a review worktree
it just launched or messaged a reviewer in to `reviewing <head8>` itself,
rather than leaving it in Orca's default column until the next tick. Review dry
run includes this write in the announced plan.

The repo id is the `repoId` of the repo's main worktree in `orca-ide worktree
list`; with several clones, the one whose folder is named after the repo. A
lost create reply is recovered by finding the persistent worktree by its branch. Orca's numeric branch suffix is tolerated.

The display name shows the author's branch in Orca; it is the only part that
follows the PR. The folder prefix `prflow-review-` gates the review `git fetch`
and `reset --hard` and every review worktree write, and the local
`prflow-review/` branch is how status sync, reap, and recovery find review
worktrees, so neither changes. Right after `worktree create`, prflow sets the
display name with `orca-ide worktree set --worktree path:<review path>
--display-name <headRefName> --json` (`assertWorktreeName`: a `prflow-review-`
folder, a name with no control characters or leading `-`, nothing else). A
failed rename does not stop the review; status sync retries it.

The reviewer makes no Orca write. Tick synchronizes status and unread state from the posted review.

Status sync runs for open PR review worktrees, including those that drop out of search, and writes only when status, comment, or unread state differs. It fetches a missing PR snapshot read-only. Priority: draft PR; current head with no posted review (reviewing/checks/queued); latest posted review on this head. A newly seen post sets read once. Manual status changes are overwritten on the next tick. Failed writes are retried while fields still differ; the `action-failed` event is deduplicated.

Status sync also sets the display name to the PR's current `headRefName`
when it differs (a new review worktree, a renamed head branch, or a manual
rename), as a separate `--display-name` write. Review dry run announces `would
set <path> display name <branch>` once per worktree and name instead.

| Current-head outcome | Status | Comment |
| --- | --- | --- |
| PR draft | configured `draft` | `PR in draft` |
| No posted review | `reviewing` | `reviewing`, `checks running on`, or `queued` plus head8 |
| Submitted `APPROVED` | `approved` | `approved at <head8>` |
| Submitted `CHANGES_REQUESTED` | `changes` | `changes requested at <head8>` |
| Submitted `COMMENTED` | `reviewing` | `commented at <head8>` |
| Deduplicated (`review-deduped`) | as for the account's latest review | `<verdict> at <review head8>, no new findings at <head8>` |

## Events

| Event | When |
| --- | --- |
| `dispatched` | A reviewer is planned (before the worktree is created) |
| `review-started` | The reviewer launched: session, worktree |
| `review-posted` | GitHub shows the account's review on the dispatched head: state, account, head8. Emitted once per finished dispatch |
| `review-deduped` | `/pr review` posted nothing at the current head by its dedup rule (`DEDUP <sha>` marker): the dispatch is done and the head counts as reviewed; detail names the latest review it matched |
| `archived` | The PR is closed or merged and the review worktree is safe to archive |
| `dry-run`, `needs-decision`, `nudged`, `session-finished`, `session-stale`, `action-failed`, `abandoned`, `paused`, `rail-tripped` | As for Pi dispatch (`references/dispatch.md`) |

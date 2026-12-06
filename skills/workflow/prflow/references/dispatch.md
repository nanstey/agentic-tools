# prflow Pi dispatch

How `prflow tick` hands `ci`, `comments`, and `behind` work to Pi sessions in
Orca, watches them, and recovers. Reviewer sessions for `review-requested`
reuse this monitor and recovery; see `references/review.md`. Code: `scripts/agents.ts` (flow),
`scripts/core/brief.ts` (briefs), `scripts/adapters/orca.ts` (Orca calls).

## Switch

| Config | Default | Effect |
| --- | --- | --- |
| `prflow.dispatch.dryRun` | `true` | No launch, message, nudge, or close. Each brief is announced once per item version as a `dry-run` event with its exact target and text |
| `tick --dry-run` | off | Forces dry run for both the safe actions and dispatch |

Set `prflow.dispatch.dryRun` to `false` to launch or message sessions. Keep
dispatch in dry run while another automation still sends the same briefs.

## Orca calls

Every Orca call passes `assertOrca`; anything else throws before it runs.
prflow runs the Orca CLI as `$ORCA_CLI_COMMAND` when Orca set it (in Orca
terminals and chats), else `orca-ide` from `PATH` (`orcaCli`,
`lib/runtime.ts`). The calls below write `orca-ide` for either.

| Purpose | Call |
| --- | --- |
| Find the worktree | `orca-ide worktree list --limit 1000 --json` |
| Read sessions | `orca-ide agent list --json`, `orca-ide terminal list --worktree id:<id> --json` |
| Launch | `orca-ide agent launch --agent pi --surface terminal --worktree id:<id> --prompt <brief> --json` |
| Message | `orca-ide orchestration send --to <term_…> --type handoff --subject <s> --body <brief> --json`, never `--from` (see [Orca sender](#orca-sender)), never another `--type` (see [Mail type](#mail-type)), and never to a chat (see [Chats are not mailed](#chats-are-not-mailed)) |
| Close | `orca-ide terminal close --terminal <term_…> --json` |
| Interrupt | `orca-ide terminal send --terminal <term_…> --text <Escape> --json`, then `orca-ide terminal wait --terminal <term_…> --for tui-idle --timeout-ms 30000 --json` |
| Review worktree (reviewers only) | `orca-ide worktree create --repo id:<repoId> --name prflow-review-<repo>-<n> --branch prflow-review/<repo>-<n> --pr <n> --no-parent --setup run --json` (`assertReviewWorktree`), without the caller's Orca identity (`detachedEnv`); `worktree set --worktree path:<review path> --no-parent --json` if Orca still nests it (`assertWorktreeUnparent`) |
| Tick review status sync | `orca-ide worktree set --worktree path:<absolute review path> --workspace-status <id> --comment <single line> [--unread|--read] --json` (`assertWorktreeSet`) |
| Reviewer Orca writes | None. The reviewer's only GitHub write is the review `/pr review <pr_url>` posts |

### Mail type

Every prflow send is `--type handoff` (`SEND_TYPE`,
`scripts/adapters/orca.ts`): briefs, restart briefs to a terminal, nudges, and
briefs to a reused reviewer. Without `--type`, Orca stores the mail as
`status`, and `orchestration send --help` says status never wakes the
recipient. Every prflow send asks the session to act, nudges included (they
ask it to continue the brief or say what blocks it), so none of them is
status. `handoff` is the type Orca names for making an agent act and passing
work on; `question` would invite a reply prflow never reads, and `dispatch`,
`worker_done`, `merge_ready`, `escalation`, and `decision_gate` carry
coordinator and worker meaning. `assertOrca` allows `--type handoff` only, in
the one argument position `sendArgs` builds.

### Chats are not mailed

prflow mails only Pi terminals. It never mails, closes, or interrupts a chat
(`CHAT_UNREACHABLE`, `scripts/agents.ts`):

- A finished structured worker (for example, the chat that opened the PR,
  started by a bot's orchestration Run) wakes only for mail from the Run that
  started it. Mail to its `orca_session_id:` address, `handoff` included, is
  stored and never starts a turn, and `--to dispatch:<id>` from any other Run
  is refused (`consumer_fenced`).
- Orca lists every Pi chat the same way: `kind: chat`, a
  `structured-agent-session-<id>` pane key, and no Dispatch in `agent list` or
  `agent show`. prflow cannot tell such a worker from an ordinary chat that
  would wake, so it treats every chat as unreachable.

So an idle chat in the worktree, whether an earlier attempt used it or not, is
left alone and a fresh Pi terminal is launched beside it with the brief. A busy
chat still blocks the start (a busy session is never launched beside) and is
never interrupted; the dispatch goes stale one lease after the wait. A
dispatch made before this rule whose session is a chat is not nudged: idle with
the work unfinished, it goes stale, and the retry launches fresh beside the
chat.

Verified live (Orca on 2026-12-04): an idle Pi terminal and an ordinary idle Pi
chat both ran a turn for `--type handoff` mail; a finished structured worker
from another Run did not.

### Mail that never wakes

Orca accepting a send proves only that the mail was stored, not that the
session woke. prflow keeps such a dispatch `launched` until the session shows
activity (`working`, lease renewed). With none, the lease (`leaseMinutes`,
45) decides: the monitor marks it `stale` with "no activity from session
<handle> in the <n>m since Orca accepted the brief: it never picked it up",
and the next tick retries (the earlier attempt's terminal is closed and a
fresh Pi launched). After `maxAttempts` the dispatch is `abandoned` and the
item paused, so a mailbox that never wakes surfaces in the feed within
`maxAttempts` leases, not never.

### Orca sender

`orchestration send` needs to know who sends. Orca reads the sender from the
caller's environment; prflow never passes `--from`. prflow only checks its own
environment to know whether mail can work (`orcaSender`,
`scripts/adapters/orca.ts`):

| Where `prflow tick` runs | Sender | Effect |
| --- | --- | --- |
| Orca terminal (`ORCA_TERMINAL_HANDLE=term_…`) | the terminal; no `--from` | Mail as usual |
| Orca chat: a bot chat, its scheduled automation run, or a chat worker (`ORCA_AGENT_SESSION_ID`, no `term_` handle) | the chat; no `--from` | Mail as usual |
| No Orca identity (precheck, plain shell, timer) | none | No mail (below) |

Orca identifies a chat only from the environment it gave the chat, and only
through its own CLI: `$ORCA_CLI_COMMAND`, a shim that runs the running app's
launcher. `orca-ide` from `PATH` cannot identify the chat
(`no_active_sender_terminal`), and naming the chat with
`--from orca_session_id:<id>` is refused
(`session_caller_chat_not_declarable`), even for the caller's own id.
`assertOrca` rejects every `--from`, so prflow cannot send as another session
or act on another pane's mailbox.

Without a sender, prflow never mails and never interrupts:

- An idle session it did not launch is left alone; a fresh Pi is launched in
  the worktree with the brief. The earlier attempt's own idle terminal is
  closed and replaced, as on any retry; for reviewers, so is an idle reviewer
  prflow launched. An idle chat is never mailed in any case
  ([Chats are not mailed](#chats-are-not-mailed)).
- A busy session is waited on, never interrupted: its restart brief needs mail.
  The dispatch goes stale one lease after the busy wait.
- There is no nudge: an idle session with the work unfinished goes stale, and
  the retry launches fresh.

`orca-ide agent read` cannot read Pi terminal transcripts, so a session's state
and last message come from `agent list` (`state`, `lastAssistantMessage`,
`updatedAt`), joined to `terminal list` (`handle`, `lastOutputAt`) on
`paneKey = <tabId>:<leafId>`. A terminal whose pane is not mounted in the
Orca window (`orphaned: true`) lists synthetic `pty:` tab and leaf ids, so it
joins on its `recordedPaneKey` instead. A Pi terminal with no agent row has
state `unknown`. `chooseTarget` mails only an idle `term_…` handle from
`terminal list --worktree id:<id> --json`, never a chat. For a manual send,
use `--type handoff` and prefer a terminal. For a manual chat send, record the
agent's `state` and `updatedAt` and the terminal's `lastOutputAt` first, wait
30 seconds, then re-read both lists. If state remains `done`, neither
timestamp advances, and a matching terminal is listed, send once to that
terminal. Otherwise do not resend: the chat may be a finished structured
worker that only its own Run can wake. Launches always use `--surface terminal` so prflow can mail, stop, and
close the session. Escape is the only raw input
prflow ever types; Pi ends its turn on it. A brief is sent only after
`terminal wait` sees the prompt.

## Briefs

Templates live in `templates/briefs/<kind>.md`. The first line,
`<!-- prflow brief: <kind> v<n> -->`, is the version; bump it whenever a
template changes. Placeholders are `{{name}}`; a missing value fails the brief
instead of sending it half-filled.

| Kind | Details filled in |
| --- | --- |
| `ci` | Each failed or cancelled check: name, log URL, and up to 20 error lines from `gh run view --job <id> --log-failed` (first 5 Actions jobs). With `TYPESAFE_API_KEY` set, each job with an excerpt also gets an advisory Jev cause (`code_or_test`, `infrastructure`, `flaky_test`, or `unclear`) when its confidence is at least 0.6; without a key, with `AGENTIC_TOOLS_SYSTEM_ONE=0`, or on any API failure, the line is left out. prflow never reruns jobs |
| `comments` | Human comments and reviews newer than the head commit and the author's last reply, and unresolved threads whose last comment is a human's: author, `file:line`, URL, text. Informational approvals are left out. A bot's change requests and unresolved threads are listed too; its other comments and reviews are not |
| `behind` | BEHIND or DIRTY merge state; the brief runs `/pr <url>` |
| `nudge` | Sent once to an idle session whose work is unfinished |
| `restart` | Wraps a full brief for a session prflow restarts in place: why, then a request for an immediate update (what it was doing, what is done, what is left) before it starts again |

Each brief also carries the branch, base, head, worktree, other open triggers,
the project context pointer (config `prflow.dispatch.projectContext`), and, on a
retry, the previous attempt's end reason and last message. Each ends with the
no-self-edit note.

## Lifecycle

```
(item ci|comments|behind, worktree found)
  any Pi session busy           -> planned (retried each tick)
  busy busyWaitMinutes, alone   -> launched: Escape, wait for the prompt, then
                                   the restart brief in the same session
  several busy, or a busy chat  -> planned; stale one lease after the wait
  idle Pi terminal              -> launched: brief sent with orchestration send
                                   --type handoff
                                   (no Orca sender: fresh Pi launched beside it)
  no idle Pi terminal (none, or
  only idle chats)              -> launched: fresh Pi launched with the brief
launched|working:
  new activity                  -> working, lease renewed
  idle or gone, PR moved on     -> done (session-finished)
  idle, work unfinished         -> idle-session check, then nudged once
                                   (lease renewed); a chat is not nudged: stale
  idle again after the nudge    -> idle-session check, then stale
  idle-session check says the
  agent waits on a person, is
  blocked outside, or finished  -> needs-decision; stays open (lease renewed)
                                   until the PR or the session changes, at
                                   most 24h (one lease for finished),
                                   then the ladder above
  session closed, unfinished    -> stale
  busy busyWaitMinutes after
  the brief                     -> stale (done if the PR moved on); the retry
                                   interrupts and restarts the same session
  lease expired                 -> stale (no activity since the send: "never
                                   picked it up")
planned past its lease          -> stale
stale|failed (next tick)        -> planned again, attempts + 1, with the brief
                                   and what the last attempt left: close the
                                   old terminal and launch fresh, or, after a
                                   busy session or a failed interrupt,
                                   interrupt and restart that same session;
                                   an idle chat is left alone and a fresh Pi
                                   launched beside it, a busy chat waited on
attempts = maxAttempts          -> abandoned, item paused
prflow recover <id>             -> stale with 0 attempts; the next tick retries
```

"The PR moved on" means a new head, a new feedback version on the same head,
the dispatch's trigger no longer firing, or the PR no longer being an open,
non-draft PR of yours.

Rules that hold throughout:

- One agent dispatch per item at a time. A newer version waits until the open
  one settles.
- A busy session is never messaged, nudged, or launched beside. Busy means
  `working`, `blocked`, `waiting`, or `unknown`. After `busyWaitMinutes` (45)
  a lone busy Pi terminal is stopped with Escape, and messaged only once
  `terminal wait` shows its prompt. A briefed session in `unknown` state with
  no activity is left to the lease rather than the busy limit. Once the work
  is settled (for a reviewer, GitHub shows its review of the head), a session in
  `unknown` state closes the dispatch at once: `unknown` is not proof of work.
- Only the session an earlier attempt of the same dispatch used is ever closed,
  and never while it is busy (including `unknown`): the retry waits
  `busyWaitMinutes`, then interrupts and restarts it in place.
  If closing fails, the attempt fails rather than launching a second session.
- A chat is never mailed, closed, or interrupted
  ([Chats are not mailed](#chats-are-not-mailed)). An idle one gets a fresh Pi
  launched beside it; while one is busy the dispatch waits and goes stale one
  lease later.
- No worktree, or several matches: `needs-decision` once per item version.
- `ci` and `behind` briefs wait for running checks to finish.
- Caps, the loop breaker, pauses, and legacy dedupe apply through
  `beginDispatch`. The sessionless `cleanup` and `unblock` actions skip the `maxOpen` cap.

## Idle-session check

Before each ladder step (the nudge, and stale after the nudge) for `ci`,
`comments`, and `behind`, prflow asks System One (Jev) one Choice question
about the idle session's last message (`scripts/core/idle-check.ts`, version
`idle-check v1`). State: `{ brief_kind, pr_unchanged_since_brief: true,
last_message }`. Labels: `finished`, `needs_input`, `blocked_external`,
`incomplete`.

| Answer | Effect |
| --- | --- |
| `needs_input` or `blocked_external`, confidence ≥ 0.8 | `needs-decision` once with the label, the ceiling time, and the last message; no nudge, no stale, no retry |
| `finished`, confidence ≥ 0.8 | `needs-decision` "agent reports done but the PR did not change"; same as above, for one lease at most |
| `incomplete`, lower confidence, no answer | The ladder as before |

A parked dispatch stays open and its lease is renewed each tick. It settles as
usual when the PR moves on. New session activity is judged again on the next
idle. `prflow recover <id>` retries it by hand. The In flight row and
`prflow status` show `waiting on you until <time>` in place of the state while
it is parked (`parkedUntil` in `--json`).

A park has a ceiling of 24 hours (`IDLE_PARK_CEILING_MS`), counted from the
attempt's first park; a later park in the same attempt keeps that end. A
`finished` park ends one lease after it (a push or reply that did not land is
better nudged soon). The `needs-decision` detail gives the end time. From then
on the attempt is never parked again and the judge is not asked: the ladder
nudges, then marks the dispatch stale, and the retry starts a new attempt with
its own ceiling. `maxAttempts` still bounds the whole dispatch.

A parked dispatch keeps its `maxOpen` slot (reviewers count too). With
`maxAttempts` 3 and an agent that asks the same question each time, one
dispatch can hold a slot for about 72 hours.

Each judgment is a ledger row (`ref`
`idle-check:<dispatch>:<attempt>:<brief sent at>:<activity>`, detail
`idle-check v1: <label> <confidence>; <effect>`, plus `; ceiling <ISO time>`
for a park), so one idle state is judged once. The brief's send time is in the
`ref` because `prflow recover` reuses attempt numbers: a recovered retry starts
with no park and a fresh ceiling.

The judge is `lib/system-one.ts`. With no `TYPESAFE_API_KEY`, with
`AGENTIC_TOOLS_SYSTEM_ONE=0`, on an empty last message, or when the call fails,
times out (3 s), or returns a malformed answer, nothing is recorded and the
ladder runs as before. In dispatch dry run the check only adds one `dry-run`
event with the label and what prflow would do. Reviewer dispatches skip it.

## Crash safety

Each side effect is preceded by a committed row change and an event:

| Step | Written first |
| --- | --- |
| Plan | `planned` row, `started` ledger row, `dispatched` event (brief id and target) |
| Deliver a deferred plan | `dispatched` event (`… (was waiting)`) |
| Launch or message | `launched` row with lease, target, worktree, send time, brief, and the session handles already in the worktree |
| Nudge | `nudged_at`, renewed lease, `nudged` event |
| Interrupt | `launched` row (as above), then an `interrupted` event |
| Close for a retry | the retry's `planned` row and `dispatched` event |

A crash after a launch leaves a `launched` row with no session handle. At the
start of the next tick prflow lists the worktree's Pi sessions and adopts the
Pi terminal that was not there before the launch, even before it prints
anything (`recovered`); otherwise the lease decides.

## Events

| Event | When |
| --- | --- |
| `dispatched` | A dispatch is planned, or a deferred one is delivered |
| `dry-run` | Dispatch dry run: the target and the full brief |
| `nudged` | One nudge to an idle session, with its last message |
| `interrupted` | A busy session is stopped with Escape before its restart brief; detail has why and its last message |
| `session-finished` | Done; detail has the reason and the session's last message (500 characters) |
| `session-stale` | Stale; detail has the reason and the last message |
| `recovered` | An orphaned row adopted its session, or `prflow recover` reset a dispatch |
| `action-failed` | Launch, message, or close failed; the dispatch is `failed` |
| `needs-decision` | No worktree, several worktrees, a launch Orca could not confirm reached Pi, or the idle-session check found the agent waiting on a person, blocked outside, or reporting done with the PR unchanged |
| `abandoned`, `paused` | `maxAttempts` reached |

## State

`dispatches` rows for agent kinds also hold `worktree` (Orca worktree id),
`sent_at`, `seen_at` (last activity seen), `nudged_at`, `brief`,
`last_message`, `known_sessions` (handles present before a launch),
`wait_since` (when a planned dispatch began waiting on a busy session), and
`restart_handle` (a session to interrupt and reuse on the next attempt).
`sessions` holds one row per session handle prflow used, with its dispatch,
last activity, and state. `prflow status` and the report's In flight group
show each open dispatch's session handle, state, age, lease, and attempt.
`prflow status --sessions` adds whether the next tick delivers each planned
brief and why.

## Recover by hand

`prflow recover <dispatchId>` resets one dispatch: an open one is marked
`stale` first, so the next tick replaces its session; a `failed`, `stale`, or
`abandoned` one goes back to `stale` with 0 attempts. A `recovered` ledger row
restarts the item's loop-breaker count, and a pause caused by this dispatch or
the loop breaker is lifted (any other pause stays). A `done` dispatch cannot be
recovered. The retry runs only while the PR still has the same version and
kind; otherwise the new version gets its own dispatch anyway.

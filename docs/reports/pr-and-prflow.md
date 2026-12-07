# `pr` and `prflow`

Part of the engineering-system report set. This report covers the two skills that run pull-request work: `pr` (one PR) and `prflow` (all PRs). For where they sit in the skill stack, see [skills-system.md](skills-system.md) (`pr` is L4, `prflow` is L6).

Sources: `skills/dev/pr/` and `skills/workflow/prflow/` (`SKILL.md`, `references/`, `scripts/`), plus shared code in `lib/pr/`, `lib/pr-state.ts`, `lib/blocked.ts` and `lib/system-one.ts`.

## 1. Division of labor

| | `pr` | `prflow` |
| --- | --- | --- |
| Scope | One PR, from its branch or worktree | Every open PR, review request and leftover worktree across accounts |
| Runs as | A skill that an agent follows, backed by a CLI (`pr.ts`) | A CLI (`prflow tick`) on a schedule |
| Writes to GitHub | Yes: create, push, edit body, reply, resolve, review, ready, merge | Never. Its `gh` calls pass a read-only allowlist (`assertReadOnly`) |
| Writes elsewhere | Git branches, PR state | Orca (board columns, worktrees, Pi sessions), its own SQLite ledger, local branch deletion |
| Decides | Whether a PR is ready and what to fix | Which PR needs attention and who should act |

The rule that joins them: **prflow states GitHub facts and hands work to `/pr`. `pr` owns every PR rule and every PR write.** The only GitHub write a prflow-launched session makes is the review that `/pr review` posts.

```mermaid
flowchart LR
  GH[("GitHub<br/>PRs, checks, reviews")]
  subgraph prflow["prflow (scheduled, read-only on GitHub)"]
    Scan["scan + classify"] --> Rails["rails + ledger"] --> Act["dispatch / review / cleanup / status"]
  end
  subgraph Orca["Orca"]
    WT["worktrees + board"]
    Pi["Pi session"]
  end
  subgraph pr["pr (one PR, owns writes)"]
    Life["lifecycle phases 0-10"]
  end
  GH -->|"read"| Scan
  Act -->|"brief: /pr url"| Pi
  Act -->|"column moves, archive"| WT
  Pi -->|"runs"| Life
  Life -->|"push, reply, review, ready"| GH
```

## 2. `pr`: one PR end to end

### Actions

Bare `/pr` runs the lifecycle. Any one action can also run alone.

| Phase | Action | Purpose |
| --- | --- | --- |
| 0 | resolve | `pr snapshot`: PR facts, owner (own, other, fork) |
| 1 | `create` | Open a draft PR with a Summary, Changes, Testing body |
| 2 | `push` | Commit and publish one validated batch |
| 3 | `description`, `screenshots` | Keep the body and UI evidence current |
| 4 | `rebase`, `restack`, `stack` | Sync with base or a stack |
| 5 | `ci` | Rerun cancelled jobs once per head, fix verified failures |
| 6 | `review` | Review at a chosen depth, fix or publish findings |
| 7 | `comments` | Fix verified feedback, reply, resolve, re-request reviewers |
| 8 | `verification` | Check that body claims cite current evidence |
| 9 | `ready` | Mark ready after all gates pass |
| 10 | `merge` | Squash-merge (only with `automerge` or an explicit `merge`) |
| none | `info`, `split` | Read-only PR facts, split an oversized branch |

### The lifecycle loop

`pr next` evaluates the first unmet phase from facts. Where a fact needs judgment, it returns `needs_judgment` and the agent answers (`description-staleness`, `ui-evidence`, `required-check-policy`, `claims-verification-evidence`). The agent runs that phase, takes a fresh snapshot, and asks again. `ui-evidence` also gets a System One answer attached.

```mermaid
flowchart TD
  S["pr run start"] --> N{"pr next"}
  N -->|"PR absent"| P1["1 Create"]
  N -->|"unpushed work"| P2["2 Publish"]
  N -->|"stale body / missing UI evidence"| P3["3 Describe"]
  N -->|"behind / conflict"| P4["4 Sync"]
  N -->|"check failed or missing"| P5["5 CI"]
  N -->|"no matching packet"| P6["6 Review"]
  N -->|"threads / re-request due"| P7["7 Threads"]
  N -->|"claims lack evidence"| P8["8 Verify"]
  N -->|"still draft"| P9["9 Ready"]
  N -->|"automerge"| P10["10 Merge"]
  P1 & P2 & P3 & P4 & P5 & P6 & P7 & P8 & P9 --> Snap["fresh snapshot"] --> N
  N -->|"all met"| E["pr run end: complete / pending / forced / blocked"]
  P10 --> Done["merge records its own completion"]
```

The order is `Create, Publish, Describe, Sync, CI, Review, Threads, Verify, Ready, Merge` and lives in `scripts/core/lifecycle.ts` as plain tests over a facts object. A head or base change forces a new snapshot. After phase 9 the head is reconciled once. Further churn is `blocked`.

### Ownership decides what runs

| PR author | Bare `/pr` | Allowed writes |
| --- | --- | --- |
| Own | Full lifecycle | create, push, edit body, reply, resolve, ready, re-request, attach |
| Other | One report-only review, then stop | `react` only. Publishing needs an explicit `/pr review` |
| Fork | Same as other | `react` only |

### Policy that shapes decisions

All in `references/_policy.md`.

- **Draft before changes.** Before the first edit, rebase or push on an open non-draft PR, `pr draft` converts it. After the run's changes, `pr restore-ready` re-opens it only if every gate passes on the current head.
- **Five rounds per invocation.** A fix head consumes a round and must be reviewed before the next. At round 5, unresolved requests block. Delegates inherit the run id, so loops cannot nest or reset.
- **Review depth** (`skip`, `light`, `standard`, `deep`) is chosen from evidence, not size alone. A request finding or critical security signal raises later rounds to `deep`. Review itself goes through `review-code`, with each required row as a separate foreground reviewer. A missing row makes the packet `incomplete`.
- **Findings** are `request` (blocks), `nit` (optional), or `existing` (baseline, nonblocking).
- **Required checks** come from trusted repo policy, not from what happened to run. Zero observed checks never pass. Merge waits up to 30 minutes, then returns `pending`.
- **Docs-only substitute.** `pr docs-only` can replace quality and security review for pure Markdown edits, but never for files that act as agent instructions, CI or governance.
- **Merge** squashes when the repo allows it, then falls back to merge commit, then rebase. The subject is the PR title plus ` (#N)`. Native stack members merge only in the web UI.
- **Force** overrides soft gates once, records each, and never reports a forced result as clean.
- **Disclosure.** Comments, replies and reviews posted as the user begin with a fixed "Written by <User>'s Agent" note. Descriptions, commits and code do not.

### State

Run state and review packets are stored per PR identity. A packet is reusable only on an exact match of base OID, head OID and policy hash (SHA-256 over policy-surface paths and blob OIDs). A head change or a draft conversion invalidates readiness and approval evidence. Runs expire after seven days.

### Prose and code

The skill text routes. The CLI decides: `core/` holds authorization, guards, the phase tests and resolution. `phases/` holds the I/O for body, stack, checks, docs-only, review, threads, ready and merge. Mutations need a run id, and every blocked result uses one form: `blocked: <gate> — <evidence>; unblock requires: <state>`.

### The shared PR library (`lib/pr/`)

A small, dependency-light library that both skills import, so "what is a PR" has one definition. It has four parts, re-exported from `lib/pr/index.ts`.

| File | Role | Does I/O? |
| --- | --- | --- |
| `types.ts` | Normalized shapes: `PrSnapshot` (head, checks, reviews, comments, threads, review requests), `Classification`, `Kind`, `Owner` | No |
| `github.ts` | One paginated GraphQL query (`PR_QUERY`) and `parsePr`, which turns its JSON into a `PrSnapshot` | Query text only; callers run `gh` |
| `facts.ts` | Pure judgments over a snapshot: `summarizeChecks`, `unansweredFeedback`, `asksForChanges`, `informationalApproval`, with System One scores passed in as optional `Judgments` | No |
| `store.ts` | The per-PR run and packet store (below) | Yes: one JSON file |

Related: `lib/pr-state.ts` holds `checkState` (pass, fail, cancelled, pending) and `prColumn`, the board-column rule shared with `orca-task-status`.

The split is deliberate. Types and facts are pure, so `prflow` can classify hundreds of PRs and `pr` can gate one PR with the same code and the same tests. Only `store.ts` touches disk. `prflow` reads it for one thing: `scan.ts` attaches a read-only `runState` note (packet verdict, rounds used, last completion) to a classification. That note never changes classification or dispatch.

#### The store

One file per PR at `<state dir>/agentic-tools/pr/<owner>-<repo>-<number>.json`:

| Field | Holds |
| --- | --- |
| `runs` | One entry per `/pr` invocation: id, action, mode, `force`, `round` and `limit` (5), `drafted_for_changes`, `completion` |
| `packets` | Review results keyed by `[base, head, policy]` |
| `describedHeads` | Heads whose body was already judged current |
| `docsOnlyResults` | Cached docs-only verdicts |
| `cancelledCheckReruns` | Heads where a cancelled job was already rerun, so it reruns once |
| `lastCompletion` | `complete`, `pending`, `forced` or `blocked` |

Writes go through `updatePrStore`: take a lock file (`wx` create, stale after 10 s), read, apply the change, drop runs older than seven days, then write a temp file and rename it. Concurrent writers cannot lose each other's updates, and a crash cannot leave a half-written file. The parser validates every field and the identity, and `prStatePath` rejects unsafe owner or repo names.

## 2b. The state machine model

`pr` is a state machine in the practical sense: from the PR's current state it names the next action, and the action moves the PR to a new state. But it is **not** a stored state variable. The state is recomputed from facts on every step, and only the loop's bookkeeping is persisted.

| Part | Where | Nature |
| --- | --- | --- |
| Facts | `core/facts.ts` | Read from GitHub, git and the store each time: exists, unpushed, behind, check outcome, packet complete, unresolved threads, draft |
| Transition function | `core/lifecycle.ts` `nextPhase(facts, runState)` | Pure. Returns a phase, a `needs_judgment` question, or `complete` |
| Actions | `phases/*.ts` | The only code that writes. Each changes the PR so one fact flips |
| Memory | `lib/pr/store.ts` | Run id, round count, packets, "already done" markers |

### How `nextPhase` decides

1. If facts were never resolved, return phase 0 (Resolve).
2. If the PR is someone else's or a fork, return phase 6 (report-only review) once, then `complete`.
3. Otherwise test ten predicates in order and return the **first unmet** one. Each is a plain boolean over the facts object, for example `unpushed`, `behind`, `requiredCheckFailedOrMissing`, `packetComplete`, `unresolvedThreads > 0`, `isDraft`.
4. After each test passes, check whether a fact is unknown and needs a named judgment (`description-staleness`, `ui-evidence`, `required-check-policy`, `claims-verification-evidence`). If so, return `needs_judgment` instead of guessing.
5. If every test passes, return `complete`.

Because the order is the priority, an earlier problem always wins. A stale description is fixed before CI, and CI before review, so a review never runs against a head that is about to change.

```mermaid
stateDiagram-v2
  [*] --> Resolve
  Resolve --> Create: no PR
  Resolve --> Publish: local commits
  Create --> Publish
  Publish --> Describe
  Describe --> Sync
  Sync --> CI
  CI --> Review
  Review --> Threads
  Threads --> Verify
  Verify --> Ready
  Ready --> Merge: automerge only
  Ready --> Complete
  Merge --> Complete
  Review --> CI: fix pushed, new head
  Threads --> CI: fix pushed, new head
  Complete --> [*]
  Review --> Blocked: round 5 or gate failed
  Blocked --> [*]
```

The diagram shows the order. In practice any phase can be skipped when its predicate already holds, and a fix that changes the head sends the loop back to the first unmet test, which is why Review and Threads point back to CI.

### What moves the machine

- **Facts change.** Each action alters the PR, the agent takes a fresh snapshot, and `pr next` runs again. No code advances a phase counter.
- **A run id scopes the loop.** `pr run start` creates a run (id, action, mode, round 0 of 5). Every mutation needs `--run <id>`. `pr run end` records one of four completions: `complete`, `pending`, `forced`, `blocked`.
- **Guards sit under the actions.** `authorize` maps action, mode and ownership to the allowed writes. `guard` demands a clean tree on the PR's own head. `push` rejects plain force and protected branches. `draft` must be recorded before a push to a non-draft PR. Every `gh` write must name an operation on a fixed allowlist.
- **Failure is one shape.** A gate that cannot pass throws `blocked: <gate> — <evidence>; unblock requires: <state>`. The loop stops there instead of continuing on partial data.

### Why this shape

- **No stale state.** A cached "current phase" would drift when someone pushes, comments or merges outside the loop. Recomputing from facts makes every run self-healing and safe to resume.
- **Testable.** `nextPhase` is a pure function of two plain objects, so each transition is a unit test with no GitHub.
- **Judgment is explicit.** Where code cannot decide, it returns a named question, and the answer comes from the agent, or from System One for `ui-evidence`. The machine never silently guesses.
- **Identity beats time.** Reuse of work is keyed by base, head and policy hash, not by "recently". A new head makes old packets unmatchable.

`prflow` uses the same idea at a different scale. Its dispatch table is a stored state machine (see section 3) because it must survive across ticks. `pr`'s lifecycle is stateless because one agent session drives it.

## 3. `prflow`: the fleet watcher

### Classifier

Each PR gets one kind, checked in this order.

| Kind | Trigger | Owner |
| --- | --- | --- |
| `mergeable` | Approved, checks green, merge state clean | you |
| `ci` | Failed or cancelled checks, none pending | agent |
| `comments` | Human or bot change request or unresolved thread newer than the head, no reply from `me` | agent |
| `behind` | Behind or dirty, nothing pending | agent |
| `review-requested` | `me` is requested, PR not draft, required checks done, head not yet reviewed | agent reviewer |
| `cleanup` | Worktree whose PR merged or closed | prflow or you |
| `waiting` | Anything else | others |

An approval whose body asks for no changes is informational. With `TYPESAFE_API_KEY` set, System One answers one question per human approval or comment ("does this ask the author to act?"), cached by body hash, and the answer feeds the classifier, the brief and the board column.

### One tick

```mermaid
flowchart TD
  T["prflow tick"] --> Gate{"paused, backing off,<br/>or lock held?"}
  Gate -->|"yes"| Quiet["exit silently"]
  Gate -->|"no"| Scan["scan accounts within poll budget<br/>(rate-limited search: reuse last good, scan-partial)"]
  Scan --> Rec["record items<br/>watch open sessions<br/>record posted reviews"]
  Rec --> Recon["reconcile open dispatches"]
  Recon --> A1["cleanup: archive merged worktrees"]
  A1 --> A2["unblock: move Blocked cards"]
  A2 --> A3["worktree status: set board columns"]
  A3 --> A4["Pi dispatch: ci / comments / behind"]
  A4 --> A5["reviewers: review-requested"]
  A5 --> Out["print new events, then report if it changed"]
```

### Dispatch lifecycle

One row per (item, version, kind). A version is the head SHA plus a digest of comments, reviews and threads, so new feedback is new work. Reviews use the head SHA alone.

```mermaid
stateDiagram-v2
  [*] --> planned
  planned --> launched: brief sent or Pi launched
  launched --> working: activity seen
  working --> done: session idle, PR moved on
  working --> stale: lease expired, idle again
  launched --> failed
  failed --> planned: retry, attempts + 1
  stale --> planned: retry
  stale --> abandoned: maxAttempts reached
  abandoned --> [*]: item paused
  done --> [*]
```

Before any launch, message, nudge or close, the row and an event are written, so a crash can be recovered by adopting the session that appeared.

How a brief reaches a session:

1. Find the one Orca worktree linked to the PR. None or several means a one-time `needs-decision`. prflow never creates a worktree for these briefs.
2. If a Pi session there is busy, wait. After 45 minutes a lone busy terminal is interrupted with Escape and given the brief.
3. An idle terminal gets the brief by `orchestration send --type handoff`. Chats are never mailed, so a fresh Pi is launched beside an idle chat.
4. An idle session with unfinished work gets one nudge. With System One configured, a confident question, outside blocker or false "done" becomes `needs-decision` ("waiting on you") instead.

### Reviews

For each new head under requested-reviewer or reviewed-by search, prflow keeps one persistent worktree per PR (`prflow-review/<repo>-<n>`), resets it to the exact SHA, and launches a reviewer session. That session runs `/pr review <url>`, which is a full `review-code` review that posts one GitHub review. A reviewer that could not run every required child posts `COMMENT` only, prefixed `REVIEW INCOMPLETE:`. The event is chosen by `pr`: `APPROVE` for a complete clean packet, `REQUEST_CHANGES` for a complete changes-required packet.

### Board upkeep

Both run on every tick and share rules with `orca-task-status` through `lib/pr-state.ts` (`prColumn`).

| State | Column |
| --- | --- |
| Agent working or open dispatch (wins) | In Progress |
| Merged, or open with green checks, clean merge state and approval | Done |
| Closed unmerged, failing check, dirty, changes requested, unanswered feedback | Needs Attention |
| Any other open PR | In Review |
| No PR or draft, nothing running | Unchanged |

**Unblock** reads `blocked.json` records that agents write with `--until` conditions (`checks-pass`, `pr-approved`, `pr-merged`, `manual`). When every condition holds, prflow moves the card to the state `orca-task-status end` would choose. Cards with no record or only `manual` get one `needs-decision`.

### Rails and switches

| Rail | Default | Effect |
| --- | --- | --- |
| `maxOpen` | 6 | Cap on dispatches that start a Pi session |
| `loopSameVersion` / `loopAcrossVersions` | 3 / 8 per 24h | Pause the item |
| `maxAttempts` | 3 | Abandon and pause the item |
| `leaseMinutes` | 45 | Mark an idle dispatch stale |
| `busyWaitMinutes` | 45 | Allow Escape-interrupt of a lone busy terminal |
| `backoffBaseMinutes` to `backoffMaxMinutes` | 15 to 240 | Skip ticks after a failure |
| `pollBudgetSeconds` / `childTimeoutSeconds` | 120 / 60 | Fail slow scans, kill slow children |
| `review.maxConcurrent` | 2 | Reviewers open at once |

Four independent dry-run switches default to `true`: `actions`, `dispatch`, `review` and `worktreeStatus`. Each side effect is turned on separately. `tick --dry-run` forces all of them back on.

### Safety

- No `gh auth switch`. Each account uses its own token. Only the active account may fall back to ambient auth.
- Every `gh`, `git` and Orca call passes an allowlist. Git writes are limited to guarded review fetch and reset and local branch deletion. Remote branches are never deleted.
- Never message, nudge or launch into a busy session. Never close a busy session.
- State files change only through `pause`, `resume`, `recover` and `import-legacy`.

## 4. How they work together

One failing-CI example, end to end.

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant PF as prflow tick
  participant Orca as Orca
  participant Pi as Pi session
  participant PR as /pr skill
  PF->>GH: scan (read-only)
  GH-->>PF: PR #N, check failed
  PF->>PF: classify ci, record version, check rails
  PF->>Orca: find linked worktree, busy check
  PF->>Pi: handoff brief "/pr <url>"
  Pi->>PR: run lifecycle
  PR->>GH: fix, push (draft first), rerun checks
  PR->>GH: restore ready, re-request reviewers
  PF->>GH: next tick: scan
  GH-->>PF: new head, checks green
  PF->>PF: dispatch done (session-finished)
  PF->>Orca: board column to In Review
```

The same loop covers `comments` and `behind`. For a review request, the session instead runs `/pr review <url>` in a persistent review worktree.

## 5. Shared code

| Code | Used by | Purpose |
| --- | --- | --- |
| `lib/pr/` | `pr`, `prflow` | PR fact types and parsing (`facts.ts`, `types.ts`); per-PR run and packet store (`store.ts`; `prflow` reads it only to annotate a classification) |
| `lib/pr-state.ts` | `pr`, `prflow`, `orca-task-status` (via `lib/task-status.ts`) | One board-column rule and PR state helpers |
| `lib/blocked.ts` | `orca-task-status`, `prflow` | Blocked records and unblock conditions |
| `lib/system-one.ts` | `pr`, `prflow` | Jev questions: UI evidence, feedback triage, idle-session check |
| `lib/accounts.ts`, `lib/config.ts` | `prflow`, others | Account scoping and the shared config file |

## 6. Observations

- **F1 The seam is clean.** `prflow` never edits a PR and `pr` never decides which PR to work on. A change to a PR rule touches `pr`. A change to attention, retry or pacing touches `prflow`.
- **F2 Both use the same pattern.** Pure TypeScript classifies and gates. The prose skill tells an agent how to act on the result. Judgment calls are named and passed in as `--judged` or answered by System One.
- **F3 Safety is by default-off.** `prflow` ships with every side effect in dry run, and `pr` refuses mutation without a run id, ownership and a guard. Both fail closed.
- **F4 `prflow` adds time, `pr` adds identity.** `prflow` uses leases, backoff and lock files to survive repeated ticks. `pr` uses base, head and policy hashes so stale evidence cannot be reused.
- **F5 The review path crosses the seam twice.** `prflow` creates the worktree and session, then `pr` posts the review. A bug on either side shows up as a missing or incomplete review, so the worktree head check and the `pr` head recheck are the two places to look first.

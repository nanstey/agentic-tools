# `pr` and `prflow`

Two skills run PR work. `pr` handles one PR. `prflow` watches all PRs. Context: [skills-system.md](skills-system.md).

## 1. Division of labor

| | `pr` | `prflow` |
| --- | --- | --- |
| Scope | One PR | Every open PR, review request and leftover worktree |
| Runs as | A skill that an agent follows, backed by a CLI | A CLI on a schedule |
| GitHub writes | Yes: create, push, reply, review, ready, merge | None. Read-only. |
| Decides | Whether a PR is ready and what to fix | Which PR needs attention and who acts |

`prflow` states GitHub facts and hands work to `/pr`. `pr` owns every PR rule and every PR write.

```mermaid
flowchart LR
  GH[("GitHub")] -->|"read"| PF["prflow<br/>scan, classify, dispatch"]
  PF -->|"brief: /pr url"| Pi["Pi session in a worktree"]
  PF -->|"board columns"| Orca["Orca"]
  Pi -->|"runs"| PR["pr lifecycle"]
  PR -->|"push, reply, review, ready"| GH
```

## 2. `pr`

Bare `/pr` runs the lifecycle for the user's own PR. `merge` runs only on request (`automerge`). Any phase can also run alone. For another person's PR, `/pr` runs one report-only review.

### The lifecycle

| Phase | Action | Purpose |
| --- | --- | --- |
| 0 | Resolve | Read PR facts and owner (own, other, fork) |
| 1 | Create | Open a draft PR with Summary, Changes, Testing |
| 2 | Publish | Commit and push one validated batch |
| 3 | Describe | Keep the body and UI evidence current |
| 4 | Sync | Rebase or restack onto base |
| 5 | CI | Rerun cancelled jobs once, fix verified failures |
| 6 | Review | Review at a chosen depth, fix or publish findings |
| 7 | Threads | Fix feedback, reply, resolve, re-request reviewers |
| 8 | Verify | Check that body claims cite current evidence |
| 9 | Ready | Mark ready after every gate passes |
| 10 | Merge | Squash-merge, only on request |

```mermaid
flowchart TD
  S["pr run start"] --> R0["0 Resolve facts + owner"]
  R0 --> O{"Owner"}
  O -->|"other or fork"| RO["6 Report-only review"] --> E
  O -->|"own"| N{"pr next"}
  N -->|"PR absent"| P1["1 Create"]
  N -->|"unpushed work"| P2["2 Publish"]
  N -->|"stale body / no UI evidence"| P3["3 Describe"]
  N -->|"behind / conflict"| P4["4 Sync"]
  N -->|"check failed or missing"| P5["5 CI"]
  N -->|"no matching packet"| P6["6 Review"]
  N -->|"threads / re-request due"| P7["7 Threads"]
  N -->|"claims lack evidence"| P8["8 Verify"]
  N -->|"still draft"| P9["9 Ready"]
  N -->|"automerge"| P10["10 Merge"]
  P1 & P2 & P3 & P4 & P5 & P6 & P7 & P8 & P9 --> Snap["fresh snapshot"] --> N
  N -->|"unknown fact"| J["needs_judgment:<br/>agent or System One answers"] --> N
  N -->|"all met"| E["pr run end:<br/>complete / pending / forced / blocked"]
  P10 --> E
```

The phase order is the priority. A head or base change forces a new snapshot. Round 5 is the limit: unresolved requests then end the run as `blocked`.

### Ownership decides what runs

| PR author | Bare `/pr` | Allowed writes |
| --- | --- | --- |
| Own | Full lifecycle | Create, push, edit body, reply, resolve, ready, re-request |
| Other or fork | One report-only review, then stop | Reactions only. Publishing needs an explicit `/pr review` |

### Policy

- **Draft before changes.** The PR becomes a draft before edits and returns to ready only if every gate passes on the current head.
- **Five rounds per run.** Each fix head needs a review before the next round.
- **Review depth** (`skip`, `light`, `standard`, `deep`) comes from evidence, not size alone. `review-code` runs it, with a reviewer from the other model family.
- **Trusted check policy.** Required checks come from repo policy. Zero observed checks never pass.
- **Identity-keyed evidence.** A review is reusable only for the same base, head and policy hash.
- **Force** overrides soft gates once and is never reported as clean.

### The shared PR library (`lib/pr/`)

Both skills import this library, so "what is a PR" has one definition.

| File | Role |
| --- | --- |
| `types.ts` | Normalized shapes: `PrSnapshot`, `Classification`, `Kind` |
| `github.ts` | One GraphQL query and a parser into a `PrSnapshot` |
| `facts.ts` | Pure judgments: check summary, unanswered feedback, informational approvals |
| `store.ts` | A per-PR JSON file with runs and review packets, written under a lock |

Only `store.ts` does I/O. The rest is pure, so `prflow` and `pr` share the same code and tests. `lib/pr-state.ts` adds the board-column rule that `orca-task-status` also uses.

### The state machine model

`pr` works as a state machine, but the state is not stored. On each step the agent reads fresh facts, and a pure function `nextPhase(facts)` returns the first phase that is not met, a named judgment question, or `complete`. The agent runs that phase, takes a new snapshot and asks again.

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
  Review --> Blocked: round 5 or gate failed
  Complete --> [*]
  Blocked --> [*]
```

Any phase is skipped when its test already holds. A fix that changes the head sends the loop back to the first unmet test.

The phase order is the priority: Create, Publish, Describe, Sync, CI, Review, Threads, Verify, Ready, Merge. An earlier problem always wins, so a review never runs against a head that is about to change.

Why this shape:

- **No stale state.** Pushes and comments made outside the loop cannot desync it.
- **Testable.** Each transition is a unit test with no GitHub.
- **Explicit judgment.** Where code cannot decide, it asks, and never guesses.

Only loop bookkeeping is stored: a run id, the round count, and the completion (`complete`, `pending`, `forced` or `blocked`). A gate that cannot pass stops the run with `blocked: <gate> — <evidence>; unblock requires: <state>`.

## 3. `prflow`

Each tick scans PRs, classifies them, and acts through separate switches. All side effects default to dry run.

| Kind | Meaning |
| --- | --- |
| `mergeable` | Approved, green, clean |
| `ci` | Failed checks |
| `comments` | Unanswered change request or thread |
| `behind` | Behind or conflicting |
| `review-requested` | You are asked to review a new head |
| `cleanup` | A worktree whose PR merged or closed |
| `waiting` | Anything else |

```mermaid
flowchart TD
  T["prflow tick"] --> Gate{"paused, backing off,<br/>or lock held?"}
  Gate -->|"yes"| Quiet["exit silently"]
  Gate -->|"no"| Scan["Scan accounts"]
  Scan --> Class["Classify each PR"]
  Class --> Recon["Reconcile open dispatches"]
  Recon --> A1["Cleanup: archive merged worktrees"]
  A1 --> A2["Unblock: move Blocked cards"]
  A2 --> A3["Board: set worktree columns"]
  A3 --> A4["Dispatch: ci / comments / behind"]
  A4 --> A5["Reviewers: review-requested"]
  A5 --> Out["Report if changed"]
```

A dispatch is one ledger row per item, version and kind. A version is the head SHA plus a digest of feedback, so new feedback is new work.

```mermaid
stateDiagram-v2
  [*] --> planned
  planned --> launched: brief sent
  launched --> working: activity seen
  working --> done: session idle, PR moved on
  working --> stale: lease expired
  launched --> failed
  failed --> planned: retry
  stale --> planned: retry
  stale --> abandoned: max attempts
  abandoned --> [*]: item paused
  done --> [*]
```

### Dispatch

For `ci`, `comments` and `behind`, `prflow` sends a brief to the one Pi session linked to the PR.

1. Find the one Orca worktree linked to the PR. None or several raises a one-time `needs-decision`. `prflow` never creates a worktree for these briefs.
2. If a Pi session is busy, wait. After 45 minutes, a lone busy terminal is interrupted and given the brief.
3. An idle session gets the brief as a handoff message. A fresh Pi is launched beside an idle chat.
4. An idle session with unfinished work gets one nudge. A confident question or outside blocker becomes `needs-decision` ("waiting on you").

Before any launch, message or close, the row and an event are written. A crash can then adopt the session that appeared.

### Reviews

For a review request on a new head, `prflow` keeps one persistent worktree per PR, resets it to the exact SHA, and launches a reviewer session. The session runs `/pr review`, which posts one GitHub review. If a required reviewer could not run, the review is `COMMENT` only and starts with `REVIEW INCOMPLETE:`. `pr` chooses the event: `APPROVE` for a complete clean packet, `REQUEST_CHANGES` for a complete packet with required changes.

### Board upkeep

Both `prflow` and `orca-task-status` use one rule (`prColumn` in `lib/pr-state.ts`).

| State | Column |
| --- | --- |
| Agent working or open dispatch | In Progress |
| Merged, or approved with green checks and clean merge state | Done |
| Failing check, conflicts, changes requested, unanswered feedback | Needs Attention |
| Other open PR | In Review |
| No PR or draft, nothing running | Unchanged |

`prflow` also moves a Blocked card out when every recorded condition holds (`checks-pass`, `pr-approved`, `pr-merged`). A `manual` condition always waits for a person.

### How a bot runs it

A bot runs `prflow` on a schedule. A cheap precheck decides whether the agent run is worth starting.

```mermaid
sequenceDiagram
  participant Orca as Orca automation
  participant Pre as precheck script
  participant Tools as repo-sync / prflow watch
  participant Bot as Bot run
  participant S as PR Pi sessions
  participant N as Noel
  Orca->>Pre: precheck
  Pre->>Tools: run in parallel
  Tools-->>Pre: PR and checkout changes
  alt feed empty
    Pre-->>Orca: skip, no agent cost
  else something new
    Pre-->>Orca: feed file
    Orca->>Bot: start run
    Bot->>Tools: prflow tick
    Bot->>S: send next step to idle session
    Bot-->>N: grouped report, or NO_REPLY
  end
```

### Rails and safety

| Rail | Default | Effect |
| --- | --- | --- |
| `maxOpen` | 6 | Cap on dispatches that start a Pi session |
| `loopSameVersion` / `loopAcrossVersions` | 3 / 8 per 24 h | Pause the item |
| `maxAttempts` | 3 | Abandon and pause the item |
| `leaseMinutes` | 45 | Mark an idle dispatch stale |
| `review.maxConcurrent` | 2 | Reviewers open at once |

- **Dry run.** Four switches default to dry run: `actions`, `dispatch`, `review` and `worktreeStatus`. `tick --dry-run` forces all of them on.
- **Backoff.** A failed tick delays later ticks.
- **Accounts.** No `gh auth switch`. Each account uses its own token.
- **Allowlist.** Every `gh`, `git` and Orca call passes an allowlist. Remote branches are never deleted.
- **Busy sessions.** Never message, nudge or close a busy session.

## 4. Together

```mermaid
sequenceDiagram
  participant PF as prflow
  participant Pi as Pi session
  participant PR as /pr
  participant GH as GitHub
  PF->>GH: scan (read-only)
  GH-->>PF: check failed
  PF->>Pi: brief "/pr url"
  Pi->>PR: run lifecycle
  PR->>GH: fix, push, rerun checks
  PF->>GH: next tick
  GH-->>PF: green
  PF->>PF: dispatch done, card to In Review
```

## 5. Observations

- **The seam is clean.** A change to a PR rule touches `pr`. A change to attention, retry or pacing touches `prflow`.
- **Same pattern in both.** Pure code classifies and gates. The skill text tells an agent how to act. Judgment is named and passed in.
- **Safe by default.** `prflow` ships in dry run. `pr` refuses to write without a run id, ownership and a guard.
- **Stateless loop, stateful watcher.** `pr` recomputes from facts. `prflow` needs a ledger to survive across ticks.

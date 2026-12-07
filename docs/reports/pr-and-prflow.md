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

- **Dispatch.** For `ci`, `comments` and `behind`, `prflow` sends a brief to the one Pi session linked to the PR. It never messages a busy session and never creates a worktree for these briefs.
- **State is stored here.** A dispatch is a ledger row with states from planned to done. Rows survive crashes, because a tick runs again later.
- **Reviews.** For a review request, `prflow` launches a reviewer session in a persistent worktree. The session runs `/pr review`, which posts one GitHub review.
- **Board upkeep.** `prflow` moves worktree cards between columns and moves Blocked cards out when their recorded conditions hold.
- **Rails.** Caps on open dispatches, loops, attempts and reviewers. Backoff after failures.
- **Safety.** No account switching. Every `gh`, `git` and Orca call passes an allowlist. Remote branches are never deleted.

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

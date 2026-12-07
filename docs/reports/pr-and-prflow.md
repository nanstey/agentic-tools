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

Bare `/pr` runs the lifecycle for the user's own PR: create, publish, describe, sync, CI, review, threads, verify, ready. `merge` runs only on request. For another person's PR, `/pr` runs one report-only review.

Main policies:

- **Draft before changes.** The PR becomes a draft before edits and returns to ready only if every gate passes.
- **Five rounds per run.** Each fix needs a review before the next round.
- **Cross-family review.** Review uses `review-code`, with a reviewer from the other model family.
- **Trusted check policy.** Required checks come from repo policy. Zero observed checks never pass.
- **Identity-keyed evidence.** A review is reusable only for the same base, head and policy hash.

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
flowchart TD
  F["Fresh facts<br/>GitHub, git, store"] --> N{"nextPhase"}
  N -->|"first unmet"| Act["Run that phase"]
  N -->|"unknown fact"| J["Judgment question"]
  N -->|"all met"| Done["complete"]
  Act --> F
  J --> F
```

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
flowchart LR
  Scan["Scan"] --> Class["Classify"] --> Rails["Rails + ledger"] --> Act["Dispatch, review,<br/>cleanup, board sync"]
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

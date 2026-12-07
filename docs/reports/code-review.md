# Code review system

One review engine serves two jobs: tending Noel's own PRs and reviewing PRs where Noel is a requested reviewer. Context: [engineering-system.md](engineering-system.md), [pr-and-prflow.md](pr-and-prflow.md).

## 1. One engine, two paths

| | Own PR | Requested reviewer |
| --- | --- | --- |
| Goal | Get the PR to ready | Post one useful review |
| Trigger | The `/pr` lifecycle | `prflow` sees a review request on a new head |
| Runs in | The PR's own worktree | A separate review worktree |
| Code changes | Fixes on the PR's branch | None |
| Output | Fix commits, thread replies | One GitHub review |

```mermaid
flowchart TB
  OP["Own PR<br/>/pr lifecycle"] --> RC["review-code<br/>the engine"]
  PF["prflow<br/>review request"] --> RS["Reviewer session<br/>/pr review"] --> RC
  RC --> Pkt["One packet:<br/>clean / changes_required / incomplete"]
  Pkt -->|"own PR"| Fix["Fix, push, reply, re-request"]
  Pkt -->|"other's PR"| Post["Post GitHub review"]
```

## 2. The engine: `review-code`

`review-code` turns a change into one source-verified packet. A coordinator spawns one read-only child per concern. Children run one at a time, each with its own context. A child that fails makes the packet `incomplete`, never `clean`.

```mermaid
flowchart TD
  C["Coordinator"] --> V["Validator<br/>runs checks, advisory"]
  V --> RR["risk-review"] --> RF["refactor"] --> SEC["security"] --> BG["bugs"]
  BG -.->|"if agent context changed"| CE["context-engineering"]
  CE --> CV["Candidate verifier<br/>re-checks every finding"]
  BG --> CV
  CV --> Pkt["One packet + coverage table"]
```

| Concern | Child |
| --- | --- |
| Behavior, tests, contracts | `risk-review` |
| Design and maintainability | `refactor` |
| Vulnerabilities | `security` (deep pass when risk calls for it) |
| Defects | `bugs` |
| Agent prompts and skills | `context-engineering`, only when relevant |
| False positives | Candidate verifier |

**Depth** scales the set with risk: `light` for small safe changes, `standard` for ordinary ones, `deep` for sensitive or wide ones. `skip` applies only to docs-only, revert or generated changes. Depth comes from evidence, not size.

**Findings** carry a category: `request` (blocks), `nit` (optional) or `existing` (proven baseline issue).

## 3. Own PRs

The `pr` lifecycle runs review after CI, as a bounded loop.

```mermaid
flowchart TD
  R["Review"] --> V{"Verdict"}
  V -->|"clean"| Next["Threads, verify, ready"]
  V -->|"changes_required"| Fix["Draft, fix, push"]
  Fix --> Round{"Round under 5?"}
  Round -->|"yes"| R
  Round -->|"no"| Block["blocked"]
  V -->|"incomplete"| R
```

- **Report first.** Fixing needs ownership, a clean tree and an unchanged head.
- **Draft before changes.** The PR returns to ready only if every gate passes.
- **Five rounds.** Each fix head is reviewed before the next.
- **Human feedback.** The PR replies in threads, resolves them after the fix lands, and re-requests review.

## 4. Requested reviews

`prflow` finds the request. A reviewer session reviews. The `pr` skill writes and posts.

```mermaid
sequenceDiagram
  participant PF as prflow
  participant R as Reviewer session
  participant PR as /pr review
  participant GH as GitHub
  PF->>GH: find review request on new head
  PF->>R: reset review worktree to PR head, send brief
  R->>PR: /pr review url
  PR->>PR: review-code packet
  PR->>GH: post one review
  PF->>GH: see review on head, mark done
```

- **One review per head.** A new head starts a new review. New comments do not.
- **Isolated.** A persistent review worktree per PR. Noel's checkout is never touched.
- **Limited.** One reviewer per PR, two at once.
- **Read-only.** The reviewer never edits, pushes or changes threads.

## 5. Posted reviews

| Packet | GitHub event |
| --- | --- |
| Complete, clean | `APPROVE` |
| Complete, requests found | `REQUEST_CHANGES` |
| Incomplete | `COMMENT`, marked `REVIEW INCOMPLETE:` |

- Required CI never changes the event.
- A disclosure header marks every post as agent-written.
- Inline comments only on changed lines. One point, once.
- A hidden marker (head, event, findings) prevents duplicate reviews.

## 6. Safety

- **Pinned snapshot.** Base, head and policy are rechecked before changes and posting.
- **No cutting corners.** A missing review child is `incomplete`.
- **Verified findings.** A separate verifier checks each one against source.
- **Bounded.** Five rounds, no nested loops, no account switching.

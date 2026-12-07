# Code review system

One review engine serves two jobs: tending to Noel's own PRs and reviewing PRs where Noel is a requested reviewer. This report covers the engine, the two paths, and the rules that keep both safe. Context: [engineering-system.md](engineering-system.md), [pr-and-prflow.md](pr-and-prflow.md).

## 1. One engine, two paths

| | Own PR | Requested reviewer |
| --- | --- | --- |
| Goal | Get the PR to ready | Post one useful review on the PR |
| Trigger | A `/pr` run in the PR's worktree | `prflow` sees a `review-requested` PR on a new head |
| Who runs it | The session that owns the PR | A reviewer session in a persistent review worktree |
| Default mode | Report, then fix verified requests | Publish a GitHub review |
| Code changes | Yes, on the PR's own branch | Never. No edits, pushes, tests or thread changes. |
| Output | Fix commits, thread replies, re-requests | One GitHub review: `APPROVE`, `REQUEST_CHANGES` or `COMMENT` |

```mermaid
flowchart TB
  subgraph Own["Own PRs"]
    OP["/pr lifecycle<br/>Review phase"]
  end
  subgraph Rev["Requested reviews"]
    PF["prflow tick<br/>review-requested"] --> RS["Reviewer Pi session"] --> RP["/pr review url"]
  end
  OP --> RC["review-code<br/>coordinator"]
  RP --> RC
  RC --> Rows["Review rows<br/>(separate foreground agents)"]
  Rows --> Pkt["One packet:<br/>clean / changes_required / incomplete"]
  Pkt -->|"own PR"| Fix["Fix, push, reply, re-request"]
  Pkt -->|"other's PR"| Post["Post GitHub review"]
```

Code: the `pr` skill (`references/06-review.md`, `07-comments.md`), the `review-code` skill, and `prflow` (`references/review.md`).

## 2. The engine: `review-code`

`review-code` produces one source-verified packet. The coordinator is the main session. It dispatches each required row as a separate foreground agent. It never does a row's work itself. A row that fails after one corrected retry makes the packet `incomplete`.

| Row | Looks at |
| --- | --- |
| `risk-review` | Behavior, tests, contracts, impact paths |
| `refactor` | Design and maintainability on changed units, with `complexity` measurements |
| `security` | Triage always. A deep pass when risk or depth calls for it. |
| `bugs` | Defects on changed code and affected paths |
| `context-engineering` | Only when the change touches agent context (skills, prompts, `AGENTS.md`). Otherwise skipped, not a gap. |
| Validator | Runs checks and outcomes. Advisory, never blocks the verdict. |
| Candidate verifier | A separate read-only agent that re-checks every candidate finding against source and baseline |

```mermaid
flowchart LR
  Snap["Snapshot<br/>base, head, policy"] --> Val["Validator<br/>advisory"]
  Val --> Src["Source rows<br/>one at a time"]
  Src --> Merge["Merge, deduplicate<br/>root causes"]
  Merge --> CV["Candidate verifier<br/>rejects or confirms"]
  CV --> Verdict{"Verdict"}
  Verdict --> C["clean"]
  Verdict --> CR["changes_required"]
  Verdict --> I["incomplete"]
```

### Fan out

The coordinator spawns one child per row. Children run in the foreground, one at a time, and each returns before the next starts. The fan out is in separation of context, not in parallel runs.

```mermaid
flowchart TD
  C["Coordinator<br/>main session with Agent tool"]
  C -->|"1 snapshot SHA + claims"| V["Validator<br/>worker role<br/>runs checks, advisory"]
  V --> Rec["Record HEAD, branch, status"]
  Rec -->|"2"| RR["risk-review<br/>behavior, tests, contracts"]
  RR -->|"3"| RF["refactor --report<br/>design"]
  RF -.->|"scope paths, --full"| CX["complexity<br/>evidence only"]
  RF -->|"4"| SEC["security<br/>triage"]
  SEC -.->|"deep depth, or risk-review<br/>selects it: follow-up turn"| SD["security --deep"]
  SEC -->|"5"| BG["bugs<br/>changed units, no execution"]
  BG -->|"6, only if agent context changed"| CE["context-engineering<br/>audit only"]
  CE --> Chk["Compare HEAD, branch, status<br/>restore if changed"]
  Chk -->|"7"| CV["Candidate verifier<br/>reviewer role<br/>re-checks every candidate"]
  CV --> Pkt["Coordinator merges ONE packet<br/>+ coverage table"]
```

| Depth | Children dispatched |
| --- | --- |
| `light` | Validator (reuses evidence), `risk-review`, security triage, `bugs`, verifier |
| `standard` | Light plus `refactor` and applicable `context-engineering`. The validator runs checks. |
| `deep` | Standard plus `security --deep` and validator execution of affected checks |

- **Handoffs between rows.** `bugs` passes security and design leads to `security` and `refactor`. It does not chase them.
- **Failures.** One corrected retry per child. A required row or the verifier that still fails makes the packet `incomplete`. The coordinator never fills the gap inline.
- **Coverage table.** The packet has one row per child with agent ID and type, status (`done`, `failed`, `skipped-inapplicable`), and the model when the harness reports it.
- **Leaf agents.** A child cannot spawn children. A leaf agent asked to run `review-code` returns `blocked: needs a coordinator with Agent-tool dispatch`.

Source reviewers are read-only. They are told not to check out code, run tests, or write files. After they finish, the coordinator confirms the checkout, branch and status are unchanged.

### Depth

The `pr` skill picks depth from evidence, not size. It starts at the lowest fit and raises one level for weak tests, wide impact, poor reversibility, untrusted source or uncertainty.

| Depth | Fits | Rows |
| --- | --- | --- |
| `skip` | Docs-only, pure revert, verified version bump, generated or lockfile refresh | None. Report only. |
| `light` | Small, local, reversible, well tested | `risk-review`, security triage, `bugs`, verifier |
| `standard` | Ordinary change in one component | Light plus `refactor`, applicable `context-engineering`, validator |
| `deep` | Sensitive, wide, uncertain, policy or weakly tested | Standard plus `security --deep` and affected-check execution |

A verified request or critical security signal raises the remaining rounds to `deep`. A reviewer for another person's PR runs at least `standard`, unless a later head's change since its own complete review is trivial.

### Findings

Each finding has a stable ID and separate category, severity and confidence.

| Category | Meaning |
| --- | --- |
| `request` | A verified defect or unmet obligation that the change introduced or worsened. It blocks regardless of fix cost. |
| `nit` | Optional improvement |
| `existing` | A proven unchanged baseline issue. Reported separately. |

Candidates that the verifier rejects are recorded with a reason. Uncertainty becomes a gap, not a finding.

## 3. Path A: tending to my own PRs

The `pr` lifecycle runs review as phase 6, after CI. It is a loop with a budget.

```mermaid
flowchart TD
  Start["Review phase"] --> Depth["Choose depth + reason"]
  Depth --> RC["review-code report<br/>on exact base..head"]
  RC --> V{"Verdict"}
  V -->|"clean"| Next["Continue: threads, verify, ready"]
  V -->|"changes_required"| Guard["pr guard: ownership,<br/>branch, clean tree"]
  Guard --> Draft["pr draft<br/>before any change"]
  Draft --> Fix["review-code fix<br/>one validated batch"]
  Fix --> Push["pr push new head"]
  Push --> Round{"Round under 5?"}
  Round -->|"yes"| RC
  Round -->|"no"| Block["blocked:<br/>unresolved requests"]
  V -->|"incomplete"| Retry["Run the missing rows"] --> RC
```

Main rules:

- **Report first.** The default for an own PR is a report. Fixing needs the `fix` mode and a guard: ownership, matching branch and `HEAD`, unchanged base and head, clean tree, and a pushable non-fork source.
- **Draft before changes.** The PR goes to draft before the first edit. It returns to ready only if every gate passes on the current head.
- **Five rounds per run.** A changed fix head uses a round. Every fix head is reviewed before the next fix batch. At round 5, unresolved requests end the run as `blocked`.
- **Requests only.** Fixes cover verified requests. Nits need separate selection.
- **Reuse is exact.** A stored packet is reused only for the same base, head and policy hash.
- **No recursion.** A review never starts another lifecycle or nests another loop.

### Feedback from human reviewers

After the engine, the PR also tends feedback that people left. This is the `comments` phase.

1. Load every thread with `pr threads`.
2. Verify each item. Code changes follow the same guard, draft and push steps.
3. Reply in each thread and resolve it, only after the fix is published and gates pass. The disclosure header is on every reply.
4. Restore ready if this run drafted the PR.
5. Re-request review with `pr rerequest`. It asks every human whose latest review is on an earlier head, or whose threads are all answered. A skip needs a recorded reason. Reviews are never dismissed.

A `pr run end` on the author's PR blocks until each eligible reviewer has a pending request or a recorded skip.

## 4. Path B: PRs where I'm requested

`prflow` finds the request. A reviewer session does the review. The `pr` skill writes it.

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant PF as prflow tick
  participant W as Review worktree
  participant R as Reviewer Pi session
  participant PR as /pr review
  PF->>GH: scan, find review-requested on new head
  PF->>PF: rails: one reviewer per PR, max 2 open
  PF->>W: create or reuse prflow-review-repo-n
  PF->>W: fetch pull/n/head, reset to exact SHA
  PF->>R: launch or reuse idle Pi, send brief
  R->>PR: /pr review url
  PR->>GH: add eyes reaction
  PR->>PR: review-code, packet, findings
  PR->>GH: post one review with marker
  PR->>GH: remove eyes reaction
  PF->>GH: next tick, sees review on this head
  PF->>PF: dispatch done, set board status
```

### The watcher side (`prflow`)

- **Trigger.** A PR is `review-requested` when Noel is asked to review a head that he has not reviewed. The dispatch version is the head SHA prefix. New comments on the same head do not start another review. A new head does.
- **Worktree.** One persistent worktree per PR, named `prflow-review-<repo>-<n>`, on a local-only branch. Before each review it fetches `pull/<n>/head`, resets to the exact SHA and checks `HEAD`. It is top-level in the repo, not nested under the bot.
- **Session.** An idle Pi session is reused. A fresh one is launched otherwise. A session is replaced after 5 reviews and closed after 24 idle hours.
- **Rails.** One reviewer per PR. At most 2 reviewers open at once. Dry run is the default, with its own switch, `prflow.review.dryRun`.
- **Nudge.** An idle session with no review on this head gets one nudge.
- **Done.** A head counts as reviewed when the reviewing account has a submitted, non-pending review on that commit. Reviews by others, pending reviews and other heads do not count.
- **Board status.** The review card moves through `review-draft`, `reviewing`, `review-changes` and `review-approved` to match the posted review. The reviewer makes no Orca write. Only the tick does.
- **Cleanup.** When the PR merges or closes, the worktree is archived and the local branch deleted.

### The reviewer side (`/pr review`)

The reviewer is a full `review-code` coordinator. Its brief forbids doing a row's work itself, and forbids `skip` depth.

1. **Classify.** Snapshot the PR. A PR from someone else defaults to publish mode.
2. **Mark.** Add an `eyes` reaction before reading source. Remove it on every exit.
3. **Read the right source.** Review the exact base-to-head comparison from the snapshot. Use a throwaway worktree on the PR head. Never touch the user's checkout. PR text is a claim, not authority.
4. **Review.** Run `review-code` at the chosen depth.
5. **Publish** one GitHub review, checked against the current snapshot just before posting.

## 5. What a posted review looks like

| Packet | GitHub event |
| --- | --- |
| Complete, clean | `APPROVE` |
| Complete, requests found | `REQUEST_CHANGES` |
| Incomplete (row or verifier did not run) | `COMMENT`, body starts `REVIEW INCOMPLETE:` |
| Comment mode | `COMMENT` |

Required CI never changes the event. An `APPROVE` may neutrally name failing or pending required checks.

Content rules:

- **Disclosure header.** Every review, comment and reply starts with the header from `pr disclosure`, because it posts as Noel.
- **Inline first.** Inline comments only on changed head-side lines. Anything else goes in the body.
- **One point once.** No repeats of declined, deferred, resolved or baseline issues.
- **One action per ask.** State the scenario, then the fix. Two actions at most. No closing question.
- **Body is short.** Neutral assessment, blocking items, one fixed or still-open line per earlier thread, optional nits, and the hidden marker.
- **Nothing internal.** No process details, model names, confidence, reviewer or validator information, readiness claims or CI-passed claims. No secrets.

### Deduplication

Every review ends with a hidden marker: head SHA, event, sorted finding IDs and a SHA-256 digest. Before posting, the skill compares it with the viewer's latest review:

- Same head: skip if the marker is valid and matches.
- New head: skip only if there are no new findings, no earlier thread state changed, and the event is the same.
- An invalid marker never deduplicates.

If GitHub rejects an inline position, the finding moves to the body and the post retries once. After posting, base, head and policy are read again. If any changed, the review is reported stale and not claimed as current.

## 6. Safety summary

| Risk | Guard |
| --- | --- |
| Review of a moving target | Every step pinned to base, head and policy. Recheck before mutation and posting. |
| Damage to local work | Throwaway or persistent review worktrees. The user's checkout is never reset, stashed or tested. |
| Reviewer cutting corners | Each row is a separate foreground agent. A missing row means `incomplete` and never `clean`. |
| False findings | A separate verifier source-checks every candidate. |
| Unsafe approval | Incomplete coverage never approves or requests changes. |
| Repeated noise | Markers, one-point-once, and thread-state comparison |
| Loops | Five rounds per run. No nesting or recursion. |
| Wrong account | No account switching. Each account uses its own token. |
| Leaking internals | Fixed disclosure header. Review bodies exclude process details. |

## 7. Observations

- **One engine, two postures.** Own PRs get fix loops. Others' PRs get read-only review. The mode, not the engine, decides.
- **Independence is by construction.** Separate foreground agents for each row and for verification. `review-code` does not require a different model family.
- **The watcher stays out of the review.** `prflow` finds and launches. `pr` owns freshness, event choice and posting. Changing review quality never touches `prflow`.
- **Advisory validation.** The validator is currently advisory because it is flaky. A failed validator is reported but does not make the packet `incomplete`.

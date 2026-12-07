# Skills system: layers by composition

Part of the engineering-system report set. It covers only `skills/` and sorts the 47 skills by what they call. A skill sits one layer above the highest layer it invokes. Read it bottom-up: each layer is built from the one below.

For the repo, install and Pi delegation context, see [engineering-system.md](engineering-system.md).

## 1. How the layers were derived

- Source: every `SKILL.md` and its `references/*.md`.
- An edge `A -> B` means A names B by backticked skill name or `/B` command, for example "run `/pr review`" or "use the `playwright-cli` skill".
- Pointers like "for exploits, use `security`" are routing hints. They are kept out of the layering when they point upward, which removes the cycles (`complexity` and `refactor`, `bugs` and `verification`, `visual-capture` and `pr`, `new-app`, `new-repo` and `orca-repo`).
- Layer = 1 + the highest layer a skill invokes. Skills with no outgoing edge are layer 1.

## 2. The stack

```mermaid
flowchart BT
  L0["L0 Substrate (not skills)<br/>agents/ roles, harness/ config, lib/ shared TS, install.sh"]
  L1["L1 Primitives<br/>call no other skill: voice, methods, tool wrappers, scope, security"]
  L2["L2 Frameworks and analyzers<br/>bluf, prep, write-docs, bugs, refactor, verification, risk-review"]
  L3["L3 Operations<br/>git, build, visual-capture, agent-browser, new-app, worktree-env"]
  L4["L4 Workflows<br/>review-code, pr"]
  L5["L5 Pipeline<br/>idea-to-pr"]
  L6["L6 Autonomy<br/>handoff, prflow, repo-sync, orca-orchestrator, orca-task-status"]
  L0 --> L1 --> L2 --> L3 --> L4 --> L5 --> L6
```

| Layer | Skills | Count |
| --- | --- | --- |
| L1 | `concise`, `terse`, `ste`, `deslop`, `ask-a-pro`, `observation-impact-question`, `scope`, `security`, `planning`, `scrutiny`, `egm`, `flow-design`, `reflect`, `context-engineering`, `durable`, `playwright-cli`, `chrome-devtools-cli`, `typesafe-ai`, `issue-create`, `prototype` | 20 |
| L2 | `bluf`, `prep`, `before-after-bridge`, `grow`, `write-docs`, `jev-ultrafast`, `bugs`, `complexity`, `refactor`, `verification`, `risk-review` | 11 |
| L3 | `git`, `build`, `visual-capture`, `agent-browser`, `worktree-env`, `new-app`, `new-repo`, `orca-repo` | 8 |
| L4 | `review-code`, `pr` | 2 |
| L5 | `idea-to-pr` | 1 |
| L6 | `handoff`, `prflow`, `repo-sync`, `orca-orchestrator`, `orca-task-status` | 5 |

## 3. L1 primitives

These call no other skill. They split by purpose.

| Group | Skills | Job |
| --- | --- | --- |
| Voice and format | `concise`, `terse`, `ste`, `deslop`, `ask-a-pro`, `observation-impact-question` | Control how output reads or sharpen a prompt |
| Method | `planning`, `scrutiny`, `egm`, `flow-design`, `reflect`, `context-engineering`, `scope` | A way of working, producing a plan, packet or decision |
| Analysis | `security` | Trace attacker input to dangerous sinks |
| Tool wrappers | `playwright-cli`, `chrome-devtools-cli`, `typesafe-ai`, `durable`, `issue-create`, `prototype` | Drive one external tool or CLI |

`scope` is the most reused primitive. `git` and the review skills use it to resolve the diff base, and `/pr info` supplies it for PRs.

## 4. L2 frameworks and analyzers

L2 skills combine primitives or draw on each other for evidence. Two families:

```mermaid
flowchart LR
  subgraph Writing["Writing frameworks"]
    concise --> bluf
    bluf --> prep
    bluf --> bba["before-after-bridge"]
    prep --> grow
    bluf --> grow
    bluf --> wd["write-docs"]
    deslop --> wd
    terse --> wd
  end
  subgraph Quality["Code analyzers"]
    complexity -->|"measurement evidence"| refactor
    bugs -->|"source findings"| rr["risk-review"]
    refactor -->|"design findings"| rr
    security -->|"security row"| rr
    verification -->|"claim proof"| rr
  end
  typesafe-ai --> jev["jev-ultrafast"]
```

- **Writing frameworks** layer message structures. `bluf` builds on `concise`. `prep`, `grow` and `before-after-bridge` build on `bluf`. `write-docs` adds `deslop` and `terse`.
- **Analyzers** each look at one thing: defects (`bugs`), design (`refactor`), function size (`complexity`), proof of a claim (`verification`). `risk-review` merges their output into one packet.
- `jev-ultrafast` adds a pinned browser agent on top of `typesafe-ai`.

## 5. L3 operations

L3 skills do one concrete operation by calling L1 and L2 skills.

| Skill | Calls | Operation |
| --- | --- | --- |
| `git` | `scope`, `/pr info` | Branches, worktrees, commits, rebases, conflicts |
| `build` | `complexity`, `git` | One-pass implementation from a plan, then validation |
| `visual-capture` | `playwright-cli`, `before-after-bridge`, `/pr screenshots` | Screenshots and video as PR evidence |
| `agent-browser` | `playwright-cli`, `jev-ultrafast`, `typesafe-ai`, `visual-capture` | Headless browser checks and visual diffs |
| `worktree-env` | `git` | Idempotent worktree bootstrap |
| `new-app` | `scrutiny`, `planning`, `git`, `new-repo` | Scaffold a local project |
| `new-repo` | `new-app`, `orca-repo`, `worktree-env` | Create the GitHub repo and policy |
| `orca-repo` | `new-app`, `new-repo` | Register a repo in Orca |

## 6. L4 workflows

Two skills run a multi-step process with gates.

```mermaid
flowchart TD
  RC["review-code"] --> RR["risk-review packet"]
  RC --> RF["refactor --report"]
  RC --> CX["complexity --full"]
  RC --> SEC["security"]
  RC --> BG["bugs"]
  RC --> VER["verification (validator)"]
  RC --> SCR["scrutiny contract"]
  PR["pr lifecycle"] --> GIT["git: rebase, conflicts"]
  PR --> RC
  PR --> VER2["verification"]
  PR --> VC["visual-capture"]
  PR --> Scripts["pr.ts CLI + lib/pr-state"]
```

- `review-code` produces one source-verified packet. It dispatches quality, refactor, security and bug review in separate contexts and merges them.
- `pr` owns one PR end to end, in phases: create, publish, describe, sync, CI, review, threads, verify, ready, merge. Review depth (`light`, `standard`, `deep`) decides which analyzers run. A TypeScript CLI holds the deterministic rules, so the skill text stays short.

## 7. L5 pipeline

`idea-to-pr` is the only skill that carries an idea from request to review-ready PR. It sequences methods, operations and workflows and tracks state in a handoff packet.

```mermaid
flowchart LR
  A["1 Triage"] --> B["2 Discovery<br/>scrutiny"]
  B --> C["3 Planning<br/>planning"]
  C --> D["4 Build<br/>flow-design, build,<br/>playwright-cli, visual-capture"]
  D --> E["review-code fix"]
  E --> F["git commit, pr"]
  F --> G["5 Close-out<br/>reflect"]
```

Each stage hands the next only a compact packet and artifact paths, so no stage re-discovers settled facts. Review and fix rounds are capped at five by `pr`.

## 8. L6 autonomy

L6 skills run without a person in the loop. They schedule, dispatch and watch the lower layers.

```mermaid
flowchart TD
  Orch["orca-orchestrator<br/>scheduled bot runbook"] --> PF["prflow<br/>classify PRs, dispatch"]
  Orch --> RS["repo-sync<br/>fast-forward main checkouts"]
  Orch --> HO["handoff"]
  PF --> HO
  HO -->|"new Pi session in new worktree"| I2P["idea-to-pr"]
  PF -->|"brief to session"| PR["pr"]
  PF --> RC["review-code"]
  RS --> GIT["git"]
  OTS["orca-task-status<br/>card status per response"] -.->|"shared rule: lib/pr-state"| PF
```

| Skill | Role |
| --- | --- |
| `orca-orchestrator` | Scheduled bot. A cheap precheck decides whether to start an agent run, then the runbook reports and moves PR work forward. |
| `prflow` | Watches PRs and worktrees across accounts, keeps a ledger, and hands work to Pi sessions that run `pr`. |
| `repo-sync` | Fast-forwards clean main checkouts. |
| `handoff` | Starts a standalone session in a new worktree that runs `idea-to-pr`. |
| `orca-task-status` | Keeps the agent's board card current. It shares the PR column rule with `prflow`. |

## 9. Observations

- **F1 Depth sits in a few skills.** `pr`, `review-code` and `idea-to-pr` hold most composition. `build`, `planning` and `git` stay narrow on purpose.
- **F2 Most skills are leaves.** 20 of 47 call nothing. They are the reusable base, and changing one is the cheapest, widest-reaching edit.
- **F3 Cycles exist at L3.** `new-app`, `new-repo` and `orca-repo` name each other. They are a setup trio and could share one parent.
- **F4 The code-quality cluster is mutually linked.** `bugs`, `refactor`, `verification` and `risk-review` point at each other. This is routing, but it makes the layer boundary between L2 analyzers and L4 workflows depend on how `review-code` calls them.

# Skills system

The skills repo holds 47 skills. This report sorts them by what they call. A skill sits one layer above the highest layer it invokes, so each layer builds on the one below. Context: [engineering-system.md](engineering-system.md).

An edge means one skill names another by backticked name or `/command`. Upward routing hints are ignored so the layers have no cycles.

## 1. The stack

```mermaid
flowchart BT
  L0["L0 Substrate (not skills)<br/>agents, harness config, shared TS, install.sh"]
  L1["L1 Primitives<br/>call no other skill"]
  L2["L2 Frameworks and analyzers"]
  L3["L3 Operations"]
  L4["L4 Workflows<br/>review-code, pr"]
  L5["L5 Pipeline<br/>idea-to-pr"]
  L6["L6 Autonomy<br/>handoff, prflow, repo-sync,<br/>orca-orchestrator, orca-task-status"]
  L0 --> L1 --> L2 --> L3 --> L4 --> L5 --> L6
```

| Layer | Role | Examples | Count |
| --- | --- | --- | --- |
| L1 | Voice, methods, tool wrappers | `concise`, `ste`, `planning`, `scrutiny`, `scope`, `security`, `playwright-cli` | 20 |
| L2 | Message structures and code analyzers | `bluf`, `write-docs`, `bugs`, `refactor`, `verification`, `risk-review` | 11 |
| L3 | One concrete operation | `git`, `build`, `visual-capture`, `worktree-env`, `new-repo` | 8 |
| L4 | Multi-step process with gates | `review-code`, `pr` | 2 |
| L5 | Idea to review-ready PR | `idea-to-pr` | 1 |
| L6 | Runs without a person | `handoff`, `prflow`, `repo-sync`, `orca-orchestrator`, `orca-task-status` | 5 |

## 2. Layers in brief

**L1 primitives.** The reusable base. Four groups: voice and format, methods that produce a plan or decision, one security analysis, and wrappers for single external tools. `scope` is the most reused: it fixes the diff base for the git and review skills.

**L2 frameworks and analyzers.** Writing frameworks stack on each other. Analyzers each examine one thing (defects, design, function size, proof of a claim), and `risk-review` merges their output into one packet.

```mermaid
flowchart LR
  subgraph Writing["Writing frameworks"]
    concise --> bluf
    bluf --> prep
    bluf --> bba["before-after-bridge"]
    bluf --> grow
    bluf --> wd["write-docs"]
    deslop --> wd
    terse --> wd
  end
  subgraph Quality["Code analyzers"]
    complexity -->|"measurements"| refactor
    bugs -->|"defects"| rr["risk-review"]
    refactor -->|"design"| rr
    security -->|"security row"| rr
    verification -->|"claim proof"| rr
  end
  typesafe-ai --> jev["jev-ultrafast"]
```

**L3 operations.** Each skill does one job by calling L1 and L2: commit and branch work, one-pass build, screenshots as PR evidence, worktree bootstrap, repo setup.

**L4 workflows.**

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
  PR --> Scripts["pr CLI + lib/pr"]
```

`review-code` runs the analyzers in separate contexts and merges them into one source-verified packet. `pr` owns one PR end to end and uses a TypeScript CLI for its deterministic rules. See [pr-and-prflow.md](pr-and-prflow.md).

**L5 pipeline.** `idea-to-pr` sequences triage, discovery, planning, build, review and close-out. Each stage hands the next a compact packet and artifact paths.

```mermaid
flowchart LR
  A["1 Triage"] --> B["2 Discovery<br/>scrutiny"]
  B --> C["3 Planning<br/>planning"]
  C --> D["4 Build<br/>flow-design, build,<br/>playwright-cli, visual-capture"]
  D --> E["review-code fix"]
  E --> F["git commit, pr"]
  F --> G["5 Close-out<br/>reflect"]
```

**L6 autonomy.**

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

These skills schedule, dispatch and watch the lower layers. `orca-task-status` keeps each agent's board card current and shares one column rule with `prflow`.

## 3. Observations

- **Depth sits in three skills.** `pr`, `review-code` and `idea-to-pr` hold most composition.
- **Most skills are leaves.** 20 of 47 call nothing. Editing one is the cheapest change with the widest reach.
- **Cycles exist.** `new-app`, `new-repo` and `orca-repo` name each other, and the code-quality skills point at each other. These are routing hints, not layering.

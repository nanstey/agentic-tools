# Skills system

The skills repo holds 47 skills. This report sorts them on two axes. Context: [engineering-system.md](engineering-system.md).

- **Bucket** is the purpose: agent harness, development, writing or tools.
- **Layer** is the composition depth. A skill sits one layer above the highest layer it invokes. L1 skills call no other skill.

An edge means one skill names another by backticked name or `/command`. Upward routing hints are ignored so the layers have no cycles.

## 1. Buckets and layers

| Layer | Agent harness | Development | Writing | Tools |
| --- | --- | --- | --- | --- |
| L1 Primitives | `reflect`, `context-engineering`, `durable`, `flow-design` | `scope`, `security`, `planning`, `scrutiny`, `egm`, `issue-create`, `prototype` | `concise`, `terse`, `ste`, `deslop`, `ask-a-pro`, `observation-impact-question` | `playwright-cli`, `chrome-devtools-cli`, `typesafe-ai` |
| L2 Frameworks and analyzers | | `bugs`, `complexity`, `refactor`, `verification`, `risk-review` | `bluf`, `prep`, `before-after-bridge`, `grow`, `write-docs` | `jev-ultrafast` |
| L3 Operations | `orca-repo` | `git`, `build`, `worktree-env`, `new-app`, `new-repo` | | `visual-capture`, `agent-browser` |
| L4 Workflows | | `review-code`, `pr` | | |
| L5 Pipeline | | `idea-to-pr` | | |
| L6 Autonomy | `handoff`, `orca-orchestrator`, `orca-task-status` | `prflow`, `repo-sync` | | |
| Total | 8 | 22 | 11 | 6 |

Development is the largest bucket and the only one that reaches L4 to L5. Writing and tools stay shallow: they are reusable parts that development and the harness call.

`prflow` and `repo-sync` are in development because they keep PRs and checkouts moving. They also depend on Orca, so they border the agent harness.

## 2. How the buckets connect

Within a bucket, skills build upward. Across buckets, development calls the other three.

```mermaid
flowchart BT
  subgraph W["Writing"]
    W1["L1 concise, terse, ste, deslop"] --> W2["L2 bluf, prep, grow,<br/>before-after-bridge, write-docs"]
  end
  subgraph T["Tools"]
    T1["L1 playwright-cli, chrome-devtools-cli,<br/>typesafe-ai"] --> T2["L2 jev-ultrafast"]
    T1 --> T3["L3 visual-capture, agent-browser"]
  end
  subgraph D["Development"]
    D1["L1 scope, planning, scrutiny, security"] --> D2["L2 bugs, refactor, complexity,<br/>verification, risk-review"]
    D2 --> D3["L3 git, build, worktree-env, new-app, new-repo"]
    D3 --> D4["L4 review-code, pr"]
    D4 --> D5["L5 idea-to-pr"]
    D5 --> D6["L6 prflow, repo-sync"]
  end
  subgraph H["Agent harness"]
    H1["L1 reflect, flow-design,<br/>context-engineering, durable"] --> H3["L3 orca-repo"]
    H3 --> H6["L6 handoff, orca-orchestrator,<br/>orca-task-status"]
  end
  W2 -.->|"reports, docs"| D4
  T3 -.->|"UI evidence"| D4
  D6 --> H6
  H6 -->|"new session runs"| D5
  H1 -.->|"close-out"| D5
```

## 3. The buckets

**Agent harness.** Skills for the agent runtime and Orca.
- L1: how agents learn and are designed (`reflect`, `context-engineering`, `flow-design`) and the Durable engine CLI.
- L3: `orca-repo` registers a repo in Orca.
- L6: `handoff` starts a session in a new worktree. `orca-orchestrator` runs the scheduled bot. `orca-task-status` keeps each agent's board card current.

**Development.** Skills that plan, build, review and ship code.
- L1: methods and analysis. `scope` fixes the diff base and is the most reused primitive. `planning`, `scrutiny` and `egm` shape what to build.
- L2: analyzers for defects, design, function size and proof of a claim. `risk-review` merges them into one packet.
- L3: one operation each: branches and commits, one-pass build, worktree bootstrap, new project and repo setup.
- L4 to L5: the core workflows.

```mermaid
flowchart TD
  I2P["idea-to-pr<br/>triage, discovery, planning, build, close-out"] --> PR["pr<br/>one PR, end to end"]
  I2P --> RC["review-code"]
  PR --> RC
  RC --> A["risk-review, refactor, complexity,<br/>security, bugs, verification"]
  PR --> G["git, verification, visual-capture"]
```

`review-code` runs the analyzers in separate contexts and merges them into one source-verified packet. `pr` owns one PR end to end (see [pr-and-prflow.md](pr-and-prflow.md)). `idea-to-pr` carries an idea to a review-ready PR, passing a compact packet between stages.
- L6: `prflow` watches all PRs and `repo-sync` fast-forwards clean main checkouts.

**Writing.** Voice and message shape.
- L1: how output reads (`concise`, `terse`, `ste`, `deslop`) and prompt or feedback helpers.
- L2: message structures built on `bluf`: `prep`, `grow`, `before-after-bridge`. `write-docs` adds `deslop` and `terse`.

**Tools.** Wrappers around single external tools.
- L1: browser CLIs and the Jev SDK guide (`typesafe-ai`).
- L2 to L3: `jev-ultrafast` adds a browser agent. `agent-browser` and `visual-capture` produce headless checks and PR screenshots.

## 4. Observations

- **Development holds the depth.** `pr`, `review-code` and `idea-to-pr` carry most composition.
- **Writing and tools are leaves.** 15 of the 17 skills in these two buckets sit at L1 or L2. Editing one is the cheapest change with the widest reach.
- **The harness bucket is thin and wide.** It has few skills, but `handoff` and `orca-orchestrator` start the others.
- **Cycles exist.** `new-app`, `new-repo` and `orca-repo` name each other, and the code-quality skills point at each other. These are routing hints, not layering.

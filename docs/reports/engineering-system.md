# Engineering system overview

Noel sets intent. A layered system turns it into a merged pull request (PR). Noel approves and merges.

Related reports: [skills-system.md](skills-system.md), [pi-harness.md](pi-harness.md), [pr-and-prflow.md](pr-and-prflow.md), [code-review.md](code-review.md), [bots.md](bots.md).

## 1. The layers

| Layer | Owns | Lives in |
| --- | --- | --- |
| GitHub | PR state, reviews, checks, threads | `noelcf` (work) and `nanstey` (personal) accounts |
| Skills repo | Behavior, rules, small CLIs, agent profiles, harness config | `nanstey/agentic-tools` |
| Pi | The agent: skills, delegation, model choice, memory | `~/.pi/agent` |
| Orca | Worktrees, status board, sessions, messaging, schedules | Orca app and `orca` CLI |
| Bots | Standing jobs with their own memory (Pingu, Stripes) | `~/.orca/bots/<name>` |

```mermaid
flowchart TB
  Bots["Bots: Pingu, Stripes<br/>watch, route, nudge"] -->|"drive"| Orca["Orca<br/>worktrees, board, sessions"]
  Orca -->|"launches"| Pi["Pi<br/>agent harness"]
  Pi -->|"loads"| Skills["Skills repo<br/>playbooks + CLIs"]
  Skills -->|"reads and writes via gh"| GH["GitHub<br/>source of truth"]
  GH -.->|"state changes"| Bots
```

Each layer uses only the layer below it. GitHub state flows back up, so everything above GitHub is derived from it.

## 2. The loop

1. Noel gives a task. `handoff` creates an Orca worktree and starts a Pi session.
2. The session runs `idea-to-pr`: triage, discovery, plan, build, review, commit.
3. The `pr` skill takes the PR through CI, review and feedback until it is ready.
4. Bots watch every PR and send the next step to the session that owns it.
5. Noel reviews and merges.

```mermaid
flowchart LR
  Task["Task"] --> WT["Worktree + Pi session"] --> I2P["idea-to-pr"] --> PR["PR lifecycle"] --> Merge["Noel merges"]
  Bots["Bots"] -.->|"nudge, set board column"| WT
  PR --> GH["GitHub"] -.->|"PR state"| Bots
```

The Orca board column is derived from PR facts, not typed by hand. Details: [skills-system.md](skills-system.md) and [pr-and-prflow.md](pr-and-prflow.md).

## 3. Bots

Bots are scheduled Pi agents in Orca. Each has an identity file, a memory file of dated policy lines, and automation prompts. They coordinate. They do not write application code.

| Bot | Job |
| --- | --- |
| Pingu | Watches all PRs and sends each one's session the next step. Reports only what needs Noel. |
| Stripes | Keeps the widget-refresh project record current and hands its tasks to worker sessions. |

A cheap precheck script runs before each tick and starts an agent run only when something changed. When nothing needs Noel, the bot stays silent. The PR logic that Pingu runs is in [pr-and-prflow.md](pr-and-prflow.md).

```mermaid
flowchart TB
  Noel(("Noel")) -->|"intent, approvals, merges"| Bots
  subgraph Bots
    Pingu["Pingu: all PRs"]
    Stripes["Stripes: widget-refresh tasks"]
  end
  Bots -->|"nudge, handoff"| Sess["Pi sessions in worktrees"]
  Sess -->|"/pr lifecycle"| GH["GitHub"]
  GH -->|"PR facts"| Bots
  Bots -->|"Needs you items"| Noel
```

## 4. Authority

Noel keeps irreversible decisions. Bots keep the toil.

| Action | Owner |
| --- | --- |
| Merge | Noel, or an explicit `/pr merge` under its gates |
| Blocked or Paused cards | Manual only |
| Product decisions, spend, access | Bot raises a `Needs you` item |
| Secrets | Never stored in memory. A per-account `GH_TOKEN` selects the identity. |

## 5. Why it works

- **GitHub is the source of truth.** Columns, classifications and reports recompute each tick, so bots recover from crashes.
- **Policy lives in files.** Skills define behavior. Config defines scope. Memory records Noel's decisions. A behavior change is a PR.
- **Cheap watchers, expensive workers.** Prechecks gate model runs.
- **One owner per PR.** One Pi session handles a PR. Bots message it and do not start a second.
- **Independent verification.** A reviewer from the other model family checks work before a PR is ready.
- **Safe by default.** Each bot side effect has its own switch and limits. See [pr-and-prflow.md](pr-and-prflow.md).

## 6. Risks

- **Bot overlap.** Pingu and Stripes can both nudge one session.
- **Local state.** The `prflow` ledger, feed state and bot memory are local files. GitHub and the repo recover the rest.
- **Unversioned config.** The shared `config.json` is edited by hand and is not under version control.
- **Hardcoded paths.** Some precheck scripts pin node and checkout paths.

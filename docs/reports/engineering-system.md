# How Noel does engineering work: skills + Pi + GitHub + Orca + bots

Written by Pingu, 2026-12-07, from the live setup on this machine. Sources: `~/Code/nanstey/skills` (the skills repo), `~/.pi/agent`, `~/.orca/bots/{pingu,stripes}`, `~/.config/agentic-tools/config.json`, and each bot's `MEMORY.md`.

## 1. Summary

Noel does not write most code in a chat. He sets intent, and a layered system moves it to a merged PR:

1. **Skills repo** holds all behavior as portable `SKILL.md` playbooks plus small TypeScript CLIs (`prflow`, `repo-sync`, `pr`, `orca-task-status`).
2. **Pi** is the agent harness that loads those skills, with role-based subagents, model policy, memory, and fallbacks.
3. **GitHub** is the source of truth for PR state. Everything else is derived from it.
4. **Orca** is the workspace layer: one worktree per task, a status board, terminals, agent sessions, chats, automations, and a CLI that lets agents message each other.
5. **Bots** (Pingu, Stripes) are scheduled Pi agents inside Orca. They watch, route, and nudge. They do not write application code.

The loop: **idea → worktree + Pi session → idea-to-pr → PR lifecycle → bots keep it moving → Noel approves/merges.**

## 2. The layers

```mermaid
flowchart TB
  subgraph L5["Layer 5 - Bots (scheduled, own memory)"]
    Pingu["Pingu<br/>PR orchestrator"]
    Stripes["Stripes<br/>tiger-team-sync / widget-refresh"]
  end
  subgraph L4["Layer 4 - Orca (workspace + coordination)"]
    WT["Worktrees + board columns"]
    Term["Terminals / agent sessions"]
    Auto["Automations (cron + precheck)"]
    CLI["orca CLI: orchestration send, worktree set, bot item"]
  end
  subgraph L3["Layer 3 - Pi (agent harness)"]
    Roles["Role subagents: scout, researcher, planner, worker, reviewer"]
    Policy["Model tiers + cross-family review"]
    Ext["Extensions: memory, intercom, fallback, Jev, auth profiles"]
  end
  subgraph L2["Layer 2 - Skills repo (nanstey/skills)"]
    Skills["SKILL.md playbooks"]
    Tools["TS CLIs: prflow, repo-sync, pr, task-status"]
    Cfg["Shared config.json + harness config"]
  end
  subgraph L1["Layer 1 - GitHub (truth)"]
    PRs["PRs, reviews, checks, threads"]
  end

  L5 -->|"runs skills, drives"| L4
  L4 -->|"launches"| L3
  L3 -->|"loads (symlink)"| L2
  L2 -->|"reads/writes via gh"| L1
  L1 -.->|"state changes feed ticks"| L5
```

| Layer | What it owns | Where it lives |
| --- | --- | --- |
| GitHub | PR state, reviews, CI, threads, native stacks | `noelcf` (work) and `nanstey` accounts |
| Skills repo | Behavior, rules, CLIs, agent profiles, harness config | `~/Code/nanstey/skills` |
| Pi | Running the agent, delegation, model choice, memory | `~/.pi/agent` |
| Orca | Worktrees, board, sessions, messaging, schedules | Orca app + `orca` CLI |
| Bots | Standing jobs, policies, per-bot memory | `~/.orca/bots/<name>` |

## 3. Skills repo

The repo is the single place behavior is defined. `install.sh` symlinks every `skills/<category>/<name>` into `~/.pi/agent/skills/`, so an edit in the repo is live in every session. Agent profiles and harness config (`harness/pi/*`) are copied, not linked.

```mermaid
flowchart LR
  Repo["nanstey/skills<br/>skills/ agents/ harness/ lib/ install/"]
  Repo -->|"install.sh symlink"| PiSkills["~/.pi/agent/skills/*"]
  Repo -->|"install.sh copy"| Agents["~/.pi/agent/agents/*.md"]
  Repo -->|"install.sh copy"| Harness["settings, subagents.json, APPEND_SYSTEM.md"]
  Repo --> Lib["lib/: pr-state, accounts, config, blocked<br/>shared by skill scripts"]
  Cfg["~/.config/agentic-tools/config.json<br/>accounts, prflow, repoSync, orchestrator, taskStatus"] --> Tools["prflow / repo-sync / tick.ts / task-status"]
  Lib --> Tools
```

Skill categories (the catalog is 50+ skills):

| Category | Skills |
| --- | --- |
| `workflow` | `idea-to-pr`, `planning`, `build`, `flow-design`, `review-code`, `egm`, `prflow`, `repo-sync` |
| `dev` | `pr` (full PR lifecycle), `git` |
| `agent` | `handoff`, `orca-orchestrator`, `orca-task-status`, `scope`, `reflect`, `durable`, `context-engineering` |
| `code-quality` | `bugs`, `security`, `refactor`, `complexity`, `risk-review`, `verification`, `scrutiny` |
| `env` | `new-app`, `new-repo`, `orca-repo`, `worktree-env` |
| `tools` / `visual` | `playwright-cli`, `agent-browser`, `chrome-devtools-cli`, `jev-ultrafast`, `typesafe-ai`, `prototype`, `visual-capture` |
| `writing` | `concise`, `terse`, `bluf`, `deslop`, `ste`, `write-docs`, and others |
| `issues` | `issue-create` |

Design rules visible in the repo:

- Skills are portable and repo-agnostic. Repo-specific rules go in the target repo's `AGENTS.md`.
- Skills that need deterministic behavior ship a TypeScript CLI with pure classification logic and I/O behind a `Deps` interface (prflow, repo-sync, pr).
- One shared config file serves all CLIs. Dry-run flags gate each side effect, and Noel turned them off one at a time (worktree sync, dispatch, review).
- Skills improve themselves. `reflect` and the `improve` prompt turn session friction into skill PRs. Many MEMORY lines are policy changes made this way (e.g. PR #199, #235).

## 4. Pi: roles, models, review

Pi loads the skills and adds the delegation layer. The main session coordinates and verifies. Substantive work goes to role subagents.

```mermaid
flowchart LR
  Main["Main session<br/>user's chosen model<br/>decompose, integrate, verify"]
  Main --> Scout["scout<br/>recon"]
  Main --> Researcher["researcher<br/>web / docs"]
  Main --> Planner["planner<br/>plan file"]
  Main --> Worker["worker<br/>implements"]
  Main --> Reviewer["reviewer<br/>read-only"]
  Jev["Jev classifier<br/>quick / standard / high / premium"] -.->|"tier"| Main
  Worker -->|"OpenAI family"| Reviewer
  Reviewer -->|"Anthropic family"| Verdict["Independent verdict"]
```

- **Tier routing.** One Jev classifier call picks a tier per spawn. A table maps role + tier to a model and thinking level. The main agent never auto-switches model.
- **Cross-family verification.** Workers run on OpenAI (`gpt-6-luna`). Reviewers of that work run on Anthropic, and the reverse. A child report is a claim until a reviewer from the other family checks it.
- **Extensions.** Observational memory, intercom (session-to-session messages), fallback models, auth profiles (Pingu runs on the `work` profile), web access, observability, Orca status/titlebar hooks.

## 5. Orca: workspace and coordination

Orca turns "a task" into a physical unit: a git worktree with a Pi session, a PR, and a board card.

```mermaid
flowchart LR
  Task["Task / idea"] --> WT["Orca worktree<br/>branch = short outcome name"]
  WT --> Session["Pi session<br/>runs idea-to-pr"]
  Session --> PR["GitHub PR"]
  PR --> Card["Board card"]
  Card --> C1["In Progress"] --> C2["In Review"] --> C3["Needs Attention"] --> C4["Done"]
  Card --> C5["Blocked / Paused (manual)"]
```

The board column is derived, not typed. One rule (`prColumn` in `lib/pr-state.ts`) is shared by `prflow` and `orca-task-status`:

| State | Column |
| --- | --- |
| Agent working, or open dispatch | In Progress |
| Merged, or approved + green + clean | Done |
| Failing check, DIRTY, changes requested, unanswered feedback | Needs Attention |
| Other open PR | In Review |
| No PR or draft, idle | unchanged |

Every Pi session inside a worktree runs `orca-task-status start` and `end` per response, so its own card stays current. After a merge, a clean worktree removes itself.

Orca's CLI is the control plane between agents: `orchestration send` (nudge a session), `worktree set` (column, comment, unread), `terminal list/send`, `bot item` (items a bot raises for Noel with a status like Needs you), and `automations`.

## 6. From idea to merge

`handoff` starts a task in a new worktree. The new session runs `idea-to-pr`, which chains the skills.

```mermaid
flowchart TB
  A["/handoff task"] --> B["New Orca worktree + standalone Pi session"]
  B --> C["idea-to-pr (autopilot or gated)"]
  C --> D["1 Triage: acceptance + risk"]
  D --> E["2 Discovery: scout(s)"]
  E --> F["3 Planning: planning skill writes plan file"]
  F --> G{"gated?"}
  G -->|yes| H["Noel approves plan"]
  G -->|no| I
  H --> I["4 Build: flow-design, build, QA, visual-capture"]
  I --> J["/review-code fix: quality, refactor, security"]
  J --> K["/git commit, then /pr"]
  K --> L["5 Close-out audit"]
```

`/pr` then owns the PR through its lifecycle. `pr next` evaluates the first unmet phase and the agent runs it.

```mermaid
flowchart LR
  P0["0 Resolve"] --> P1["1 Create"] --> P2["2 Publish"] --> P3["3 Describe"] --> P4["4 Sync<br/>rebase / restack"] --> P5["5 CI"] --> P6["6 Review"] --> P7["7 Threads"] --> P8["8 Verify"] --> P9["9 Ready"] --> P10["10 Merge<br/>(automerge only)"]
```

Guardrails: five-round budget per run, `forced` is never reported as clean, and reviews pin to exact base and head OIDs. Stacked PRs merge only through the async REST path.

## 7. Bots: the standing layer

Bots are Pi agents in an Orca chat, started by Orca automations. Each has `SOUL.md` (identity), `MEMORY.md` (dated one-line facts, details in `memory/<topic>.md`), and automation prompts. Noel's rules accumulate in memory, so a policy decided once persists.

### Pingu: PR orchestrator

```mermaid
sequenceDiagram
  participant Orca as Orca automation (every 10 min)
  participant Pre as tick.ts precheck
  participant Tools as repo-sync / prflow watch / prflow status
  participant Bot as Pingu run
  participant GH as GitHub
  participant S as PR Pi sessions
  participant N as Noel

  Orca->>Pre: precheck
  Pre->>Tools: run in parallel (150s cap)
  Tools->>GH: read PR + check state
  Tools-->>Pre: output
  alt feed empty
    Pre-->>Orca: exit 1, skip (no agent cost)
  else something new
    Pre-->>Orca: exit 0 + feed file
    Orca->>Bot: start run
    Bot->>Tools: prflow tick (classify, brief, sync columns)
    Bot->>S: send next step to idle session
    Bot->>Orca: set board column, unparent worktrees
    Bot-->>N: status-grouped report, or NO_REPLY
  end
```

Key properties:

- **Precheck first.** A cheap script decides if a run is worth starting. Most ticks cost nothing.
- **Schedules.** *Orchestrator tick* every 10 minutes. *Off Hours Tick* hourly, skipping Mon-Fri 08:00-17:59 Vancouver.
- **prflow classifier.** Each PR becomes one kind: `mergeable`, `ci`, `comments`, `behind`, `review-requested`, `cleanup`, `waiting`. Non-waiting kinds produce a brief that goes to the PR's existing Pi session, or launches one.
- **Reviews.** For review requests, prflow launches a reviewer session in a `prflow-review/<repo>-<n>` worktree. It posts through `/pr review`, which picks the event and dedups. Reviews of others' PRs may approve despite failing CI, naming the failing checks.
- **repo-sync.** Fast-forwards main checkouts only when clean, on default branch, and not ahead. It covers only the repos Noel listed.
- **Coordinates, never codes.** Code goes to Pi sessions in worktrees.

### Stripes: project-record bot

Stripes keeps `Checkfront/tiger-team-sync` (the widget-refresh record) current and drives Noel's tasks there. Three automations:

| Automation | Cadence | Does |
| --- | --- | --- |
| `noel-exec-sync` | 15 min weekdays, hourly off hours | Syncs task files to PR state, commits to tiger-team-sync, nudges sessions, adds reviewer, hands off tasks with no session |
| `m15-driver` | scheduled | Keeps `m15-*` sessions and Noel's widget-refresh-sandbox PRs moving. Enforces a one-session-at-a-time stack lock |
| `ready-work` | morning, read-only | Lists tasks that just became ready; `NO_REPLY` if nothing is new |

When Stripes gets task specs (`spec-T4xx.md`), it hands them to workers via `/handoff`, so tasks flow: **task file → Stripes → worktree session → PR → Stripes records back.**

### How the bots divide the world

```mermaid
flowchart TB
  Noel(("Noel"))
  Noel -->|"intent, approvals, merges"| Bots
  subgraph Bots
    Pingu["Pingu: all PRs, all repos<br/>(minus ignore list)"]
    Stripes["Stripes: widget-refresh tasks + sandbox PRs"]
  end
  Pingu -->|"nudge, set column"| Sess["Pi sessions in worktrees"]
  Stripes -->|"handoff, nudge"| Sess
  Sess -->|"/pr lifecycle"| GH["GitHub"]
  GH -->|"PR facts"| Pingu
  GH -->|"PR facts"| Stripes
  Stripes -->|"commit status"| TTS["tiger-team-sync repo"]
  Pingu -->|"merged PR: brief docs update"| Stripes
  Bots -->|"Needs you items"| Noel
```

Pingu's remit crosses bot lines: if a PR's session is idle with an obvious next step, Pingu prompts it, even in worktrees created under Stripes.

## 8. Safety and authority

Noel keeps the irreversible decisions. Bots keep the toil.

| Action | Who |
| --- | --- |
| Merge, approve, post reviews on own work | Noel, or an explicit `/pr merge` under its gates. Bots do not merge on their own. One exception is recorded: Stripes' M15 driver may merge after Bryce approves, with CLEAN status and recorded differences handled |
| Review of another person's PR | prflow reviewer session via `/pr review`; autoPost is on |
| Board `Done` | Only when the PR is approved, green, clean, or merged |
| Blocked / Paused cards | Never moved by tools; manual |
| Worktree archive | Automatic for merged PRs with clean trees, or only PR-body scratch drafts |
| Ignored repos | `orchestrator.ignore` and `repoSync.ignore` lists |
| Product decisions, spend, access, other people's work | Bot raises a `Needs you` item |
| Secrets | Never stored in memory; per-account `GH_TOKEN` selects the `nanstey` or `noelcf` identity |

Rails in prflow: `maxOpen=6` concurrent starts, a loop breaker, `maxAttempts`, and `review.maxConcurrent`. A dry-run flag exists for each side effect.

## 9. Account and repo map

| Account | Use | Notes |
| --- | --- | --- |
| `noelcf` | Work (Checkfront repos: booking-manager, booking-manager-classic, guest-widgets, widget-refresh-sandbox, tiger-team-sync) | Default `gh` account; Pingu's `work` Pi auth profile |
| `nanstey` | Personal and tooling (`skills`, `orca` fork, other repos) | Needs `GH_TOKEN=$(gh auth token --user nanstey)` to merge. prflow covers upstream `stablyai/orca` too |

## 10. What makes it work

- **Everything derives from GitHub.** Columns, classifications, and reports recompute each tick. There is little hand-maintained state, so bots recover from crashes.
- **Policy lives in files.** Skills define behavior, config defines scope, memory records Noel's decisions. Changing behavior means a PR to the skills repo.
- **Cheap watchers, expensive workers.** Prechecks gate agent runs. Only real changes wake a model.
- **One owner per PR.** One Pi session per PR, reused. Bots send it the next step instead of spawning a second.
- **Independent verification.** Cross-family review plus executed evidence (`verification`, QA) before a PR is called ready.
- **Silence by default.** Bots answer `NO_REPLY` when nothing needs Noel.

## 11. Risks and gaps seen

- **Bot overlap.** Pingu may prompt sessions Stripes' automations also drive. Stripes' prompts carve out scopes (m15 vs exec), but Pingu's rule is broad, so both may nudge one session.
- **Worktree lineage.** Worktrees created from a bot chat land under that bot and need an unparent step after each tick.
- **Two-machine-state dependency.** The ledger (`prflow.db`), feed state, and per-bot memory are local files. Losing this machine loses the ledger; the skills repo and GitHub recover everything else.
- **Config drift.** Many `config.json.bak-*` files show frequent hand edits to the shared config. A validated `config` command exists, but the file is not under version control.
- **Hardcoded paths.** Precheck scripts pin node and checkout paths (`off-hours-precheck.sh`). A `spec-portable-orchestrator` effort exists to remove them.

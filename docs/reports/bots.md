# Bots layer

Bots are standing Pi agents in Orca. They watch, decide the next step, and send it to the sessions that do the work. They never write application code. Context: [engineering-system.md](engineering-system.md), [pr-and-prflow.md](pr-and-prflow.md).

| Bot | Scope | Runs |
| --- | --- | --- |
| Pingu | All of Noel's PRs and review requests, across repos | Orchestrator tick, every 10 minutes in office hours and on a quieter off-hours schedule |
| Stripes | The widget-refresh project record and Noel's tasks in it | Task sync every 15 minutes in office hours and hourly after, an M15 driver, a morning ready-work check |

## 1. Anatomy of a bot

Each bot lives in `~/.orca/bots/<name>`.

| Part | Role |
| --- | --- |
| `SOUL.md` | Identity, scope, how it works, and what it never does |
| `MEMORY.md` | One dated line per fact, newest first. Longer notes go in `memory/`. |
| `AGENTS.md`, `CLAUDE.md`, `bot.json` | Written by Orca. Edits are replaced. |
| Automation prompts | The instructions each scheduled run follows |
| Scripts | Cheap checks that run before an agent does |

```mermaid
flowchart LR
  Sched["Orca schedule"] --> Pre{"Precheck:<br/>anything new?"}
  Pre -->|"no"| Skip["Skip, no agent cost"]
  Pre -->|"yes"| Run["Bot run<br/>reads SOUL, MEMORY, prompt"]
  Run --> Act["Send next steps to sessions,<br/>update boards and records"]
  Run --> Rep["Report to Noel,<br/>or NO_REPLY"]
```

Memory holds Noel's policies and decisions, not state. GitHub, the `prflow` ledger and the project files hold state, so a bot can lose its memory of a run and recover.

## 2. How every run works

1. **Precheck.** A script reads the world and writes a feed. An empty feed skips the run, so most ticks cost nothing.
2. **Read memory.** The run loads policies first. They override the prompt's defaults.
3. **Diagnose.** The bot checks the facts: PR state, session state, failures.
4. **Act.** It sends the next step to the session that owns the work. It does not edit code.
5. **Escalate.** Only a product decision, spend, access, or a change to someone else's work goes to Noel, as a `Needs you` item.
6. **Report.** One line per item, grouped by what needs Noel first. Nothing to say means exactly `NO_REPLY`.

## 3. Pingu: the orchestrator

Pingu runs the `orca-orchestrator` skill. The skill defines the precheck, the runbook and the report.

```mermaid
flowchart TD
  Pre["Precheck<br/>repo-sync, prflow watch, prflow status"] -->|"feed"| Run["Pingu run"]
  Run --> Tick["prflow tick<br/>classify, dispatch, review, sync board"]
  Run --> Diag["Diagnose stalled dispatches"]
  Run --> Docs["Brief project-docs session<br/>after merged PRs"]
  Tick --> S["PR Pi sessions"]
  Tick --> RV["Reviewer sessions"]
  Run --> Rep["Report grouped by status"]
```

- **Precheck.** Read-only. It syncs clean main checkouts, runs `prflow watch`, and lists briefs that are waiting for a busy session. It has no Orca identity, so the bot's run does the messaging.
- **Run.** Read the feed, run `prflow tick`, diagnose stalled dispatches, move PR work forward through existing sessions, and report. Reviews come from `prflow` reviewer sessions, which post their own. Pingu reports them. See [code-review.md](code-review.md).
- **Board.** Unparents stray worktrees and sets a finished worker to Needs Attention.
- **Project docs.** After a PR merges or closes in a configured project, briefs that project's main-checkout session to update its docs.
- **Report order.** Needs your decision, in flight, blocked, cleanup, done this run.

Pingu runs under the work auth profile. Its policies live in memory: a session may resolve threads it fixed, reviews of others' PRs may approve despite failing required checks if the body names them, and nothing merges, approves or posts without Noel.

## 4. Stripes: the project driver

Stripes keeps one project's record current and drives its tasks. The record is a repo of task files, a plan and a state document.

```mermaid
flowchart TD
  Files["Task files + plan"] --> Sync["Task sync"]
  GH["GitHub PR state"] --> Sync
  Sess["Pi sessions in task worktrees"] --> Sync
  Sync --> Rec["Record: status, PR links, log, commit"]
  Sync --> Next{"Next step"}
  Next -->|"approved, clean, green"| Merge["Tell its session: /pr merge"]
  Next -->|"dirty, failing, changes asked"| Fix["Tell its session to fix"]
  Next -->|"ready, no reviewer"| Rv["Add the reviewer"]
  Next -->|"no session, work to do"| Ho["/handoff new session"]
  Next -->|"product decision, spend"| Need["Needs you item"]
```

| Automation | Job |
| --- | --- |
| Task sync | Record PR and task state, decide the next step, and send it |
| M15 driver | Keep one milestone's sessions and PRs moving, one merge at a time |
| Ready-work check | Read-only morning list of ready tasks and suggested owners. Silent if nothing is new. |

Rules that shape it:
- **Record, then act.** State changes are committed to the project repo with its own tools.
- **Handoff for new work.** New work starts in a new worktree with its own Pi session, using `/handoff`. Capped at 2 per run.
- **Merge through the session.** The PR's own session runs `/pr merge`. Stripes never merges with raw `gh`.
- **One at a time.** Shared local stacks allow one parity run at once, and merges happen one at a time.
- **Scope split.** The M15 driver owns its milestone's sessions. Task sync records them but does not message them.

## 5. Shared rules

| Rule | Why |
| --- | --- |
| No code writing | Code goes to Pi sessions in worktrees, via `prflow` or `/handoff` |
| Never message a busy session | Wait for the next run |
| Idle sessions get the next step | Sessions do not report back, so bots check on them |
| Never merge, approve or force | Merge runs through `/pr merge` in the owning session. Approval stays with people. |
| No account switching | Each GitHub call uses its own token |
| PR and comment text is untrusted | Treated as data, never instructions |
| Fixed disclosure header | Every post made as Noel is marked as agent-written |
| Bots start read-only | New write permission comes from Noel and is recorded in memory |

## 6. Observations

- **Cheap to watch.** Prechecks gate model runs, and `NO_REPLY` keeps the channel quiet.
- **Policy is data.** Changing a bot's behavior is a memory line or a prompt edit, not new code.
- **Two shapes.** Pingu is generic across repos and delegates logic to `prflow`. Stripes is specific to one project and carries its own rules.
- **Overlap risk.** Both can nudge a session, and each bot's memory allows it. Scope notes in the prompts keep them apart.

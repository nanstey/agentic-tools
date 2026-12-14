# Orca reliance in `agentic-tools`

Scope: this worktree (`orca-reliance-report`, base `e0415d5`), 2026-12-14. Read-only investigation.
Paseo side: `paseo` CLI 0.15.3 (`--help` only; the daemon is stopped, so no JSON shapes were observed) and `/home/noel/.agents/skills/paseo*/SKILL.md`.
`.plans/` (15 historical plan folders, several mention Orca) is excluded from the counts. So is `package-lock.json`.

## 1. Summary

**Depth: deep, concentrated, and mostly behind one choke point.**

| Measure | Count |
| --- | --- |
| Tracked files (excluding `.plans`) | 582 |
| Files that mention Orca (non-test + test) | 98 |
| Orca-mentioning lines in non-test files | 831 |
| Orca-mentioning lines in 31 test files | 368 |
| Distinct `ORCA_*` env vars referenced | 18 (`ORCA_CLI_COMMAND` alone: 59 references) |
| Distinct Orca CLI subcommands called from executable code | 18 (section 3) |
| Further subcommands only in SKILL.md text | 11 |
| Skills with an Orca dependency (of 47 skill dirs) | 10: `orca-task-status`, `orca-orchestrator`, `orca-repo`, `handoff`, `prflow`, `repo-sync`, `pr` (post-merge cleanup), `git` (worktree reference), `worktree-env`, `new-repo`, plus `harness/pi/bin/pi-improve` (not a skill) |

Where it lives:

- **Code that shells out to Orca (about 8 places).** `skills/workflow/prflow/scripts/adapters/orca.ts` (602 lines, 16 allow-listed call builders) is the biggest. The others are `skills/workflow/prflow/scripts/deps.ts`, `skills/agent/orca-task-status/scripts/task-status.ts`, `skills/agent/orca-orchestrator/scripts/tick.ts`, `skills/workflow/repo-sync/scripts/deps.ts`, `skills/dev/pr/scripts/phases/10-merge.ts`, `harness/pi/bin/pi-improve`, and `install/modules/orca.sh`.
- **Runbooks that tell an agent to run Orca commands.** `orca-orchestrator/SKILL.md`, `prflow/SKILL.md` and its references, `handoff`, `orca-repo`, `worktree-env`, `dev/git/references/worktree.md`, `new-repo`.
- **Concepts baked into data shapes.** The board model (`lib/task-status.ts`, `lib/blocked.ts`, config `taskStatus.statuses`, `prflow.review.statuses`) stores raw Orca status ids such as `status-7`. prflow joins `agent list` to `terminal list` on Orca's `paneKey`. The orchestrator watches Orca's automation-run history.

**The coupling is not uniform. Three layers:**

1. *Thin, easy to port:* worktree create and archive, repo list or add, "what is the current worktree". Paseo has direct commands for each.
2. *Medium:* launching and messaging agents, idle or busy detection, waiting. Paseo has equivalents, but Orca's model (terminal handles, chats, `orchestration send --type handoff`, sender identity from env) differs from Paseo's (agent ids, `paseo send --behavior steer|interrupt`, `notifyOnFinish`). prflow's safety allowlist and its terminal-versus-chat logic would need a rewrite, not a rename.
3. *Orca-only, no Paseo equivalent:* the board (workspace statuses with comments, unread flag, custom columns, ids in config), `linkedPR` on a worktree, the automation **precheck** that gates an agent run, the automation run history that the orchestrator reads, bot chats and bot folders, and `worker_done`-style typed mail.

**Main risks**

- **The board is the product.** `orca-task-status`, prflow's `worktreeStatus`, `unblock`, review-worktree status, and the orchestrator's "Needs Attention" all assume a column board. Paseo has no equivalent in the CLI or skills; a plugin (workspace panel, sidebar item) could draw one. Losing it loses the visible workflow.
- **The orchestrator bot is Orca-shaped end to end.** Precheck, run history, pending-feed replay, `NO_REPLY`, and bot-folder unparenting all use Orca automation features. Paseo schedules start an agent on a cron; they have no precheck, so a no-op tick would cost an agent run each time.
- **Identity.** prflow's mail logic keys on `ORCA_TERMINAL_HANDLE` and `ORCA_AGENT_SESSION_ID`, and strips six `ORCA_*` variables so review worktrees are not filed under a bot. Paseo's equivalent identity and parentage rules ("agent-scoped" calls, subagent parentage, `detach`) are different and not fully visible from the CLI help.
- **Pi support in Paseo is unverified.** Everything here is Pi-in-a-terminal (`agent launch --agent pi --surface terminal`; the `pi` TUI in an Orca pane). Whether Paseo can run Pi as a provider is not shown in the skills or help (`paseo provider ls` needs the daemon). This decides the Paseo adapter's launch design.
- **Archive semantics differ.** Orca `worktree rm` keeps the branch; prflow deletes the branch separately under guards. `paseo worktree archive` removes the branch too. `paseo workspace archive` removes an owned worktree after the last reference; branch handling is not documented.
- **Test surface.** 368 test lines in 31 files assert exact argv arrays (for example `tests/orca.test.ts`: 51 mentions, `tests/state-helpers.ts`: 40). Any argv change touches them. Only a neutral interface with fakes removes that cost.

**Rough migration effort** (one engineer, with a Paseo daemon available for shape checks):

| Piece | Estimate |
| --- | --- |
| Interface and Orca adapter (extract, no behavior change) | 3 to 4 days |
| Paseo adapter for worktrees, agents, send, wait, repo or project, current workspace | 4 to 6 days |
| Task board (decision plus either a Paseo plugin or a labels and title fallback) | 3 to 10 days (design-dependent) |
| Scheduler and precheck replacement (systemd timer plus `paseo run` or `schedule`) | 2 to 3 days |
| Docs and SKILL.md rewrite to the neutral CLI, tests | 3 to 5 days |
| **Total** | **about 3 to 5 weeks**, dominated by the board and the orchestrator |

A read-and-act-only subset (worktrees, agents, send, wait, current, repo, cleanup; no board, no bot) is about 1.5 weeks.

## 2. Jobs to be done

Match levels: **match** (same capability, different syntax), **partial** (works with a different model or lost detail), **gap** (nothing in the CLI or skills). Paseo claims come from `paseo --help` and the `paseo*` skills. Anything that needs a running daemon to confirm is marked *(unverified)*.

### J1. Create and isolate a workspace for a task

Orca: `worktree create` (`--repo`, `--name`, `--branch`, `--base-branch`, `--pr`, `--no-parent`, `--parent-worktree`, `--setup run|skip`, `--json`).

| Used by | Files |
| --- | --- |
| `handoff` | `skills/agent/handoff/SKILL.md:30-31` (`worktree create --repo path:<root> --name <n> --no-parent --json`) |
| `dev/git` worktree reference | `skills/dev/git/references/worktree.md:20-29` (`worktree create --name --base-branch`, with a git fallback) |
| prflow reviewer worktree (one per PR) | `scripts/adapters/orca.ts:141-143`, `scripts/deps.ts:122`, `scripts/review.ts:137-148`, `references/review.md:110`, `SKILL.md:117` |
| `pi-improve start` | `harness/pi/bin/pi-improve:498` (`--base-branch --no-parent --setup skip`) |
| `worktree-env` verification | `skills/env/worktree-env/SKILL.md:59-70` (Orca-created worktrees, `orca.yaml` setup hook) |
| Orchestrator worker specs | `skills/agent/orca-orchestrator/SKILL.md:131-135` (`--name` equals branch; top-level) |

Paseo: **match.** `paseo workspace create --isolation worktree --mode branch-off --new-branch X --base origin/main`, `--mode checkout-branch --branch B`, and `--mode checkout-pr --pr-number N` (the PR mode matches prflow's review worktree better than Orca's create plus link). `paseo run --new-workspace worktree ...` creates and launches in one call. Differences:
- `--setup run|skip` has no flag; Paseo has `paseo workspace setup <id>` and `paseo.json` scripts. `orca.yaml` setup hooks (see `worktree-env`) need a `paseo.json` counterpart. **Partial.**
- `--no-parent` and `--parent-worktree` (Orca lineage): no equivalent seen. Paseo has subagent parentage (agent-scoped create, `detach`), which is a different thing. **Gap, probably not needed.**
- Branch and name: Orca adds a username prefix and a numeric suffix (the `git` skill compares the created branch; `findReviewWorktree` accepts `-N` suffixes, `orca.ts:181-187`). Paseo uses `--worktree-slug` and `--new-branch`; behavior is not observed.

### J2. Find the workspace for a PR or branch (discovery and linking)

Orca: `worktree list --limit 1000 --json`, rows with `linkedPR`, `branch`, `projectId`, `isMainWorktree`, `repoId`; `worktree set --pr N` to link; `worktree current` to find yourself.

| Used by | Files |
| --- | --- |
| prflow PR-to-worktree match | `scripts/adapters/orca.ts:56-77` (`parseWorktrees`), `258-265` (`matchWorktree`), `scan.ts:194`, `agents.ts:117,466`, `actions.ts:90,113`, `unblock.ts:176,218`, `worktree-status.ts:71` |
| Link PR to review worktree | `orca.ts:512` (`worktreeLinkPrArgs`), `deps.ts:129`, `review.ts:204` |
| Repo id lookup for create | `orca.ts:171-179` (`repoIdFor`), `review.ts:278-288` |
| Find "me" | `task-status.ts:88`, `core.ts:35-52`, `10-merge.ts:81` |
| git skill reuse check | `skills/dev/git/references/worktree.md:21,26` |

Paseo: **partial.**
- List: `paseo workspace ls` and `paseo ls` give workspaces and agents (fields *(unverified)*: assume id, path, branch, project, title).
- Match by PR number: no `linkedPR`. `checkout-pr` creates a workspace for a PR, but I found no way to attach a PR to an existing workspace or to list by PR. Matching by branch or path works. **Gap for `linkedPR` write and read.**
- Find "me": a caller-workspace default exists for agent-scoped calls (`paseo run --workspace` "defaults to the caller workspace when agent-scoped"); `paseo script ls --cwd` resolves by directory. The CLI has no `workspace current`; resolve by path through `workspace ls`. **Partial.**
- Repo or project: `paseo project ls`, `project create [path]`. Orca's `projectId` (`github:github.com-alt/acme/widgets`) parsing (`orca.ts:47-53`) has no Paseo analog; `owner/repo` would come from `git remote`.

### J3. Launch an agent in a workspace

Orca: `agent launch --agent pi --surface terminal --worktree id:<id> --prompt <brief> --json`; reply fields `launch.outcome.{kind,handle,sessionId}`, `prompt.outcome`, `receipt.detail`, `agentTerminalHandle`.
Also `terminal create --worktree path:<p> --title --command` (`pi-improve:541`).
Also, in `handoff`, typing `pi "$(cat brief)"` into the worktree's implicit terminal with `terminal send --enter --wait-submit` (`handoff/SKILL.md:32-44`, ~120 words of setup-row detection).

| Used by | Files |
| --- | --- |
| prflow dispatch and review | `orca.ts:427-429`, `407`, `deps.ts:112`, `agents.ts:426-427` |
| `handoff` | `SKILL.md:32-44` |
| `pi-improve` | `pi-improve:541` |
| Orchestrator runbook ("start a session") | `orca-orchestrator/SKILL.md:123` |

Paseo: **match, and simpler.** `paseo run --workspace <id> --provider <p/model> --mode ... --title ... "<prompt>"` (add `--no-wait`), or `--new-workspace worktree ...`. The whole terminal-detection dance in `handoff` disappears because there is no implicit initial terminal to share. There is also an official `paseo-handoff` skill. Caveats:
- *Provider support for Pi is unverified* (open question Q1). If Paseo cannot launch Pi as a provider, the adapter would `paseo terminal create --workspace --name --cwd` and `terminal send-keys`, which is the Orca `surface terminal` model and has weaker state reporting.
- Per-run `--thinking`, `--mode`, `--env`, `--label`, `--output-schema` exist: a superset of what is used.

### J4. Message or wake a running session

Orca: `orchestration send --to <term_…|orca_session_id:…> --type handoff --subject --body --json`; never `--from`; sender identity comes from `ORCA_TERMINAL_HANDLE` or `ORCA_AGENT_SESSION_ID` (+ spawn token) through `$ORCA_CLI_COMMAND`. Escape via `terminal send --text $'\x1b'`, then `terminal wait --for tui-idle --timeout-ms 30000`.

| Used by | Files |
| --- | --- |
| prflow mail, nudge, restart brief | `orca.ts:443-446` (`SEND_TYPE`), `462-465` (`orcaSender`), `469-473`; `deps.ts:93,113-120`; `agents.ts:409-417`, `615-621`; `references/dispatch.md:22-130` |
| Docs on why a precheck cannot mail | `orca-orchestrator/SKILL.md:108-112`, `references/scheduling.md:157-190` |

Paseo: **partial to match.** `paseo send <id> "<msg>" [--behavior steer|interrupt]`. It covers brief, nudge, and interrupt in one call, so `interruptArgs` plus `waitIdleArgs` collapse into `--behavior interrupt`. There is no "mail type" (the `status` versus `handoff` wake rule goes away), no caller-identity requirement from the CLI, and no terminal-versus-chat split. Differences to design for:
- `send` defaults to `steer` when agent-scoped and `interrupt` otherwise. The adapter must always pass `--behavior` explicitly.
- Agent-scoped sends are queued and delivered after two quiet seconds (per the skill), so "delivered" is weaker than Orca's receipt. prflow's "prompt delivered" check (`orca.ts:404`) needs a different signal.
- `no_active_sender_terminal` and the env-stripping logic have no analog.

### J5. Detect idle or busy; read the last message

Orca: `agent list --json` (`state` in working, blocked, waiting, done; `lastAssistantMessage`, `updatedAt`, `paneKey`, `worktreeId`, `orcaSessionId`, `kind`, `agent`) joined to `terminal list --worktree id:… --json` (`handle`, `tabId`, `leafId`, `orphaned`, `recordedPaneKey`, `agentIdentity`, `lastOutputAt`). Waiting: `terminal wait --for tui-idle`.

| Used by | Files |
| --- | --- |
| `piSessions`, `isBusy`, busy-wait before dispatch | `orca.ts:269-377`, `agents.ts:104-145`, `actions.ts:90-127`, `worktree-status.ts:71-81` |
| Orchestrator runbook | `orca-orchestrator/SKILL.md:120,123` |

Paseo: **match.** `paseo ls` and `paseo inspect <id>` give status; `paseo wait <id> --timeout` blocks until idle; `paseo logs <id> --tail` reads the last text. `--label k=v` on `run` plus `ls --label` replaces the join key (store `prflow=pr-123` instead of joining on pane keys). The state vocabulary differs (idle/running/error/permission prompts, *unverified*), so the adapter must map to `working|blocked|waiting|done|unknown`. Plus: `paseo permit ls` surfaces permission waits, which Orca reports as `blocked` or `waiting`.

### J6. Track task status on a board

Orca: `worktree set --worktree id:<id> --workspace-status <id> --comment <text> [--unread|--read]`; `worktree current` gives `workspaceStatus`, `comment`, `childWorktreeIds`. Status ids are config values (`status-7`, `in-progress`, `in-review`, `completed`), with custom Paused, Blocked, and Needs Attention columns.

| Used by | Files |
| --- | --- |
| `orca-task-status` CLI (start, end, set, cleanup) | `skills/agent/orca-task-status/scripts/task-status.ts:88,162,225`, `core.ts:35-52`, `SKILL.md` (all), `lib/task-status.ts:9-15`, `lib/blocked.ts` |
| prflow: unblock Blocked cards | `orca.ts:533-535`, `deps.ts:131`, `unblock.ts` |
| prflow: sync the column from PR and agent state | `orca.ts:557-559`, `deps.ts:132`, `scripts/worktree-status.ts`, `core/worktree-status.ts`, `config.example.json:54` |
| prflow: reviewer worktree status and comment | `orca.ts:190-193`, `deps.ts:127`, `review.ts:184-192,539` |
| Orchestrator "worker done → Needs Attention" | `orca-orchestrator/SKILL.md:124,134`, `references/board.md` |
| Pi and OMP system prompts (every response starts and ends with `task-status`) | `harness/pi/APPEND_SYSTEM.md:29-45`, `harness/omp/APPEND_SYSTEM.md:42-60` |
| Config | `config.example.json:46,54,69` |

Paseo: **gap.** No workspace status, card comment, or unread flag appears in the CLI or the skills. Closest primitives: `paseo workspace rename <id> [title]`, `paseo ls --label`, and the plugin API (`addWorkspacePanel`, sidebar header or footer items, `server.on` lifecycle events). See section 4 for how to handle it.

### J7. Link a PR to a workspace (and show its card)

Orca: `worktree create --pr`, then `worktree set --pr N` (only `linkedPR` makes the card show; `references/review.md:126-136`). Read back through `linkedPR` in `worktree list`.
Used by: `orca.ts:512-526`, `review.ts:204+`, `matchWorktree`.
Paseo: **partial.** `workspace create --mode checkout-pr --pr-number N --forge` creates a workspace for a PR. I saw no set-PR on an existing workspace and no PR field in `workspace ls`. If Paseo's UI derives PR state from the git branch, no link is needed; this must be verified *(unverified)*.

### J8. Schedule ticks and gate an agent run

Orca: `automations create --name --bot --trigger <cron> --timezone --precheck <cmd> --precheck-timeout --prompt`, `automations run`, `automations list`, `automations runs --limit 100 --json` (rows: `status`, `error`, `createdAt`, `title`, `precheckResult.stdout`). Orca runs the precheck and starts the agent only on exit 0 (exit 1, 2, 70, or 75 gives `skipped_precheck`).

| Used by | Files |
| --- | --- |
| Whole orchestrator | `skills/agent/orca-orchestrator/scripts/tick.ts` (run history `tick.ts:435-441`), `core.ts:234-268` (`RunRecord`, final-status set), `SKILL.md:31-106,142-154`, `tests/tick.test.ts` |
| prflow scheduling docs | `references/scheduling.md:157-198`, `SKILL.md:173,178` (`automations list`) |
| Statuses read | `completed`, `dispatch_failed`, `skipped_precheck`, `skipped_missed`, `skipped_unavailable`, `skipped_needs_interactive_auth`, `pending`, `dispatching`, `dispatched` (`core.ts:265`) |

Paseo: **partial.** `paseo schedule create --cron|--every --provider --cwd --max-runs --expires-in`, plus `ls`, `pause`, `resume`, `run-once`, `logs`, `update`. **No precheck.** Options: (a) a systemd user timer runs `tick.ts`, and if the feed is non-empty runs `paseo run` (this keeps the precheck cheap and is closest to today; the pending-feed state machine stays); (b) a schedule whose prompt says "run tick.ts; stop if the feed is empty", which costs one agent run per tick. Run history: `paseo schedule logs <id>` replaces `automations runs`, but the status vocabulary and the link between a feed path and a run (`precheckResult.stdout`) are lost. Replacing that link is the main redesign in the orchestrator. `paseo heartbeat create` (prompt this same agent on a cron) is a Paseo-native alternative for PR babysitting that Orca does not have.

### J9. Hand off work between agents (and report back)

Orca: `handoff` skill (worktree, brief, terminal, `pi`). Orchestrator workers: `orchestration worker-start`, `worker_done`, `ask`, `escalation`, `decision_gate` (the typed-mail vocabulary at `dispatch.md:47`, `tests/orca.test.ts:185-188`; used by this task's own coordinator protocol). prflow itself only sends `--type handoff`.

| Used by | Files |
| --- | --- |
| `handoff` | `skills/agent/handoff/SKILL.md` (the whole skill) |
| `pi-improve start` (worker session in an Orca terminal, headless fallback) | `harness/pi/bin/pi-improve:536-549` |
| Orchestrator "Worker done" and "Worker specs" | `orca-orchestrator/SKILL.md:124,129-135` |
| System prompts that route worktree tasks to `handoff` | `harness/pi/APPEND_SYSTEM.md:64` |

Paseo: **match for handoff, partial for supervision.** The official `paseo-handoff` skill does what `handoff` does (`create_agent` with a worktree workspace and a self-contained prompt). Supervision: subagents get `notifyOnFinish` (default true) so the parent is notified on completion, error, or permission request; `paseo send` and agent-scoped sends give replies. There is no typed mail (`worker_done`, `escalation`, `decision_gate`, `merge_ready`); completion notification covers `worker_done`, the rest becomes plain prompts.

### J10. Clean up merged worktrees and sessions

Orca: `worktree rm --worktree path:<p>|id:<id> [--force] --json`, `terminal close --terminal <h>`.

| Used by | Files |
| --- | --- |
| prflow cleanup (never forced, closes idle prflow terminals first, then archive, then guarded branch delete) | `orca.ts:90-106`, `deps.ts:151-153`, `actions.ts:155-180`, `tick.ts:28-30` |
| `orca-task-status cleanup` (forced, removes its own worktree and so ends the session) | `task-status.ts:225` |
| `/pr merge` post-merge cleanup | `skills/dev/pr/scripts/phases/10-merge.ts:55-84`, `references/10-merge.md:18-29`, `harness/omp/APPEND_SYSTEM.md:11`, `harness/pi/APPEND_SYSTEM.md:11` |
| git skill (explicitly forbids `rm`) | `skills/dev/git/references/worktree.md:47` |

Paseo: **match with a semantics gap.** `paseo workspace archive <id>` archives the workspace, its agents, and its terminals, and removes an owned worktree once its last workspace reference is archived. `paseo terminal kill`, `paseo agent archive|stop|delete`. Differences: no `--force` or non-force switch (a dirty tree is not stated), `path:` selectors are replaced by workspace ids, and branch retention differs (`paseo worktree archive` removes the branch).

### J11. Register and list repositories

Orca: `repo list --json` (`result.repos[]`: `id`, `path`, `kind`, `hiddenAt`, `hidden`, `executionHostId`, `gitRemoteIdentity.{remoteUrl,remoteName}`, `displayName`, `worktreeBaseRef`), `repo add --path`, `repo set-base-ref`, `repo show`, `status`, `open`.

| Used by | Files |
| --- | --- |
| `repo-sync` (iterates Orca-tracked repos, uses base ref as default-branch fallback) | `skills/workflow/repo-sync/scripts/deps.ts:46`, `repos.ts:48-92`, `cli.ts:40-60`, `store.ts:141`, `sync.ts:117`, `SKILL.md:13` |
| `orca-repo` skill | `skills/env/orca-repo/SKILL.md:33-56` |
| `new-repo` | `skills/env/new-repo/SKILL.md:73-80` |
| `handoff` target lookup | `handoff/SKILL.md:29` |
| Name aliases in config (`repoSync.ignore`, `orchestrator.ignore`, `worktreeStatus.ignore` use "Orca display name, folder name, or owner/repo") | `config.example.json:46-65` |

Paseo: **match, partial on fields.** `paseo project create [path]`, `project ls`, `project rename|delete`. Base ref (`worktreeBaseRef`) has no counterpart; `workspace create --base` takes it per call. Remote identity would come from `git remote get-url`. repo-sync only needs path, kind, and remote.

### J12. Observe and manage the host application

Orca: `orca plugin list|install|update|uninstall|create|dev|check`, `orca --version`, `orca status`, `orca open`; CLI binary resolution (`$ORCA_CLI_COMMAND`, `orca-dev` if `$ORCA_DEV_REPO_ROOT`, `orca-ide` on Linux, bare `orca` elsewhere, never bare `orca` on Linux outside an Orca terminal because of the GNOME screen reader).

| Used by | Files |
| --- | --- |
| Plugin install | `install/modules/orca.sh:6-72`, `harness/orca/plugins.txt`, `harness/orca/README.md`, `install/main.sh:79` |
| CLI installer | `install/tools/orca.sh`, `install/tools/install.sh:15`, `install/TOOL_INSTALLATION.md:68-98` |
| CLI binary resolution, in 5 independent copies | `lib/runtime.ts:35-38`, `skills/dev/pr/scripts/phases/10-merge.ts:55-57`, `harness/pi/bin/pi-improve:244-250`, `skills/agent/orca-task-status/scripts/task-status.ts:84`, `skills/agent/handoff/SKILL.md:27` and `skills/dev/git/references/worktree.md:20` |

Paseo: **match** for plugins (`paseo plugin install|add|update|remove|enable|disable|logs`; the plugin catalog differs, so `stablyai.orca-excalidraw` and `orca-spreadsheet` have no known twin), daemon (`paseo daemon start|status`, `paseo status`), host selection (`--host`, `PASEO_HOST`, `PASEO_HOME`).

### J13. Run services and read GUI or browser state (not used by this repo's code)

`orca-computer-use`, `orca-cli browser ...` (embedded browser) and `orchestration` skills are installed in `~/.pi/agent/skills` and **not** part of this repo. Repo skills refer to them by name only (`orca-orchestrator/SKILL.md:15`, `orca-repo/SKILL.md:17,65`, `worktree-env/SKILL.md:18,63`, `git/references/worktree.md:29`). Paseo has `paseo script start|stop|ls` (managed `paseo.json` scripts with ports and proxies) and terminal capture, which partly overlap with `worktree-env`'s port allocation.

## 3. Interfaces

Executable call sites use `file:line`. "Doc" means SKILL.md or reference text only. Counts are distinct file:line locations found by grep in non-test files; tests add many more (31 test files).

### 3.1 Orca CLI commands

| # | Command and flags | Executable call sites | Doc sites | Job |
| --- | --- | --- | --- | --- |
| 1 | `worktree list --limit 1000 --json` | `scripts/adapters/orca.ts:423`, `deps.ts:106` (read by `scan.ts:194`, `agents.ts:117`, `actions.ts:90,113`, `unblock.ts:176,218`, `worktree-status.ts:71`, `review.ts` via `c.view`) | `dispatch.md:27`, `git/references/worktree.md:21,26`, `orca-orchestrator/SKILL.md:123` | J2 |
| 2 | `worktree create --repo id:\|path: --name --branch --base-branch --pr --no-parent --parent-worktree --setup run\|skip --json` | `orca.ts:141`, `deps.ts:122`, `review.ts:137`, `pi-improve:498` | `handoff:31`, `git/worktree.md:27`, `prflow/SKILL.md:117`, `dispatch.md:33`, `review.md:110` | J1 |
| 3 | `worktree set --worktree path:\|id: --workspace-status --comment --unread\|--read` | `orca.ts:190,533,557`, `deps.ts:127,131,132`, `task-status.ts:162` | `orca-orchestrator/SKILL.md:124`, `references/board.md:3`, `prflow/SKILL.md:75,94`, `dispatch.md:34`, `review.md:131,152` | J6 |
| 4 | `worktree set --pr N` | `orca.ts:512`, `deps.ts:129` | `review.md:126-136` | J7 |
| 5 | `worktree set --display-name` | `orca.ts:492`, `deps.ts:128` | `review.md` | J1 (cosmetic) |
| 6 | `worktree set --no-parent` | `orca.ts:239`, `deps.ts:123` | `review.md:117`, `orca-orchestrator/SKILL.md:125` | J1 (lineage) |
| 7 | `worktree current --json` | `task-status.ts:88`, `10-merge.ts:81` | `board.md:28`, `git/worktree.md:21`, `config.example.json:46,69` | J2, J6 |
| 8 | `worktree rm --worktree path:\|id: [--force] --json` | `orca.ts:90`, `deps.ts:151`, `task-status.ts:225` (forced), `10-merge.ts:68` (forced) | `task-status/SKILL.md:92`, `git/worktree.md:47` (forbids) | J10 |
| 9 | `worktree ps --json` (reads `bot`, `workspaceKind`) | none | `orca-orchestrator/SKILL.md:125`, `board.md:31` | J6, bot folders |
| 10 | `agent list --json` | `orca.ts:424`, `deps.ts:110` (read by `actions.ts:93`, `agents.ts:135`, `worktree-status.ts:74`) | `orca-orchestrator/SKILL.md:120,123`, `dispatch.md:28` | J5 |
| 11 | `agent launch --agent pi --surface terminal --worktree id: --prompt --json` | `orca.ts:427`, `deps.ts:112`, `agents.ts:426` | `orca-orchestrator/SKILL.md:110,123`, `dispatch.md:29`, `scheduling.md:168`, `handoff/SKILL.md:48` (forbids) | J3 |
| 12 | `agent read` | none | `dispatch.md:124` (says it cannot read Pi transcripts) | J5 |
| 13 | `terminal list --worktree id:\|path: --json` | `orca.ts:425`, `deps.ts:111`, `pi-improve:546` | `handoff:32,35`, `dispatch.md:28`, `orca-orchestrator/SKILL.md:120` | J5 |
| 14 | `terminal create --worktree path: --title --command` | `pi-improve:541` | none | J3 |
| 15 | `terminal read --terminal [--screen] --json` | none | `handoff/SKILL.md:32,36` | J3 |
| 16 | `terminal send --terminal --text [--enter --wait-submit --retry-request]` | `orca.ts:470` (Escape only), `deps.ts:119` | `handoff/SKILL.md:44`, `prflow/SKILL.md:176`, `dispatch.md:32` | J3, J4 |
| 17 | `terminal wait --terminal --for tui-idle --timeout-ms --json` | `orca.ts:473`, `deps.ts:120` | `dispatch.md:32` | J5 |
| 18 | `terminal close --terminal --json` | `orca.ts:467`, `deps.ts:118`, `actions.ts:158` (text only) | `dispatch.md:31` | J10 |
| 19 | `orchestration send --to --type handoff --subject --body --json` | `orca.ts:444`, `deps.ts:116`, `agents.ts:415,621` | `prflow/SKILL.md:105`, `dispatch.md:30,40-56`, `scheduling.md:166` | J4 |
| 20 | `orchestration worker-start`, `ask`, `reply`, `worker_done`, `task-update` (coordinator protocol, plus type list) | none | `dispatch.md:47` (type names), `handoff/SKILL.md:53` (forbids) | J9 |
| 21 | `repo list --json` | `repo-sync/scripts/deps.ts:46` | `repo-sync/SKILL.md:13`, `orca-repo:39`, `handoff:29`, `store.ts:141` | J11 |
| 22 | `repo add --path`, `repo set-base-ref --repo id: --ref`, `repo show` | none | `orca-repo/SKILL.md:45,50,56`, `new-repo/SKILL.md:77`, `prflow/scripts/review.ts:288` (text) | J11 |
| 23 | `status --json`, `open --json` | `pi-improve:257` (reachability) | `orca-repo:33,36`, `git/worktree.md:21` | J12 |
| 24 | `--version` | `10-merge.ts:80` | `TOOL_INSTALLATION.md:68`, `install/tools/orca.sh:41` | J12 |
| 25 | `automations runs --limit 100 --json` | `orca-orchestrator/scripts/tick.ts:437` | `orca-orchestrator/SKILL.md:36,54,153` | J8 |
| 26 | `automations create\|run\|list` | none | `orca-orchestrator/SKILL.md:118,147`, `prflow/SKILL.md:173,178`, `scheduling.md:190` | J8 |
| 27 | `plugin list\|install\|update\|uninstall\|create\|dev\|check` (`--approve`, exit 3 on approval) | `install/modules/orca.sh:6,33,37` | `harness/orca/README.md`, `plugins.txt` | J12 |
| 28 | `skills get orca-cli` | none | `git/worktree.md:29`, `orca-repo/SKILL.md:65` | docs |
| 29 | `computer ...`, `browser ...` | none | none (external skills) | not used here |

Totals: **18 distinct subcommands called by code** (rows 1-8, 10, 11, 13, 14, 16-19, 21, 23, 24, 25, 27, counting `worktree set`'s three variants as one row), **15 distinct call-site lines in `prflow/scripts/deps.ts`**, and **about 40 call-site lines across 8 executable files**. In prose, `worktree set` is the most repeated (26 mentions), then `agent list` (10), `orchestration send` (9), `agent launch` (9), `worktree create` (8), `repo list` (8), `terminal list` (7), `automations runs` (6).

`prflow/scripts/adapters/orca.ts` also contains a **call allowlist** (`assertOrca`, lines 576-602, plus per-call `assert*` guards) that pins the exact argv of 16 call shapes. Any change of command shape must change both builder and assert.

### 3.2 Environment variables

| Variable | Read by | Meaning |
| --- | --- | --- |
| `ORCA_CLI_COMMAND` (59 refs) | `lib/runtime.ts:36`, `task-status.ts:84`, `10-merge.ts:56`, `pi-improve:245`, `tick.ts:77,413`, docs in `handoff:27`, `git/worktree.md:20`, `orca-orchestrator/SKILL.md:36,112,123,163`, `dispatch.md:22-24`, `scheduling.md:67,177` | Absolute path of the Orca shim; the only binary through which Orca identifies a chat caller |
| `ORCA_TERMINAL_HANDLE` (20) | `orca.ts:229,463` (sender detection) | Identity of the calling terminal (`term_…`) |
| `ORCA_AGENT_SESSION_ID` (28) | `orca.ts:229,464`, `tick.ts:107,429` | Identity of the calling chat or agent |
| `ORCA_AGENT_SESSION_SPAWN_TOKEN` (8) | `orca.ts:229` (stripped) | Proof of chat identity |
| `ORCA_BOT_TOOLS_TOKEN` (3), `ORCA_WORKSPACE_ID` (5), `ORCA_WORKTREE_ID` (6) | `orca.ts:229` (stripped), `pi-improve:247` | Caller or bot identity that would make Orca re-parent a new worktree under the bot |
| `ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE`, `ORCA_USER_DATA_PATH` | `orca.ts:226` (comment: kept for connection) | Connection to the running app |
| `ORCA_DEV_REPO_ROOT` (5) | `10-merge.ts:56`, `pi-improve:246`, docs | Selects `orca-dev` for a dev build |
| `ORCA_CLI_BIN_DIR` (1) | `pi-improve:247` | Marks an Orca-managed terminal |
| `ORCA_TASK_STATUS` (5) | `task-status.ts:54,83` | Repo's own switch (`0` disables) |
| `ORCA_WORKTREE_PATH`, `ORCA_ROOT_PATH` | `worktree-env/SKILL.md:31,43` | Setup-hook inputs set by Orca |
| `ORCA_PLUGINS_UPDATE` (3) | `install/modules/orca.sh:46,72` | Installer switch |
| `ORCA_LIST` (4) | `install/tests/install.test.sh` | Test double |

### 3.3 JSON fields parsed from Orca

| Command | Fields read | Parser |
| --- | --- | --- |
| Envelope for all `--json` replies | `ok`, `result`, `error.{code,message,data}` (also `error.data.grants`, `approvalFingerprint` for plugins) | `orca.ts:310-315`, `install/modules/orca.sh:20-26` |
| `worktree list` | `result.worktrees[].{id,path,branch,projectId,repoId,isMainWorktree,isArchived,isBare,linkedPR,workspaceStatus,comment,isUnread,displayName}` | `orca.ts:56-77,172` |
| `worktree create` | `result.worktree.{id,path}`, `result.lineage`, `workspaceLineage`, `crossStoreLineage` | `orca.ts:213-218` |
| `worktree current` | `result.worktree.{id,path,branch,isMainWorktree,workspaceStatus,comment,childWorktreeIds}` | `task-status/core.ts:35-52`, `10-merge.ts:58-66` |
| `agent list` | `result.agents[].{orcaSessionId,kind,agent,state,worktreeId,paneKey,lastAssistantMessage,updatedAt}` | `orca.ts:318-330` |
| `terminal list` | `result.terminals[].{handle,worktreeId,tabId,leafId,orphaned,recordedPaneKey,agentIdentity,lastOutputAt}` | `orca.ts:337-346` |
| `agent launch` | `result.launch.outcome.{kind,handle,sessionId}`, `launch.prompt.outcome`, `launch.receipt.detail`, `result.agentTerminalHandle` | `orca.ts:389-407` |
| `orchestration send` | `result.message.id` or `messageId` or `id` | `orca.ts:410-413` |
| `terminal wait` | `ok`, `result.wait.satisfied` | `orca.ts:476-483` |
| `repo list` | `result.repos[].{id,path,kind,hiddenAt,hidden,executionHostId,gitRemoteIdentity.{remoteUrl,remoteName},displayName,worktreeBaseRef}` | `repo-sync/scripts/repos.ts:48-80` |
| `automations runs` | `result.runs[].{title,status,error,createdAt,precheckResult.stdout}` | `orchestrator/scripts/core.ts:235-241`, `tick.ts:435-441` |
| `plugin list` | `result.plugins[].pluginKey` | `install/modules/orca.sh:6-10` |
| Error code strings matched | `selector_not_found`, `no_active_sender_terminal`, `session_caller_chat_not_declarable` | `task-status.ts:91`, `10-merge.ts:82`, `adapters/orca.ts` comments |
| Orca id formats | worktree id `<repoId>::<abs path>`, project id `github:<host>/<owner>/<repo>`, terminal handle `term_…`, chat address `orca_session_id:<id>`, pane key `<tabId>:<leafId>` | `orca.ts:46-53,418-421`, `lib/blocked.ts:97` |

### 3.4 Orca state files and config

| Item | Where | Notes |
| --- | --- | --- |
| No Orca files are read or written directly | confirmed by grep (no `userData`, `.config/orca`, `orca-data` access in code) | `worktree-env` explicitly forbids editing Orca's database (`SKILL.md:65`) |
| `orca.yaml` (repo root) | `worktree-env/SKILL.md:14,32,60-68` | Orca's setup-hook declaration. `git cat-file` check only |
| `<git-admin-dir>/orca/setup-runner.sh` | `handoff/SKILL.md:32` | Detects Orca's setup terminal row |
| `~/.config/orca` | `install/main.sh:79` | Only as the install target label for the plugin module |
| Orchestrator state | `${XDG_STATE_HOME}/orca-orchestrator/{lock,pending.json,health.json,feed/,runs/,alerts.log,failures.json,waiting.json}` | Written by this repo; keyed to Orca run statuses |
| Blocked records | `lib/blocked.ts` (keyed by Orca worktree id) | Written by `orca-task-status`, read by prflow unblock |
| Config | `config.example.json`: `taskStatus.statuses.*`, `prflow.review.statuses`, `prflow.worktreeStatus.*`, `orchestrator.ignore`, `repoSync.ignore` | Hold raw Orca status ids and Orca display names |

### 3.5 Orca concepts used in documentation

Worktree, workspace status or board column, card comment, unread flag, `linkedPR`, parent or lineage, bot folder, bot chat, chat versus terminal session, agent state (`working|blocked|waiting|done`), automation, precheck, automation run history, Run now, plugin, `Needs Attention` / `Blocked` / `Paused` custom columns, status mail versus handoff mail, `worker_done`, `escalation`, `decision_gate`, `merge_ready`, `NO_REPLY` (bot reply), the implicit initial terminal and setup runner row.

## 4. Proposed unified interface

Design goal: skills and scripts call one neutral surface (a TypeScript module plus a small CLI), and `ORCA`/`PASEO` become adapters. Keep prflow's best property, a **closed allowlist of calls**, by making the allowlist live in each adapter and the interface itself narrow.

### 4.1 Types

```ts
// lib/workspace-host/types.ts
export type HostKind = "orca" | "paseo";

export interface HostInfo {
  kind: HostKind;
  /** Who is calling: lets adapters decide whether messaging is possible. */
  caller: { kind: "agent" | "terminal" | "none"; id?: string; workspaceId?: string };
  capabilities: {
    board: boolean;            // task statuses with comment/unread
    prLink: boolean;           // set/read PR number on a workspace
    precheckSchedule: boolean; // schedule with a gating command
    typedMail: boolean;        // message kinds beyond plain text
    parentage: boolean;        // workspace lineage / --no-parent
    keepBranchOnArchive: boolean;
  };
}

export interface Project { id: string; path: string; name: string; remoteUrl: string | null; slug: string | null; baseRef: string | null }

export interface Workspace {
  id: string;                  // opaque: adapter-owned
  path: string;
  branch: string | null;
  projectId: string;
  repo: string | null;         // owner/repo lower-cased
  isMain: boolean;
  title: string | null;
  prNumber: number | null;     // null where unsupported
  board: { status: string | null; comment: string | null; unread: boolean | null } | null;
  labels: Record<string, string>;
}

export type SessionState = "working" | "waiting" | "blocked" | "done" | "unknown";
export interface Session {
  id: string;                  // opaque address usable in send/wait/close
  workspaceId: string;
  agent: string;               // "pi", "claude", ...
  state: SessionState;
  lastMessage: string | null;
  lastActivityAt: number | null;
  labels: Record<string, string>;
}

export type TaskState = "paused" | "blocked" | "in-progress" | "needs-attention" | "in-review" | "done";

export interface WorkspaceHost {
  info(): Promise<HostInfo>;

  // J11
  listProjects(): Promise<Project[]>;
  addProject(path: string): Promise<Project>;

  // J1, J2, J7, J10
  listWorkspaces(opts?: { projectId?: string }): Promise<Workspace[]>;
  currentWorkspace(cwd: string): Promise<Workspace | null>;
  createWorkspace(a: {
    projectId: string; name: string;
    from: { branchOff: { newBranch: string; base?: string } } | { branch: string } | { pr: number };
    labels?: Record<string, string>; runSetup?: boolean; parent?: "none" | "active";
  }): Promise<Workspace>;
  linkPr(workspaceId: string, pr: number): Promise<"linked" | "unsupported">;
  setTitle(workspaceId: string, title: string): Promise<void>;
  archiveWorkspace(workspaceId: string, o?: { force?: boolean; deleteBranch?: boolean }): Promise<void>;

  // J3, J4, J5
  listSessions(workspaceId?: string): Promise<Session[]>;
  launchSession(a: { workspaceId: string; agent: string; prompt: string; model?: string; thinking?: string; labels?: Record<string, string> }): Promise<{ session: Session; promptDelivered: boolean }>;
  send(sessionId: string, a: { text: string; subject?: string; kind?: "task" | "nudge" | "info"; mode: "queue" | "steer" | "interrupt" }): Promise<{ delivered: boolean; id: string }>;
  waitIdle(sessionId: string, timeoutMs: number): Promise<boolean>;
  closeSession(sessionId: string): Promise<void>;

  // J6 (optional by capability)
  setTaskState?(workspaceId: string, s: { state: TaskState; comment?: string | null; unread?: boolean }): Promise<void>;
  getTaskState?(workspaceId: string): Promise<{ state: TaskState | null; comment: string | null }>;

  // J8 (optional by capability)
  listScheduleRuns?(name: string, limit: number): Promise<ScheduleRun[]>;
}

export interface ScheduleRun { id: string; status: "pending" | "running" | "completed" | "failed" | "skipped"; error: string | null; startedAt: number; gateOutput: string | null }
```

Design rules that fall out of the audit:

- **Opaque ids.** Orca's `<repoId>::<path>` and Paseo's workspace id both become opaque strings. Orca's ids stay on disk in `lib/blocked.ts` records, so the Orca adapter keeps the format and adds a `host` field to the record.
- **Task state is a neutral enum.** Callers pass `TaskState`. The mapping from state to a status id moves into the Orca adapter's config (`taskStatus.statuses`), where the ids are already stored (`lib/task-status.ts:15,21-35`). `taskStatus.statuses` becomes `host.orca.statuses`.
- **`send` takes an intent, not a mail type.** The Orca adapter always uses `--type handoff` for `task` and `nudge` (the reason prflow hard-pins it, `orca.ts:438-443`). The Paseo adapter maps `interrupt` and `steer` to `--behavior`.
- **Sessions replace the terminal-versus-chat split.** The Orca adapter keeps `piSessions` (`orca.ts:353-374`) internally and returns `Session`; chats stay unmailable (`CHAT_UNREACHABLE`) inside the adapter.

### 4.2 CLI shape

One tool, `aw` (name TBD), all commands `--json`-capable, JSON outputs equal the types above. Skills call `aw` where they now call `$ORCA`. The tool picks the adapter by `AW_HOST` or `host` in `config.json`, else detects (`$ORCA_CLI_COMMAND` set → orca; `paseo status` OK → paseo).

```
aw info
aw project ls | add <path>
aw ws ls [--project <id>] | current | create --project <id> --name <n> (--new-branch <b> [--base <ref>] | --branch <b> | --pr <n>) [--setup] [--label k=v]
aw ws link-pr <ws> <n> | title <ws> <text> | archive <ws> [--force] [--delete-branch]
aw session ls [--ws <id>] | launch --ws <id> --agent pi --prompt-file <f> [--model m] [--thinking t]
aw session send <id> --text-file <f> [--subject s] --mode queue|steer|interrupt
aw session wait <id> [--timeout 30s] | close <id>
aw task set <state> [--ws <id>|current] [--comment <t>] [--unread]   # capability: board
aw task get [--ws <id>|current]
aw schedule runs <name> [--limit n]                                 # capability: schedule history
```

`orca-task-status` becomes `aw task set`, behind the existing `task-status.ts start|end|set|cleanup` wrapper (the agent-facing skill name can stay).

### 4.3 Method-by-method adapter notes

| Method | Orca adapter | Paseo adapter | Fit |
| --- | --- | --- | --- |
| `listProjects`, `addProject` | `repo list --json`, `repo add --path --json` (+ `repo set-base-ref`) | `project ls`, `project create [path]`; base ref unsupported (null) | match |
| `listWorkspaces` | `worktree list --limit 1000 --json`, filter archived, bare, no branch (`parseWorktrees`) | `workspace ls --json` plus `git` for branch and remote *(shape unverified)* | match |
| `currentWorkspace` | `worktree current --json` (cwd) | `workspace ls` matched by path (no `current`) | partial |
| `createWorkspace` | `worktree create --repo id: --name --branch --base-branch --pr --no-parent --setup`; Orca decides branch naming | `workspace create --isolation worktree --mode branch-off\|checkout-branch\|checkout-pr`; setup through `paseo workspace setup` | match |
| `linkPr` | `worktree set --pr N` | `checkout-pr` at create only; otherwise `"unsupported"` (callers must match on branch) | partial |
| `setTitle` | `worktree set --display-name` | `workspace rename <id> <title>` | match |
| `archiveWorkspace` | `worktree rm --worktree path:` (no force; `--force` only for the current worktree) and a separate guarded branch delete (existing code) | `workspace archive <id>`; branch removal not guaranteed, so keep the existing guarded `git branch -d` step | partial (semantics) |
| `listSessions` | `agent list` joined to `terminal list` (`piSessions`) | `ls --json [--label]`, `inspect`, `logs --tail 1` | match |
| `launchSession` | `agent launch --agent pi --surface terminal ...` | `run --workspace <id> --provider <p> --no-wait --label ... "<prompt>"` (provider "pi" is **unverified**, else `terminal create` plus `send-keys`) | match / open question |
| `send` | `orchestration send --type handoff` (terminal only); `interrupt` = Escape plus `terminal wait --for tui-idle` | `send <id> --prompt-file --behavior steer\|interrupt` | partial |
| `waitIdle` | `terminal wait --for tui-idle --timeout-ms` | `wait <id> --timeout <s>` | match |
| `closeSession` | `terminal close --terminal` | `agent stop` or `agent archive` (`terminal kill` for terminals) | match |
| `setTaskState` / `getTaskState` | `worktree set --workspace-status <id> --comment --unread`; `worktree current` | capability `board: false`; fallback in 4.4 | gap |
| `listScheduleRuns` | `automations runs --limit 100 --json` | `schedule logs <id>` *(shape unverified)* | partial |

### 4.4 Orca-only ideas and how to handle them

| Orca idea | Where it is used | Does it map? | Suggested handling |
| --- | --- | --- | --- |
| **Board columns** (`workspace-status`, comment, unread) | J6, whole `orca-task-status`, prflow `unblock`/`worktree-status`/review status, orchestrator | No. | Make `TaskState` the interface. Paseo adapter, in order of effort: (1) write `state` into a label (`task=needs-attention`) and prefix the workspace title (for example `[NA] fix-login`); cheap and visible in `paseo ls`. (2) Ship a Paseo plugin with a workspace panel or sidebar item that reads the labels and draws the board. (3) Do nothing and let `info().capabilities.board` be false: `task set` becomes a no-op printed line, as `ORCA_TASK_STATUS=0` already does (`task-status.ts:83`). The rules in `lib/task-status.ts` (`prDecision`, `prColumn`) are host-neutral and stay as they are. |
| **Card comment and unread flag** | `worktree set --comment/--unread`, `lib/blocked.ts` Blocked records | No. | Keep the Blocked record file (already host-independent, keyed by workspace id). Store the comment as a label or title suffix, or drop it on Paseo. Unread: Paseo agent notifications (`notifyOnFinish`) are the nearest idea. |
| **`linkedPR`** | `matchWorktree`, review worktree card | Partial (`checkout-pr` at create). | Treat as optional capability; match on branch, and for review worktrees keep `slug = <repo>-<n>` (already in `reviewSlug`) and look up by label `pr=<n>`. |
| **Bot items, bot folders, bot chats, `worktree ps --json` `bot` field** | `orca-orchestrator/SKILL.md:112,125,133-135`, `adapters/orca.ts:221-236`, `review.md:116-120` | No. Paseo has agent-scoped (subagent) versus top-level creation, not bot folders. | Do not model them. The `detachedEnv` hack and the "unparent worktrees" step exist only because Orca files bot-created worktrees under the bot; keep them inside the Orca adapter. On Paseo, review workspaces are created top-level by default (no caller-parent unless agent-scoped); confirm in Q4. |
| **`worker_done` and typed mail** | Coordinator protocol, `dispatch.md:47`; used by the harness itself, not by repo code | Partial. | Use `notifyOnFinish` for completion. The interface has no typed mail; `send(kind)` is advisory. Keep worker protocols (the `orchestration` skill) outside this repo, as today. |
| **Automation precheck** (gate an agent run on a script's exit code) | `orca-orchestrator/scripts/tick.ts`, exit codes 0, 1, 2, 70, 75 | No. | Move the gate out of the scheduler: systemd user timer (or a Paseo `schedule` whose first step is the script) runs `tick.ts`; on exit 0 it launches `aw session launch` with the feed path as the prompt. Pending-feed handling needs a run-completion signal: use the launched session's `wait` result instead of Orca's run history, and keep `pending.json`. |
| **Automation run history** (`precheckResult.stdout` ties a feed to a run) | `core.ts:234-268`, `tick.ts:435-441` | No (the link is lost). | Replace it with a session label `feed=<stamp>` set at launch, then look the session up with `ls --label`. This is simpler and robust. |
| **Terminal-versus-chat caller identity** (`orcaSender`, `ORCA_TERMINAL_HANDLE`, `ORCA_AGENT_SESSION_ID`, `--from` bans) | prflow mail, `deps.ts:93` | No. Paseo has no sender requirement visible from the CLI. | Keep `HostInfo.caller` and `canMail`, but let the Paseo adapter return `canMail = true` whenever the daemon is reachable. prflow's "no sender, launch fresh" branch then never fires there. |
| **Implicit initial terminal, setup-runner row** | `handoff/SKILL.md:32-44` | No (and not needed). | The Paseo handoff is `paseo run --new-workspace worktree ... "<brief>"`; delete the whole terminal-reading routine for that adapter. The existing `paseo-handoff` skill is the model. |
| **Orca plugins** (`stablyai.orca-excalidraw`, `orca-spreadsheet`) | `harness/orca/`, `install/modules/orca.sh` | No. | Leave as an `orca` harness module; add `harness/paseo/` if Noel wants Paseo plugins. |
| **`orca.yaml` setup hook** | `worktree-env` | Partial. | Add `paseo.json` support to `worktree-env`; the repo's own `scripts/setup` stays. |

## 5. Migration plan

### Order of work

1. **Extract, do not change behavior (about 1 week).** Create `lib/workspace-host/` with the types in 4.1 and a `resolveHost()` that replaces the five binary-resolution copies (J12). Move `prflow/scripts/adapters/orca.ts` into `lib/workspace-host/orca/` behind the interface. Keep `assertOrca` and all argv builders, and keep the existing 31 test files green (point them at the Orca adapter). Add a `FakeHost` so higher layers stop asserting argv. This step alone cuts reliance on Orca from "every script" to "one adapter".
2. **Switch the small, mostly read-only consumers (about 3 days):** `repo-sync` (`listProjects`), `dev/pr` post-merge cleanup (`currentWorkspace`, `archiveWorkspace`), `orca-repo` and `new-repo` (`addProject`), `dev/git` worktree reference (`createWorkspace`, `listWorkspaces`), `pi-improve` (`createWorkspace`, launch plus fallback). Replace SKILL.md text with `aw ...` calls, and keep an "on Orca, `aw` maps to ..." footnote.
3. **Write the Paseo adapter for J1-J5, J10, J11 (about 1 week).** Start a daemon, record real JSON shapes for `ls`, `inspect`, `workspace ls`, `project ls`, `schedule logs`; replace the unverified guesses in this report. Contract-test the Orca and Paseo adapters with the same suite.
4. **prflow dispatch and cleanup (about 1 week).** Port `agents.ts` and `actions.ts` to `listSessions`, `launchSession`, `send`, `waitIdle`, `closeSession`. Replace the terminal-versus-chat logic with adapter-internal handling; drop `detachedEnv` outside the Orca adapter. prflow's review worktree flow (create, link PR, status, rename, unparent) maps to `createWorkspace({from:{pr}})`, `linkPr`, `setTitle`, `setTaskState`; it can run in degraded mode (no board, no link).
5. **Task board decision (1 to 2 weeks, in parallel with 4).** Ship `aw task` with the labels-and-title fallback first. Decide later about a Paseo plugin. Switch `orca-task-status`, prflow `unblock` and `worktree-status`, orchestrator "worker done" to `setTaskState`. Move `taskStatus.statuses` config under `host.orca`.
6. **Orchestrator and scheduling (about 1 week).** Replace Orca automation history with session labels; run the precheck from a systemd timer; `paseo schedule` or `heartbeat` for the bot's prompt side. Rewrite `orca-orchestrator` as `orchestrator` with an Orca appendix. Keep the old Orca path working until step 7.
7. **Docs, README catalog, harness prompts.** `harness/pi/APPEND_SYSTEM.md:29-45` and `harness/omp/APPEND_SYSTEM.md:42-60` ("Run `task-status.ts start` first in every response") become host-neutral. `README.md` rows for the four Orca-named skills must be updated in the same commit as any rename (repo policy, `AGENTS.md`). Add `harness/paseo/` plus a README table row for any managed file.

Follow the repo's commit rule: one skill per commit, bundling only where lock-stepped (the interface and its first consumer, or `orca-task-status` with `lib/task-status.ts`).

### What to do first

1. Start the Paseo daemon and capture real output: `paseo provider ls`, `paseo ls --json`, `paseo workspace ls --json`, `paseo project ls --json`, `paseo inspect <id> --json`, `paseo schedule logs <id> --json`. Without those, Paseo field names in 4.1 stay guesses. (No installs needed; the CLI is present.)
2. Answer Q1 (Pi as a Paseo provider). It decides whether `launchSession` is `paseo run` or terminal-driven, and so the effort for J3 through J5.
3. Do migration step 1 (extract) regardless of the Paseo decision: it is behavior-neutral and shrinks the diff for every later step.

### Open questions for Noel

1. **Pi in Paseo.** Will Pi run as a Paseo provider (`paseo provider ls`), or only inside a Paseo terminal? If only a terminal, session state, `lastMessage`, and `send` will be weaker than Orca's `agent list` rows.
2. **Board.** Do you need the column board in Paseo? If yes, is a plugin (a workspace panel) acceptable, or is a label and title convention enough? Should Paused, Blocked, Needs Attention, In Progress, In Review, and Done stay as six states?
3. **Orchestrator bot.** Do you want the scheduled bot to keep existing (needs a precheck replacement) or become a heartbeat of one long-lived Paseo agent (`paseo heartbeat create`)? The heartbeat is simpler but loses the "no agent run when idle" saving.
4. **Parentage.** On Paseo, does a worktree created from an agent-scoped session become a child of that agent or filed under it in the UI? prflow's review worktrees must be top-level. (Orca bug-workaround code exists for exactly this.)
5. **Archive semantics.** Should archive keep the branch (as today, with prflow's own guarded delete) or delete it (`paseo worktree archive`)? Is `workspace archive` safe on a dirty tree?
6. **Both at once?** Will you run Orca and Paseo in parallel for a while (the interface with `AW_HOST` detection), or switch once? That decides whether config needs per-host sections.
7. **`handoff` and system prompts.** The Pi harness prompt hard-routes worktree tasks to `handoff` and requires `task-status` on every response. Should these prompts become host-neutral now or stay Orca-specific until the Paseo adapter works?
8. **Plugins.** Are `orca-excalidraw` and `orca-spreadsheet` needed after the move? There is no known Paseo twin.
9. **Tests.** Is it acceptable to replace the argv-exact Orca tests (368 lines) with adapter contract tests plus a thin set of Orca argv tests?

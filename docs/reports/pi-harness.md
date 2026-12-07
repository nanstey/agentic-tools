# Pi harness

Part of the engineering-system report set. High-level view of the Pi harness under `harness/pi/` and `agents/`: what it is made of, what is unusual about it, and how it improves itself. For the skills it loads, see [skills-system.md](skills-system.md).

## 1. What it is

Pi is the coding agent. This repo turns stock Pi into a managed harness by adding five things on top of it.

| Piece | What it is | Where |
| --- | --- | --- |
| Config | Settings, system-prompt addition, keybindings, per-extension config | `harness/pi/*.json`, `APPEND_SYSTEM.md` |
| Packages | Third-party Pi extensions for subagents, messaging, Jev, web, fallback models and UI | `settings.json`, `vendor/` |
| Patches | Version-pinned diffs that change those packages' behavior | `harness/pi/patches/` |
| Roles | Five subagent profiles: `scout`, `researcher`, `planner`, `worker`, `reviewer` | `agents/` |
| Loop | Extension, CLI and prompts that turn reported friction into PRs | `extensions/self-improve.ts`, `bin/pi-improve`, `prompts/` |

```mermaid
flowchart TB
  Repo["agentic-tools repo<br/>source of truth"]
  Repo -->|"install.sh copy"| Cfg["settings, APPEND_SYSTEM.md,<br/>subagents.json, extensions config"]
  Repo -->|"install.sh patch"| Pkgs["installed packages<br/>pi-subagents, pi-jev, pi-intercom, ..."]
  Repo -->|"install.sh copy, only if patches succeed"| Roles["5 role profiles"]
  Repo -->|"symlink"| Skills["skills"]
  Cfg & Pkgs & Roles & Skills --> Pi["Pi session"]
  Pi -->|"report_harness_issue"| Loop["self-improvement loop"]
  Loop -->|"PR to"| Repo
```

Config is copied, not linked, because Pi may rewrite it. Skills are linked, so an edit is live at once.

## 2. What is interesting

**F1 Policy lives in patches, not in prompts.** The system prompt says how to delegate, but patches to `@tintinweb/pi-subagents` enforce it. A spawn is rejected before it starts unless it uses one of the five global profiles with an exact, authenticated model and thinking level. Background runs, schedules, nesting and project-local shadow profiles are also refused. The rules do not rely on the model following instructions.

**F2 The main agent keeps your model.** Only spawned children get a routed model. A Jev classifier call picks a tier (`quick`, `standard`, `high`, `premium`) from the task context, and a table maps role and tier to exact model and thinking. The main session changes model only on a provider failure, through a fallback chain.

**F3 Review is cross-family by rule.** The reviewer must come from the other provider family than the producer. The patched `Agent` tool records requested, initial and effective-at-start model and thinking, so the coordinator can check independence instead of assuming it. Missing provenance counts as a review gap.

**F4 Jev is a small decision layer.** Besides tier selection, System One classifies things cheaply: how much thinking a prompt needs (capped, never above one rank over the user's setting without explicit words like `ultrathink`), and whether a reported problem is caused by the harness. It is optional. With no key, everything falls back to plain behavior.

**F5 It fails closed on a bad install.** Managed role profiles are copied only after every policy patch applies. If a package changes upstream, the patch refuses and the profiles are removed. A startup check warns once with recovery steps. Patches are idempotent, and offline tests cover each one and the install, run twice in a sandbox.

**F6 Profiles carry identity.** `pi-auth-profiles` and `pi-secret` keep credentials and per-profile secrets out of the repo. The same repo is safe to publish.

**F7 Sessions can talk.** `pi-intercom` lets local Pi sessions message each other, and the harness config makes every inbound message start a turn in an idle session.

## 3. Delegation model

One coordinator, five narrow roles, foreground only.

```mermaid
flowchart LR
  Main["Main session<br/>decompose, integrate, verify"]
  Jev["Jev tier classifier"] -.->|"quick .. premium"| Main
  Main -->|"exact model + thinking"| Gate{"strict dispatch patch"}
  Gate -->|"allowed"| R["scout / researcher / planner<br/>worker / reviewer"]
  Gate -->|"rejected before spawn"| X["fuzzy model, background,<br/>schedule, shadow profile"]
  R -->|"result + provenance"| Main
  Main -->|"opposite family"| Rev["reviewer verdict"]
```

Roles set capability, not model. Scout and reviewer are read-only. Planner writes only plan files. Researcher has scoped web tools. Worker is the only role that implements.

## 4. Self-improvement loop

The harness fixes its own skills, prompts and config through the same PR process it uses for any code.

```mermaid
flowchart TD
  A["Agent hits harness-caused friction"] --> B["report_harness_issue"]
  H["Human: /reflect or /self-improve now"] --> C
  B -->|"run settles"| G{"scope gate<br/>System One: harness-caused?"}
  G -->|"all entries <= 0.15"| Skip["skipped-scope record"]
  G -->|"otherwise"| C["headless /reflect session<br/>reads previous session log"]
  C --> D{"real, not fixed,<br/>not already in review?"}
  D -->|"no"| Stop["stop"]
  D -->|"yes, up to 3"| E["pi-improve start<br/>new worktree + redacted brief"]
  E --> F["/improve worker<br/>scope, implement, test"]
  F --> P["bare /pr lifecycle<br/>CI + cross-family review"]
  P --> R["ready PR, or draft with a reason"]
  R --> M["human reviews and merges"]
  M -.->|"install.sh"| Live["live harness"]
```

- **What triggers it.** An agent calls `report_harness_issue` for a wrong or stale skill, rule, tool config or installer gap. A human can also run `/reflect`. Provider outages, project bugs and one-off typos do not qualify.
- **What it produces.** One PR per distinct improvement, in its own worktree, by a worker on the standard `/pr` lifecycle. A different model family reviews it. Nothing merges itself.
- **Where it learns from.** The previous session's log, read selectively, plus the open PRs and branches (to avoid duplicates).
- **Guards.** Loop sessions cannot report back, so there is no recursion. Limits are one reflection per source session, 5 reflections per 24 hours, and 3 workers per reflection. A kill switch exists (`/self-improve off`, `PI_SELF_IMPROVE=0`, or a `disabled` file). Briefs and PRs must be redacted because the repo is public. A dry-run mode prints what would happen.
- **Evidence it works.** The repo history has dedicated PRs that tune the loop itself, such as the scope gate (#215), background manual `/reflect` (#228) and ready-for-review marking (#226). The `reflect` skill is the manual version of the same step.

## 5. Install and sync

`install.sh` is idempotent and is the only way a change reaches the machine. A new machine needs two runs: the first links and copies, Pi then installs its packages, and the second applies patches and enables the role profiles. `pi-sync` pulls live config changes back into the repo through an allowlist, and never reads secrets. CI runs `installer`, `agent drift`, `skill links`, `pi package patches` and `pi-improve` checks, so the harness itself is tested like code.

## 6. Observations

- **O1 Enforcement is the standout.** Most agent setups state policy in prompts. This one patches the runtime, so a wrong model, a background agent or a shadow profile cannot start.
- **O2 The improvement loop closes through the repo.** The loop never edits `~/.pi/agent`. A fix is a PR, so it is reviewed, tested and reaches every machine through `install.sh`.
- **O3 Patches are the cost.** Every patch pins an upstream version. A package update can disable managed agents until a patch is rewritten, and the harness chooses safety over availability when that happens.
- **O4 Local drift exists today.** The repo's `APPEND_SYSTEM.md` routes OpenAI work to `gpt-6.1-terra` (#238). The installed `~/.pi/agent/APPEND_SYSTEM.md` on this machine still names `gpt-6-luna`. Re-running `install.sh` would bring it in line. Until then, sessions here route workers and reviewers differently from the repo.
- **O5 Humans stay at the merge.** Every automated path ends at a PR for a person to merge.

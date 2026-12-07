# Pi harness

The Pi harness turns stock Pi into a managed agent. It lives in `harness/pi/` and `agents/`. This report covers what it contains, what is unusual about it, and how it improves itself. Context: [engineering-system.md](engineering-system.md).

## 1. Parts

| Part | What it is |
| --- | --- |
| Config | Settings, a system-prompt addition, keybindings, extension config |
| Packages | Third-party Pi extensions: subagents, messaging, Jev, web access, fallback models, UI |
| Patches | Version-pinned diffs that change those packages |
| Roles | Five subagent profiles: `scout`, `researcher`, `planner`, `worker`, `reviewer` |
| Loop | An extension, a CLI and prompts that turn reported friction into PRs |

```mermaid
flowchart TB
  Repo["Repo: source of truth"] -->|"install.sh"| Pi["Pi session<br/>config, patched packages, roles, skills"]
  Pi -->|"report_harness_issue"| Loop["Self-improvement loop"]
  Loop -->|"PR"| Repo
```

`install.sh` is idempotent and is the only way a change reaches the machine. It copies config and links skills.

## 2. What is unusual

- **Runtime enforces policy.** The prompt describes delegation, and patches to the subagent package enforce it. A spawn fails unless it uses one of the five global profiles with an exact, authenticated model and thinking level. Background runs, schedules, nesting and shadow profiles are refused.
- **The main agent keeps your model.** Only spawned children get a routed model. A Jev classifier picks a tier (`quick`, `standard`, `high`, `premium`). A table maps role and tier to a model.
- **Review is cross-family.** A reviewer comes from the other provider family than the producer. The patched `Agent` tool records the model each child started with, so independence can be checked.
- **Jev is a small decision layer.** It also sets automatic thinking depth (capped near the user's setting) and screens problem reports. It is optional. Without a key, plain behavior applies.
- **A bad install fails closed.** If a patch no longer applies after an upstream change, the role profiles are removed and a startup check warns once.
- **Secrets stay out of the repo.** Per-profile secrets are stored locally, so the repo is safe to publish.

```mermaid
flowchart LR
  Main["Main session"] -->|"exact model + thinking"| Gate{"strict dispatch"}
  Gate -->|"allowed"| Roles["Five roles"]
  Gate -->|"rejected"| X["fuzzy model, background,<br/>schedule, shadow profile"]
  Roles -->|"result + provenance"| Main
```

## 3. Self-improvement

The harness fixes its own skills, prompts and config through the same PR process as any code.

```mermaid
flowchart TD
  A["Agent hits harness-caused friction"] --> B["report_harness_issue"]
  B --> G{"scope gate:<br/>harness-caused?"}
  G -->|"no"| Skip["skip"]
  G -->|"yes"| C["Headless reflection<br/>reads the session log"]
  C --> D["Up to 3 improvement workers,<br/>one worktree each"]
  D --> P["/pr lifecycle with<br/>cross-family review"]
  P --> M["Human merges"]
  M -.->|"install.sh"| Live["Live harness"]
```

- **Trigger.** An agent reports a wrong or stale skill, rule, tool config or installer gap. A human can also run `/reflect`.
- **Output.** One PR per distinct improvement. Nothing merges itself.
- **Guards.** Loop sessions cannot start more loops. Daily and per-run caps apply. A kill switch exists. Briefs are redacted because the repo is public.
- **Closed through the repo.** The loop never edits the installed Pi directory. A fix is a reviewed PR that reaches every machine through `install.sh`.

## 4. Observations

- **Enforcement is the standout.** Most setups state policy in prompts. This one patches the runtime.
- **Patches cost upkeep.** Each patch pins an upstream version. A package update can disable managed agents until the patch is updated. The harness chooses safety over availability.
- **Humans stay at the merge.** Every automated path ends at a PR for a person.

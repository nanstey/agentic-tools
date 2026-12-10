# Agentic tools

Reusable tools for real engineering work across machines and projects.

| Tool Type | Description |
| --- | --- |
| **Skills** | Portable `SKILL.md` workflows for reliable end-to-end tasks. |
| **Agent types** | Pi agent types with role-specific capability boundaries. |

## Quick Start

Clone the repo:
```sh
git clone git@github.com:nanstey/agentic-tools.git
```

Install or update skills, Pi-only agent types, and harness configuration, then report external-tool status:
```sh
bash install.sh
```

External-tool installation requires an explicit action:
```sh
./install.sh --tools
./install.sh --tool gh
bash install.sh --help
```

## Harnesses

`harness/` stores portable, non-secret configuration for supported agent
harnesses. Expand a harness below for its managed files, install destinations,
and runtime behavior.

<details>
<summary><code>harness/pi/</code> (Pi)</summary>

`install.sh` copies Pi configuration and agent profiles into `$PI_AGENT_DIR` (default `~/.pi/agent`) and applies required third-party package patches. See [`harness/pi/README.md`](harness/pi/README.md) for the managed-file table, third-party package patches, the self-improvement loop, `pi-secret`, and machine bootstrap.

</details>

<details>
<summary><code>harness/orca/</code> (Orca plugins)</summary>

`install.sh` installs the plugins listed in `harness/orca/plugins.txt` with `orca plugin install`, approving only the access level you list. See [`harness/orca/README.md`](harness/orca/README.md) for the manifest format and behavior.

</details>

<details>
<summary><code>harness/omp/</code> (OMP)</summary>

`install.sh` links skills into `~/.omp/agent`, copies portable OMP config, applies the status-line settings, and installs OMP packages. The agent profiles are Pi-only. See [`harness/omp/README.md`](harness/omp/README.md) for the managed-file table and behavior.

</details>

## Skills

### Dev

| Skill | Description |
| --- | --- |
| [`git`](skills/dev/git/SKILL.md) | Runs everyday git workflows from one command — branching, worktrees, change review, commits, rebasing, and conflict resolution. Use when work needs a branch or worktree, changes need grouping or committing, a branch needs rebasing, or a stopped merge/rebase has conflicts. |
| [`pr`](skills/dev/pr/SKILL.md) | Acts on one pull request from its branch or worktree: creates, publishes, describes, rebases or restacks, fixes and reruns CI, handles review threads, reviews and publishes reviews, marks ready, merges, and manages stacks. Use when working on a specific PR or when asked to run a `/pr` command. |

### Env

| Skill | Description |
| --- | --- |
| [`worktree-env`](skills/env/worktree-env/SKILL.md) | Builds a project-specific, idempotent worktree bootstrap that copies approved local configuration, installs dependencies, and allocates collision-free service ports. Use when a repository needs repeatable isolated development environments for Git or Orca worktrees. |
| [`new-app`](skills/env/new-app/SKILL.md) | Scaffolds a new local software project from scratch — folder structure, git, README, LICENSE, .gitignore, optional CI, and a first commit — delegating language-specific init to the ecosystem's own tool. Use when starting a brand-new local application. |
| [`new-repo`](skills/env/new-repo/SKILL.md) | Creates and configures a private GitHub repository for an existing local git project, including protected-main and squash-only policy. Use when a local repository needs a GitHub remote. |
| [`orca-repo`](skills/env/orca-repo/SKILL.md) | Registers an existing local git repository with the Orca IDE and verifies it is tracked, optionally setting its base ref. Use when a local repository should appear in Orca. |

### Workflow

| Skill | Description |
| --- | --- |
| [`idea-to-pr`](skills/workflow/idea-to-pr/SKILL.md) | Takes an idea from evidence-backed discovery through a built, tested, and validated pull request. Use when a feature idea or change request should be driven end-to-end to a review-ready PR. |
| [`flow-design`](skills/workflow/flow-design/SKILL.md) | Designs a platform-neutral delegation plan with roles, gates, and return contracts. Use when a task needs coordinated execution designed before work begins. |
| [`build`](skills/workflow/build/SKILL.md) | Implements scoped changes from a plan file, context, or inline plan in one pass, then validates against the acceptance items. Use when execution should start from existing requirements. |
| [`review-code`](skills/workflow/review-code/SKILL.md) | Produces one source-verified review packet with optional fix planning or working-tree remediation. Use when a changeset needs coordinated quality, refactor, and security review. |
| [`planning`](skills/workflow/planning/SKILL.md) | Plans a change as one short document. Runs discovery, asks the user the product decisions it cannot settle in one batch, then writes decisions, acceptance criteria, approach, and risks. Use when a change needs a plan before building, from a small feature to a cross-component effort. |
| [`prflow`](skills/workflow/prflow/SKILL.md) | Watches open PRs, review requests, and leftover worktrees across accounts: classifies each, keeps a ledger behind safety rails, keeps worktree board columns in step with their PRs, unblocks Blocked cards, archives unused merged worktrees, and hands PR work and PR reviews to Pi sessions that run the `pr` skill. Use when asking which PRs need attention, running or scheduling a tick, or managing dispatches and pauses. |
| [`repo-sync`](skills/workflow/repo-sync/SKILL.md) | Keeps the main checkout of every Orca-tracked repo current by fast-forwarding it to origin's default branch only when it is clean, on that branch, and not ahead, and reports only stuck checkouts, failures, and pulls in selected repos. Use when updating local main checkouts, checking why a checkout is not updating, pausing or resuming repo-sync, or scheduling a recurring sync. |
| [`egm`](skills/workflow/egm/SKILL.md) | Produces and independently stress-tests planning artifacts through context-rich drafting, fresh-context review, and human decisions. Use when a change needs a concept brief, design document, design review, documentation hierarchy, or specification drift check. |

### Agent

| Skill | Description |
| --- | --- |
| [`context-engineering`](skills/agent/context-engineering/SKILL.md) | Audits a given scope (skill, system prompt, tool set, CLAUDE.md, or project) against context engineering best practices and applies improvements. Evaluates signal-to-noise ratio, system prompt altitude, tool design, retrieval strategy, and long-horizon technique selection. |
| [`scope`](skills/agent/scope/SKILL.md) | Confirms and normalizes analysis scope, then returns clear scope assumptions. Use when work needs explicit boundaries before scanning files. |
| [`reflect`](skills/agent/reflect/SKILL.md) | Reviews the current session for problems and their eventual fixes, then proposes durable improvements to repo skills, scripts, or docs that prevent recurrence. Use when a session hit avoidable friction worth turning into a lasting fix. |
| [`handoff`](skills/agent/handoff/SKILL.md) | Hands a task off to a new standalone Pi session in a fresh Orca worktree that drives it to review-ready PRs with idea-to-pr, then stops work on it. Use when the user asks to run, continue, or give a task in a new worktree or to another agent. |
| [`orca-task-status`](skills/agent/orca-task-status/SKILL.md) | Keeps the agent's own Orca worktree board status current (In Progress, Needs Attention, Blocked, Paused, In Review, Done) at the start and end of every response, and removes the worktree after its PR merges once no work remains. Use when starting or ending a response inside an Orca worktree, or when the user asks to set, check, or clean up this task's status. |
| [`orca-orchestrator`](skills/agent/orca-orchestrator/SKILL.md) | Runs an Orca orchestrator bot on a schedule — a precheck that starts an agent run only when repo-sync or prflow has something new, a prflow brief is waiting to go out, or an earlier run did not complete (replaying its feed and alerting on the desktop), and a runbook that turns the feed into a status-grouped report, moves PR work forward through existing sessions, and stays silent when nothing needs the user. Use when setting up or running the scheduled orchestrator bot, reading its feed, or diagnosing its precheck. |
| [`durable`](skills/agent/durable/SKILL.md) | Operates the Durable local agent engine through its CLI. Use when checking, attaching to, chatting with, queueing, stopping, or approving Durable work. |

### Writing

| Skill | Description |
| --- | --- |
| [`terse`](skills/writing/terse/SKILL.md) | Keeps responses concise and outcome-first by removing redundancy and non-essential detail. Use when writing docs, skills, comments, and chat responses. |
| [`concise`](skills/writing/concise/SKILL.md) | Sets clear, concise, actionable communication patterns, reference codes, and scope boundaries. Use when responses should be plain and tightly scoped. |
| [`write-docs`](skills/writing/write-docs/SKILL.md) | Writes clear, precise project documentation that describes behaviour and relationships in plain language. Use when authoring or revising docs such as READMEs, guides, references, or architecture notes. |
| [`deslop`](skills/writing/deslop/SKILL.md) | Remove AI writing patterns from prose. Use this skill when writing, drafting, editing, reviewing, or revising any text to eliminate predictable AI tells, slop, and formulaic patterns. |
| [`bluf`](skills/writing/bluf/SKILL.md) | Structures a message bottom-line-first, stating the main point or request before the context that supports it. Use when a reader must grasp the outcome, decision, or ask before any supporting detail. |
| [`prep`](skills/writing/prep/SKILL.md) | Structures a persuasive case as Point, Reason, Example, Point so a recommendation lands with evidence and reinforcement. Use when arguing for a decision and the reader must be convinced, not merely informed. |
| [`grow`](skills/writing/grow/SKILL.md) | Structures current-to-future planning as Goal, Reality, Options, Will so a plan moves from where things are to a chosen outcome. Use when framing a plan, strategy, or coaching that must bridge a current state to a target. |
| [`observation-impact-question`](skills/writing/observation-impact-question/SKILL.md) | Structures lightweight feedback as Observation, Impact, Question so on-the-spot input stays specific and non-accusatory. Use when giving casual feedback or review comments without a heavy performance-review frame. |
| [`before-after-bridge`](skills/writing/before-after-bridge/SKILL.md) | Structures a results story as Before, After, Bridge so a demo or outcome hooks the audience before explaining the how. Use when presenting results, demos, or change narratives that should lead with impact. |
| [`ste`](skills/writing/ste/SKILL.md) | Rewrites dense or ambiguous English into ASD-STE100 Simplified Technical English so a machine or non-native reader cannot misparse it. Use when text must be parsed without a human to resolve ambiguity — tool descriptions, error messages, inter-agent instructions, system prompts, status reports — or when asked to disambiguate, apply STE100, or do a plain-language rewrite; not for creative or marketing copy. |
| [`ask-a-pro`](skills/writing/ask-a-pro/SKILL.md) | Rewrites a user's prompt into a deeper version of the same task, shaped by what a top professional in the field would do. Use when a prompt should get more depth rather than more scope, or when asked to "ask a pro" or pressure-test a prompt before running it. |

### Visual

| Skill | Description |
| --- | --- |
| [`visual-capture`](skills/visual/visual-capture/SKILL.md) | Capture screenshots and videos of a running site to document UI work — before/after PR evidence, component crops, and multi-page or scroll tours — by driving the playwright-cli tool. Use when the user wants to show what a UI change looks like, capture before/after evidence for a PR, record a walkthrough, or crop a component. |
| [`prototype`](skills/visual/prototype/SKILL.md) | Build a throwaway prototype to answer a design question. Use when the user wants to sanity-check whether a state model or logic feels right, or explore what a UI should look like. |

### Tools

| Skill | Description |
| --- | --- |
| [`playwright-cli`](skills/tools/playwright-cli/SKILL.md) | Automate a browser from the CLI — navigate, interact, snapshot, screenshot, record video, mock network, and run or generate Playwright tests. Use when a task needs real browser actions such as capturing UI, testing web pages, or scripted interactions via the playwright-cli tool. Vendored from `microsoft/playwright-cli` (Apache-2.0). |
| [`chrome-devtools-cli`](skills/tools/chrome-devtools-cli/SKILL.md) | Automate browser tasks and use Chrome DevTools from the CLI. Use when a task needs browser automation or Chrome DevTools access through the chrome-devtools CLI. Vendored from `ChromeDevTools/chrome-devtools-mcp` (Apache-2.0). |
| [`typesafe-ai`](skills/tools/typesafe-ai/SKILL.md) | Builds AI-powered software with TypeSafe System One models (Jev) by turning natural language and application state into typed judgments and probabilities that code composes. Use when a feature needs programmable common sense, when brainstorming what AI could make possible in an app, or when an LLM prompt-and-parse step could become a structured decision such as routing, ranking, extraction, or verification. Vendored from `typesafe-ai/skills` (MIT). |
| [`jev-ultrafast`](skills/tools/jev-ultrafast/SKILL.md) | Runs Jev Ultrafast through its pinned browser agent and verifies the requested page outcome. Use when a Chrome task benefits from its dynamic indexed action space. Upstream: `browser-use/jev-ultrafast` 0.1.0 at `1231850a0bf1a0c0341fe408ef1668dbbfdfac46` (MIT). |
| [`agent-browser`](skills/tools/agent-browser/SKILL.md) | Fast headless browser testing and screenshots from the CLI — navigate, interact via accessibility-tree refs, assert page state, and diff snapshots or screenshots against a baseline. Use when a task needs quick headless browser checks, UI screenshots, or visual regression comparison via the `agent-browser` tool. Upstream: `vercel-labs/agent-browser` (Apache-2.0). |

### Issues

| Skill | Description |
| --- | --- |
| [`issue-create`](skills/issues/issue-create/SKILL.md) | Creates GitHub issues with normalized fields, optional metadata, and verification. Use when opening an issue, including optional parent linking. |

### Code quality

| Skill | Description |
| --- | --- |
| [`bugs`](skills/code-quality/bugs/SKILL.md) | Hunts functional defects in code, a diff, or a repository by tracing real execution paths, challenging each suspect, and reporting only bugs with a concrete trigger, evidence, and suggested fix. Use when asked to find bugs, hunt defects, audit logic or runtime correctness, or check changed code for errors that tests may miss. |
| [`risk-review`](skills/code-quality/risk-review/SKILL.md) | Produces an evidence-led, read-only change review with impact paths, required checks, and verified findings. Use when reviewing a change or supplying a shared quality or security review packet. |
| [`verification`](skills/code-quality/verification/SKILL.md) | Verifies the basic claims of a changeset by seeking executed evidence that the change achieved its stated goal. Use when a change, branch, or diff claims an outcome and that claim needs proof before it is trusted. |
| [`refactor`](skills/code-quality/refactor/SKILL.md) | Reviews and fixes code smells, design principles, maintainability, over-engineering. Use when exhaustive review, simplification, extraction, or refactor planning should lead to behavior-preserving fixes. Diagnosis only with --report. |
| [`complexity`](skills/code-quality/complexity/SKILL.md) | Measures cyclomatic complexity, function length, and parameter count on code with Lizard, then judges whether code needs refactoring. Use when self-assessing code you wrote or changed, deciding if a refactor is warranted, or finding the most complex functions in a scope. |
| [`security`](skills/code-quality/security/SKILL.md) | Reviews code, a diff, or a repository for exploitable security flaws by tracing attacker-controlled input to dangerous sinks, then reports verified findings with severity, confidence, and suggested fixes. Use when asked to security-review, audit, or check code for vulnerabilities, secrets, unsafe dependencies, or weak auth, or after changes to auth, input handling, secrets, or trust boundaries. |
| [`scrutiny`](skills/code-quality/scrutiny/SKILL.md) | Interrogates a build or design silently across the relevant engineering domains, resolving what the codebase and sensible defaults can answer and surfacing only the decisions that need the user's authority, then builds and verifies. Use when the user asks to build, design, scaffold, architect, or plan any system, feature, service, app, agent, pipeline, connector, or tool — especially when the request is short or underspecified — or asks to "review this architecture", "what am I missing", "ask me the right questions", or "poke holes in this" before implementation. Vendored and adapted from [m4vic/socratic](https://github.com/m4vic/socratic) (MIT). |

Refactor's internal simplification method is vendored and adapted from
[DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
([MIT license](skills/code-quality/refactor/references/simplify.LICENSE)).

### Authoring (project skills)

| Skill | Description |
| --- | --- |
| [`check-skill-name`](.agents/skills/check-skill-name/SKILL.md) | Checks proposed skill names for collisions with reserved or existing names. Use when validating a skill or command name before creation. |
| [`pi-sync`](.agents/skills/pi-sync/SKILL.md) | Captures the portable, non-secret pi config from a live ~/.pi/agent into this repo's harness/pi/ directory and commits it, without reading or copying secrets. Use when live pi config or extensions have drifted from the repo and need to be synced back. |
| [`make-skill`](.agents/skills/make-skill/SKILL.md) | Creates new repo-native skills from plan to scaffolded `SKILL.md` and catalog entry. Use when adding a skill to this repository. |
| [`make-agent`](.agents/skills/make-agent/SKILL.md) | Creates Pi agent types from plan to scaffolded `agents/<name>.md` and catalog alignment. Use when adding a Pi agent type to this repository. |

## Agents

Pi-only agent profiles for focused child work. `install.sh` copies them as regular files only into Pi, not Claude or OMP. The coordinator selects the exact provider-qualified model and thinking level on each `Agent` call. Profiles never pin either value and cannot spawn children. Pi runtime details are under [Pi agent types](harness/pi/README.md#pi-agent-types).

| Agent | Description |
| --- | --- |
| [`scout`](agents/scout.md) | Read-only codebase reconnaissance. Use when focused implementation context is needed. |
| [`researcher`](agents/researcher.md) | Focused web research. Use when sourced external evidence is needed. |
| [`planner`](agents/planner.md) | Planning-artifact author. Use when requirements must become an actionable plan. |
| [`worker`](agents/worker.md) | Narrow implementation agent. Use when an approved task needs one writer. |
| [`reviewer`](agents/reviewer.md) | Read-only independent source reviewer. Use when a diff, plan, or implementation needs evidence-based review. |

The strict dispatch patch requires non-null exact model/thinking for the managed role profiles and rejects unauthenticated, profile-pinned, or unsupported selections before spawn. Child fallback is disabled rather than allowed to widen the routing policy. See [`harness/pi/APPEND_SYSTEM.md`](harness/pi/APPEND_SYSTEM.md) for routing and provenance rules.

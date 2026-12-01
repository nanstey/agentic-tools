# System One opportunities in agentic-tools

Date: 2026-11-30. Base: `main` at `34bfa6f`.

This report lists every place in this repository where a language model makes a decision or pulls a value out of text, and says which of those a System One model could take over. System One models return typed, calibrated answers instead of text: Choice (one option from a set), Noul (probability of yes), and Score (position on ordered levels). TypeSafe's Jev answers those questions. Cloudflare's Clairic extracts typed values (see [Clairic](#clairic)).

Phase 1 is this report only. No code changes. Each top candidate is written so that it can be its own small PR.

## Method

- Swept every file under `skills/`, `agents/`, `.agents/`, `harness/`, `lib/`, and `install/` (603 files) for model calls, agent launches, prompts, and instructions that classify, route, gate, pick, rank, score, verify, detect, or extract. Every item cites `file:line` on `34bfa6f`.
- Read the TypeSafe docs: [index](https://docs.typesafe.ai/llms.txt), [HTTP API](https://docs.typesafe.ai/api/system-one.md), [JavaScript SDK](https://docs.typesafe.ai/sdk/javascript.md), [confidence](https://docs.typesafe.ai/confidence.md), [Noul screen](https://docs.typesafe.ai/patterns/noul-screen.md), and the cookbook index.
- Ran the draft questions for the top candidates on realistic inputs: Pi codemode `models.classify` (served as `openrouter/~typesafe/jev-latest`) and the direct HTTP API (`POST https://api.typesafe.ai/v1/systemone`, served as `jev-1.14.0`). Direct HTTP calls returned in about 60 to 70 ms. These are sanity checks on 4 to 7 cases each, not calibrated evaluations.

## Top candidates

| Rank | ID | Candidate | Location | Primitive | Provider | Effort |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | T1 | prflow feedback triage: decide whether approvals and human comments ask for work | `lib/pr/facts.ts:57-77` | Noul | Jev | M |
| 2 | T2 | prflow idle-session check: read the agent's last message before nudging or retrying | `skills/workflow/prflow/scripts/agents.ts:528-539` | Choice | Jev | S |
| 3 | T3 | Self-improve scope gate: screen a harness-issue report before starting a headless reflection | `harness/pi/bin/pi-improve:268-300` | Noul | Jev | S |
| 4 | T4 | CI failure cause in prflow `ci` briefs | `skills/workflow/prflow/scripts/agents.ts:242-257`, `core/brief.ts:79-89` | Choice | Jev | S |
| 5 | T5 | `pr next` `ui-evidence` judgment computed by Jev instead of the agent | `skills/dev/pr/scripts/core/facts.ts:49`, `cli/args.ts:40` | Noul | Jev | M |
| 6 | T6 | Failing test and error location spans from CI logs | `skills/workflow/prflow/scripts/core/brief.ts:79-89` | Extraction (text, list) | Clairic behind a provider flag | S |

**Why these six.** Each one replaces either a brittle regex or a full LLM session with a sub-100 ms typed call, runs in code the repository already tests, and has a safe fallback: when the answer is missing or uncertain, the current behaviour runs unchanged.

### Sanity-check results

| Candidate | Cases | Result |
| --- | --- | --- |
| T1 approvals | 6 approval bodies | Jev 6/6 correct (yes ≥ 0.97, no ≤ 0.04). The current regex `CHANGES_ASKED` got 2/6 wrong: it missed "Approved with one ask: add a test … and then merge" and flagged "Changes requested in my earlier review are addressed. Ship it." |
| T1 comments | 7 comments | Requests and questions 0.93 to 0.98. "Thanks!", "Folded into #91.", and a closing note 0.02 to 0.05. "LGTM once CI is green 👍" 0.30, which the gate below keeps as feedback. |
| T2 | 6 last messages | 5/6 at confidence ≥ 0.99. `blocked: needs a coordinator with Agent-tool dispatch` split 0.50/0.47 between `needs_input` and `blocked_external` (confidence 0.33), which the gate sends to the current behaviour. |
| T3 | 4 reports | Harness issues 0.81 and 0.85. Provider outage 0.07. User-project bug 0.08. |
| T4 | 5 log excerpts | Registry timeout → `infrastructure` (1.0). Assertion and type errors → `code_or_test` (≥ 0.99). Clock-drift test → `flaky_test` (0.88). Bare "exit code 1" → `unclear` (0.99). |
| T5 | 2 real PRs (#211, #213) | `ui_change` 0.02 to 0.03 for both (correct: no UI). The companion `description-staleness` question separated poorly (matching body 0.77, mismatched file list 0.45), so it is not a top candidate. See I13. |

### Shared building block

Every Jev candidate needs the same small client. The first candidate PR to land adds it. Later PRs reuse it. If two land in parallel, the second rebases onto the first. The contract is fixed here so parallel work produces the same file.

`lib/system-one.ts` (no dependencies, Node 22 `fetch`):

```ts
export type Question =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };
export type Answer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: Record<string, number> };
export interface Judge {
  /** Answers by question id, or null when unconfigured, disabled, timed out, or malformed. Never throws. */
  ask(state: unknown, questions: Record<string, Question>): Promise<Record<string, Answer> | null>;
}
export function jevFromEnv(env?: NodeJS.ProcessEnv): Judge;
```

- The HTTP API accepted every shape above in the sanity checks, including Noul `criteria` as `{ true, false }`. Pi codemode calls the same Noul `bool`.
- Key: `TYPESAFE_API_KEY`. Base URL: `TYPESAFE_BASE_URL`, default `https://api.typesafe.ai`. Model: `AGENTIC_TOOLS_JEV_MODEL`, default `jev-latest`. `AGENTIC_TOOLS_SYSTEM_ONE=0` disables every call.
- No key, `AGENTIC_TOOLS_SYSTEM_ONE=0`, a non-2xx response, a timeout (default 3 s), or an answer missing an expected id or holding a non-finite number all return `null`. Callers treat `null` as "no judgment" and keep today's behaviour.
- Tests inject a fake `Judge`. CI never calls the network.
- Callers record the question version and the answer next to the decision it drove (event detail or ledger), so wrong answers can be replayed.

`install.sh` already writes `TYPESAFE_API_KEY` to `~/.config/environment.d/90-typesafe.conf` (`install/modules/pi.sh:135-143`), so systemd-launched processes see it. Whether Orca automation prechecks inherit it is open ([Q2](#open-questions)).

## Existing System One usage

| ID | Location | What it does | How it is wired |
| --- | --- | --- | --- |
| E1 | `harness/pi/APPEND_SYSTEM.md:84-145` | Tier selection (quick, standard, high, premium) for every subagent spawn | Coordinator runs `models.classify` in codemode, Choice, falls back to `standard` when no classifier answers |
| E2 | `skills/code-quality/security/SKILL.md:36`, `references/jev.md`, `references/questions.json` | Advisory triage of security leads (source control, safeguard, exploitability, severity) | Agent calls the classifier tool; Noul mapped to `bool`; answers order verification but never create or dismiss findings |
| E3 | `skills/code-quality/risk-review/SKILL.md:51`, `references/jev.md`, `references/questions.json` | Advisory quality-review judgments | Same pattern as E2 |
| E4 | `harness/pi/pi-jev-auto.conf:2-7`, `harness/pi/patches/pi-jev*.patch` | pi-jev extension: automatic skill routing, thinking level, tool guard; model switching, agent dispatch, and compaction are off | Third-party extension, patched by `install.sh` |
| E5 | `harness/pi/extensions/jev-router-openrouter-fallback.ts:1-62` | Routes pi-jev to OpenRouter's System One endpoint when no TypeSafe key exists | Sets `PI_JEV_API_KEY`, `PI_JEV_BASE_URL` |
| E6 | `skills/tools/jev-ultrafast/SKILL.md`, `skills/tools/agent-browser/SKILL.md:140-145` | Browser agent that picks page actions with Jev | External CLI |
| E7 | `skills/tools/typesafe-ai/SKILL.md` | Authoring guidance for System One integrations | Skill |

No TypeScript script in this repository calls System One today. All current usage is agent-side (codemode or extension). The candidates below are the first script-side integrations, which is why they share one client.

## Full inventory

Verdict key: **Jev**, **Clairic**, **Jev advisory** (answer informs an LLM or person but cannot decide alone), **keep LLM**, **keep code**. Priority 1 is highest. Items T1 to T6 carry the full detail. Other items give the essentials.

### prflow and shared PR facts

**I1. Informational approval (T1).** `lib/pr/facts.ts:57-62`. Decides whether an `APPROVED` review asks for changes. Mechanism: regex `CHANGES_ASKED`. A wrong "informational" drops real feedback; a wrong "asks" starts a needless Pi session. Verdict: Jev. Priority 1.

**I2. Every human comment counts as feedback (T1).** `lib/pr/facts.ts:72-77` and `97-103`, `skills/workflow/prflow/scripts/core/brief.ts:57-76`. Any human issue comment newer than the head triggers a `comments` dispatch, including "Thanks!". Mechanism: author type and timestamp only. Verdict: Jev. Priority 1.

**I3. Bot feedback rules.** `lib/pr/facts.ts:40-54`. A bot's `CHANGES_REQUESTED` review and its unresolved inline threads count; its other comments do not. Bot threads are often nits or already fixed. Primitive: Noul "Does this unresolved review-bot thread still ask for a change the latest commit does not address?" with the thread and the touched hunk as state. Needs the hunk, which prflow does not fetch today. Verdict: Jev, later. Priority 17.

**I4. Idle session after a brief (T2).** `skills/workflow/prflow/scripts/agents.ts:528-539`, `templates/briefs/nudge.md:4`. An idle session with the PR unchanged always gets one nudge, then is marked stale and retried in a fresh session. The session's last message is stored but never read. Verdict: Jev. Priority 2.

**I5. Dispatch settled.** `skills/workflow/prflow/scripts/agents.ts:216-222`. A dispatch is done when the PR moved on (new head, new feedback, trigger gone). Deterministic and correct as a trigger. The same T2 question could also flag "PR moved but the agent says it failed". Verdict: keep code, optional T2 extension.

**I6. Log excerpt line filter (T4, T6).** `skills/workflow/prflow/scripts/core/brief.ts:79-89`. Keeps the last 20 lines matching `/error|fail|exception|assert|expected|panic|not ok|✗|×/i`. Misses causes worded differently and keeps noise such as `0 failed`. Verdict: Clairic for spans (T6). A Jev alternative is a per-line Score of "names the cause", which costs one question per line. Priority 6.

**I7. CI failure cause (T4).** `skills/workflow/prflow/scripts/agents.ts:242-257`. Every failed or cancelled check becomes a `ci` brief and a Pi session, including registry timeouts a rerun would fix. Verdict: Jev. Priority 4.

**I8. Review-request priority.** `skills/workflow/prflow/SKILL.md:151`, `scripts/core/classify.ts:168-205`. Low priority only when another human approved. Primitive: Score "How much review attention does this PR need?" over title, body, and file stats, levels from "trivial, mechanical" to "risky, cross-component". Only reorders rows. Verdict: Jev. Priority 19.

**I9. Review draft consistency.** `skills/workflow/prflow/scripts/core/draft.ts:85-140`. Parses `Verdict:` and `Coverage:` lines. Structure stays in code. Primitive: Noul "Does `summary` describe a blocking problem?" compared with `verdict: approve`. Shown to Noel as a warning on the draft, never changes it. Verdict: Jev advisory. Priority 16.

**I10. Trivial delta for a later review head.** `skills/workflow/prflow/templates/briefs/review.md:53`. The reviewer may drop to `light` when the delta since a complete draft is trivial. Primitive: Noul over the delta stat and hunks. Verdict: Jev advisory. Priority 23.

**I11. Review body cleanup.** `skills/workflow/prflow/scripts/core/classify.ts:20-33`. Strips HTML comments and alert blocks. Verdict: keep code.

### pr skill

**I12. Placeholder description.** `skills/dev/pr/scripts/core/facts.ts:25-27`. Regex for missing `## Summary`, `## Changes`, `## Testing` headings or a title starting with `title`, `placeholder`, or `todo`. Structural check. Verdict: keep code.

**I13. Description staleness.** `skills/dev/pr/scripts/cli/args.ts:40`, `scripts/core/lifecycle.ts:34`, `references/03-description.md:12`. The agent supplies `--judged description-staleness=pass|fail`. Primitive: Noul "Does the PR title and body describe the changes in `changed_files`?" The sanity check separated poorly with a file list as the only evidence (0.77 versus 0.45). It needs per-file hunk summaries as state and a labeled set before use. Verdict: Jev advisory, after evaluation. Priority 12.

**I14. UI evidence needed (T5).** `skills/dev/pr/scripts/core/facts.ts:49`, `references/03-screenshots.md:12`. Verdict: Jev. Priority 5.

**I15. Required-check policy.** `skills/dev/pr/references/_policy.md:42-50`, `cli/args.ts:40`. Needs branch protection, rulesets, and workflow reading. Jev could label each job (independent CI, review-dependent CI, human approval, queue or release) once the agent has gathered them. Verdict: keep LLM, Jev advisory per job. Priority 26.

**I16. Claims and evidence.** `skills/dev/pr/scripts/core/facts.ts:29-31` (regex for `head: <oid>` in `## Evidence`), `references/08-verification.md:18` (classify each claim's evidence `ok`, `missing`, `stale`, `mismatch`). The head check stays in code. Per-claim support is the [citation check](https://docs.typesafe.ai/cookbooks/citation_check.md) shape: Choice "Does `evidence` support `claim`?" with `supports`, `contradicts`, `unrelated`, `insufficient`. Verdict: Jev advisory. Priority 13.

**I17. Review depth.** `skills/dev/pr/references/_policy.md:27-38`, `references/06-review.md:15`, `skills/workflow/idea-to-pr/SKILL.md:73`. Choice of `skip`, `light`, `standard`, `deep` from evidence. Same shape as E1. Primitive: Choice over diff stat, touched surfaces, and test changes, with code-enforced floors (never `skip` without a docs-only result; sensitive paths force `deep`). Verdict: Jev advisory, can only raise depth. Priority 10.

**I18. Finding category and severity.** `skills/dev/pr/references/_policy.md:19-25`. `request`, `nit`, `existing` after source verification. Verdict: keep LLM, Jev advisory as in E2.

**I19. Classify review feedback before fixing.** `skills/dev/pr/references/07-comments.md:12`. Reuses the T1 question per thread. Verdict: Jev advisory. Priority 18.

**I20. CI root cause and flakiness.** `skills/dev/pr/references/05-ci.md:13`. Reuses the T4 question in `pr checks`. Verdict: Jev advisory. Priority 9 (follows T4).

**I21. Review event selection.** `skills/dev/pr/references/06-review.md:31`. Derived from packet verdict and coverage. Verdict: keep code.

**I22. Docs-only substitute.** `skills/dev/pr/scripts/phases/06-docs-only.ts:33`, `scripts/core/resolve.ts:102`. Security gate on paths and content. Verdict: keep code. A model must never widen it.

**I23. Bot and author detection.** `skills/dev/pr/scripts/phases/07-threads.ts:79`. Verdict: keep code.

**I24. Inline comment anchor.** `skills/dev/pr/references/06-review.md:27`. "Closest applicable hunk." Primitive: Choice over candidate hunks found in code. Verdict: Jev advisory. Priority 27.

### orca-orchestrator

**I25. Precheck starts a run whenever the feed is non-empty.** `skills/agent/orca-orchestrator/scripts/core.ts:121-134`, `SKILL.md:120`. The run then often answers `NO_REPLY`. Primitive: Noul "Does this feed hold anything new that needs the user or an orchestrator action?" applied only when the feed has no due dispatches and no failures (those always start a run). Skipping a needed run delays it by one tick (15 minutes). Verdict: Jev, after measuring how many runs end in `NO_REPLY` ([Q3](#open-questions)). Priority 21.

**I26. Diagnose a stalled dispatch before `prflow recover`.** `skills/agent/orca-orchestrator/SKILL.md:63`. Primitive: Choice `transient`, `needs_person`, `persistent`, `unclear` over the stale reason and last message. Sanity check: 4/4 plausible, confidence 0.75 to 0.99. Put the answer in `prflow status --format json` so the bot reads a label instead of re-deriving it. Verdict: Jev advisory. Priority 7.

**I27. Report grouping.** `skills/agent/orca-orchestrator/SKILL.md:112-120`. Mostly follows prflow kinds. Verdict: keep code and LLM.

**I28. Review draft summaries for the user.** `skills/agent/orca-orchestrator/SKILL.md:64-66`. Generation. Verdict: keep LLM.

### orca-task-status

**I29. Response outcome.** `skills/agent/orca-task-status/SKILL.md:35-40`. The agent picks `finished`, `needs-input`, `blocked`, or `paused` for each response. Primitive: Choice over the final assistant message, run by a Pi extension at turn end, used to check the outcome the agent chose. Verdict: Jev advisory. Priority 22.

**I30. Blocked reason and condition.** `skills/agent/orca-task-status/SKILL.md:65-78`, `lib/blocked.ts:36-66`. The agent writes a reason and picks `checks-pass`, `pr-approved`, `pr-merged <ref>`, or `manual`. Clairic could pull PR references out of the reason as exact spans; Jev could pick the condition kind. Verdict: Clairic plus Jev, advisory. Priority 24.

### Self-improvement loop

**I31. Scope gate (T3).** `harness/pi/bin/pi-improve:268-300`, `harness/pi/prompts/reflect.md:17`. Verdict: Jev. Priority 3.

**I32. Duplicate issue check.** `harness/pi/prompts/reflect.md:21`, `harness/pi/bin/pi-improve:298` (dedupe by source session hash), `:377` (dedupe by slug). Different sessions reporting the same problem both start reflections. Primitive: Noul per pair "Do these two reports describe the same harness problem?" against reports from the last 7 days and open self-improve PR titles. Verdict: Jev. Priority 11.

**I33. Reviewer verdict.** `harness/pi/prompts/improve.md:40`. Parses `VERDICT: APPROVE`. Verdict: keep code.

### Pi harness

**I34. Tier selection.** E1. Already Jev.

**I35. Cross-family reviewer choice.** `harness/pi/APPEND_SYSTEM.md` (Cross-model verification). Table lookup. Verdict: keep code.

**I36. Handoff tier.** `skills/agent/handoff/SKILL.md:20`. Reuses E1. No change.

### Writing skills

**I37. deslop lint false positives.** `skills/writing/deslop/scripts/deslop-lint.sh:16`, `skills/writing/deslop/SKILL.md:69`. Word list flags `harness`, `canonical`, `ecosystem` even when they are precise terms, and the skill treats every flag as a miss. Primitive: Noul per flag "Is `term` used as vague, decorative vocabulary in `sentence`?" Sanity check: `harness` 0.12, `canonical` (in "canonical JSON") 0.06, `leverage` 0.92, `robust` (as praise) 0.87. Verdict: Jev advisory (adds a probability column; keeps exit codes unless a flag is set). Effort S. Priority 8.

**I38. deslop structures and tropes.** `skills/writing/deslop/references/structures.md`, `references/tropes.md`. Not linted at all. Primitive: one Noul per pattern per paragraph. Verdict: Jev advisory. Priority 28.

**I39. STE noun clusters.** `skills/writing/ste/scripts/ste-lint.py:22-23`. Left out because it needs part-of-speech tagging. Primitive: Noul per candidate phrase. Verdict: Jev advisory. Priority 29.

### git skill

**I40. Branch and commit type.** `skills/dev/git/references/branch.md:23`, `references/commit.md:20`. Choice of `feat`, `fix`, `chore`, and so on. The agent writes the message anyway. Verdict: keep LLM.

**I41. Action inference.** `skills/dev/git/SKILL.md:26`. Verdict: keep LLM.

**I42. Untracked file classes.** `skills/dev/git/references/changes.md:23`. Relocation, net-new, or follow-on. Verdict: keep LLM (needs content comparison).

**I43. Conflict resolution.** `skills/dev/git/references/conflicts.md:6,24`. Verdict: keep LLM.

### Code quality and workflow skills

**I44. Verification claim verdicts.** `skills/code-quality/verification/SKILL.md:33-39`. Per-claim `verified`, `partial`, `unverified`, `contradicted`, `unsupported` from gathered evidence. Same citation-check shape as I16. Verdict: Jev advisory. Priority 14.

**I45. Plan `judge` checks.** `skills/workflow/planning/SKILL.md:73`. "Use `judge` only for a single binary claim that cites evidence and may answer unknown." That is a Noul by definition. A `judge` runner would ask Jev and report the probability. Verdict: Jev. Priority 15.

**I46. scrutiny depth and pack routing.** `skills/code-quality/scrutiny/SKILL.md:55-80`. Choose core or full domain files and zero to two packs. Primitive: one Noul per domain and pack over the request. Saves context by loading fewer files. Verdict: Jev advisory. Priority 20.

**I47. context-engineering row is conditional.** `skills/workflow/review-code/SKILL.md:61`. Path rule already exists in `skills/dev/pr/scripts/core/resolve.ts:102`. Verdict: keep code.

**I48. Bug confidence and severity.** `skills/code-quality/bugs/SKILL.md:45`. Verdict: keep LLM, Jev advisory as in E2.

**I49. reflect ranking and gap type.** `skills/agent/reflect/SKILL.md:26-28`. Verdict: keep LLM (I31 and I32 cover the cheap gates).

**I50. Skill-name near matches.** `.agents/skills/check-skill-name/SKILL.md:28-31`. Edit-distance rules miss semantic overlaps such as `critique` against `review`. Primitive: Noul "Would a user confuse these two skill names?" Verdict: Jev advisory. Priority 30.

**I51. Planning question ranking.** `skills/workflow/planning/SKILL.md:44`. Verdict: keep LLM.

**I52. worktree-env key classes.** `skills/env/worktree-env/SKILL.md:23,37`. Classify environment keys by name only as copied input, generated value, or excluded. Primitive: Choice per key name. Values never leave the machine. Verdict: Jev advisory. Priority 25.

**I53. idea-to-pr triage.** `skills/workflow/idea-to-pr/SKILL.md:71-78`. Narrow or broad idea. Verdict: keep LLM.

**I54. Manual blocked cards.** `skills/workflow/prflow/scripts/unblock.ts:119`. Verdict: keep code.

## Candidate details

### T1. prflow feedback triage

- **Decides.** Whether a human approval body or human issue comment asks the PR author to act. Today: `informationalApproval` regex (`lib/pr/facts.ts:57-62`) and "every human comment counts" (`lib/pr/facts.ts:72-77`).
- **State.** `{ kind: "approval" | "comment", body }`, body after `cleanBody`. No other PR text.
- **Questions.**
  - Approval: Noul "This is the body of a GitHub review that APPROVED a pull request. Does the body ask the PR author to change something in this PR before merging it?" `true`: "The reviewer asks for a fix, change, or addition in this PR, even politely or as a condition of the approval." `false`: "The body only approves, praises, comments, mentions optional nits explicitly marked optional, or defers work to a separate follow-up."
  - Comment: Noul "A person left `comment` on a pull request authored by someone else. Does the comment ask the PR author to do something: change code, answer a question, or respond?" `true`: "It requests a change, asks a question, reports a problem, or expects a reply." `false`: "It only thanks, acknowledges, approves, gives status, or says the matter is closed."
- **Gate.** Approval counts as feedback when the regex matches or `p ≥ 0.5`. A comment stops counting only when `p ≤ 0.10`. Missing answer: today's rule.
- **Benefit.** Fewer needless `comments` sessions, fewer missed approval asks (2/6 regex errors in the sample).
- **Risk.** A wrong "no" hides a request until the next human comment. The low threshold and the report row (the item still appears) limit this.

### T2. prflow idle-session check

- **Decides.** What an idle session said about the brief before prflow nudges it or marks it stale (`agents.ts:528-539`).
- **State.** `{ brief_kind, pr_unchanged_since_brief: true, last_message }`.
- **Question.** Choice "A coding agent was sent a brief to fix one pull request and its terminal is now idle. `last_message` is the agent's final message. What does the message say about the work?"
  - `finished`: "The agent says it completed the work, for example it pushed a fix, rebased, or replied to the feedback."
  - `needs_input`: "The agent asks a question or says it needs a decision, credential, permission, or other input from a person before it can continue."
  - `blocked_external`: "The agent says it cannot continue because of something outside its control that no answer from a person would fix right now, such as a missing tool, outage, or another PR that must merge first."
  - `incomplete`: "The agent stopped partway, reports progress or a plan without saying it finished, or the message is empty or unrelated."
- **Gate.** Act on `needs_input` or `blocked_external` only at confidence ≥ 0.8: emit `needs-decision` with the message and skip the nudge and the fresh-session retry. `finished` with the PR unchanged at confidence ≥ 0.8: `needs-decision` "agent reports done but the PR did not change". Anything else: today's ladder.
- **Benefit.** Stops retry loops that start new Pi sessions for work that waits on a person.
- **Risk.** A wrong `needs_input` parks an item that a nudge would have moved. The user sees it in the report.

### T3. Self-improve scope gate

- **Decides.** Whether a `report_harness_issue` report describes a harness problem before `pi-improve reflect` starts a headless Pi session (`harness/pi/bin/pi-improve:268-300`; scope rule at `harness/pi/prompts/reflect.md:17`).
- **State.** `{ report: { category, summary } }` for each entry in the report file.
- **Question.** Noul "An agent filed this report about a problem in its session. Is the problem caused by the agent harness itself: a skill, agent profile, system-prompt rule, tool, extension, installer, or config in the shared harness repo that is wrong, contradictory, stale, or missing?" `true`: "A harness file or tool behaved wrongly or misled the agent, and changing the harness would prevent it." `false`: "A bug in the user's own project, a one-off agent or user mistake, a provider outage, quota or rate-limit error, a third-party bug the harness cannot patch, or a preference without a problem."
- **Gate.** Skip only when every entry has `p ≤ 0.15`. `--force` bypasses. Record the skip and probabilities in the run log.
- **Benefit.** Saves full reflection runs (capped at 5 per day by `harness/pi/self-improve.json`) on outages and project bugs.
- **Risk.** A skipped real issue. The report file stays on disk, and the user can force it.

### T4. CI failure cause

- **Decides.** Likely cause of each failed job before prflow briefs a Pi session.
- **State.** `{ job_name, excerpt }` from `logExcerpt`.
- **Question.** Choice "`excerpt` is the tail of a failed CI job log. What most likely caused the failure?"
  - `code_or_test`: "A compile error, type error, lint error, or a test assertion that fails because of the code under test."
  - `infrastructure`: "The runner, network, registry, rate limit, timeout, disk, or service outside the repository failed; rerunning may pass without a code change."
  - `flaky_test`: "A test that depends on timing, ordering, or randomness failed in a way that a rerun may pass."
  - `unclear`: "The excerpt does not show the cause."
- **Gate.** Advisory only. prflow's `gh` adapter allows no writes (`scripts/adapters/gh.ts:28-29`), so prflow does not rerun jobs itself. The brief states the label and probability, and the `pr` skill reruns before editing code. All jobs `infrastructure` at ≥ 0.9: the report row says "likely infrastructure".
- **Benefit.** Sessions start with a cause hypothesis instead of reading logs to find one.

### T5. `pr next` UI evidence

- **Decides.** Whether the PR changes a visual UI that needs screenshots (`--judged ui-evidence`).
- **State.** `{ pr: { title, changed_files: ["path +a -d", ...] } }`.
- **Question.** Noul "Do the changed files change a user-facing visual interface (web page, app screen, styles, or rendered components) that a screenshot could show?"
- **Gate.** `p ≤ 0.10` → not applicable. Otherwise the agent judges as today (a model "yes" never forces screenshots without the agent checking).
- **Benefit.** Removes one agent judgment turn per PR head for most PRs in these repos, which change no UI.

### T6. CI log extraction with Clairic

- **Extracts.** `failing_tests` (list of text) and `error_locations` (list of text, `path:line`) from the raw failed-job log, as exact spans.
- **Why Clairic.** Text answers are spans of the input with character offsets, so the brief quotes real log lines instead of regex hits. Jev cannot return values.
- **Gate.** Use extracted lines only when every item has a span and `p_null < 0.5`. Otherwise use `logExcerpt`.
- **Status.** Untested. Noel has no Clairic access yet. Build behind a provider interface that is off without credentials.

## Keep as LLM

- **Writing and editing**: briefs, PR bodies, review comments, commit messages, plans, reports (I28, I40, I51). These are generation.
- **Source verification**: bug, security, and review findings (I18, I48), conflict resolution (I43), untracked-file analysis (I42). They need multi-step reading of code.
- **Policy discovery**: required checks from branch protection and workflows (I15). It needs tool calls before any judgment is possible.
- **Reflection and root cause**: reflect ranking and gap analysis (I49), orchestrator diagnosis beyond the I26 label.

## Keep as code

Structure and policy gates: docs-only substitute (I22), event selection (I21), bot detection (I23), placeholder headings (I12), evidence head marker (I16), draft parsing (I9), body cleanup (I11), unblock conditions (I54), reviewer verdict parsing (I33), reviewer family selection (I35). A model judgment must never widen a security or merge gate.

## Clairic

Verified from Cloudflare's [model page](https://developers.cloudflare.com/ai/models/%40cf/cloudflare/clairic/), [launch post](https://blog.cloudflare.com/clairic-extraction-model/), and the [System One SDK page](https://docs.system-one.dev/en/docs/sdk/clairic):

- Clairic is a System One **extraction** model from Cloudflare, not a decision model. It returns typed values for named fields: text, number, date, time, datetime, duration, list, estimate, forecast. Text answers are spans of the input with character offsets. Most answers carry `confidence` and `p_null`. `value` is `null` when `p_null` exceeds `null_threshold` (default 0.5), and `guess` keeps the best candidate.
- It does not answer Choice, Score, or Noul questions. Cloudflare's decision model is named Clef.
- Hosted on Workers AI as `@cf/cloudflare/clairic`: `POST https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clairic` with a Cloudflare API token, body `{ model: "clairic", state, fields }`. 65,536-token context. Listed at $0.24 per million input tokens, no output charge. Open weights on Hugging Face.

Not verified: behaviour on CI logs or agent messages, latency, and whether the System One SDK's `extract()` works against Workers AI with the same key. So Clairic candidates (T6, I30) must sit behind a provider interface that is off when credentials are missing.

## Open questions

- **Q1. Shared client ownership.** The first candidate PR adds `lib/system-one.ts` with the contract above. Should it instead be its own PR that lands before any candidate?
- **Q2. Environment in Orca automations.** Does the orchestrator precheck and bot run see `TYPESAFE_API_KEY`? Orca spawns prechecks with the app's environment (`skills/agent/orca-orchestrator/SKILL.md:54`). Without the key every candidate degrades to today's behaviour, which is safe but gives no benefit.
- **Q3. `NO_REPLY` rate.** How many orchestrator runs end in `NO_REPLY`? `orca-ide automations runs --id <id>` can tell. It decides whether I25 is worth its risk.
- **Q4. Labeled sets.** Thresholds above come from 4 to 7 cases each. Each candidate PR should keep its cases as test fixtures and record live answers in events, so thresholds can move after a few weeks of real data.
- **Q5. Clairic access.** Which account and token will hold Workers AI access, and should calls go through Workers AI directly or a LiteLLM `/v1/systemone` route?

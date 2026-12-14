# Why the `refactor` row never finishes on Checkfront/guest-widgets#677

Investigation only. No code, GitHub or prflow state was changed. Evidence: the three reviewer transcripts for #677 (`~/.pi/agent/sessions/--home-noel-orca-workspaces-guest-widgets-prflow-review-guest-widgets-677--/`), the #674 and #587 transcripts, `~/.local/state/prflow/events.jsonl`, the PR diff, and the skill sources in this repo. Transcript line numbers are JSONL line indexes in `2026-12-11T22-31-37-757Z_01a2673b-….jsonl` ("T3") unless noted; "T1" is the 12-10 file `…03-03-52-861Z_01a2630e-….jsonl`.

## Summary

The refactor row fails because the skill has no mechanical definition of "complete", and the row asks one medium-effort child to self-grade a 21-file, 2114-line diff. Whether a ledger says `complete` depends on how strictly each child reads "unexamined files mean incomplete", so the same kind of file passes in one child and fails in the next. The four-goal retry then repeats the whole-scope read four times instead of finishing the named gaps, and it is allowed only once. The reviewer's own prompts add a word cap and a "read every changed file's diff" demand that fight each other. The bug is in the skills (`refactor`, `review-code`) and in how the reviewer composes the child prompt. #264 did not cause it and did not fix it.

## 1. Why the row fails at f52997e0

PR diff at f52997e0 (`git diff --stat origin/develop...HEAD`): 21 files, +2114/-57. The 12-10 head (0ec2e828) was 8 files, all bash, workflow YAML and one markdown file. The 13 added files are mostly JS/TS and fixtures:

| Lines | File |
| --- | --- |
| 477 | `fig/scripts/stage-smoke.mjs` |
| 311 | `fig/scripts/loader-deploy.test.sh` |
| 305 | `fig/smoke/plan.mjs` |
| 249 | `fig/smoke/plan.test.ts` |
| 236 | `.github/workflows/deploy.yml` |
| 83 | `fig/scripts/stage-smoke.test.ts` |
| 68 | `fig/smoke/page.html` |
| 3 fixture/host JSON, lockfile, `package.json`, `how-it-works.md`, 3 small bash scripts, etc. | |

### Step 1: full `/refactor --report` run (T3 line 92 dispatch, line 98 result)

The child (`537b3252`, sonnet-5-5, thinking medium) ran 6 tool uses in 38.4 s and 24.9k tokens. It returned `Coverage ledger: incomplete`:

```
simplify: gap line-level read of stage-smoke.mjs, plan.mjs, the .sh scripts and the tests not completed
extract (DRY, SRP): done for deploy.yml …; gap for the other files
principles: 0/17 assessed (not run per card)
smells: 0/5 families assessed (only the complexity and duplication candidates above)
```

Its prose says: "I did not read the line-by-line diffs of plan.test.ts, stage-smoke.test.ts, fixture-check.test.ts, page.html, the fixtures, loader-deploy.test.sh, …" and "I did not assess the principles and smells rows methodically."

Cause, in the child's prompt (T3 line 92, `common2` + `rows.refactor`):

- The reviewer told every row "Under 700 words" and gave a two-part "Review focus" (T343 rollback files plus a delta since a69ac2c6). The refactor child was also told "Read every changed file's diff" and to end with a ledger that is `complete` only if all four goals cover all changed paths. A 700-word cap cannot hold 17 principle outcomes, 5 smell families, a DRY/SRP pass and findings. The child dropped the whole principles and smells rows ("not run per card", which reads like a misreading of "load a principle card … only when relevant").
- The T1 prompt (12-10) had no word cap, and the child used thinking `high`, 14 tool uses, 116 s and 76k tokens. It wrote all 17 principle lines and all 5 families.
- The T3 child ran 6 tool uses. The refactor child is under no turn or token cap (`Agent` was called without `max_turns`; the reviewer profile sets none). It stopped early on its own.

### Step 2: four-goal retry (T3 lines 100 to 111; `refgoals2`)

All four children ran with thinking medium, 8 to 10 tool uses, 33 to 50 s. The same prompt had "Keep under 600 words" and "Cover ALL changed paths … read each file's diff … including tests, fixtures and docs where applicable".

| Goal | Ledger | What the child said it skipped |
| --- | --- | --- |
| simplify | complete | "test bodies sampled, not read line by line: plan.test.ts, stage-smoke.test.ts, fixture-check.test.ts, and the bash test sections of loader-deploy.test.sh beyond line 194" |
| extract | complete | "Not read in detail: `page.html`, the fixture JSON, the host JSON, `plan.test.ts`, `fixture-check.test.ts`, `deploy-controls-check.test.sh` and `deploy-guard-test.yml`. I judged them from the file list and diffstat" |
| principles | **incomplete**, with `principles: 17/17 assessed` | "Not read in full: `plan.mjs` lines 140 to 305, the `.test.ts` files, `page.html` and the fixture JSON … Reason incomplete: the unread files listed above." |
| smells | complete | "I skimmed `loader-deploy.test.sh`, the `.test.ts` files, `page.html`, the fixtures and `how-it-works.md` by diff stat only … (the last 67 lines of `plan.mjs`, offset 240, were not read)" |

So `principles` is the only child that applied "Unexamined files … mean incomplete coverage" (`skills/code-quality/refactor/SKILL.md`, step 3) literally. `simplify`, `extract` and `smells` skipped the same files and unread `plan.mjs` ranges and still wrote `complete`. The principles child ranked 17/17 principles, so the failure is not coverage of the principles. Its test file, `page.html` and `plan.mjs` 140-305 gaps are the same gaps the three "complete" children had. The verdict is child-to-child noise, not a measured property.

### Step 3: the retry rule

`skills/workflow/review-code/SKILL.md` line 58 (`refactor` row): "On `incomplete`, retry once as four sequential goal calls … the row is done only when all four ledgers are `complete`. Otherwise it failed: never fill it inline." Consequences:

- The one retry re-runs four whole-scope goal calls. Each child has to re-read all 21 files, which is why none does. The ledger of the failing child named the exact unfinished items (`plan.mjs` 140-305, three `.test.ts`, `page.html`). Nothing in the rule lets the coordinator re-ask for just those.
- The reviewer was right to refuse to fill the row itself, and right to post nothing. The skill gave it no other legal move (T3 line 119, final message: "The one corrected retry is used up. I did not fill the row myself.").

### Aggravating ambiguities (all in the skill text)

1. "Not code" is a closed list in `refactor/SKILL.md` step 3: `.md`, `.mdx`, `.txt`, lockfiles, generated or vendored output, images. `.json` fixtures, `.html` pages and test files are not on it. Children invented their own `excluded (not code)` lines: the full run excluded `how-it-works.md`, lockfile, two fixture JSONs, `page.html` and the host JSON; `principles` excluded five files but still demanded `page.html` and the fixture JSON be read; `smells` excluded only five files but said it read `page.html` "by diff stat only".
2. "measured complexity" is not defined. Lizard parses bash functions (I ran it on a copy of the head: `fail@26` is found in `bin/deploy-fig-rollback.sh`), but top-level script bodies yield nothing, so many files list "0 functions". Whether 0 functions counts as measured, or as a gap, varies: see section 3.
3. The batching rule counts files (more than 25) not size. This diff is 21 files, so one child gets all 2114 lines.
4. The ledger has no row for how much of each file was read. A child can write `simplify: done` and, in prose, "sampled".

## 2. Why 12-10 (0ec2e828) completed

Skill changes between then and now: only #264 (e0415d5, 12-14 11:31 MST). #255 (05ed139, 12-10 12:30) was already in force at the 12-10 20:03 MST review (T1 started 2026-12-11T03:03Z), and that run produced a valid `Coverage ledger: complete` (T1 line 38, `5e77e19f`, 116 s, 14 tool uses, 76k tokens, 17/17 and 5/5 with a one-line outcome for each). #264 added the chunking, `excluded (not code)` and `not measurable` rules. It did not cause the later failures: the f52997e0 children quote those rules, and the failures are about unread test and fixture files, which #264 did not address. What differed:

| | 12-10, 0ec2e828 | 12-14, f52997e0 |
| --- | --- | --- |
| Diff | 8 files: 4 bash scripts, 2 bash tests, `deploy.yml`, 1 md | 21 files, +2114: adds 477-line `stage-smoke.mjs`, 305-line `plan.mjs`, 249-line test, html, json, 311-line bash test |
| Child prompt | no word cap; full scope list | "Under 700 words" / "Keep under 600 words"; focus split into rollback + delta; "read every file's diff … tests, fixtures and docs" |
| Child thinking | high | medium |
| Child effort | 14 tool uses, 116 s | 6 to 10 tool uses, 33 to 50 s |
| Unread files to confess | none: the whole 8-file diff was bash and YAML, so the child did not see any file it had to call unread | `.test.ts`, `page.html`, JSON, `plan.mjs` tail |
| Ledger grading | complete | children split 3 complete / 1 incomplete on equal gaps |

So the 12-10 run did not pass by a stricter or looser rule. It passed because the child read everything and had nothing to admit. A deep review of this PR at today's size is possible; it needs a child that is given room and a ledger rule that does not depend on mood.

## 3. Are the stale #674 and older #677 attempts the same failure?

Same family (the refactor child does not finish and the one retry cannot recover it), but not all the same cause.

| Item | Head | Cause seen in transcript | Same as f52997e0? |
| --- | --- | --- | --- |
| #677 older attempts | c77cb897, 39aa2416 (T2) | Children ran as gpt-6.1-terra. Ledgers: "complexity: not run; scanner restriction", "0/17 assessed completely", "0/5". The prompts forbade scanners and did not carry the complexity exemption the skill requires. | No: prompt missed the `complexity.sh` exemption (known item, fixed in `review-code/SKILL.md` text by #255). Shallow-effort pattern is shared. |
| #677 | a69ac2c6 (T3 lines 38 to 69, and T2 112 to 128) | Full run incomplete ("the test files were not read", `principles: 17/17 … shallow pass on production scripts only`). Retry: simplify and smells complete; extract and principles incomplete because "complexity gave no measurement for bash" ("0 functions parsed, tool does not support bash"). | Partly. Gap type (bash gave no complexity numbers) differs, but the structure (self-graded gap, one retry, no targeted re-ask) is the same. |
| #674 | b8abdd14 (6 files, incl. `how-it-works.md`) | Full run: "complexity: not run; scanner restriction", 0/17, 0/5. Retry: extract complete; simplify gap "fig/docs/how-it-works.md not fully reviewed"; principles 2/17; smells 0/5. Children were gpt-6.1-terra, medium, 12 to 16 tool uses, 25 to 35 s. | Same pattern: shallow children, ledger rows skipped, a markdown file counted as a gap (pre-#264 "not code" rule). |
| #587 | c61e9ae1 | Lizard `IndexError` on `fig/shared/config.ts`: the crash fixed by #264. Today's re-run of #587 (T3, after #264) was reviewed at `light` and approved. | No. That one is the #264 bug. |

Not the same: #674 at 0f84ab58 was a clean merge at `light` depth (no refactor row, deduped), and #674 at 290814ae (12-09) pre-dates #255's ledger rule.

## 4. Proposed fix

### A. Make "complete" mechanical (`skills/code-quality/refactor/SKILL.md`, step 3 and Output Style)

1. Add a ledger row `read: <n>/<m> in-scope files read in full or by complete diff; not read: none|<path>[:<lines>], …`. A path is "not read" if any of its changed lines was not seen. `Coverage ledger: complete` requires `not read: none` for production source (everything that is not data or test). One ledger, one rule, every goal child uses it.
2. Extend the "not code" list with data and markup that carries no logic: `.json` (fixtures, host configs), `.html`/`.css` fixtures, snapshots. Keep tests and workflow YAML as source.
3. Tests: allow `read: … tests-skimmed: <paths>` for `*.test.*` / `*.test.sh` files whose production unit was read in full, and record them as a limit (shown on the published review as "Test files reviewed by structure, not line by line: <paths>"). They do not make a ledger incomplete. Risk: a defect hidden only in a test goes unseen. Mitigation: they stay in `complexity --full` and DRY/SRP still names duplicated test helpers; the skim tier is one explicit, published limit, not silent. If this is too weak for the owner, keep tests as "must read" and rely on B and C below only.
4. Define "measured complexity": the script ran (exit 0) on at least one path. "0 functions parsed" in a file is a tool limit to name under `not measurable`, not a gap.

### B. Make the retry converge (`skills/workflow/review-code/SKILL.md`, `refactor` row, line 58)

1. Batch by size, not only count: at most 25 files and at most about 600 changed lines (and group related files: workflow+bin, smoke JS, tests), one bare `/refactor --report` call per batch, merge ledgers. For f52997e0 this gives about four batches.
2. Replace the retry. When a ledger is `incomplete` and names concrete unread paths, retry once with a targeted prompt: only the named `not read` paths plus the named goal rows, "read these in full, then report the rows". When the ledger names no concrete item (for example "0/17, not run per card"), fall back to today's four-goal retry. Allow a second targeted retry only when the first one reduced the `not read` list (cap at two retries). Never fill inline; unchanged.
3. Tell the coordinator the failure is its own prompt's job to prevent: the refactor prompt must not carry a word cap and must say the ledger and the 17 principle and 5 smell lines are exempt from length limits.

### C. Prompt template (`review-code/SKILL.md` and `skills/dev/pr/references/06-review.md` step 2)

1. State in `review-code/SKILL.md` that source-review prompts keep a word cap off the `refactor` row ("no length limit on the ledger or the 17+5 outcome lines").
2. The refactor row needs thinking at least `high` (12-10 used it and finished). Raise this in the tier-table note in the system addendum; that file is outside this repo, so record it as a follow-up there.
3. In `06-review.md` step 6 (incomplete bullet) require `REVIEW INCOMPLETE: <row> <exact unread paths>` so prflow and the coordinator can run the targeted retry. Also fix the reviewer's failed `pr packet put --verdict incomplete` call (T3 line 63: "head … unavailable locally; --pr is required"): add the full example command to step 3, because two reviewer runs on #677 and #674 never stored the incomplete packet.

Add tests in `skills/dev/pr/tests` / the review-code or refactor skill tests that parse a ledger and check the new `read:` row and the targeted-retry text. No change to `complexity.sh` is needed.

### Risk to review coverage

- A1/A3 move test, fixture and data files out of the "must read" bucket. That lowers line-by-line coverage of tests. It is the only weakening; the published limits line keeps it visible.
- B2 allows a second retry. The cap and the "must shrink the unread list" condition prevent a loop.
- Everything else raises coverage (smaller batches, explicit read ledger, no word cap).

## 5. Unblocking #677 now

The PR head is still f52997e0 and the worktree is clean. Verified findings from the other rows are already known (`rollback-skips-fig-live-swap` request low; two nits; `stage-smoke-complexity-hotspots` nit), so only the refactor row blocks it.

Fastest route without a skill change: ask the reviewer session to re-run the refactor row in three bare `/refactor --report` batches, with thinking `high`, no word cap on the ledger, and the following batches (about 600 changed lines each):

1. `.github/workflows/deploy.yml`, `deploy-guard-test.yml`, `bin/deploy-controls-check.sh`, `bin/deploy-controls-check.test.sh`, `bin/deploy-entries-lock.sh`, `bin/deploy-fig-last-good.sh`, `bin/deploy-fig-rollback.sh`.
2. `fig/smoke/plan.mjs`, `fig/smoke/plan.test.ts`, `fig/smoke/fixture-check.mjs`, `fig/smoke/fixture-check.test.ts`, `fig/smoke/page.html` (the two fixtures, the host JSON and `fig/package*.json` are "not code").
3. `fig/scripts/stage-smoke.mjs`, `fig/scripts/stage-smoke.test.ts`, `fig/scripts/loader-deploy.test.sh`.

Each batch ends with its own ledger; the reviewer merges them. This stays inside today's rules (batching is allowed when a diff is large, and no inline fill happens), but it reads a 21-file diff as "large" at 21 files, which the text does not yet say: confirm with the owner, or land fix B1 first and then resume prflow for #677 (it is paused: "review incomplete twice (refactor row); under investigation").

## Quick evidence index

- Failed run: T3 lines 92 (dispatch), 98 (full run result), 100 and 108 (four-goal retry), 119 (final report).
- Passing run: T1 lines 35 (dispatch) and 38 (ledger `complete`).
- Retry rule: `skills/workflow/review-code/SKILL.md:58`. Incomplete-packet rule: `skills/dev/pr/references/06-review.md` step 6. Completion and "not code" rules: `skills/code-quality/refactor/SKILL.md` step 3 and Output Style.
- Ledger events: `~/.local/state/prflow/events.jsonl`, `guest-widgets#677` dispatch 535 (nudged 18:51, paused 18:54 "review incomplete twice (refactor row)").

---
name: complexity
description: Measures cyclomatic complexity, function length, and parameter count on code with Lizard, then judges whether code needs refactoring. Use when self-assessing code you wrote or changed, deciding if a refactor is warranted, or finding the most complex functions in a scope.
user-invocable: true
disable-model-invocation: false
argument-hint: "[--base REF] [--full] [--all] [--ccn N] [--nloc N] [--args N] [PATH...]"
---

# Complexity

Measure first, then judge. Numbers locate candidates. They do not prove a refactor is needed.

Invoke directly with `/complexity`. Other skills also call it: `build` once as a report-only check, and `refactor` (and so `review-code`) as measurement evidence. Callers that set their own mode (for example report-only) keep it. This skill never edits code when called as a measurement step.

## Workflow

1. **Run the script.** From the target project's directory, run this skill's `scripts/complexity.sh` by its absolute path. With no argument, it analyzes the files changed on this branch: commits since the merge-base with the default branch, plus staged, unstaged, and untracked files. The base is `origin/HEAD`, then `origin/main`, `main`, `master`, else `HEAD` (uncommitted only). A branch that has fallen behind `main` is not affected.
   - `scripts/complexity.sh PATH...` narrows the changed set to those files or folders.
   - `--base REF` compares against another ref. An unknown ref exits 2, even with `--full`.
   - `--full [PATH...]` ignores git state and analyzes the paths completely (whole repo if none). Use it for an audit.
   - `--all` lists every function, not only violations.
   It analyzes whole files, so a changed file can list functions you did not touch. Check each against your diff.
   It prints a TSV, worst first. By default only violating functions appear, and `--all` lists every function. Columns: `CCN NLOC PARAMS FUNCTION LOCATION FLAGS`.
2. **If exit code is 3**, Lizard is missing or cannot run at all. The script resolves `lizard`, `python3 -I -m lizard`, `uvx lizard`, then `pipx run lizard`. `uvx` and `pipx run` download an unpinned package. Set `COMPLEXITY_NO_FETCH=1` to forbid that. Run `./install.sh --tool lizard` from the repo root, or `uv tool install 'lizard>=1.25.1'` / `pipx install 'lizard>=1.25.1'`. Do not hand-count complexity.
   A Lizard crash or timeout on one file is not exit 3. The script isolates the file, keeps measuring the rest, exits 0, and prints a trailing stdout line `# not measurable (tool error: <reason>): <path>` per file (`COMPLEXITY_FILE_TIMEOUT`, default 60s, bounds each isolation run). Report each as `not measurable (tool error: <reason>)` and do not hand-count it. Never treat it as a failed run.
3. **Judge each flagged function** against the thresholds below. Read the function before deciding.
4. **Act.** When called directly, and if you wrote or changed the function and it is over the red line, simplify it now (see `refactor`, goal `simplify` or `extract`). Otherwise, or in a report-only caller such as `build`, report it. Never refactor unrelated code only because it scores high.
5. **Re-measure** after a change. Report before and after numbers.

## Thresholds (defaults)

| Metric | Fine | Review | Refactor |
| --- | --- | --- | --- |
| CCN (cyclomatic complexity) | 1–10 | 11–15 | over 15 |
| NLOC (function lines, no comments/blank) | up to 60 | 61–100 | over 100 |
| PARAMS | up to 5 | 6–7 | over 7 |

The script flags values over `--ccn 10`, `--nloc 60`, `--args 5`. Honor a repository's own limits if `AGENTS.md`, a linter config, or CI states them, and pass them as flags.

## Judging

- High CCN from one flat `switch` or dispatch table, a parser, or a generated mapping is often acceptable. Say so and move on.
- High CCN with deep nesting, mixed concerns, or repeated conditions is a real finding. Prefer guard clauses, extracting a named helper, or replacing conditionals with a table or polymorphism.
- A long function with low CCN is a readability issue, not a branching one. Extract only along real seams.
- Many parameters usually mean a missing object or a function doing two jobs.
- Test code and migrations may deserve looser limits. State the exception.
- A refactor must preserve behavior. Run the tests before and after.

## Output

Lead with the verdict: `refactor`, `review`, or `ok`. Then list each flagged function with its numbers, location, cause, and chosen action. Include the command used and the limits applied. Name every file Lizard did not analyze, each as `not measurable (tool error: <reason>)` from the script's trailing lines. State that the limit applies to those files only.

## Notes

- Lizard 1.24.2 and 1.24.3 crash with `IndexError` (in `javascript_bindings.py`) on valid TypeScript, for example a `(key in OBJ)` guard followed by a template literal containing a call. Fixed upstream in 1.25.1. The script warns on those versions and, when fetching is allowed, runs a pinned `uvx --from lizard==1.25.1`. `./install.sh --tool lizard` upgrades to 1.25.1 or newer.
- CCN counts decision points per function: `if`, loops, `case`, `catch`, `&&`, `||`, ternary. Lizard approximates this from tokens without a full parse, so it works on partial or broken code and across languages.
- Lizard also supports `-Eduplicate` (duplicate code) and `-Ens` (nested structures) for deeper checks. Run it directly for those.

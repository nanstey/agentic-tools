# Lint and complexity CLI plus CI

Status: implemented and validated locally; PR pending.

## Outcome

Add repo-local lint and complexity CLI tools and a GitHub Actions workflow for `nanstey/agentic-tools`. Findings are informational by default; `QUALITY_BLOCKING=1` enables baseline-ratcheting failures. Existing findings are counted, not fixed.

## Acceptance

- A1. `npm run lint` and `npm run complexity` run the repo checks. `bash install/tests/quality.test.sh` passes. **code**
- A2. CLI reports CCN, function NLOC, parameters, file length, JS/TS and Python cognitive complexity, and JS/TS and Python nesting. NPath is labeled deferred. **code**
- A3. Default mode exits zero for findings; blocking mode exits nonzero only above the committed baseline. **code**
- A4. `QUALITY_BLOCKING: "0"` keeps CI nonblocking; flipping it to `"1"` makes both checks block. **code**
- A5. CI installs pinned tools, runs the offline test and both tools with required-tools mode, and writes reports to job summary/artifact. **code**
- A6. Existing workspace typechecks/tests and installer tests still pass. **code**

## Decisions

1. **2026-12-06:** Use standalone Biome 2.6.10 only for `complexity/noExcessiveCognitiveComplexity` on JS/TS, Complexipy 9.0.0 for Python cognitive complexity, Oxlint 1.96.0 only for `eslint/max-depth` on JS/TS, and Ruff 0.17.6 `PLR1702` for Python nesting. Avoid ESLint and general Biome lint/formatting.
2. **2026-12-06:** Defer NPath because no maintained NPath tool was found for JS/TS, Python, or shell. Do not implement an unverified approximation.
3. **2026-12-06:** Keep CCN 10, NLOC 60, parameter count 5 (existing complexity skill targets); use file length 500, cognitive 15 (Biome/Complexipy default), nesting 4. Baseline ratchet avoids requiring debt cleanup in this PR.

## Assumptions

- Whole-repo analysis runs in CI; local complexity CLI can use `--base REF`.
- TypeScript typechecking remains provided by existing workspace tests. JavaScript files receive syntax checks.

## Evidence

- `git ls-files` survey found TypeScript, JavaScript/MJS, Python and shell code; root `package.json` uses npm workspaces and TypeScript. `.github/workflows/ci.yml` runs existing tests on Ubuntu/Node 22.
- `skills/code-quality/complexity/scripts/complexity.sh` provides the existing Lizard wrapper with CCN 10, NLOC 60 and args 5 defaults.
- Lizard 1.17.31 provides CCN, NLOC, parameters. Its nesting extension failed across multiple files. The available extension list had no cognitive rule; no maintained NPath tool was found for the scanned languages.
- Biome 2.6.10 `noExcessiveCognitiveComplexity` ran on repository TS and reported diagnostics. Oxlint 1.96.0 `eslint/max-depth` ran on TS and produced diagnostics on a nested fixture. Complexipy 9.0.0 produced JSON cognitive scores for the Python files. Ruff 0.17.6 `PLR1702` ran with `--preview` and reported Python nesting findings. ShellCheck 0.11.0 ran locally.
- `bash scripts/quality/lint.sh --write-baseline` measured lint findings. `bash scripts/quality/complexity.sh --write-baseline` measured complexity findings. Final counts are in `scripts/quality/baseline.json` and `scripts/quality/README.md`.

## Approach

Use `scripts/quality/lib.sh` for shared scope, baseline and blocking policy. Bash CLI scripts invoke Lizard and pinned language tools, then summarize counts and compare to `scripts/quality/baseline.json`. Scope is tracked/untracked `.ts`, `.mjs`, `.js`, `.sh`, `.py`, excluding fixtures, generated/vendor files, patches, and `.plans/`. `scripts/quality/README.md` documents commands, thresholds, baseline, deferrals and blocking. `.github/workflows/quality.yml` installs dependencies and runs the tools with `QUALITY_BLOCKING: "0"`; `ci.yml` includes the offline smoke test.

## Risks and unknowns

- NPath remains unmeasured and is not represented as a passing zero.
- Existing baseline counts depend on tool versions and scope. Keep pinned versions and the exclusion list stable when comparing future runs.
- Lizard's shell-language complexity is approximate.

## Out of scope

- Fixing existing lint or complexity findings.
- General Biome linting/formatting or ESLint adoption.
- NPath implementation.
- Updating skill catalog or harness managed-file tables (no skill/agent/harness artifact changed).

## Open questions

None.

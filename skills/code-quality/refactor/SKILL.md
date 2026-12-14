---
name: refactor
description: Reviews and fixes code smells, design principles, maintainability, over-engineering. Use when exhaustive review, simplification, extraction, or refactor planning should lead to behavior-preserving fixes. Diagnosis only with --report.
user-invocable: true
disable-model-invocation: false
argument-hint: "[simplify|extract|principles|smells] [scope] [--report]"
---

# Refactor

## Core Contract

Bare `/refactor` exhaustively reviews all four goals and applies supported behavior-preserving fixes within scope; it is not a menu, diff-only review, shallow smell scan, or mandate to apply all 66 techniques. A selected goal narrows only the primary review; `--report` keeps that coverage but diagnoses and proposes only—never edit target source or invoke follow-on implementation.

A slash invocation or explicit request to review and fix authorizes justified fixes without another approval cycle. Loading, quoting, discussion, or review-only requests do not. External callers retain stricter permissions; root mode cannot expand them. Follow `CLAUDE.md` / `AGENTS.md`; references are internal methods, not commands.

## Required Inputs

1. Optional goal and explicit scope/constraints.
2. Mode: direct invocation fixes unless `--report` or caller constraints require report.
3. Existing source-matched findings and a permitted report/artifact path, if requested.

## Workflow

1. **Resolve arguments and authority before work.** Remove `--report` wherever it appears; it changes mutation permission, not coverage. Accept at most one goal (`simplify`, `extract`, `principles`, `smells`) before one optional scope. Remaining non-flag tokens are scope only when they resolve to existing explicit path(s), nonempty matching glob(s), or an expressly recognized diff/PR scope. Reject, before analysis or edits, a second goal, a goal after scope, invalid/unmatched scope, or any unrecognized token; never reinterpret it or fall through into bare exhaustive auto-fix. Unknown options and reserved words (`inspect`, `plan`, `dry`, `srp`, `deep-review`, `lite`, `full`, `ultra`, `audit`, including depth tokens after `simplify`) also stop with a concise correction, even when a path of that name exists. A colliding path must be explicit (`./plan`).
   `/refactor` is bare; `/refactor simplify src` selects a goal; `--report` may appear before or after goal/scope. Reject `/refactor smell`, `/refactor simplfy`, `/refactor simplify extract`, `/refactor src extract`, and `/refactor nonexistent`. These declarative rules guide interpretation; they are not an executable argument parser. Pass the resolved invocation to the shared [execution context](REFERENCE.md#execution-context).
2. **Resolve full scope from evidence.** Explicit scope comes first, subject to repository guidance and exclusions. Otherwise use maintained source, tests, and configuration; exclude generated, vendor, dependency, and build output. Use instructions, manifests, tracked paths, and ownership/layout conventions—do not prompt with a route menu. A bare review never silently becomes the current branch diff; inventory included units/exclusions and keep a coverage ledger across chunks.
3. **Load and review the chosen route.** Bare invocation covers every row across full scope. A selected route loads only its method below and supporting checks it names; do not run every method for every route.

   | Goal | Load now; required coverage |
   | --- | --- |
   | `simplify` | [Simplification](references/simplify.md): needless code, complexity, indirection, and [structural review](references/simplify.md#structural-review). Load its [repository audit](references/simplify.md#repository-audit) only for full-scope review. |
   | `extract` | [Extraction](references/extract.md): the single [DRY](references/extract.md#dry-procedure) and [SRP](references/extract.md#srp-procedure) procedures; require `same file`, `other file`, or `new file`, location, and rationale. |
   | `principles` | [Principles](references/principles.md): all 17 in rank order, evidence, bounded precedence, exceptions, and its unranked quality summary. |
   | `smells` | [Smells](references/smells.md): applicable families, catalog evidence, severity, intentional non-findings, and suitable techniques. |

   Load a principle card, smell detail, or technique detail only when its index/shortlist makes it relevant; never load every card or treat techniques as compulsory transformations. Reuse evidence and stable IDs under [finding reuse](REFERENCE.md#finding-reuse): do not repeat DRY/SRP scans or count one root cause twice; keep independent issues separate. Run `complexity` with `--full` on the resolved scope paths (never a bare whole-repo invocation) for the `simplify`, `smells`, and bare routes. Use its CCN/NLOC/parameter numbers as evidence for long-method, large-function, and long-parameter-list findings and to rank candidates. Numbers alone never make a finding, and an unavailable tool (exit 3) is a recorded verification limit. A file `complexity` reports as `# not measurable (tool error: ...)` is a recorded per-file limit, not a gap: review that file by reading it, record it in the ledger, and keep going. Record route-required coverage, reviewed units, exclusions, and gaps. Unexamined files, categories, or checks mean incomplete coverage—never claim exhaustive completion. On a bare review of a caller-supplied diff or changed-file scope, work in this order so the review finishes (a selected goal runs only its own steps, then reports its own ledger rows): run `complexity` first and judge each flagged function; do DRY/SRP; then record all 17 principle outcomes from `principles/index.json` and all 5 smell families from `smells/index.json`, loading a card or detail file only when a candidate needs it. A principle or family with no evidence is `pass` or `not applicable` with a one-line reason, not a gap. Finish large scopes by chunking: work through the changed source files in batches of at most 25, writing each batch's results to the ledger before the next, so a large diff never ends partway with no record. Prose and data files (`.md`, `.mdx`, `.txt`, lockfiles, generated or vendored output, images, and JSON/HTML/CSS fixtures, host configs, snapshots, and similar test data that carry no logic) are not code; tests, scripts, and workflow YAML are source: record only those non-code files (never tests, scripts, or workflow YAML) as `excluded (not code)` with their count and review them only when a finding needs them; they never make the row incomplete. Every in-scope source file must appear in the `read` ledger row as read or not read, with a reason for each unread one; a file is not read if any of its changed lines went unseen, and a skim or diff-stat judgment is not a read. A budget shortfall on a source file is a gap, and the output must say `incomplete` with the exact unfinished item.
4. **Make findings actionable, then apply or report.** Load [technique selection](references/smells.md#select-techniques) only for smell remedies and [planning](references/smells.md#plan) only to aggregate actionable work; neither is a public command or approval gate. Preserve IDs, evidence, constraints, remedies, confidence, risks, validation, and unresolved findings. In fix mode, make supported behavior-preserving reversible changes; in report mode, propose only. Artifacts require caller permission.
   Baseline and run permitted focused checks; record pre-existing failures. Revert only your own failing changes, preserve user edits/tests, invalidate affected evidence and recheck it, and state verification limits.

## Safety Rules

- Fix findings supported by evidence, not every theoretical violation. Preserve intentional exceptions and avoid compulsory aesthetic cleanup or speculative abstractions.
- Preserve public behavior/contracts and proven correctness, security, compatibility, and product requirements above design ranks. Never weaken safeguards, error handling, accessibility, or the last meaningful tests to shrink code.
- Meaningful API, behavior, or dependency changes, unsafe or ambiguous fixes, secrets, and shared-system effects need explicit authority. Leave them unresolved with evidence rather than guessing. Root fix mode does not grant that authority.
- Never broaden the selected scope or overwrite user edits. Do not suppress material findings because they are numerous; chunk work and disclose what remains.
- Never infer permission to commit, push, approve, post comments, install, or mutate remotes from permission to refactor. Honor stricter caller tool/test/write constraints in every method.
- Keep `scope`, `prep`, `pr`, `risk-review`, and workflow tools external shared utilities; do not absorb their responsibilities.

## Output Style

End every run with a `Coverage ledger` block, in this form, so a caller can check completion without reading prose:

```text
Coverage ledger: complete|incomplete
complexity: measured <paths>|not run <reason>
read: <n>/<m> in-scope source files read in full: <every read path>; not read: none|<path>[:<lines>] (<reason>), ...
not measurable: none|<path> (tool error: <reason>), ...
excluded (not code): none|<n> file(s): <paths>
simplify: done|gap <item>
extract (DRY, SRP): done|gap <item>
principles: <n>/17 assessed
smells: <n>/5 families assessed
```

`complete` requires `read` to say `not read: none` (a child may not self-grade `complete` while any in-scope source file is unread; otherwise `incomplete` and list the exact unread paths), measured complexity ("measured" means the script ran with exit 0 on at least one path; files listed under `not measurable`, including files with 0 parsed functions, do not block it; the review states that limit), `done` for both procedures, `17/17`, and `5/5` (or the selected goal's rows only). "No findings" never implies `complete`.

Lead with fixed/proposed/unresolved counts, selected goal or exhaustive default, mode and authority, resolved scope/exclusions, and coverage completed versus remaining. The root summary comes first; internal-method formats follow as subsections or folded content. Distinguish applied fixes from proposals and justified non-findings/exceptions. Include relevant test/baseline results, pre-existing failures, verification limits, risks, and any requested artifact path. A partial review is incomplete, not exhaustive.

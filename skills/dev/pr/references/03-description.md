# PR description

## Purpose
Sync the PR title and body with its current changes. Apply [policy](_policy.md#pr-body).

## Inputs
- PR target; otherwise resolve with `pr snapshot`.
- Current title/body, authoritative base/head comparison, repository instructions, and applicable template.

## Steps
1. Run `pr snapshot [target]`. If no PR exists, run `/pr create`; do not stop with a suggestion. Read the title/body and apply supplied `CLAUDE.md`/`AGENTS.md` instructions and linked contribution guidance.
2. Judge drift against the exact PR changes. Follow an explicit user-supplied template path or instruction first; otherwise use `template.selected` when found. The snapshot selects from the head commit in this order: `.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/pull_request_template.md`, `docs/PULL_REQUEST_TEMPLATE.md`, `pull_request_template.md`, `PULL_REQUEST_TEMPLATE.md`, then `.md` files directly inside `.github/PULL_REQUEST_TEMPLATE/`, `docs/PULL_REQUEST_TEMPLATE/`, and `PULL_REQUEST_TEMPLATE/`, respectively, sorted byte-wise within each directory. `template.alternatives` lists the rest; do not select an alternative because phase 3 judges the selected template. If status is `unavailable`, inspect `template.reason`: fetch the PR head for `missing-head`; replace a `symlink`, reduce an `oversize` template, or inspect and fix `invalid`, `unreadable`, `tree`, or `root` errors. Do not repeatedly fetch for other errors. An explicit user override may proceed without the repository template. Only when status is `none` use the default `## Summary`, `## Changes`, and `## Testing` headings. Preserve relevant existing content, links, and attachments. Phase 3 requires every visible ATX heading in the selected template, including optional headings; keep them and use `N/A` for sections that do not apply. An explicit user override need not retain repository template headings.
3. Draft a concise BLUF title/body using `bluf` and `ste`.
   - Include only supported claims, keep all selected template headings and required fields, and remove agent disclosure.
   - For the default body, use `## Summary` (what changed), `## Changes` (cohesive groups), and `## Testing` (specific evidence). Optional sections: `## Notes` for risks and `## Screenshots` for UI evidence.
   - Lead with the result. Describe groups rather than files or chronology. Keep sentences and bullets near 25 words; omit rationale unless needed to understand the change.
   - Refresh UI evidence first with `/pr screenshots` and preserve its attachments. Retain `## Evidence` written by verification.
4. Update a drifted title and apply the body with `pr body --run <id> --file <path> --preserve-evidence`. Only for a concrete user-specified body or template, add `--user-body-override`; it records the verified body for this run so phase 3 respects the override across head changes. A later `--preserve-evidence` update retains it only if the previously verified body is unchanged except for appended evidence. Never use this flag for an agent-selected alternative or a default description. Pass the same `--run <id>` to `pr next`. Re-read with `pr snapshot` and confirm title/body. Follow [body policy](_policy.md#pr-body).

## Output
Report PR, comparison base, guidance/template, title change or unchanged status, body drift, and sections updated, preserved, checked, or removed.

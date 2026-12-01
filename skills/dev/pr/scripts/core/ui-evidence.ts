import type { Judge, Question } from "../../../../../lib/system-one.ts";
import { targetRoot } from "./resolve.ts";
import type { CommandRunner } from "./runner.ts";
import type { Snapshot } from "./resolve.ts";

// Jev pre-screen for the `ui-evidence` judgment. A confident "no UI change"
// settles the judgment as pass (screenshots not applicable). Anything else,
// including no answer, leaves the judgment to the agent as before.
export const UI_EVIDENCE_QUESTION_VERSION = "ui-evidence/v1";
export const UI_EVIDENCE_SKIP_MAX = 0.1;
const MAX_FILES = 300;
export const UI_EVIDENCE_QUESTION: Question = {
  type: "noul",
  instructions: "Do the changed files change a user-facing visual interface (web page, app screen, styles, or rendered components) that a screenshot could show?",
  criteria: {
    true: "At least one changed file renders or styles a visual UI.",
    false: "Only backend code, scripts, CLI output, docs, tests, config, tooling, or agent instructions change.",
  },
};
export interface SystemOneRecord { judgment: "ui-evidence"; question: string; p: number; result: "pass" | "agent"; note: string }

/** Parses `git diff --numstat -z --no-renames` output into `path +a -d` lines. */
export function numstatLines(stdout: string): string[] {
  return stdout.split("\0").filter(Boolean).map((entry) => {
    const [added, deleted, ...path] = entry.split("\t");
    return added === "-" ? `${path.join("\t")} binary` : `${path.join("\t")} +${added} -${deleted}`;
  });
}

/** Changed files between the PR's base and head, or null when the local repository cannot diff them. */
export async function changedFiles(pr: Snapshot, runner: CommandRunner): Promise<string[] | null> {
  let root: string;
  try { root = await targetRoot(runner); } catch { return null; }
  const result = await runner("git", ["diff", "--numstat", "-z", "--no-renames", `${pr.baseRefOid}...${pr.headRefOid}`], process.env, root);
  if (!result.ok) return null;
  const lines = numstatLines(result.stdout);
  return lines.length > MAX_FILES ? [...lines.slice(0, MAX_FILES), `... and ${lines.length - MAX_FILES} more files`] : lines;
}

/** Asks Jev whether the PR changes a visual UI. Null means no usable answer: the agent judges as before. */
export async function jevUiEvidence(pr: Snapshot, runner: CommandRunner, judge: Judge): Promise<SystemOneRecord | null> {
  const files = await changedFiles(pr, runner);
  if (!files?.length) return null;
  const answers = await judge.ask({ pr: { title: pr.title, changed_files: files } }, { ui_change: UI_EVIDENCE_QUESTION });
  const answer = answers?.ui_change;
  if (answer?.type !== "noul") return null;
  const p = answer.noul;
  const shown = p.toFixed(2);
  return p <= UI_EVIDENCE_SKIP_MAX
    ? { judgment: "ui-evidence", question: UI_EVIDENCE_QUESTION_VERSION, p, result: "pass", note: `jev: no UI change p=${shown}` }
    : { judgment: "ui-evidence", question: UI_EVIDENCE_QUESTION_VERSION, p, result: "agent", note: `jev: UI change possible p=${shown}; agent judges` };
}

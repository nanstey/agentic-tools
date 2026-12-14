import { createHash } from "node:crypto";
import { readPrStore, findPrPacket } from "../../../../../lib/pr/store.ts";
import { summarizeChecks } from "../../../../../lib/pr/facts.ts";
import { identityOf, statePath } from "./run.ts";
import { policyHash, targetRoot } from "./resolve.ts";
import { invoke, blocked, type CommandRunner } from "./runner.ts";
import type { Snapshot } from "./resolve.ts";
import type { LifecycleFacts } from "./lifecycle.ts";
import { judgmentInputs as parseJudgments } from "../cli/args.ts";
import type { Judge } from "../../../../../lib/system-one.ts";
import { jevUiEvidence } from "./ui-evidence.ts";
import { detectTemplate, templateHeadings } from "./template.ts";
export function localHeadUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /^blocked: git repository root/.test(error.message) || /^blocked: git API — .*(?:not a tree object|not a valid object name|bad object|could not get object info)/i.test(error.message);
}
async function localCommitFacts(pr: Snapshot, runner: CommandRunner): Promise<{ unpushed: boolean; dirty: boolean }> {
  if (pr.owner !== "own") return { unpushed: false, dirty: false };
  const root = await targetRoot(runner);
  const branch = await invoke(runner, "git", ["branch", "--show-current"], { cwd: root });
  if (branch !== pr.headRefName) return { unpushed: false, dirty: false };
  const git = async (args: string[]) => runner("git", args, process.env, root);
  // A fork PR's head repository may differ from the tracked upstream, so count against the authoritative PR head.
  const upstream = pr.fork ? await git(["rev-list", "--count", `${pr.headRefOid}..HEAD`]) : await git(["rev-list", "--count", "@{u}..HEAD"]);
  if (!upstream.ok && !/no upstream|unknown revision|ambiguous argument/i.test(upstream.stderr)) return blocked("local commit facts", upstream.stderr || "git query failed", "complete local/upstream commit state");
  const localStatus = await git(["status", "--porcelain"]);
  if (!localStatus.ok) return blocked("local commit facts", localStatus.stderr || "git status failed", "complete working-tree state");
  return { unpushed: Number(upstream.stdout.trim()) > 0, dirty: Boolean(localStatus.stdout.trim()) };
}
export function isPlaceholderDescription(title: string, body: string, template?: string | null): boolean {
  if (!title.trim() || /^(?:title|placeholder|todo)\b/i.test(title) || !body.trim()) return true;
  if (template === null) return false;
  if (template !== undefined) {
    const normalize = (value: string) => value.trim().replace(/\s+/g, " ");
    if (normalize(body) === normalize(template)) return true;
    const actual = new Set(templateHeadings(body));
    return templateHeadings(template).some((heading) => !actual.has(heading));
  }
  return ["Summary", "Changes", "Testing"].some((heading) => !new RegExp(`^## ${heading}\\s*$`, "m").test(body));
}
export function descriptionFacts(pr: Snapshot, judged: Map<string, boolean>, described: boolean, template?: string | null): Pick<LifecycleFacts, "placeholder" | "staleDescription" | "claimsUnverified"> {
  const section = pr.body.split(/(?=^## )/m).find((part) => /^## Evidence\s*$/m.test(part.split("\n")[0] ?? ""));
  const evidence = section?.split("\n").slice(1).join("\n") ?? "";
  const claimsVerified = Boolean(evidence) && new RegExp(`(?:head|headRefOid)\\s*[:=]\\s*${pr.headRefOid}\\b`, "i").test(evidence);
  return { placeholder: isPlaceholderDescription(pr.title, pr.body, template), staleDescription: judged.has("description-staleness") ? !judged.get("description-staleness") : described ? false : null, claimsUnverified: !claimsVerified };
}
export async function lifecycleFacts(pr: Snapshot, args: string[], runner: CommandRunner, rerequest: (pr: Snapshot, runner: CommandRunner, dryRun: boolean) => Promise<unknown>, judge: Judge, runId?: string): Promise<LifecycleFacts> {
  const judged = parseJudgments(args);
  // An explicit --judged ui-evidence always wins; Jev only pre-screens own PRs.
  const jev = judged.has("ui-evidence") || pr.owner !== "own" ? null : await jevUiEvidence(pr, runner, judge);
  const local = await localCommitFacts(pr, runner);
  const checks = summarizeChecks(pr.checks);
  const store = readPrStore(statePath(pr), identityOf(pr));
  let packet = null;
  try {
    const policy = await policyHash(pr.headRefOid, runner);
    packet = findPrPacket(store, pr.baseRefOid, pr.headRefOid, policy);
  } catch (error) {
    if (!localHeadUnavailable(error)) throw error;
  }
  const template = await detectTemplate(pr.headRefOid, runner);
  const override = runId ? store.runs[runId]?.bodyOverride : undefined;
  const overridden = override?.hash === createHash("sha256").update(pr.body).digest("hex");
  if (template.status === "unavailable" && pr.owner === "own" && !overridden) {
    const recovery = template.reason === "missing-head" ? `fetch pull/${pr.number}/head and retry` : template.reason === "symlink" ? "replace the symlink with a regular template file or provide an explicit user override" : template.reason === "oversize" ? "reduce the template to at most 65536 bytes or provide an explicit user override" : "inspect the repository and template for read errors or invalid content, then retry; alternatively provide an explicit user override";
    return blocked("PR template", `${template.reason}${template.path ? `: ${template.path}` : ""} for head ${pr.headRefOid}`, recovery);
  }
  const described = store.describedHeads.includes(pr.headRefOid);
  const reviewerState = await rerequest(pr, runner, true) as { requested?: string[] };
  return { resolved: true, exists: pr.state.toUpperCase() !== "NOT_FOUND", unpushed: local.unpushed, dirtyValidated: local.dirty,
    ...descriptionFacts(pr, judged, described, overridden ? null : template.status === "found" ? template.selected.content : template.status === "none" ? undefined : null), uiChangedNoScreenshots: judged.has("ui-evidence") ? !judged.get("ui-evidence") : jev?.result === "pass" ? false : undefined,
    behind: pr.mergeStateStatus === "BEHIND", conflicting: ["DIRTY", "CONFLICTING"].includes(pr.mergeStateStatus),
    stackOutOfOrder: pr.stack !== null && pr.mergeStateStatus === "BEHIND", checksObserved: checks.total > 0,
    requiredCheckFailedOrMissing: judged.has("required-check-policy") ? (checks.failed.length > 0 && !judged.get("required-check-policy")) : checks.failed.length ? true : null,
    packetComplete: packet?.verdict === "clean", docsOnlyClean: store.docsOnlyResults[`${pr.baseRefOid}..${pr.headRefOid}`] === true,
    unresolvedThreads: pr.threads.filter((thread) => !thread.isResolved).length,
    addressedReviewers: Boolean(reviewerState.requested?.length), isDraft: pr.isDraft, requiredCheckPolicyKnown: judged.has("required-check-policy"), ...(jev ? { systemOne: [jev] } : {}) };
}

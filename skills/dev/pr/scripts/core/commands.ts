import { readPrStore, findPrPacket } from "../../../../../lib/pr/store.ts";
import { authorize, renderAuthorizationTable, type PrOwner } from "./authorize.ts";
import { nextPhase } from "./lifecycle.ts";
import { snapshot, policyHash, targetRoot } from "./resolve.ts";
import { lifecycleFacts, localHeadUnavailable } from "./facts.ts";
import { detectTemplate } from "./template.ts";
import { option, positional, boolean, list, modeValue, actionValue, ownerValue } from "../cli/args.ts";
import type { Judge } from "../../../../../lib/system-one.ts";
import { requireRun, blocked, invoke, isRecord, type Clock, type CommandRunner } from "./runner.ts";
import { changeRun, finishRun, getRun, identityOf, startRun, statePath } from "./run.ts";

// Lifecycle-level subcommands (snapshot, next, authorize, run) and the shared
// run/authorization preamble every mutating subcommand goes through.
export type PrSnapshot = Awaited<ReturnType<typeof snapshot>>;
export interface MutationContext { args: string[]; pr: PrSnapshot; runId: string | undefined; runner: CommandRunner; clock: Clock }
export type MutationHandler = (context: MutationContext) => Promise<unknown>;
type Rerequest = Parameters<typeof lifecycleFacts>[3];

export function assertAuthorized(run: ReturnType<typeof getRun>, owner: PrOwner, mutation: string): void {
  const mode = run.force ? "force" : modeValue(run.mode ?? undefined);
  const action = ["ready", "merge"].includes(run.action) && !["convert-ready", "merge"].includes(mutation) ? "lifecycle" : run.action;
  const allowed = authorize(actionValue(action), mode, owner, run.drafted_for_changes);
  const permission = mutation === "convert-ready" && run.drafted_for_changes ? "convert-ready (restore)" : mutation;
  if (!allowed.includes(permission) && !allowed.includes(mutation)) blocked("authorization", `${mutation} is not allowed for ${action}/${mode}/${owner}`, "an authorized action, mode, and PR owner");
}
export function snapshotTarget(args: string[], runner: CommandRunner) { return snapshot(positional(args), runner); }
export async function snapshotCommand(args: string[], runner: CommandRunner): Promise<unknown> {
  const target = positional(args);
  if (!target) {
    const result = await runner("gh", ["pr", "view", "--json", "number,url"], process.env);
    if (!result.ok && /no pull requests found|no pull request found/i.test(result.stderr)) {
      const root = await targetRoot(runner);
      const [repo, branch, head] = await Promise.all([
        invoke(runner, "gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]),
        invoke(runner, "git", ["branch", "--show-current"], { cwd: root }),
        invoke(runner, "git", ["rev-parse", "HEAD"], { cwd: root }),
      ]);
      return { exists: false, repo, branch, head, template: await detectTemplate(head, runner) };
    }
  }
  const pr = await snapshotTarget(args, runner);
  let policy: string | null;
  try { policy = await policyHash(pr.headRefOid, runner); }
  catch (error) {
    if (!localHeadUnavailable(error)) throw error;
    policy = null;
  }
  return { snapshot: pr, policy, template: await detectTemplate(pr.headRefOid, runner) };
}
export async function nextCommand(args: string[], runner: CommandRunner, rerequest: Rerequest, judge: Judge): Promise<unknown> {
  const idValue = option(args, "--run");
  const result = await snapshotCommand(args, runner);
  if (isRecord(result) && result.exists === false) return nextPhase({ resolved: true, exists: false });
  const pr = await snapshotTarget(args, runner);
  const store = readPrStore(statePath(pr), identityOf(pr));
  const run = idValue ? store.runs[requireRun(idValue)] : undefined;
  const facts = await lifecycleFacts(pr, args, runner, rerequest, judge, idValue);
  let reviewReportComplete = false;
  if (pr.owner === "other" || pr.owner === "fork") {
    try {
      const policy = await policyHash(pr.headRefOid, runner);
      const packet = findPrPacket(store, pr.baseRefOid, pr.headRefOid, policy);
      reviewReportComplete = packet !== null && ["clean", "changes_required"].includes(packet.verdict);
    } catch (error) { if (!localHeadUnavailable(error)) throw error; }
  }
  const phase = nextPhase(facts, { phase0Complete: true, owner: pr.owner, automerge: run?.action === "automerge", reviewReportComplete });
  return facts.systemOne ? { ...phase, system_one: facts.systemOne } : phase;
}
export async function authorizeCommand(args: string[], runner: CommandRunner): Promise<unknown> {
  const action = actionValue(args[0]); const mode = modeValue(args[1] && !args[1]!.startsWith("--") ? args[1] : boolean(args, "--force") ? "force" : undefined); const target = option(args, "--pr");
  const owner = option(args, "--owner") ? ownerValue(option(args, "--owner")) : target ? (await snapshot(target, runner)).owner : "own";
  return { action, mode, owner, allowed: authorize(action, mode, owner), table: renderAuthorizationTable() };
}
function mutationName(command: string, args: string[]): string | undefined {
  const names: Record<string, string> = { push: "push", merge: "merge", body: "edit-body", attach: "attach", rerequest: "rerequest", draft: "convert-draft", "restore-ready": "convert-ready" };
  if (command === "checks" && args[0] === "rerun-cancelled") return "rerun-check";
  return names[command];
}
export async function mutationCommand(command: string, args: string[], runner: CommandRunner, clock: Clock, handler: MutationHandler): Promise<unknown> {
  const idRequired = ["guard", "draft", "restore-ready", "push", "rerequest", "body", "attach", "merge", "cleanup"].includes(command) || (command === "checks" && args[0] === "rerun-cancelled");
  const runId = idRequired ? requireRun(option(args, "--run")) : undefined;
  const pr = await snapshotTarget(args, runner); const run = runId ? getRun(pr, runId) : undefined;
  const mutation = mutationName(command, args);
  if (mutation && run) assertAuthorized(run, pr.owner, mutation);
  return handler({ args, pr, runId, runner, clock });
}
function rerequestSkips(args: string[]): Record<string, string> {
  const skips: Record<string, string> = {};
  for (const value of list(args, "--rerequest-skip")) {
    const split = value.indexOf("="); const login = value.slice(0, split).trim(); const reason = value.slice(split + 1).trim();
    if (split < 1 || !login || !reason) return blocked("rerequest skip", value, "--rerequest-skip <login>=<reason>");
    skips[login] = reason;
  }
  return skips;
}
// A run that answered review feedback must leave each answered reviewer with a pending request, or an explicit skip reason.
async function reviewerRequestGate(pr: PrSnapshot, run: ReturnType<typeof getRun>, args: string[], runner: CommandRunner, rerequest: Rerequest): Promise<Record<string, unknown>> {
  const skips = rerequestSkips(args);
  if (pr.owner !== "own" || pr.fork) return {};
  const { requested = [] } = await rerequest(pr, runner, true) as { requested?: string[] };
  const awaiting = requested.filter((login) => !(login in skips));
  const mode = run.force ? "force" : modeValue(run.mode ?? undefined);
  const canRequest = authorize(actionValue(run.action), mode, pr.owner, run.drafted_for_changes).includes("rerequest");
  if (awaiting.length && canRequest) return blocked("reviewer re-request", `${awaiting.join(", ")} reviewed an earlier head or had their threads answered and have no pending review request`, `pr rerequest ${pr.number} --run ${run.id}, or --rerequest-skip <login>=<reason> for each reviewer you deliberately skip`);
  return { ...(awaiting.length ? { reviewers_awaiting_rerequest: awaiting } : {}), ...(Object.keys(skips).length ? { rerequest_skips: skips } : {}) };
}
export async function runCommand(args: string[], runner: CommandRunner, clock: Clock, rerequest: Rerequest): Promise<unknown> {
  const [operation, ...rest] = args; const target = option(rest, "--pr");
  if (!target) return blocked("run arguments", "--pr is required", "a PR target");
  const pr = await snapshot(target, runner);
  if (operation === "start") {
    const action = option(rest, "--action"); if (!action) return blocked("run arguments", "--action is required", "a lifecycle action");
    const mode = boolean(rest, "--force") ? "force" : modeValue(option(rest, "--mode"));
    authorize(actionValue(action), mode, pr.owner);
    return { run: startRun(pr, action, mode === "none" ? null : mode, boolean(rest, "--force"), clock) };
  }
  const id = requireRun(option(rest, "--run")); const current = getRun(pr, id);
  if (operation === "get") return { run: current };
  if (operation === "update") {
    const roundValue = option(rest, "--round");
    return { run: changeRun(pr, id, (run) => { if (roundValue) { const round = Number(roundValue); if (!Number.isSafeInteger(round) || round < 0) blocked("round limit", `invalid round ${roundValue}`, `a round from 0 through ${run.limit}`); if (round > run.limit) blocked("round limit", `round ${round} exceeds limit ${run.limit}`, `reserve a round from 0 through ${run.limit}`); run.round = round; } if (boolean(rest, "--drafted-for-changes")) run.drafted_for_changes = true; }) };
  }
  if (operation === "end") {
    const completion = option(rest, "--completion") ?? "complete";
    if (!["complete", "pending", "forced", "blocked"].includes(completion)) return blocked("completion", completion, "complete, pending, forced, or blocked");
    const gate = ["complete", "pending"].includes(completion) ? await reviewerRequestGate(pr, current, rest, runner, rerequest) : {};
    return { run: finishRun(pr, id, completion), ...gate };
  }
  return blocked("usage", "unknown run operation", "start, get, update, or end");
}

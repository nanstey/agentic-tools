import { findPrPacket, readPrStore } from "../../../../../lib/pr/store.ts";
import { summarizeChecks } from "../../../../../lib/pr/facts.ts";
import { lifecycleFacts } from "../core/facts.ts";
import { identityOf, statePath, getRun, changeRun } from "../core/run.ts";
import { blocked, invoke, type CommandRunner } from "../core/runner.ts";
import { verifyFork } from "../core/guard.ts";
import { policyHash, refresh, type Snapshot } from "../core/resolve.ts";
import { nextPhase } from "../core/lifecycle.ts";
import { judgmentInputs, option } from "../cli/args.ts";

export async function restoreReady(pr: Snapshot, runId: string, args: string[], runner: CommandRunner): Promise<{ restored: true; head: string }> {
  const run = getRun(pr, runId);
  if (!run.drafted_for_changes) blocked("ready restoration", "this run did not draft the PR", "a run that recorded drafted_for_changes");
  if (pr.owner !== "own") blocked("ready restoration", `owner=${pr.owner}`, "an own PR");
  if (!pr.isDraft) blocked("ready restoration", "PR is not draft", "a draft PR created by this run");

  const policy = await policyHash(pr.headRefOid, runner);
  const store = readPrStore(statePath(pr), identityOf(pr));
  const packet = findPrPacket(store, pr.baseRefOid, pr.headRefOid, policy);
  if (!packet || packet.verdict !== "clean") blocked("ready restoration review", "no clean review packet matches the current base, head, and policy", "a clean packet for the current PR snapshot");

  const proofValue = option(args, "--policy-proof");
  if (proofValue !== undefined && !proofValue.trim()) blocked("ready restoration checks", "--policy-proof must not be empty", "a non-empty explicit no-required-check policy proof");
  const proof = proofValue?.trim();
  const checks = summarizeChecks(pr.checks);
  if (checks.pending || checks.failed.length || checks.cancelled.length) blocked("ready restoration checks", `pending=${checks.pending}, failed=${checks.failed.join(",")}, cancelled=${checks.cancelled.join(",")}`, "all observed checks to pass");
  if (!checks.total && !(proof || run.policyProof)) blocked("ready restoration checks", "no observed checks and no recorded policy proof", "observed passing checks or explicit no-required-check policy proof");

  const judgments = judgmentInputs(args);
  for (const gate of ["description-staleness", "ui-evidence", "claims-verification-evidence"] as const) {
    if (judgments.get(gate) !== true) blocked("ready restoration evidence", `${gate} is not confirmed passing`, `--judged ${gate}=pass after validating the current PR`);
  }
  // ui-evidence is required as an explicit --judged pass above, so Jev is never asked here.
  const facts = await lifecycleFacts(pr, args, runner, async () => ({ requested: [] }), { ask: async () => null }, runId);
  facts.isDraft = false;
  facts.addressedReviewers = false;
  facts.checksObserved = true;
  facts.requiredCheckPolicyKnown = true;
  facts.requiredCheckFailedOrMissing = false;
  const pending = nextPhase(facts, { phase0Complete: true, owner: "own" });
  if (("phase" in pending && pending.phase !== null) || "needs_judgment" in pending) {
    const reason = "reason" in pending ? pending.reason : "needs_judgment" in pending ? pending.needs_judgment : "readiness gate failed";
    blocked("ready restoration", reason, "all current readiness gates to pass");
  }

  if (proof) changeRun(pr, runId, (current) => { current.policyProof = proof; });
  if (pr.fork) await verifyFork(pr, runner);
  await invoke(runner, "gh", ["pr", "ready", String(pr.number), "--repo", pr.repo], { write: "convert-ready" });
  const confirmed = await refresh(pr, runner);
  if (confirmed.isDraft || confirmed.headRefOid !== pr.headRefOid || confirmed.baseRefOid !== pr.baseRefOid) blocked("ready restoration verification", "ready state or base/head identity did not confirm", "ready PR at the unchanged base and head");
  return { restored: true, head: confirmed.headRefOid };
}

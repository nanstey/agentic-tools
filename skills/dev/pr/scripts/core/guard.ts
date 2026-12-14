import { invoke, blocked, requireRun, parseJson, isRecord, type CommandRunner } from "./runner.ts";
import { refresh, targetRoot, type Snapshot } from "./resolve.ts";
import { changeRun, getRun } from "./run.ts";
export async function guard(pr: Snapshot, runner: CommandRunner, allowAhead = false, requireHead = true): Promise<{ guard: "passed"; pr: string }> {
  if (pr.fork) await verifyFork(pr, runner);
  const root = await targetRoot(runner);
  const branch = await invoke(runner, "git", ["branch", "--show-current"], { cwd: root });
  const head = await invoke(runner, "git", ["rev-parse", "HEAD"], { cwd: root });
  const status = await invoke(runner, "git", ["status", "--porcelain"], { cwd: root });
  const headMatches = await matchesExpectedHead(pr, head, runner, root, allowAhead, requireHead);
  if (invalidGuardState(pr, branch, status, headMatches)) blocked("working tree guard", `owner=${pr.owner}, fork=${pr.fork}, branch=${branch}, HEAD=${head}, dirty=${Boolean(status)}`, "own PR head on a clean matching checkout");
  return { guard: "passed", pr: pr.url };
}
export async function verifyFork(pr: Snapshot, runner: CommandRunner): Promise<string> {
  if (pr.owner !== "own") return blocked("fork ownership", "PR author is not the active user", "an own PR in the active user's fork");
  const login = await invoke(runner, "gh", ["api", "user", "--jq", ".login"]);
  const data = parseJson(await invoke(runner, "gh", ["api", `repos/${pr.repo}/pulls/${pr.number}`]), isRecord, "PR head repository");
  const head = isRecord(data.head) ? data.head : {};
  const repo = isRecord(head.repo) ? head.repo : {};
  const owner = isRecord(repo.owner) ? repo.owner : {};
  if (!login || login !== pr.author || owner.login !== login || typeof repo.full_name !== "string" || head.ref !== pr.headRefName || head.sha !== pr.headRefOid)
    return blocked("fork ownership", "identity or authoritative PR head does not match", "the active user's fork and current PR head");
  const access = parseJson(await invoke(runner, "gh", ["repo", "view", repo.full_name, "--json", "nameWithOwner,viewerPermission"]), isRecord, "fork permission");
  if (access.nameWithOwner !== repo.full_name || !["WRITE", "MAINTAIN", "ADMIN"].includes(String(access.viewerPermission)))
    return blocked("fork permission", "head repository or write access not confirmed", "write permission on the PR head repository");
  return repo.full_name;
}
export async function verifyForkPush(pr: Snapshot, args: string[], runner: CommandRunner): Promise<void> {
  const repo = await verifyFork(pr, runner);
  const flags = args.filter((arg) => arg.startsWith("-"));
  const positional = args.filter((arg) => !arg.startsWith("-"));
  if (flags.some((flag) => flag !== `--force-with-lease=refs/heads/${pr.headRefName}:${pr.headRefOid}`) || flags.length > 1 || positional.length !== 2 || !/^[A-Za-z0-9._-]+$/.test(positional[0]!) || ![pr.headRefName, `HEAD:refs/heads/${pr.headRefName}`].includes(positional[1]!))
    return blocked("fork push destination", "explicit remote and matching head branch required", "remote and PR head refspec only");
  const root = await targetRoot(runner);
  const url = await invoke(runner, "git", ["remote", "get-url", "--push", "--all", positional[0]!], { cwd: root });
  const expected = repo.toLowerCase();
  const match = url.match(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i);
  if (!match || match[1]!.toLowerCase() !== expected) blocked("fork push destination", "remote push URL does not uniquely match the PR head repository", "one GitHub push URL for the authoritative head repository");
}
async function matchesExpectedHead(pr: Snapshot, head: string, runner: CommandRunner, root: string, allowAhead: boolean, requireHead: boolean): Promise<boolean> {
  if (!requireHead || head === pr.headRefOid) return true;
  return allowAhead && await containsPrHead(pr, runner, root);
}
function invalidGuardState(pr: Snapshot, branch: string, status: string, headMatches: boolean): boolean {
  return pr.owner !== "own" || branch !== pr.headRefName || !headMatches || Boolean(status);
}
async function containsPrHead(pr: Snapshot, runner: CommandRunner, root: string): Promise<boolean> {
  const result = await runner("git", ["merge-base", "--is-ancestor", pr.headRefOid, "HEAD"], process.env, root);
  return result.ok;
}
export async function draft(pr: Snapshot, runId: string, runner: CommandRunner): Promise<{ drafted: true; head: string }> {
  requireRun(runId); getRun(pr, runId);
  if (pr.owner !== "own") blocked("draft conversion", `owner=${pr.owner}, fork=${pr.fork}`, "an own PR");
  if (pr.fork) await verifyFork(pr, runner);
  if (!pr.isDraft) await invoke(runner, "gh", ["pr", "ready", String(pr.number), "--repo", pr.repo, "--undo"], { write: "draft" });
  const refreshed = await refresh(pr, runner);
  if (!refreshed.isDraft || refreshed.headRefOid !== pr.headRefOid) blocked("draft conversion", "draft state or head did not confirm", "PR draft at unchanged head");
  changeRun(pr, runId, (run) => { run.drafted_for_changes = true; }); return { drafted: true, head: refreshed.headRefOid };
}
function validateForceSyntax(args: string[]): void {
  if (args.some((arg) => arg === "-f" || arg === "--force") || args.some((arg) => arg.startsWith("+"))) blocked("force push", "plain force or force refspec is forbidden", "--force-with-lease");
}
function pushTarget(args: string[]): string | undefined {
  const destination = args.filter((arg) => !arg.startsWith("-")).at(-1);
  return destination?.split(":").at(-1)?.replace(/^refs\/heads\//, "");
}
async function protectPushTarget(pr: Snapshot | null, target: string | undefined, runner: CommandRunner): Promise<void> {
  const branch = target ?? await invoke(runner, "git", ["branch", "--show-current"], { cwd: await targetRoot(runner) });
  if (["main", "develop", pr?.baseRefName].includes(branch)) blocked("protected branch", branch, "a non-default feature branch");
  if (!pr) return;
  const defaultBranch = await invoke(runner, "gh", ["repo", "view", pr.repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);
  if (branch === defaultBranch) blocked("protected branch", branch, "a non-default feature branch");
}
async function validatePushOwnerAndDraft(pr: Snapshot, runId: string, args: string[], runner: CommandRunner): Promise<void> {
  if (pr.owner !== "own") blocked("push ownership", `owner=${pr.owner}, fork=${pr.fork}`, "an own PR");
  if (pr.fork) await verifyForkPush(pr, args, runner);
  const lease = args.some((arg) => arg === "--force-with-lease" || arg.startsWith("--force-with-lease="));
  await guard(pr, runner, true, !lease);
  if (lease) {
    const root = await targetRoot(runner);
    const shared = await runner("git", ["merge-base", "HEAD", pr.headRefOid], process.env, root);
    if (!shared.ok) blocked("force-with-lease push", `PR head ${pr.headRefOid} is missing or shares no history with HEAD: ${shared.stderr || "git merge-base failed"}`, "a locally available PR head with shared history");
  }
  if (!pr.isDraft && !getRun(pr, runId).drafted_for_changes) blocked("draft before push", "run is not marked drafted_for_changes", "drafted PR or recorded conversion for this run");
}
export async function push(pr: Snapshot | null, runId: string, args: string[], runner: CommandRunner): Promise<{ pushed: string }> {
  requireRun(runId);
  if (pr) await validatePushOwnerAndDraft(pr, runId, args, runner);
  validateForceSyntax(args);
  const target = pushTarget(args);
  await protectPushTarget(pr, target, runner);
  const result = await invoke(runner, "git", ["push", ...(pr?.fork ? ["--no-follow-tags"] : []), ...args.filter((arg) => arg !== "--run" && arg !== runId)], { cwd: await targetRoot(runner) });
  if (pr) { const fresh = await refresh(pr, runner); if (fresh.headRefOid === pr.headRefOid) blocked("push verification", "PR head did not advance", "updated authoritative PR head"); }
  return { pushed: result };
}

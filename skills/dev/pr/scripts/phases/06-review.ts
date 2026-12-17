import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invoke, isRecord, blocked, type CommandRunner } from "../core/runner.ts";
import { refresh, policyHash, type Snapshot } from "../core/resolve.ts";
import { readFileSync } from "node:fs";
import { readPrStore, putPrPacket, findPrPacket } from "../../../../../lib/pr/store.ts";
import { option, firstTarget, list, parseArguments } from "../cli/args.ts";
import { snapshot } from "../core/resolve.ts";
import { requireRun } from "../core/runner.ts";
import { getRun, identityOf, statePath } from "../core/run.ts";
import { localHeadUnavailable } from "../core/facts.ts";
import { assertAuthorized, snapshotTarget, type PrSnapshot } from "../core/commands.ts";
import { assertReviewTextClean, checkReviewText } from "../core/review-hygiene.ts";
import { jevFromEnv, type Judge } from "../../../../../lib/system-one.ts";
export function disclosure(kind: "review" | "comment" | "fold", user: string): { header: string } {
  if (kind === "fold") return { header: `> [!NOTE]\n> 🤖 Folded by ${user}'s Agent` };
  return { header: `> [!NOTE]\n> 🤖 Written by ${user}'s Agent` };
}
export async function marker(pr: Snapshot, head: string, verdict: string, findings: string[], runner: CommandRunner): Promise<unknown> {
  validateMarkerInput(head, verdict);
  const event = verdict.toUpperCase(); const stable = [...findings].sort(); const value = markerValue(head, event, stable);
  return checkMarkerHistory(pr, head, event, stable, value, runner);
}
function validateMarkerInput(head: string, verdict: string): void {
  if (!/^[a-f\d]{40}$/i.test(head)) blocked("review marker", "head is not a full object id", "full 40-character head oid");
  if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(verdict.toUpperCase())) blocked("review marker", `unsupported verdict ${verdict}`, "APPROVE, REQUEST_CHANGES, or COMMENT");
}
function markerValue(head: string, event: string, findings: string[]): string {
  const data = { event, findings, head }; const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return `<!-- pr-review: v2 head=${head} event=${event} findings=${findings.join(",")} sha256=${digest} -->`;
}
async function checkMarkerHistory(pr: Snapshot, head: string, event: string, findings: string[], value: string, runner: CommandRunner): Promise<unknown> {
  const reviews = await reviewHistory(pr, runner); const viewer = (await invoke(runner, "gh", ["api", "user", "--jq", ".login"])).trim();
  if (!viewer) return blocked("GitHub identity", "viewer login missing", "authenticated GitHub user");
  const mine = reviews.filter((review) => isRecord(review) && isRecord(review.user) && review.user.login === viewer && typeof review.body === "string");
  const existing = mine.find((review) => isRecord(review) && review.body === value);
  const prior = latestReview(mine);
  const dedup = prior ? deduplicateMarker(prior, head, event, findings, value, pr.threads.length === 0) : null;
  if (dedup) return dedup;
  return { marker: value, duplicate: Boolean(existing), ...(existing ? { existing } : {}) };
}
function latestReview(reviews: unknown[]): Record<string, unknown> | null {
  return reviews.filter((review): review is Record<string, unknown> => isRecord(review) && typeof review.submitted_at === "string" && review.state !== "DISMISSED").sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)))[0] ?? null;
}
function deduplicateMarker(prior: Record<string, unknown>, head: string, event: string, findings: string[], value: string, noThreads: boolean): unknown | null {
  if (typeof prior.body !== "string") return null;
  const parsed = parseMarker(prior.body); if (!parsed || parsed.event !== event) return null;
  if (parsed.head === head && parsed.findings.join("\0") === findings.join("\0")) return { marker: value, duplicate: true, existing: prior };
  return noThreads && parsed.head !== head && findings.every((id) => parsed.findings.includes(id)) ? { marker: value, duplicate: false, skip: `skipped: no new findings since ${parsed.head.slice(0, 7)}` } : null;
}
async function reviewHistory(pr: Snapshot, runner: CommandRunner): Promise<unknown[]> {
  const raw: unknown = JSON.parse(await invoke(runner, "gh", ["api", "--paginate", "--slurp", `repos/${pr.repo}/pulls/${pr.number}/reviews?per_page=100`]));
  if (!Array.isArray(raw)) return blocked("review pagination", "reviews response malformed", "complete paginated reviews");
  return raw.flatMap((page) => Array.isArray(page) ? page : []);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return canonicalArray(value);
  if (isRecord(value)) return canonicalObject(value);
  return JSON.stringify(value) ?? "null";
}
function canonicalArray(values: unknown[]): string { return `[${values.map(canonical).join(",")}]`; }
function canonicalObject(value: Record<string, unknown>): string {
  const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${entries.join(",")}}`;
}
function parseMarker(body: string): { head: string; event: string; findings: string[] } | null {
  const legacy = /<!-- pr-review: v1=([A-Za-z0-9_-]+); sha256=([a-f0-9]{64}) -->/.exec(body);
  if (legacy) return parseLegacyMarker(legacy[1]!, legacy[2]!);
  return parseV2Marker(body);
}
function parseLegacyMarker(encoded: string, digest: string): { head: string; event: string; findings: string[] } | null {
  try {
    const bytes = Buffer.from(encoded, "base64url"); const text = bytes.toString("utf8"); const payload: unknown = JSON.parse(text);
    if (Buffer.from(text).toString("base64url") !== encoded || canonical(payload) !== text || createHash("sha256").update(bytes).digest("hex") !== digest) return null;
    return validLegacyPayload(payload) ? { head: payload.head, event: payload.event.toUpperCase(), findings: payload.findings } : null;
  } catch { return null; }
}
function validLegacyPayload(value: unknown): value is { head: string; event: string; findings: string[] } {
  if (!isRecord(value) || typeof value.head !== "string" || !/^[a-f0-9]{40}$/i.test(value.head) || typeof value.event !== "string" || !Array.isArray(value.findings) || !value.findings.every((id) => typeof id === "string")) return false;
  return [...value.findings].sort().join("\0") === value.findings.join("\0");
}
function parseV2Marker(body: string): { head: string; event: string; findings: string[] } | null {
  const match = /<!-- pr-review: v2 head=([a-f0-9]{40}) event=(APPROVE|REQUEST_CHANGES|COMMENT) findings=([A-Za-z0-9_.,-]*) sha256=([a-f0-9]{64}) -->/.exec(body);
  if (!match) return null;
  const ids = match[3] ? match[3].split(",") : []; const data = { event: match[2], findings: ids, head: match[1] };
  return [...ids].sort().join(",") === match[3] && createHash("sha256").update(JSON.stringify(data)).digest("hex") === match[4] ? { head: match[1]!, event: match[2]!, findings: ids } : null;
}
export async function react(pr: Snapshot, operation: string, runner: CommandRunner): Promise<unknown> {
  if (operation !== "add" && operation !== "remove") return blocked("reaction arguments", operation, "add or remove");
  const user = (await invoke(runner, "gh", ["api", "user", "--jq", ".login"])).trim();
  if (!user) return blocked("GitHub identity", "viewer login missing", "authenticated GitHub user");
  const endpoint = `repos/${pr.repo}/issues/${pr.number}/reactions`;
  if (operation === "add") return { reaction: await invoke(runner, "gh", ["api", "-X", "POST", endpoint, "-f", "content=eyes"], { write: "review-reaction" }) };
  const raw = JSON.parse(await invoke(runner, "gh", ["api", "--paginate", "--slurp", `${endpoint}?content=eyes&per_page=100`])) as unknown;
  if (!Array.isArray(raw)) return blocked("reaction pagination", "reaction response malformed", "complete paginated reactions");
  const reactions = raw.flatMap((p) => Array.isArray(p) ? p : []).filter((r) => isRecord(r) && r.content === "eyes" && isRecord(r.user) && r.user.login === user);
  for (const item of reactions) { if (!isRecord(item) || !Number.isSafeInteger(item.id)) return blocked("reaction response", "reaction id malformed", "valid viewer reaction ids"); await invoke(runner, "gh", ["api", "-X", "DELETE", `${endpoint}/${item.id}`], { write: "review-reaction" }); }
  return { removed: reactions.length };
}
const MARKER_CANDIDATE = /<!--\s*pr-review:/g;
const MARKER_LINE = /^<!-- pr-review: .* -->$/gm;
const FINDING_ID = /^[A-Za-z0-9_.-]+$/;
const V2_MARKER = /^<!-- pr-review: v2 head=([a-f\d]{40}) event=(APPROVE|REQUEST_CHANGES|COMMENT) findings=([^\s]*) sha256=([a-f\d]{64}) -->$/;
/** Return the body with exactly one valid v2 marker for this head and event. Append one built from `findings` when absent; block on a malformed, foreign, or duplicate marker. */
export function ensureMarker(body: string, head: string, event: string, findings: string[]): string {
  const bad = findings.find((id) => !FINDING_ID.test(id));
  if (bad !== undefined) return blocked("review marker", `finding id ${JSON.stringify(bad)} has unsupported characters`, "stable finding ids matching [A-Za-z0-9_.-]");
  const found = body.match(MARKER_LINE) ?? [];
  if ((body.match(MARKER_CANDIDATE) ?? []).length !== found.length) return blocked("review marker", "body has a pr-review marker that is not alone on its line", "exactly one marker built by `pr marker`, alone on its own line");
  if (!found.length) return `${body.trimEnd()}\n\n${markerValue(head, event, [...findings].sort())}\n`;
  if (found.length > 1) return blocked("review marker", "body has more than one pr-review marker", "exactly one marker built by `pr marker`");
  const parsed = V2_MARKER.exec(found[0]!.trim());
  if (!parsed) return blocked("review marker", `malformed marker ${JSON.stringify(found[0]!.trim())}`, "a marker built by `pr marker` (never hand-built)");
  const ids = parsed[3] ? parsed[3].split(",") : [];
  if (parsed[1] !== head || parsed[2] !== event) return blocked("review marker", `marker names head ${parsed[1]} event ${parsed[2]}, not head ${head} event ${event}`, "a marker for the head and event being posted");
  if (markerValue(head, event, ids) !== found[0]!.trim() || ids.join(",") !== [...ids].sort().join(",")) return blocked("review marker", "marker digest or finding order is invalid", "a marker built by `pr marker`");
  if (findings.length && ids.join(",") !== [...findings].sort().join(",")) return blocked("review marker", `marker findings ${ids.join(",") || "(none)"} differ from --finding ${[...findings].sort().join(",")}`, "a marker built with the same --finding ids");
  return body;
}
/** Post a review pinned to the snapshot head (`commit_id`). A head, base, or policy that moved since the snapshot never blocks the post: the review and its marker name the reviewed head, and the next cycle sees the newer head and reviews again. A moved head downgrades APPROVE to COMMENT so an approval never covers unreviewed commits. */
export async function postReview(pr: Snapshot, event: string, body: string, comments: unknown[], runner: CommandRunner, findings: string[] = []): Promise<unknown> {
  if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(event)) return blocked("review event", event, "APPROVE, REQUEST_CHANGES, or COMMENT");
  const policy = await policyHash(pr.headRefOid, runner);
  const movedBefore = await snapshotChanged(pr, await refresh(pr, runner), policy, runner);
  if (movedBefore && event === "APPROVE") { event = "COMMENT"; body = body.replace(MARKER_LINE, "").trimEnd(); }
  body = ensureMarker(body, pr.headRefOid, event, findings);
  const response = await postWithRetry(pr, event, body, comments, runner);
  const stale = movedBefore || await snapshotChanged(pr, await refresh(pr, runner), policy, runner);
  return { review: JSON.parse(response), stale, event, commit_id: pr.headRefOid };
}
async function snapshotChanged(pr: Snapshot, actual: Snapshot, policy: string, runner: CommandRunner): Promise<boolean> {
  return actual.headRefOid !== pr.headRefOid || actual.baseRefOid !== pr.baseRefOid || await policyHash(actual.headRefOid, runner) !== policy;
}
async function postWithRetry(pr: Snapshot, event: string, body: string, comments: unknown[], runner: CommandRunner): Promise<string> {
  try { return await postReviewRequest(pr, event, body, comments, runner); }
  catch (error) {
    if (!comments.length || !/position|line|diff/i.test(String(error))) throw error;
    const fallback = `${body}\n\n${comments.map(commentBody).filter(Boolean).join("\n\n")}`;
    return postReviewRequest(pr, event, fallback, [], runner);
  }
}
function commentBody(value: unknown): string { return isRecord(value) && typeof value.body === "string" ? value.body : ""; }
async function postReviewRequest(pr: Snapshot, event: string, body: string, comments: unknown[], runner: CommandRunner): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "pr-review-post-")); const input = join(dir, "review.json");
  writeFileSync(input, JSON.stringify({ commit_id: pr.headRefOid, event, body, comments }), { mode: 0o600 });
  try { return await invoke(runner, "gh", ["api", "-X", "POST", `repos/${pr.repo}/pulls/${pr.number}/reviews`, "--input", input], { write: "review-post" }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
export async function disclosureHeader(kind: string, runner: CommandRunner): Promise<{ header: string }> {
  const user = await invoke(runner, "gh", ["api", "user", "--jq", ".login"]);
  if (!user) return blocked("GitHub identity", "viewer login missing", "authenticated GitHub user");
  if (kind !== "review" && kind !== "comment" && kind !== "fold") return blocked("disclosure kind", kind, "review, comment, or fold");
  return disclosure(kind, user);
}

const FULL_OID = /^[a-f\d]{40}$/;
async function packetPolicy(pr: PrSnapshot, runner: CommandRunner, head = pr.headRefOid): Promise<string> {
  try { return await policyHash(head, runner); }
  catch (error) {
    if (localHeadUnavailable(error)) return blocked("policy hash", `head ${head} is unavailable locally`, `fetch pull/${pr.number}/head first`);
    throw error;
  }
}
async function resolvePacketPolicy(args: string[], pr: PrSnapshot, runner: CommandRunner, head: string): Promise<string> {
  if (!parseArguments(args).flags.has("--policy")) return packetPolicy(pr, runner, head);
  const policy = option(args, "--policy");
  if (!policy || !/^[a-f0-9]{64}$/.test(policy)) return blocked("packet arguments", "invalid --policy", "a 64-character lowercase hexadecimal SHA-256 identity, or omit --policy to compute it");
  return policy;
}
async function packetGet(args: string[], pr: PrSnapshot, runner: CommandRunner): Promise<unknown> {
  const base = option(args, "--base"); const head = option(args, "--head");
  if (!base || !head) return blocked("packet arguments", "base and head are required", "pr packet get <pr> --base <oid> --head <oid>");
  if (!FULL_OID.test(head)) return blocked("packet arguments", `invalid head ${head}`, "a lowercase full head OID");
  const policy = await resolvePacketPolicy(args, pr, runner, head);
  return { packet: findPrPacket(readPrStore(statePath(pr), identityOf(pr)), base, head, policy) };
}
function parsePacketRows(values: string[], sep: string, field: string): [string, string][] {
  return values.map((value) => { const at = value.indexOf(sep); if (at < 1 || at === value.length - 1) return blocked("packet arguments", value, `valid ${field} entries`); return [value.slice(0, at), value.slice(at + 1)]; });
}
async function packetPut(args: string[], pr: PrSnapshot, runner: CommandRunner): Promise<unknown> {
  const required = ["--run", "--base", "--head", "--depth", "--reason", "--verdict"];
  if (required.some((key) => !option(args, key))) return blocked("packet arguments", "required packet field missing", "run, base, head, depth, reason, verdict");
  const packetHead = option(args, "--head")!;
  if (!FULL_OID.test(packetHead)) return blocked("packet arguments", `invalid head ${packetHead}`, "a lowercase full head OID");
  const policy = await resolvePacketPolicy(args, pr, runner, packetHead);
  const run = getRun(pr, option(args, "--run")!); if (run.round > run.limit) return blocked("round limit", `round ${run.round} exceeds limit ${run.limit}`, "a valid active run");
  const verdict = option(args, "--verdict")!;
  if (!["clean", "changes_required", "incomplete"].includes(verdict)) return blocked("packet verdict", verdict, "clean, changes_required, or incomplete");
  const findings = parsePacketRows(list(args, "--finding"), ":", "finding").map(([id, category]) => ({ id, category }));
  const coverage = parsePacketRows(list(args, "--coverage"), "=", "coverage").map(([path, status]) => ({ path, status }));
  const packet = { base: option(args, "--base")!, head: packetHead, policy, depth: option(args, "--depth")!, reason: option(args, "--reason")!, verdict, findings, coverage, storedAt: new Date().toISOString() };
  putPrPacket(statePath(pr), identityOf(pr), packet); return { packet };
}
export async function packetCommand(args: string[], runner: CommandRunner): Promise<unknown> {
  const pr = await snapshot(args[1], runner);
  if (args[0] === "get") return packetGet(args, pr, runner);
  if (args[0] === "put") return packetPut(args, pr, runner);
  return blocked("usage", "expected packet put or get", "pr packet put|get");
}
export async function reactCommand(args: string[], runner: CommandRunner): Promise<unknown> {
  const operation = args[0];
  const pr = await snapshot(firstTarget(args.slice(1)), runner); const run = getRun(pr, requireRun(option(args, "--run"))); assertAuthorized(run, pr.owner, "react");
  return react(pr, operation!, runner);
}
export async function reviewCommand(args: string[], runner: CommandRunner, judge: Judge = jevFromEnv()): Promise<unknown> {
  if (args[0] !== "post" && args[0] !== "gate") return blocked("usage", "expected review post or gate", "pr review post|gate <pr>");
  const pr = await snapshot(args[1], runner); const run = getRun(pr, requireRun(option(args, "--run"))); assertAuthorized(run, pr.owner, "post-review");
  const event = option(args, "--event"); const bodyFile = option(args, "--body-file");
  if (!event || !bodyFile) return blocked("review arguments", "event and body file are required", "--event <E> --body-file <f>");
  let comments: unknown[] = [];
  const commentsFile = option(args, "--comments-file"); if (commentsFile) { const parsed: unknown = JSON.parse(readFileSync(commentsFile, "utf8")); if (!Array.isArray(parsed)) return blocked("review comments", "comments file must be an array", "JSON array of inline comments"); comments = parsed; }
  const text = readFileSync(bodyFile, "utf8");
  const hygiene = await checkReviewText(text, comments, judge);
  if (args[0] === "gate") return { gate: hygiene };
  assertReviewTextClean(hygiene);
  const stored = findPrPacket(readPrStore(statePath(pr), identityOf(pr)), pr.baseRefOid, pr.headRefOid, await packetPolicy(pr, runner));
  if (stored?.verdict === "incomplete") return blocked("review packet", `stored packet for head ${pr.headRefOid} is incomplete (a required review row did not finish)`, "a complete packet: rerun the missing row, or post nothing and report REVIEW INCOMPLETE");
  return postReview(pr, event, text, comments, runner, list(args, "--finding"));
}
export async function markerCommand(args: string[], runner: CommandRunner): Promise<unknown> {
  const pr = await snapshotTarget(args, runner); const head = option(args, "--head"); const verdict = option(args, "--verdict");
  if (!head || !verdict) return blocked("marker arguments", "--head and --verdict are required", "full head oid and verdict");
  return marker(pr, head, verdict, list(args, "--finding"), runner);
}

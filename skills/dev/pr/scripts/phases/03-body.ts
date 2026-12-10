import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { invoke, blocked, GITHUB_WRITE_ALLOWLIST, type CommandRunner } from "../core/runner.ts";
import { targetRoot, type Snapshot } from "../core/resolve.ts";
import { option, boolean } from "../cli/args.ts";
import { updatePrStore } from "../../../../../lib/pr/store.ts";
import { identityOf, statePath } from "../core/run.ts";
import type { MutationContext } from "../core/commands.ts";

export async function updateBody(pr: Snapshot, file: string, preserveEvidence: boolean, runner: CommandRunner): Promise<{ updated: true; body: string }> {
  let body = await readFile(resolve(file), "utf8");
  if (preserveEvidence) body = await retainEvidence(pr, body, runner);
  await writeFile(resolve(file), body);
  try {
    await invoke(runner, "gh", ["pr", "edit", String(pr.number), "--repo", pr.repo, "--body-file", resolve(file)], { write: "edit-body" });
  } catch (error) {
    if (!String(error).includes("projectCards")) throw error;
    await invoke(runner, "gh", ["api", `repos/${pr.repo}/pulls/${pr.number}`, "-X", "PATCH", "-F", `body=@${resolve(file)}`], { write: "edit-body" });
  }
  const result = JSON.parse(await invoke(runner, "gh", ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "body"])) as { body?: unknown };
  if (result.body !== body) blocked("PR body verification", "re-read body differs from requested body", "body update confirmed");
  return { updated: true, body };
}
async function retainEvidence(pr: Snapshot, body: string, runner: CommandRunner): Promise<string> {
  const old = JSON.parse(await invoke(runner, "gh", ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "body"])) as { body?: string };
  const section = old.body?.split(/(?=^## )/m).find((part) => /^## Evidence\b/m.test(part));
  if (section && !/^## Evidence\b/m.test(body)) return `${body}${body.endsWith("\n") ? "\n" : "\n\n"}${section}`;
  return body;
}

export async function attach(pr: Snapshot, runId: string, args: string[], runner: CommandRunner): Promise<unknown> {
  if (!runId || valueAfter(args, "--run") !== runId) return blocked("run id", "attach requires --run <id>", "an active PR run id");
  const { bodyPath, capturePath, safeAssets } = await readAttachInputs(args, runner);
  const pending = await attachmentPreflight(pr, safeAssets, runner);
  if (pending) return handoff(safeAssets, pending);
  const expectedCap = await currentCaptureDir(args, runner);
  if (expectedCap === null) return handoff(safeAssets, "visual-capture helper location is unavailable");
  if (expectedCap !== capturePath) return blocked("unsafe attachment path", `CAP changed to ${expectedCap}`, "the exact current capture directory");
  await validateAssets(safeAssets, capturePath, runner);
  const revalidated = await attachmentPreflight(pr, safeAssets, runner);
  if (revalidated) return handoff(safeAssets, revalidated);
  if (!GITHUB_WRITE_ALLOWLIST.has("attach")) return blocked("write allowlist", "attach is not allowlisted", "authorized attachment mutation");
  const before = await readCurrentBody(pr, runner);
  const input = await readFile(bodyPath, "utf8");
  const editArgs = ["pr", "edit", String(pr.number), "--repo", pr.repo, "--body-file", bodyPath, ...safeAssets.flatMap((asset) => ["--attach", asset])];
  const result = await runner("gh", editArgs, process.env, await targetRoot(runner));
  if (!result.ok && /projectCards/i.test(`${result.stderr}\n${result.stdout}`)) return recoverProjectCards(pr, bodyPath, safeAssets, runner);
  const verified = await verifyAttachmentAttempt(pr, safeAssets, result, runner);
  if (before === input && attachmentTransformation(input, verified.body, safeAssets)) {
    updatePrStore(statePath(pr), identityOf(pr), (store) => {
      const run = store.runs[runId];
      if (run?.bodyOverride?.hash === bodyHash(before)) run.bodyOverride = { hash: bodyHash(verified.body) };
    });
  }
  return verified;
}

function attachmentTransformation(before: string, after: string, assets: string[]): boolean {
  if (!assets.length) return before === after;
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = before.split(new RegExp(`(${assets.map(escape).join("|")})`, "g"));
  const pattern = parts.map((part) => assets.includes(part) ? "https://github\\.com/user-attachments/assets/[A-Za-z0-9-]+" : escape(part)).join("");
  return new RegExp(`^${pattern}$`).test(after);
}
async function recoverProjectCards(pr: Snapshot, bodyPath: string, assets: string[], runner: CommandRunner): Promise<unknown> {
  try { await editBodyThroughRest(pr, bodyPath, runner); }
  catch (error) { return verifyRestFailure(pr, assets, error, runner); }
  const reread = await readCurrentBody(pr, runner);
  const missing = assets.filter((asset) => !reread.includes(asset));
  if (missing.length) return blocked("attachment reference verification", `missing references: ${missing.join(", ")}`, "every attachment reference present after REST fallback");
  return { pending: true, reason: "gh pr edit projectCards failure; REST updated body but cannot upload attachments", paths: assets, markdown: assets.map((asset) => `![Screenshot](${asset})`).join("\n") };
}
async function verifyRestFailure(pr: Snapshot, assets: string[], error: unknown, runner: CommandRunner): Promise<never> {
  const reread = await readCurrentBody(pr, runner);
  const remaining = assets.filter((asset) => reread.includes(asset));
  return blocked("body REST fallback", `${String(error)}; remaining attachment references: ${remaining.join(", ") || "none"}`, "successful REST body update and verified re-read");
}
async function readAttachInputs(args: string[], runner: CommandRunner): Promise<{ bodyPath: string; capturePath: string; safeAssets: string[] }> {
  const file = valueAfter(args, "--file"); const cap = valueAfter(args, "--cap");
  if (!file || !cap) return blocked("attach arguments", "--file and --cap are required", "validated screenshot body and capture directory");
  const bodyPath = resolve(file); const capturePath = resolve(cap); const body = await readFile(bodyPath, "utf8");
  const assets = localAssetReferences(body);
  if (new Set(assets).size !== assets.length || assets.length > 50) return blocked("attachment count", "duplicate or more than 50 local references", "unique inventory of at most 50 assets");
  return { bodyPath, capturePath, safeAssets: await validateAssets(assets, capturePath, runner) };
}
function localAssetReferences(body: string): string[] {
  return [...body.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]!).filter((path) => path.startsWith("/") && /\.(?:png|jpe?g|gif|webp|svg|mp4|mov|webm)$/i.test(path));
}
function handoff(paths: string[], reason: string): unknown {
  return { pending: true, reason, paths, markdown: paths.map((asset) => `![Screenshot](${asset})`).join("\n") };
}
async function currentCaptureDir(args: string[], runner: CommandRunner): Promise<string | null> {
  const skillDir = valueAfter(args, "--capture-skill-dir") ?? process.env.VISUAL_CAPTURE_SKILL_DIR;
  if (!skillDir) return null;
  return invoke(runner, "bash", [resolve(skillDir, "scripts/capture-dir.sh")], { cwd: await targetRoot(runner) });
}
async function editBodyThroughRest(pr: Snapshot, bodyPath: string, runner: CommandRunner): Promise<void> {
  await invoke(runner, "gh", ["api", `repos/${pr.repo}/pulls/${pr.number}`, "-X", "PATCH", "-F", `body=@${bodyPath}`], { write: "edit-body" });
}
async function readCurrentBody(pr: Snapshot, runner: CommandRunner): Promise<string> {
  const reread = JSON.parse(await invoke(runner, "gh", ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "body"])) as { body?: unknown };
  if (typeof reread.body !== "string") return blocked("body verification", "re-read returned no body", "a readable PR body");
  return reread.body;
}
async function verifyAttachmentAttempt(pr: Snapshot, assets: string[], result: { ok: boolean; stdout: string; stderr: string }, runner: CommandRunner): Promise<{ attached: string[]; body: string }> {
  const reread = await readCurrentBody(pr, runner);
  const remaining = assets.filter((asset) => reread.includes(asset));
  if (!result.ok) return blocked("native attachment partial result", `exit failure; remaining local paths: ${remaining.join(", ") || "none"}; ${result.stderr || result.stdout}`, "inspect uploaded attachment state; do not retry blindly");
  if (remaining.length) return blocked("attachment verification", `local paths remain: ${remaining.join(", ")}`, "every asset rewritten to a hosted URL");
  return { attached: assets, body: reread };
}
function valueAfter(args: string[], flag: string): string | undefined { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; }
async function validateAssets(assets: string[], cap: string, runner: CommandRunner): Promise<string[]> {
  const root = realpathSync(await targetRoot(runner)); const canonicalCap = realpathSync(cap);
  validateCaptureDirectories(cap);
  for (const asset of assets) validateOneAsset(asset, cap, canonicalCap, root);
  return assets;
}
function validateCaptureDirectories(cap: string): void {
  for (const directory of [resolve(cap, "../.."), resolve(cap, ".."), cap]) {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) blocked("unsafe attachment path", `${directory} is not private`, "capture directory owned by the current user with mode 0700");
  }
}
function validateOneAsset(asset: string, cap: string, canonicalCap: string, root: string): void {
  const parts = asset.slice(cap.length + 1).split("/");
  if (!/^[A-Za-z0-9_./-]+$/.test(asset) || !asset.startsWith(`${cap}/`) || parts.some((part) => !part || part === "." || part === "..")) blocked("unsafe attachment path", asset, "literal safe path below CAP");
  let path = cap;
  for (const part of parts) { path = resolve(path, part); if (lstatSync(path).isSymbolicLink()) blocked("unsafe attachment path", asset, "non-symlink capture paths"); }
  const stat = lstatSync(asset); const real = realpathSync(asset);
  if (!stat.isFile() || !real.startsWith(`${canonicalCap}/`) || real.startsWith(`${root}/`)) blocked("unsafe attachment path", asset, "regular off-tree file below CAP");
}
async function attachmentPreflight(pr: Snapshot, assets: string[], runner: CommandRunner): Promise<string | null> {
  const accessFailure = await checkRepositoryAccess(pr, runner);
  if (accessFailure) return accessFailure;
  for (const asset of assets) {
    const failure = await checkAssetUploadability(asset, runner);
    if (failure) return failure;
  }
  return null;
}
async function checkRepositoryAccess(pr: Snapshot, runner: CommandRunner): Promise<string | null> {
  const version = await runner("gh", ["--version"], process.env);
  if (!version.ok || !isGhVersionSupported(version.stdout)) return "gh >= 2.99.0 required";
  const auth = await runner("gh", ["auth", "status"], process.env);
  if (!auth.ok) return "GitHub authentication unavailable";
  const repo = await runner("gh", ["repo", "view", pr.repo, "--json", "viewerPermission,url"], process.env);
  if (!repo.ok) return "repository access check failed";
  return repositoryAccessFailure(repo.stdout);
}
function repositoryAccessFailure(output: string): string | null {
  let metadata: { viewerPermission?: string; url?: string };
  try { metadata = JSON.parse(output) as { viewerPermission?: string; url?: string }; }
  catch { return "repository access response is invalid"; }
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(metadata.viewerPermission ?? "")) return "repository write access required";
  if (!metadata.url?.startsWith("https://github.com/")) return "only github.com is supported";
  return null;
}
async function checkAssetUploadability(asset: string, runner: CommandRunner): Promise<string | null> {
  const file = await runner("file", ["--brief", "--mime-type", asset], process.env);
  const size = await runner("wc", ["-c", asset], process.env);
  const bytes = Number(size.stdout.trim().split(/\s+/)[0]);
  if (!file.ok || !size.ok || !supportedMime(file.stdout.trim()) || !Number.isFinite(bytes) || bytes > 10 * 1024 * 1024) return `${asset} is unsupported or exceeds 10 MiB`;
  return await checkUntracked(asset, runner);
}
function supportedMime(mime: string): boolean {
  return ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "video/mp4", "video/quicktime", "video/webm"].includes(mime);
}
export async function checkUntracked(asset: string, runner: CommandRunner): Promise<string | null> {
  const tracked = await runner("git", ["ls-files", "--error-unmatch", "--", asset], process.env, await targetRoot(runner));
  if (tracked.ok) return blocked("unsafe attachment path", `${asset} is tracked`, "untracked capture artifact");
  return /pathspec|did not match|is outside repository/i.test(tracked.stderr) ? null : "git tracking state is unavailable";
}
function isGhVersionSupported(output: string): boolean {
  const match = /gh version (\d+)\.(\d+)/.exec(output); if (!match) return false;
  return Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 99);
}

const bodyHash = (body: string): string => createHash("sha256").update(body).digest("hex");

// Only carry an override across an append to the Evidence section, not a rewrite.
function evidenceAppend(before: string, after: string): boolean {
  if (before === after) return true;
  const heading = /^## Evidence[ \t]*\r?$/m.exec(before);
  if (!heading) {
    if (!after.startsWith(before)) return false;
    const added = after.slice(before.length);
    const section = added.match(before.endsWith("\n") ? /^\r?\n## Evidence[ \t]*\r?\n/ : /^\r?\n\r?\n## Evidence[ \t]*\r?\n/);
    return Boolean(section && !/^## /m.test(added.slice(section[0].length)));
  }
  const start = heading.index + heading[0].length;
  const next = /^## /m.exec(before.slice(start));
  const end = next ? start + next.index : before.length;
  const prefix = before.slice(0, end); const suffix = before.slice(end);
  if (!after.startsWith(prefix) || !after.endsWith(suffix) || after.length <= before.length) return false;
  const inserted = after.slice(end, after.length - suffix.length);
  return !/^## /m.test(inserted) && (prefix.endsWith("\n") || inserted.startsWith("\n")) && (!suffix || inserted.endsWith("\n"));
}

export async function bodyCommand({ args, pr, runner, runId }: MutationContext): Promise<unknown> {
  const file = option(args, "--file"); if (!file) return blocked("body arguments", "--file is required", "PR body file");
  const preserve = boolean(args, "--preserve-evidence");
  const before = runId && preserve ? await readCurrentBody(pr, runner) : undefined;
  const result = await updateBody(pr, file, preserve, runner);
  updatePrStore(statePath(pr), identityOf(pr), (store) => {
    if (!store.describedHeads.includes(pr.headRefOid)) store.describedHeads.push(pr.headRefOid);
    const run = runId && store.runs[runId];
    if (run) {
      const carried = before !== undefined && run.bodyOverride?.hash === bodyHash(before) && evidenceAppend(before, result.body);
      run.bodyOverride = boolean(args, "--user-body-override") || carried ? { hash: bodyHash(result.body) } : undefined;
    }
  });
  return result;
}

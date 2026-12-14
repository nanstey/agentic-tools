// Regressions found by running the lifecycle against real gh/git on PR #208.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { guard, verifyForkPush } from "../scripts/core/guard.ts";
import type { Snapshot } from "../scripts/core/resolve.ts";
import type { CommandRunner } from "../scripts/core/runner.ts";

const scripts = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts");
const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
const pr = { owner: "own", fork: false, headRefName: "feat/x", headRefOid: "aaa", url: "https://github.com/o/r/pull/1", repo: "o/r", number: 1 } as unknown as Snapshot;

test("gh repo view never receives a --repo flag (gh rejects it)", () => {
  const scan = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? scan(join(directory, entry.name)) : entry.name.endsWith(".ts") ? [join(directory, entry.name)] : []);
  for (const file of scan(scripts)) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /"repo",\s*"view",\s*"--repo"/, file);
  }
});

function gitRunner(head: string, ancestor: boolean): CommandRunner {
  return async (_command, args) => {
    if (args[0] === "branch") return ok("feat/x");
    if (args[0] === "rev-parse") return ok(head);
    if (args[0] === "status") return ok("");
    if (args[0] === "merge-base") return ancestor ? ok() : { ok: false, stdout: "", stderr: "" };
    return ok();
  };
}

test("guard allowing ahead accepts local commits on top of the PR head", async () => {
  assert.deepEqual(await guard(pr, gitRunner("bbb", true), true), { guard: "passed", pr: pr.url });
});

test("guard allowing ahead still refuses a HEAD that does not contain the PR head", async () => {
  await assert.rejects(guard(pr, gitRunner("bbb", false), true), /blocked: working tree guard/);
});

test("strict guard refuses local commits ahead of the PR head", async () => {
  await assert.rejects(guard(pr, gitRunner("bbb", true)), /blocked: working tree guard/);
});

test("force-with-lease guard permits rewritten history but keeps other guard checks", async () => {
  assert.deepEqual(await guard(pr, gitRunner("rewritten", false), false, false), { guard: "passed", pr: pr.url });
  await assert.rejects(guard({ ...pr, owner: "other" }, gitRunner("rewritten", false), false, false), /blocked: working tree guard/);
});

test("a fresh head with a null statusCheckRollup reads as zero observed checks", async () => {
  const { pageAt } = await import("../scripts/core/resolve.ts");
  const pr = { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } };
  assert.deepEqual(pageAt(pr, ["commits", "nodes", "0", "commit", "statusCheckRollup", "contexts"]).nodes, []);
  assert.throws(() => pageAt({ reviews: null }, ["reviews"]), /blocked: PR pagination/);
});

test("checks wait --required stops at the next flag, so --timeout is not a check name", async () => {
  const { list } = await import("../scripts/cli/args.ts");
  const args = ["wait", "208", "--required", "installer", "pi package patches", "--timeout", "15m"];
  assert.deepEqual(list(args, "--required"), ["installer", "pi package patches"]);
});

function forkRunner(options: { login?: string; owner?: string; permission?: string } = {}): CommandRunner {
  const { login = "me", owner = "me", permission = "WRITE" } = options;
  return async (command, args) => {
    if (command === "gh" && args[0] === "api" && args[1] === "user") return ok(login);
    if (command === "gh" && args[0] === "api") return ok(JSON.stringify({ head: { ref: "feat/x", sha: "aaa", repo: { full_name: `${owner}/r`, owner: { login: owner } } } }));
    if (command === "gh" && args[0] === "repo") return ok(JSON.stringify({ nameWithOwner: `${owner}/r`, viewerPermission: permission }));
    return gitRunner("aaa", true)(command, args, {}, "");
  };
}
const forkPr = { ...pr, fork: true, author: "me" } as unknown as Snapshot;

test("guard accepts an own PR from the active user's writable fork", async () => {
  assert.deepEqual(await guard(forkPr, forkRunner()), { guard: "passed", pr: pr.url });
});

test("guard refuses a fork PR whose head repository is not the active user's or lacks write access", async () => {
  await assert.rejects(guard(forkPr, forkRunner({ owner: "someone" })), /blocked: fork ownership/);
  await assert.rejects(guard(forkPr, forkRunner({ permission: "READ" })), /blocked: fork permission/);
  await assert.rejects(guard({ ...forkPr, owner: "fork" } as unknown as Snapshot, forkRunner()), /blocked: fork ownership/);
});

test("fork push requires the explicit remote, head refspec, exact lease, and a matching push URL", async () => {
  const runner = (url: string): CommandRunner => async (command, args) => {
    if (command === "gh" || args[0] === "branch" || args[0] === "status") return forkRunner()(command, args, {}, "");
    if (args[0] === "remote") return ok(url);
    return gitRunner("aaa", true)(command, args, {}, "");
  };
  const fork = { ...forkPr, headRefName: "feat/x", headRefOid: "aaa" } as unknown as Snapshot;
  await verifyForkPush(fork, ["origin", "HEAD:refs/heads/feat/x"], runner("git@github.com:me/r.git"));
  await verifyForkPush(fork, ["--force-with-lease=refs/heads/feat/x:aaa", "origin", "feat/x"], runner("git@github.com:me/r.git"));
  await assert.rejects(verifyForkPush(fork, ["--force-with-lease", "origin", "feat/x"], runner("git@github.com:me/r.git")), /blocked: fork push destination/);
  await assert.rejects(verifyForkPush(fork, [], runner("git@github.com:me/r.git")), /blocked: fork push destination/);
  await assert.rejects(verifyForkPush(fork, ["origin", "feat/x"], runner("git@github.com:other/r.git")), /blocked: fork push destination/);
});

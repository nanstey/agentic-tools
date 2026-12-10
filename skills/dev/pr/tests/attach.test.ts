import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { attach, checkUntracked } from "../scripts/phases/03-body.ts";
import { createHash } from "node:crypto";
import { startRun, changeRun, identityOf, statePath } from "../scripts/core/run.ts";
import { readPrStore } from "../../../../lib/pr/store.ts";
import type { Snapshot } from "../scripts/core/resolve.ts";
import type { CommandRunner } from "../scripts/core/runner.ts";

const stateHome = mkdtempSync(join(tmpdir(), "pr-attach-state-"));
const oldStateHome = process.env.XDG_STATE_HOME;
process.env.XDG_STATE_HOME = stateHome;
after(() => { if (oldStateHome === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = oldStateHome; rmSync(stateHome, { recursive: true, force: true }); });
test("attachment tracking treats paths outside the repository as untracked", async () => {
  const result = await checkUntracked("/tmp/capture.png", async (_command, args) => args[0] === "rev-parse" ? ({ ok: true, stdout: process.cwd(), stderr: "" }) : ({ ok: false, stdout: "", stderr: "fatal: /tmp/capture.png is outside repository" }));
  assert.equal(result, null);
});
const pr = { repo: "acme/repo", number: 7 } as Snapshot;
const runId = "run-7";
function setup() {
  const root = mkdtempSync(join(tmpdir(), "pr-attach-"));
  const cap = join(root, "capture", "repo", "branch");
  mkdirSync(cap, { recursive: true, mode: 0o700 });
  for (const dir of [root, join(root, "capture"), join(root, "capture", "repo"), cap]) chmodSync(dir, 0o700);
  const asset = join(cap, "screen.png");
  writeFileSync(asset, "png data");
  const bodyPath = join(root, "body.md");
  writeFileSync(bodyPath, `## Screenshots\n\n![Current UI](${asset})\n`);
  let body = readFileSync(bodyPath, "utf8");
  let attached = false;
  const calls: string[][] = [];
  const runner: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "bash") return { ok: true, stdout: cap, stderr: "" };
    if (command === "file") return { ok: true, stdout: "image/png\n", stderr: "" };
    if (command === "wc") return { ok: true, stdout: "8\n", stderr: "" };
    if (command === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") return { ok: true, stdout: process.cwd(), stderr: "" };
    if (command === "git") return { ok: false, stdout: "", stderr: "error: pathspec did not match any files" };
    if (command === "gh" && args[0] === "--version") return { ok: true, stdout: "gh version 2.99.0\n", stderr: "" };
    if (command === "gh" && args[0] === "auth") return { ok: true, stdout: "Logged in", stderr: "" };
    if (command === "gh" && args[0] === "repo") return { ok: true, stdout: JSON.stringify({ viewerPermission: "WRITE", url: "https://github.com/acme/repo" }), stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "edit") {
      if (args.includes("--attach")) {
        attached = true;
        body = body.replace(asset, "https://github.com/user-attachments/assets/asset-7");
      }
      return { ok: true, stdout: "", stderr: "" };
    }
    if (command === "gh" && args[0] === "pr" && args[1] === "view") return { ok: true, stdout: JSON.stringify({ body: attached ? body : readFileSync(bodyPath, "utf8") }), stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  };
  return { root, cap, asset, bodyPath, calls, runner };
}

test("attach uploads validated off-tree artifacts and verifies hosted body reference", async () => {
  const f = setup();
  try {
    const result = await attach(pr, runId, ["--run", runId, "--file", f.bodyPath, "--cap", f.cap, "--capture-skill-dir", f.root], f.runner) as { attached: string[]; body: string };
    assert.deepEqual(result.attached, [f.asset]);
    assert.match(result.body, /https:\/\/github\.com\/user-attachments\/assets\/asset-7/);
    assert.equal(f.calls.filter((call) => call[0] === "gh" && call.includes("--attach")).length, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("attachment carries an override only across the verified asset transformation", async () => {
  const hash = (body: string) => createHash("sha256").update(body).digest("hex");
  for (const scenario of ["valid", "external-before", "changed-input", "external-after"] as const) {
    const f = setup();
    try {
      const original = readFileSync(f.bodyPath, "utf8");
      const run = startRun(pr, "screenshots", null, false, { now: () => Date.now(), sleep: async () => {} });
      changeRun(pr, run.id, (current) => { current.bodyOverride = { hash: hash(original) }; });
      if (scenario === "changed-input") writeFileSync(f.bodyPath, original + "unapproved\n");
      let edited = false;
      const runner: CommandRunner = async (command, args, env, cwd, timeout) => {
        if (command === "gh" && args[0] === "pr" && args[1] === "edit") edited = true;
        const result = await f.runner(command, args, env, cwd, timeout);
        if (command === "gh" && args[0] === "pr" && args[1] === "view") {
          const data = JSON.parse(result.stdout);
          if (scenario === "external-before" && !edited) data.body += "external\n";
          if (scenario === "external-after" && edited) data.body += "external\n";
          return { ...result, stdout: JSON.stringify(data) };
        }
        return result;
      };
      const result = await attach(pr, run.id, ["--run", run.id, "--file", f.bodyPath, "--cap", f.cap, "--capture-skill-dir", f.root], runner) as { body: string };
      const stored = readPrStore(statePath(pr), identityOf(pr)).runs[run.id]!.bodyOverride!.hash;
      assert.equal(stored, scenario === "valid" ? hash(result.body) : hash(original), scenario);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("attach returns a pending handoff when a non-safety preflight gate fails", async () => {
  const f = setup();
  const runner: CommandRunner = async (command, args, env, cwd, timeout) => {
    if (command === "gh" && args[0] === "auth") return { ok: false, stdout: "", stderr: "not logged in" };
    return f.runner(command, args, env, cwd, timeout);
  };
  try {
    const result = await attach(pr, runId, ["--run", runId, "--file", f.bodyPath, "--cap", f.cap], runner) as { pending: boolean; paths: string[] };
    assert.equal(result.pending, true);
    assert.deepEqual(result.paths, [f.asset]);
    assert.equal(f.calls.some((call) => call.includes("--attach")), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("attach uses the body REST fallback after projectCards and confirms references", async () => {
  const f = setup();
  let rereadCount = 0;
  const runner: CommandRunner = async (command, args, env, cwd, timeout) => {
    if (command === "gh" && args[0] === "pr" && args[1] === "edit") return { ok: false, stdout: "", stderr: "projectCards is not supported" };
    if (command === "gh" && args[0] === "api" && args[1]?.startsWith("repos/")) return { ok: true, stdout: "{}", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "view") { rereadCount++; return { ok: true, stdout: JSON.stringify({ body: readFileSync(f.bodyPath, "utf8") }), stderr: "" }; }
    return f.runner(command, args, env, cwd, timeout);
  };
  try {
    const result = await attach(pr, runId, ["--run", runId, "--file", f.bodyPath, "--cap", f.cap, "--capture-skill-dir", f.root], runner) as { pending: boolean; paths: string[] };
    assert.equal(result.pending, true);
    assert.deepEqual(result.paths, [f.asset]);
    assert.equal(rereadCount, 2);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("attach blocks API failures without retrying the native edit", async () => {
  const f = setup();
  const runner: CommandRunner = async (command, args, env, cwd, timeout) => {
    if (command === "gh" && args[0] === "pr" && args[1] === "edit") return { ok: false, stdout: "", stderr: "API unavailable" };
    return f.runner(command, args, env, cwd, timeout);
  };
  try {
    await assert.rejects(() => attach(pr, runId, ["--run", runId, "--file", f.bodyPath, "--cap", f.cap, "--capture-skill-dir", f.root], runner), /blocked: native attachment partial result/);
    assert.equal(f.calls.filter((call) => call[0] === "gh" && call.includes("--attach")).length, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

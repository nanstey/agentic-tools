import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCli, type CommandRunner } from "../scripts/pr.ts";
import { ensureMarker } from "../scripts/phases/06-review.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);
const url = "https://github.com/acme/repo/pull/7";
const prData = {
  title: "Feature (#7)", url, state: "OPEN", isDraft: false,
  headRefOid: head, headRefName: "topic", baseRefOid: base, baseRefName: "main", mergeStateStatus: "CLEAN",
  reviewDecision: null, author: { login: "author" }, isCrossRepository: false, number: 7,
  commits: { nodes: [{ commit: { oid: head, committedDate: "2025-01-01T00:00:00Z", statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }] },
  recentCommits: { nodes: [{ commit: { oid: head } }] },
  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  reviewRequests: { nodes: [] },
};

function runner(priorReviews: unknown[], posted: unknown[], moveAfterViews = Infinity): CommandRunner {
  let views = 0;
  const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
  return async (command, args) => {
    if (command === "git") {
      if (args[0] === "rev-parse" && args.includes("--verify")) return { ok: false, stdout: "", stderr: "fatal" };
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return ok(process.cwd());
      if (args[0] === "rev-parse" && args[1] === "HEAD") return ok(head);
      if (args[0] === "rev-parse") return ok("/repo/.git\n");
      if (args[0] === "branch") return ok("topic\n");
      return ok("");
    }
    if (args[0] === "--version") return ok("gh version 2.99.0");
    if (args[0] === "auth") return ok("Logged in");
    if (args[0] === "repo") return ok(JSON.stringify({ nameWithOwner: "acme/repo", viewerPermission: "WRITE", url: "https://github.com/acme/repo" }));
    if (args[0] === "pr" && args[1] === "view" && args.at(-1) === "number,url") return ok(JSON.stringify({ number: 7, url }));
    if (args[0] === "pr" && args[1] === "view") return ok(JSON.stringify({ ...prData, body: "", ...(++views > moveAfterViews ? { headRefOid: "b".repeat(40) } : {}) }));
    if (args[0] === "api" && args[1] === "user") return ok("me");
    if (args[0] === "api" && args.includes("--input")) {
      posted.push(JSON.parse(await import("node:fs/promises").then(({ readFile }) => readFile(args[args.indexOf("--input") + 1]!, "utf8"))));
      return ok('{"id":1}');
    }
    if (args[0] === "api" && args[1] === "graphql") return ok(JSON.stringify({ data: { repository: { pullRequest: prData } } }));
    if (args[0] === "api" && args.includes("--slurp")) return ok(JSON.stringify([priorReviews]));
    return ok("{}");
  };
}

const markerOf = (out: string) => (JSON.parse(out) as { marker: string }).marker;

test("marker keeps a valid marker when dedup says skip, so callers never see an empty or undefined marker", async () => {
  const prior = { user: { login: "me" }, state: "COMMENTED", submitted_at: "2025-01-01T00:00:00Z", body: `x\n<!-- pr-review: v2 head=${"c".repeat(40)} event=COMMENT findings=f1 sha256=${"0".repeat(64)} -->` };
  const first = await dispatchCli(["marker", "7", "--head", head, "--verdict", "COMMENT"], runner([], []));
  const real = markerOf(first.stdout);
  const withPrior = { ...prior, body: real.replace(`head=${head}`, `head=${"c".repeat(40)}`) };
  // Prior marker digest does not match its fields, but dedup parsing only needs the fields; build a consistent prior via the script.
  const asPrior = await dispatchCli(["marker", "7", "--head", "c".repeat(40), "--verdict", "COMMENT"], runner([], []));
  const res = await dispatchCli(["marker", "7", "--head", head, "--verdict", "COMMENT"], runner([{ ...withPrior, body: markerOf(asPrior.stdout) }], []));
  assert.equal(res.exitCode, 0, res.stderr);
  const parsed = JSON.parse(res.stdout) as { marker?: string; skip?: string };
  assert.match(parsed.skip ?? "", /^skipped: no new findings since/);
  assert.match(parsed.marker ?? "", /^<!-- pr-review: v2 head=a{40} event=COMMENT findings= sha256=[a-f0-9]{64} -->$/);
});

test("ensureMarker appends a marker when absent and accepts a script-built one", async () => {
  const m = markerOf((await dispatchCli(["marker", "7", "--head", head, "--verdict", "COMMENT", "--finding", "b", "--finding", "a"], runner([], []))).stdout);
  const appended = ensureMarker("Body\n", head, "COMMENT", ["b", "a"]);
  assert.equal(appended, `Body\n\n${m}\n`);
  assert.equal(ensureMarker(`Body\n\n${m}\n`, head, "COMMENT", []), `Body\n\n${m}\n`);
});

test("ensureMarker blocks malformed, undefined, foreign-head, wrong-event, tampered, and duplicate markers", () => {
  const good = ensureMarker("x", head, "COMMENT", []).trim().split("\n").at(-1)!;
  const cases: [string, string][] = [
    ["undefined marker", `x\n<!-- pr-review: v2 head=${head} event=COMMENT findings=undefined sha256=${"0".repeat(64)} -->`],
    ["truncated", `x\n<!-- pr-review: v2 head=${head} event=COMMENT -->`],
    ["other head", `x\n${ensureMarker("x", "c".repeat(40), "COMMENT", []).trim().split("\n").at(-1)}`],
    ["other event", `x\n${ensureMarker("x", head, "APPROVE", []).trim().split("\n").at(-1)}`],
    ["bad digest", `x\n${good.replace(/sha256=\w{64}/, `sha256=${"1".repeat(64)}`)}`],
    ["duplicate", `x\n${good}\n${good}`],
    ["embedded in prose", `x ${good} y`],
    ["truncated candidate", `x\n<!-- pr-review: v2 head=${head}`],
  ];
  for (const [name, body] of cases) assert.throws(() => ensureMarker(body, head, "COMMENT", []), /review marker/, name);
});

test("ensureMarker blocks unparseable finding ids and a marker that omits the supplied findings", () => {
  assert.throws(() => ensureMarker("x", head, "COMMENT", ["a:b"]), /unsupported characters/);
  const none = ensureMarker("x", head, "COMMENT", []);
  assert.throws(() => ensureMarker(none, head, "COMMENT", ["F1"]), /differ from --finding/);
});

test("review post appends the marker and refuses to post when the stored packet is incomplete", async () => {
  const stateHome = mkdtempSync(join(tmpdir(), "pr-marker-state-")); const temp = mkdtempSync(join(tmpdir(), "pr-marker-files-"));
  const previous = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = stateHome;
  try {
    const posted: any[] = []; const r = runner([], posted);
    const bodyFile = join(temp, "body.md"); writeFileSync(bodyFile, "Looks fine.\n");
    const started = await dispatchCli(["run", "start", "--pr", "7", "--action", "review", "--mode", "comment"], r);
    const run = JSON.parse(started.stdout).run.id as string;
    const ok = await dispatchCli(["review", "post", "7", "--run", run, "--event", "COMMENT", "--body-file", bodyFile, "--finding", "f1"], r);
    assert.equal(ok.exitCode, 0, ok.stderr);
    assert.match(posted[0].body, /\n<!-- pr-review: v2 head=a{40} event=COMMENT findings=f1 sha256=[a-f0-9]{64} -->\n$/);
    assert.doesNotMatch(posted[0].body, /undefined/);

    const put = await dispatchCli(["packet", "put", "7", "--run", run, "--base", base, "--head", head, "--depth", "standard", "--reason", "t", "--verdict", "incomplete", "--coverage", "refactor=incomplete"], r);
    assert.equal(put.exitCode, 0, put.stderr);
    const blocked = await dispatchCli(["review", "post", "7", "--run", run, "--event", "COMMENT", "--body-file", bodyFile], r);
    assert.notEqual(blocked.exitCode, 0);
    assert.match(blocked.stderr, /^blocked: review packet — .*incomplete/);
    assert.equal(posted.length, 1);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    rmSync(stateHome, { recursive: true, force: true }); rmSync(temp, { recursive: true, force: true });
  }
});

test("review post blocks a hand-built body marker with undefined findings", async () => {
  const stateHome = mkdtempSync(join(tmpdir(), "pr-marker-state-")); const temp = mkdtempSync(join(tmpdir(), "pr-marker-files-"));
  const previous = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = stateHome;
  try {
    const posted: any[] = []; const r = runner([], posted);
    const bodyFile = join(temp, "body.md"); writeFileSync(bodyFile, `Body\n<!-- pr-review: v2 head=${head} event=COMMENT findings=undefined sha256=${"0".repeat(64)} -->\n`);
    const run = JSON.parse((await dispatchCli(["run", "start", "--pr", "7", "--action", "review", "--mode", "comment"], r)).stdout).run.id as string;
    const res = await dispatchCli(["review", "post", "7", "--run", run, "--event", "COMMENT", "--body-file", bodyFile], r);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /^blocked: review marker/);
    assert.equal(posted.length, 0);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    rmSync(stateHome, { recursive: true, force: true }); rmSync(temp, { recursive: true, force: true });
  }
});

test("review post refuses text that describes the review process and review gate reports it without posting", async () => {
  const stateHome = mkdtempSync(join(tmpdir(), "pr-hygiene-state-")); const temp = mkdtempSync(join(tmpdir(), "pr-hygiene-files-"));
  const previous = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = stateHome;
  try {
    const posted: any[] = []; const r = runner([], posted);
    const bodyFile = join(temp, "body.md"); writeFileSync(bodyFile, "Nit: rename `x`.\n\nVerification ran on anthropic/claude-sonnet-5-5 (the Codex verifier hit its usage limit).\n");
    const run = JSON.parse((await dispatchCli(["run", "start", "--pr", "7", "--action", "review", "--mode", "comment"], r)).stdout).run.id as string;
    const gate = await dispatchCli(["review", "gate", "7", "--run", run, "--event", "COMMENT", "--body-file", bodyFile], r);
    assert.equal(gate.exitCode, 0, gate.stderr);
    assert.equal(JSON.parse(gate.stdout).gate.ok, false);
    const post = await dispatchCli(["review", "post", "7", "--run", run, "--event", "COMMENT", "--body-file", bodyFile], r);
    assert.notEqual(post.exitCode, 0);
    assert.match(post.stderr, /^blocked: review text — describes how the review was produced/);
    assert.equal(posted.length, 0);
    writeFileSync(bodyFile, "Nit: rename `x`.\n");
    assert.equal((await dispatchCli(["review", "post", "7", "--run", run, "--event", "COMMENT", "--body-file", bodyFile], r)).exitCode, 0);
    assert.equal(posted.length, 1);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    rmSync(stateHome, { recursive: true, force: true }); rmSync(temp, { recursive: true, force: true });
  }
});

test("review post still posts, pinned to the reviewed head, when the PR head moved; APPROVE becomes COMMENT", async () => {
  const stateHome = mkdtempSync(join(tmpdir(), "pr-marker-state-")); const temp = mkdtempSync(join(tmpdir(), "pr-marker-files-"));
  const previous = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = stateHome;
  try {
    const posted: any[] = []; const r = runner([], posted, 2);
    const bodyFile = join(temp, "body.md"); writeFileSync(bodyFile, "Fine.\n");
    const run = JSON.parse((await dispatchCli(["run", "start", "--pr", "7", "--action", "review", "--mode", "comment"], r)).stdout).run.id as string;
    const res = await dispatchCli(["review", "post", "7", "--run", run, "--event", "APPROVE", "--body-file", bodyFile], r);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].commit_id, head);
    assert.equal(posted[0].event, "COMMENT");
    assert.match(posted[0].body, new RegExp(`v2 head=${head} event=COMMENT`));
    assert.equal(JSON.parse(res.stdout).stale, true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    rmSync(stateHome, { recursive: true, force: true }); rmSync(temp, { recursive: true, force: true });
  }
});

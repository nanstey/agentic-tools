import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putPrPacket, putPrRun } from "../../../../lib/pr/store.ts";
import { describe, it } from "node:test";
import { DEFAULT_LIMIT, DEFAULT_ACTIONS, DEFAULT_DISPATCH, DEFAULT_RAILS, DEFAULT_REVIEW, DEFAULT_WORKTREE_STATUS, type Account, type Config } from "../scripts/core/config.ts";
import { plan, scan, scopes, type CmdResult, type Deps } from "../scripts/scan.ts";
import { ME, prResponse } from "./fixtures.ts";

const account = (login: string, owners: string[] = [], repos: string[] = []): Account => ({ login, owners, repos });
const config = (accounts: Account[], worktrees = true): Config => ({ accounts, limit: DEFAULT_LIMIT, worktrees, rails: DEFAULT_RAILS, actions: DEFAULT_ACTIONS, dispatch: DEFAULT_DISPATCH, review: DEFAULT_REVIEW, taskStatuses: {}, worktreeStatus: DEFAULT_WORKTREE_STATUS, ignore: [] });
const DEFAULT_CONFIG = config([account(ME, ["Acme"])]);

const okJson = (v: unknown): CmdResult => ({ ok: true, stdout: JSON.stringify(v), stderr: "" });
const fail = (stderr: string): CmdResult => ({ ok: false, stdout: "", stderr });
const hit = (repo: string, number: number) => ({ number, repository: { nameWithOwner: repo } });

interface Fake {
  /** Search hits for an account and role. */
  search?: (login: string, role: "author" | "reviewer") => unknown[];
  own?: unknown[];
  ownAll?: unknown[];
  asked?: unknown[];
  reviewed?: unknown[];
  requested?: unknown[];
  prs?: Record<string, CmdResult>;
  refs?: Record<string, CmdResult>;
  worktrees?: unknown[];
  dirty?: number | null;
}

function fakeDeps(f: Fake) {
  const calls: [string, string[]][] = [];
  const deps: Deps = {
    async gh(login, args) {
      calls.push([login, args]);
      if (args[0] === "search") {
        const role = args.includes("--author") ? "author" : "reviewer";
        if (f.search) return okJson(f.search(login, role));
        if (args.includes("--reviewed-by")) return okJson(f.reviewed ?? f.asked ?? []);
        if (args.includes("--review-requested")) return okJson(f.requested ?? f.asked ?? []);
        return okJson(args.includes("--draft=false") ? (f.own ?? []) : (f.ownAll ?? f.own ?? []));
      }
      if (args[0] === "api") {
        const v = (k: string) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
        return f.prs?.[`${v("o")}/${v("r")}#${v("n")}`] ?? fail("Could not resolve");
      }
      if (args[0] === "pr") return f.refs?.[args.join(" ")] ?? okJson([]);
      return fail("unexpected");
    },
    async orcaWorktrees() {
      return JSON.stringify({ result: { worktrees: f.worktrees ?? [] } });
    },
    async gitDirty() {
      return f.dirty === undefined ? 0 : f.dirty;
    },
  };
  return { deps, calls };
}

describe("scopes", () => {
  it("splits owners and repos into separate queries; none means unscoped", () => {
    assert.deepEqual(scopes(account("a")), [[]]);
    assert.deepEqual(scopes(account("a", ["O", "P"])), [["--owner", "O", "--owner", "P"]]);
    assert.deepEqual(scopes(account("a", ["O"], ["X/y"])), [["--owner", "O"], ["--repo", "X/y"]]);
  });
});

describe("scan", () => {
  it("searches authored PRs including drafts and review requests scoped to owners", async () => {
    const { deps, calls } = fakeDeps({});
    await scan(deps, DEFAULT_CONFIG);
    const [own, asked, reviewed] = calls;
    assert.deepEqual(own, [ME, ["search", "prs", "--author", ME, "--state", "open", "--limit", "50", "--json", "number,repository", "--owner", "Acme"]]);
    assert.deepEqual(asked, [ME, ["search", "prs", "--review-requested", ME, "--state", "open", "--limit", "50", "--json", "number,repository", "--owner", "Acme"]]);
    assert.deepEqual(reviewed, [ME, ["search", "prs", "--reviewed-by", ME, "--state", "open", "--limit", "50", "--json", "number,repository", "--owner", "Acme"]]);
  });

  it("drops the owner filter for an unscoped account", async () => {
    const { deps, calls } = fakeDeps({});
    await scan(deps, config([account(ME)], false));
    assert.equal(calls.length, 3);
    assert.ok(calls.every(([, c]) => !c.includes("--owner") && !c.includes("--repo")));
  });

  it("fetches each PR once with its role and records failures", async () => {
    const { deps } = fakeDeps({
      own: [hit("Acme/x", 1), hit("Acme/x", 2)],
      asked: [hit("Acme/y", 3), hit("Acme/x", 1)],
      prs: { "Acme/x#1": okJson(prResponse()), "Acme/y#3": okJson(prResponse({ decision: null })) },
    });
    const r = await scan(deps, config(DEFAULT_CONFIG.accounts, false));
    assert.deepEqual(r.prs.map((p) => `${p.repo}#${p.number}:${p.role}:${p.account}`), [`Acme/x#1:author:${ME}`, `Acme/y#3:reviewer:${ME}`]);
    assert.deepEqual(r.errors, [`${ME}: Acme/x#2: Could not resolve`]);
    assert.deepEqual(plan(r).map((c) => c.kind), ["mergeable", "review-requested"]);
  });

  it("leaves out PRs and worktrees of ignored repos, matching owner/repo case-insensitively", async () => {
    const { deps, calls } = fakeDeps({
      own: [hit("Acme/skipme", 1), hit("Acme/x", 2)],
      asked: [hit("acme/SkipMe", 3)],
      prs: { "Acme/skipme#1": okJson(prResponse()), "Acme/x#2": okJson(prResponse()), "acme/SkipMe#3": okJson(prResponse()) },
      worktrees: [{ id: "r::/w", repoId: "r", path: "/w", branch: "b", displayName: "b", linkedPR: 7, repo: "Acme/skipme" }],
    });
    const r = await scan(deps, { ...DEFAULT_CONFIG, ignore: ["ACME/SkipMe"] });
    assert.deepEqual(r.prs.map((p) => `${p.repo}#${p.number}`), ["Acme/x#2"]);
    assert.deepEqual(r.worktrees, []);
    assert.ok(!calls.some(([, c]) => c.join(" ").includes("skipme") && c[0] !== "search"));
  });

  it("does not match an ignore entry by repo name alone", async () => {
    const { deps } = fakeDeps({ own: [hit("Acme/x", 2)], prs: { "Acme/x#2": okJson(prResponse()) } });
    const r = await scan(deps, { ...DEFAULT_CONFIG, ignore: ["x"] });
    assert.equal(r.prs.length, 1);
  });

  it("runs each account with its own login and scope", async () => {
    const work = account("work", ["Acme"], ["Partner/shared"]);
    const personal = account("me");
    const { deps, calls } = fakeDeps({
      search: (login, role) =>
        login === "work"
          ? role === "author" ? [hit("Acme/x", 1), hit("Partner/shared", 2)] : []
          : role === "author"
            ? [hit("me/tool", 3), hit("Acme/x", 9)]
            : [hit("Acme/x", 1)],
      prs: {
        "Acme/x#1": okJson(prResponse()),
        "Partner/shared#2": okJson(prResponse()),
        "me/tool#3": okJson(prResponse()),
      },
    });
    const r = await scan(deps, config([work, personal], false));
    const searches = calls.filter(([, a]) => a[0] === "search").map(([l, a]) => `${l} ${a.slice(2, 4).join(" ")} ${a.slice(-2).join(" ")}`);
    assert.deepEqual(searches.sort(), [
      "me --author me --json number,repository",
      "me --review-requested me --json number,repository",
      "me --reviewed-by me --json number,repository",
      "work --author work --owner Acme",
      "work --author work --repo Partner/shared",
      "work --review-requested work --owner Acme",
      "work --review-requested work --repo Partner/shared",
      "work --reviewed-by work --owner Acme",
      "work --reviewed-by work --repo Partner/shared",
    ]);
    // Acme repos belong to `work`, so the personal account's Acme hits are dropped.
    assert.deepEqual(r.prs.map((p) => `${p.repo}#${p.number}:${p.account}`), ["Acme/x#1:work", "Partner/shared#2:work", "me/tool#3:me"]);
    const fetches = calls.filter(([, a]) => a[0] === "api").map(([l, a]) => `${l} ${a.find((x) => x.startsWith("r="))}`);
    assert.deepEqual(fetches.sort(), ["me r=tool", "work r=shared", "work r=x"]);
    assert.ok(plan(r).every((c) => c.account === (c.repo === "me/tool" ? "me" : "work")));
  });

  it("excludes the account's own PRs from reviewed-by results", async () => {
    const { deps } = fakeDeps({ ownAll: [hit("Acme/x", 9)], reviewed: [hit("Acme/x", 9)], prs: { "Acme/x#9": okJson(prResponse({ isDraft: true })) } });
    const r = await scan(deps, config(DEFAULT_CONFIG.accounts, false));
    assert.equal(r.prs.length, 1);
    assert.equal(r.prs[0]?.role, "author");
    assert.equal(r.prs[0]?.isDraft, true);
  });

  it("reports a failed search as an error", async () => {
    const { deps } = fakeDeps({});
    const d: Deps = { ...deps, gh: async (l, a) => (a[0] === "search" ? fail("HTTP 502: Bad Gateway") : deps.gh(l, a)) };
    const r = await scan(d, config(DEFAULT_CONFIG.accounts, false));
    assert.equal(r.errors.length, 3);
    assert.match(r.errors[0] ?? "", /^octocat: .*Bad Gateway/);
  });

  it("runs searches one at a time across all accounts", async () => {
    const { deps } = fakeDeps({ search: (login, role) => (role === "author" ? [hit(login === "work" ? "Acme/x" : "me/tool", 1)] : []) });
    let inFlight = 0;
    let maxInFlight = 0;
    let searches = 0;
    const d: Deps = {
      ...deps,
      async gh(l, a) {
        if (a[0] !== "search") return deps.gh(l, a);
        searches++;
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        try {
          await new Promise((r) => setTimeout(r, 2));
          return await deps.gh(l, a);
        } finally {
          inFlight--;
        }
      },
    };
    await scan(d, config([account("work", ["Acme"], ["Partner/shared"]), account("me")], true));
    assert.equal(searches, 9);
    assert.equal(maxInFlight, 1);
  });

  it("spaces searches and retries a rate-limited search, honoring Retry-After", async () => {
    const { deps } = fakeDeps({ own: [hit("Acme/x", 1)], prs: { "Acme/x#1": okJson(prResponse()) } });
    const slept: number[] = [];
    let limited = 1;
    const d: Deps = {
      ...deps,
      async sleep(ms) { slept.push(ms); },
      async gh(l, a) {
        if (a[0] === "search" && limited-- > 0) return fail("HTTP 403: You have exceeded a secondary rate limit (Retry-After: 7)");
        return deps.gh(l, a);
      },
    };
    const r = await scan(d, config([account(ME, ["Acme"])], false));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.prs.map((p) => p.number), [1]);
    // Retry after 7s, then the gap before the retry and before each later search.
    assert.deepEqual(slept, [7000, 2000, 2000, 2000]);
  });

  it("falls back to each search's last good results once retries run out", async () => {
    const { deps } = fakeDeps({
      own: [hit("Acme/x", 1), hit("Acme/x", 2)],
      prs: { "Acme/x#1": okJson(prResponse()), "Acme/x#2": okJson(prResponse({ state: "MERGED" })) },
    });
    const cache = new Map<string, { repo: string; number: number }[]>();
    const searchCache = { get: (k: string) => cache.get(k) ?? null, put: (k: string, h: { repo: string; number: number }[]) => void cache.set(k, h) };
    const cfgOne = config([account(ME, ["Acme"])], false);
    // A good scan fills the cache.
    await scan({ ...deps, searchCache }, cfgOne);
    assert.equal(cache.size, 3);

    const slept: number[] = [];
    const searched: string[] = [];
    const d: Deps = {
      ...deps,
      searchCache,
      async sleep(ms) { slept.push(ms); },
      async gh(l, a) {
        if (a[0] !== "search") return deps.gh(l, a);
        searched.push(a[2] ?? "");
        return fail("HTTP 429: too many requests");
      },
    };
    const r = await scan(d, cfgOne);
    // The first search is tried 1 + searchRetries times; later searches use the cache untried.
    assert.deepEqual(searched, ["--author", "--author", "--author"]);
    assert.deepEqual(slept.filter((ms) => ms === 30_000), [30_000, 30_000]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 3);
    assert.match(r.warnings[0] ?? "", /^octocat: gh search prs --author octocat: rate limited; using its last good results \(2 PRs\)/);
    // A stale hit GitHub now shows merged is dropped; the open one stays.
    assert.deepEqual(r.prs.map((p) => p.number), [1]);
  });

  it("fails a rate-limited search with no cached results, and keeps retry waits within half the poll budget", async () => {
    const { deps } = fakeDeps({});
    const slept: number[] = [];
    const searched: string[] = [];
    const d: Deps = {
      ...deps,
      async sleep(ms) { slept.push(ms); },
      async gh(l, a) {
        if (a[0] !== "search") return deps.gh(l, a);
        searched.push(l);
        return fail("HTTP 403: You have exceeded a secondary rate limit");
      },
    };
    const c = { ...config([account("work", ["Acme"]), account("me")], false) };
    c.rails = { ...c.rails, searchRetrySeconds: 50 };
    const r = await scan(d, c);
    // One retry fits in 60s (half of 120s); a second would not.
    assert.deepEqual(searched, ["work", "work"]);
    assert.deepEqual(slept, [50_000, 2000]);
    assert.equal(r.errors.length, 6);
    assert.deepEqual(r.rateLimited, r.errors);
    assert.match(r.errors[0] ?? "", /^work: .*secondary rate limit/);
  });

  it("does not retry other search errors", async () => {
    const { deps } = fakeDeps({});
    let n = 0;
    const d: Deps = { ...deps, async gh(l, a) { if (a[0] !== "search") return deps.gh(l, a); n++; return fail("HTTP 502"); } };
    const r = await scan(d, config([account(ME)], false));
    assert.equal(n, 3);
    assert.equal(r.errors.length, 3);
    assert.deepEqual(r.rateLimited, []);
  });

  it("finds worktrees of closed PRs by link or branch, only in covered repos", async () => {
    const wt = (path: string, branch: string, linkedPR: number | null = null, project = "github.com-alt/acme/x") => ({
      path,
      branch: `refs/heads/${branch}`,
      projectId: `github:${project}`,
      linkedPR,
    });
    const ref = (number: number, state: string) => ({ number, state, title: `t${number}`, url: `https://github.com/Acme/x/pull/${number}`, headRefOid: `sha${number}` });
    const list = (b: string) => `pr list -R acme/x --head ${b} --state all --limit 10 --json number,state,title,url,headRefOid`;
    const { deps, calls } = fakeDeps({
      worktrees: [
        wt("/linked", "a", 5),
        wt("/merged", "b"),
        wt("/reopened", "c"),
        wt("/none", "d"),
        wt("/err", "e"),
        wt("/hidden", "g"),
        wt("/other", "f", 1, "someone/else"),
        wt("/review", "prflow-review/x-5", 5),
      ],
      refs: {
        "pr view 5 -R acme/x --json number,state,title,url,headRefOid": okJson(ref(5, "CLOSED")),
        [list("b")]: okJson([ref(6, "CLOSED"), ref(8, "MERGED")]),
        [list("c")]: okJson([ref(7, "CLOSED"), ref(9, "OPEN")]),
        [list("e")]: fail("boom"),
        [list("g")]: fail("GraphQL: Could not resolve to a Repository with the name 'acme/x'. (repository)"),
      },
      dirty: 2,
    });
    const r = await scan(deps, DEFAULT_CONFIG);
    assert.deepEqual(
      r.worktrees.map((w) => [w.path, w.repo, w.account, w.pr.number, w.pr.state, w.pr.headSha, w.dirtyFiles]),
      [
        ["/linked", "Acme/x", ME, 5, "CLOSED", "sha5", 2],
        ["/merged", "Acme/x", ME, 8, "MERGED", "sha8", 2],
        ["/review", "Acme/x", ME, 5, "CLOSED", "sha5", 2],
      ],
    );
    assert.ok(!calls.some(([, a]) => a.includes("someone/else")));
    // Persistent review worktrees become cleanup candidates only after PR close/merge.
    assert.ok(r.worktrees.some((w) => w.path === "/review" && w.pr.number === 5));
    assert.deepEqual(r.errors, [`${ME}: acme/x e: boom`]);
    assert.deepEqual(plan(r).map((c) => `${c.kind}:${c.owner}`), ["cleanup:you", "cleanup:you", "cleanup:you"]);
  });

  it("reads a real shared PR store file without changing classification or dispatch", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "prflow-scan-store-"));
    try {
      const identity = { owner: "Acme", repo: "x", number: 1 };
      const path = join(stateDir, "Acme-x-1.json");
      putPrPacket(path, identity, { base: "base", head: "head", policy: "policy", depth: "standard", reason: "test", verdict: "clean", findings: [], coverage: [], storedAt: "2026-01-01T00:00:00Z" });
      putPrRun(path, identity, { id: "run-1", action: "review", mode: null, force: false, startedAt: new Date().toISOString(), round: 3, drafted_for_changes: false, completion: "complete" });
      const { deps } = fakeDeps({ own: [hit("Acme/x", 1)], prs: { "Acme/x#1": okJson(prResponse({ head: "head" })) } });
      const result = await scan({ ...deps, prStateDir: stateDir }, config(DEFAULT_CONFIG.accounts, false));
      assert.deepEqual(result.prs[0]?.runState, { packetVerdict: "clean", packetHead: "head", roundsUsed: 3, lastCompletion: "complete" });
      const withoutState = await scan(deps, config(DEFAULT_CONFIG.accounts, false));
      assert.deepEqual(plan(result).map((item) => [item.kind, item.nextAction]), plan(withoutState).map((item) => [item.kind, item.nextAction]));
    } finally { rmSync(stateDir, { recursive: true, force: true }); }
  });

  it("warns and continues when an optional PR state file is corrupt", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "prflow-scan-corrupt-"));
    const warnings: string[] = [];
    const priorWarn = console.warn;
    try {
      writeFileSync(join(stateDir, "Acme-x-1.json"), "{broken");
      const { deps } = fakeDeps({ own: [hit("Acme/x", 1)], prs: { "Acme/x#1": okJson(prResponse({ head: "head" })) } });
      console.warn = (message?: unknown) => warnings.push(String(message));
      const result = await scan({ ...deps, prStateDir: stateDir }, config(DEFAULT_CONFIG.accounts, false));
      assert.deepEqual(result.errors, []);
      assert.equal(result.prs[0]?.runState, undefined);
      assert.match(warnings[0] ?? "", /cannot read optional PR state/);
    } finally { console.warn = priorWarn; rmSync(stateDir, { recursive: true, force: true }); }
  });

  it("survives an Orca failure", async () => {
    const { deps } = fakeDeps({});
    const r = await scan({ ...deps, orcaWorktrees: async () => { throw new Error("orca down"); } }, DEFAULT_CONFIG);
    assert.deepEqual(r.errors, ["orca-ide worktree list: orca down"]);
  });
});

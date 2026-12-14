import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { unansweredFeedback } from "../../../../lib/pr/facts.ts";
import type { Actor, Comment, PrSnapshot, Review } from "../../../../lib/pr/types.ts";
import type { BriefFacts } from "../scripts/adapters/gh.ts";
import { feedbackItems } from "../scripts/core/brief.ts";
import { classify, version } from "../scripts/core/classify.ts";
import { bodyHash, judgeBody, QUESTIONS, triageNotes, triageTargets } from "../scripts/core/triage.ts";
import { openPrColumn } from "../scripts/core/worktree-status.ts";
import { plan, scan, type Deps } from "../scripts/scan.ts";
import { Store } from "../scripts/store.ts";
import { MAX_ASKS_PER_SCAN, askBudget, makeTriage, type JudgmentCache, type NoulJudge } from "../scripts/triage.ts";
import { ME, prResponse } from "./fixtures.ts";
import { DEFAULT_ACTIONS, DEFAULT_DISPATCH, DEFAULT_LIMIT, DEFAULT_RAILS, DEFAULT_REVIEW, DEFAULT_WORKTREE_STATUS, type Config } from "../scripts/core/config.ts";

const HEAD_AT = "2026-01-10T12:00:00Z";
const human = (login: string): Actor => ({ login, typename: "User" });
const botA: Actor = { login: "ci", typename: "Bot" };

/**
 * The sanity-check sample from docs/reports/system-one-opportunities.md (T1):
 * six approval bodies and seven comments, with Jev-like probabilities.
 * `plain` is today's outcome (feedback or not); `gated` is the outcome with the judgment.
 */
const APPROVALS = [
  { body: "Approved with one ask: add a test for the empty-list case and then merge.", p: 0.98, plain: false, gated: true },
  { body: "Changes requested in my earlier review are addressed. Ship it.", p: 0.02, plain: true, gated: true },
  { body: "LGTM. Please fix the typo in the README before merging.", p: 0.97, plain: true, gated: true },
  { body: "Looks great, thanks!", p: 0.01, plain: false, gated: false },
  { body: "Nice work. Optional nit, not blocking: rename `foo` to `bar`.", p: 0.04, plain: false, gated: false },
  { body: "Approving. Let's handle the migration in a follow-up PR.", p: 0.03, plain: false, gated: false },
];
const COMMENTS = [
  { body: "Can you add a test for the empty case?", p: 0.97, gated: true },
  { body: "Why does this need a new table?", p: 0.95, gated: true },
  { body: "This breaks on Windows paths.", p: 0.93, gated: true },
  { body: "LGTM once CI is green 👍", p: 0.3, gated: true },
  { body: "Thanks!", p: 0.02, gated: false },
  { body: "Folded into #91.", p: 0.05, gated: false },
  { body: "Closing note: we settled this offline, nothing more needed here.", p: 0.03, gated: false },
];
const P = new Map([...APPROVALS, ...COMMENTS].map((x) => [x.body, x.p]));

/** Fake judge: answers by body; records every ask. `null` for unknown bodies. */
function fakeJudge(answers = P) {
  const asked: { state: unknown; questions: Record<string, unknown> }[] = [];
  const judge: NoulJudge = {
    async ask(state, questions) {
      asked.push({ state, questions });
      const p = answers.get((state as { body: string }).body);
      return p === undefined ? null : { asks: { noul: p } };
    },
  };
  return { judge, asked };
}

function memCache(): JudgmentCache & { rows: Map<string, number> } {
  const rows = new Map<string, number>();
  return {
    rows,
    judgment: (id, q, h) => rows.get(`${id}|${q}|${h}`) ?? null,
    putJudgment: (id, q, h, p) => void rows.set(`${id}|${q}|${h}`, p),
  };
}

function pr(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    repo: "Acme/widgets", number: 1, title: "t", url: "https://github.com/Acme/widgets/pull/1", role: "author", account: ME, state: "OPEN", isDraft: false,
    headSha: "c0ffee11aabbccdd", headCommittedDate: HEAD_AT, mergeStateStatus: "BLOCKED", reviewDecision: null, checks: [], comments: [], reviews: [], threads: [], reviewRequests: [],
    ...over,
  };
}
const approval = (id: string, body: string, at = "2026-01-10T13:00:00Z", author = human("alice")): Review => ({ id, at, state: "APPROVED", body, author, commitOid: null });
const comment = (id: string, body: string, at = "2026-01-10T13:00:00Z", author = human("bob")): Comment => ({ id, at, author, body });

async function judged(p: PrSnapshot) {
  const { judge, asked } = fakeJudge();
  const j = await makeTriage(judge, memCache(), () => 0)(p);
  return { j, asked };
}

describe("feedback triage on the report sample", () => {
  for (const [i, a] of APPROVALS.entries()) {
    it(`approval ${i + 1}: ${a.body}`, async () => {
      const p = pr({ reviews: [approval(`R${i}`, a.body)] });
      const { j } = await judged(p);
      assert.equal(unansweredFeedback(p, ME) !== null, a.plain, "plain rule");
      assert.equal(unansweredFeedback(p, ME, j) !== null, a.gated, "with judgment");
    });
  }
  for (const [i, c] of COMMENTS.entries()) {
    it(`comment ${i + 1}: ${c.body}`, async () => {
      const p = pr({ comments: [comment(`C${i}`, c.body)] });
      const { j } = await judged(p);
      assert.notEqual(unansweredFeedback(p, ME), null, "plain rule: every human comment counts");
      assert.equal(unansweredFeedback(p, ME, j) !== null, c.gated, "with judgment");
    });
  }

  it("does not ask about an approval the change-request pattern already flags", async () => {
    const { asked } = await judged(pr({ reviews: [approval("R1", APPROVALS[1]!.body)] }));
    assert.equal(asked.length, 0);
  });

  it("sends only { kind, body } without HTML comments, with the versioned question", async () => {
    const { asked } = await judged(pr({ comments: [comment("C1", "<!-- bot marker -->\nThanks!\n")], reviews: [approval("R1", "Looks great, thanks!")] }));
    assert.deepEqual(asked.map((a) => a.state).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))), [
      { kind: "approval", body: "Looks great, thanks!" },
      { kind: "comment", body: "Thanks!" },
    ]);
    const comments = asked.find((a) => (a.state as { kind: string }).kind === "comment")!;
    assert.deepEqual(comments.questions, { asks: QUESTIONS.comment.question });
  });
});

describe("judged body", () => {
  const alert = "Thanks for this!\n\n> [!WARNING]\n> This deletes prod data on rerun. Please revert the migration.";

  it("keeps an ask written inside a GitHub alert block", async () => {
    assert.equal(judgeBody(alert), "Thanks for this! > [!WARNING] > This deletes prod data on rerun. Please revert the migration.");
    // The judge thanks-only text low and the full ask high, as Jev would.
    const { judge, asked } = fakeJudge(new Map([["Thanks for this!", 0.02], [judgeBody(alert), 0.97]]));
    const p = pr({ comments: [comment("C1", alert)] });
    const j = await makeTriage(judge, memCache(), () => 0)(p);
    assert.deepEqual(asked.map((a) => a.state), [{ kind: "comment", body: judgeBody(alert) }]);
    assert.notEqual(unansweredFeedback(p, ME, j), null);
  });

  it("strips HTML comments and the agent disclosure only", () => {
    const body = "> [!NOTE]\n> 🤖 Written by octocat's Agent\n\n<!-- marker -->\nPlease rename `foo`.\n\n> [!NOTE]\n> Not a disclosure.";
    assert.equal(judgeBody(body), "Please rename `foo`. > [!NOTE] > Not a disclosure.");
  });
});

describe("gate thresholds", () => {
  it("drops a comment only at p <= 0.10 and counts an approval at p >= 0.5", () => {
    const c = pr({ comments: [comment("C", "x")] });
    assert.equal(unansweredFeedback(c, ME, new Map([["C", 0.1]])), null);
    assert.notEqual(unansweredFeedback(c, ME, new Map([["C", 0.11]])), null);
    const a = pr({ reviews: [approval("R", "x")] });
    assert.notEqual(unansweredFeedback(a, ME, new Map([["R", 0.5]])), null);
    assert.equal(unansweredFeedback(a, ME, new Map([["R", 0.49]])), null);
  });

  it("never lets a judgment drop a change request, a COMMENTED review, or a bot change request", () => {
    const zero = (id: string) => new Map([[id, 0]]);
    const changes: Review = { ...approval("R1", "Thanks!"), state: "CHANGES_REQUESTED" };
    const commented: Review = { ...approval("R2", "Thanks!"), state: "COMMENTED" };
    const botChanges: Review = { ...approval("R3", ""), state: "CHANGES_REQUESTED", author: botA };
    for (const r of [changes, commented, botChanges]) assert.notEqual(unansweredFeedback(pr({ reviews: [r] }), ME, zero(r.id!)), null, r.state);
  });

  it("keeps today's rules for notes without a judgment or without a node id", () => {
    const c = pr({ comments: [{ at: "2026-01-10T13:00:00Z", author: human("bob"), body: "Thanks!" }] });
    assert.notEqual(unansweredFeedback(c, ME, new Map([["C", 0.0]])), null);
    assert.notEqual(unansweredFeedback(pr({ comments: [comment("C", "Thanks!")] }), ME, new Map()), null);
  });
});

describe("makeTriage", () => {
  it("asks once per node, question version, and body hash; a later tick reads the cache", async () => {
    const cache = memCache();
    const { judge, asked } = fakeJudge();
    const triage = makeTriage(judge, cache, () => 42);
    const p = pr({ comments: [comment("C1", "Thanks!")] });
    assert.deepEqual([...(await triage(p))], [["C1", 0.02]]);
    assert.deepEqual([...(await triage(p))], [["C1", 0.02]]);
    assert.equal(asked.length, 1);
    assert.deepEqual([...cache.rows.keys()], [`C1|${QUESTIONS.comment.version}|${bodyHash("Thanks!")}`]);
    // An edited body is a new question.
    await triage(pr({ comments: [comment("C1", "Folded into #91.")] }));
    assert.equal(asked.length, 2);
  });

  it("ignores a malformed answer", async () => {
    const cache = memCache();
    const judge: NoulJudge = { ask: async () => ({ asks: { noul: 1.5 } }) };
    assert.equal((await makeTriage(judge, cache, () => 0)(pr({ comments: [comment("C1", "Thanks!")] }))).size, 0);
    assert.equal(cache.rows.size, 0);
  });

  it("asks at most MAX_ASKS_PER_SCAN questions per scan; the rest keep today's rules and use cached answers", async () => {
    const cache = memCache();
    const { judge, asked } = fakeJudge(new Map([["Thanks!", 0.02]]));
    const triage = makeTriage(judge, cache, () => 0);
    const many = (from: number) => pr({ comments: Array.from({ length: 15 }, (_, i) => comment(`C${from + i}`, "Thanks!")) });
    const budget = askBudget();
    const [a, b] = await Promise.all([triage(many(0), budget), triage(many(100), budget)]);
    assert.equal(asked.length, MAX_ASKS_PER_SCAN);
    assert.equal(a.size + b.size, MAX_ASKS_PER_SCAN);
    assert.equal(budget.left, 0);
    // Cached answers cost nothing: a later scan asks only for the rest.
    const next = askBudget();
    const [c, d] = await Promise.all([triage(many(0), next), triage(many(100), next)]);
    assert.equal(c.size + d.size, 30);
    assert.equal(asked.length, 30);
  });

  it("caches nothing and returns no judgment when the judge answers null", async () => {
    const cache = memCache();
    const { judge } = fakeJudge(new Map());
    const j = await makeTriage(judge, cache, () => 0)(pr({ comments: [comment("C1", "Thanks!")] }));
    assert.equal(j.size, 0);
    assert.equal(cache.rows.size, 0);
  });

  it("skips bots, the author, empty bodies, comments before the head, and review requests", () => {
    const p = pr({
      comments: [
        comment("C1", "Thanks!", "2026-01-10T11:00:00Z"),
        comment("C2", "ok", undefined, botA),
        comment("C3", "done", undefined, human(ME)),
        comment("C4", "<!-- only a marker -->"),
        comment("C5", "Why?"),
      ],
      reviews: [approval("R1", ""), { ...approval("R2", "nit"), state: "COMMENTED" }],
    });
    assert.deepEqual(triageTargets(p, ME).map((t) => t.id), ["C5"]);
    assert.deepEqual(triageTargets({ ...p, role: "reviewer" }, ME), []);
  });
});

describe("classification, briefs, and board use the same judgments", () => {
  const p = pr({ comments: [comment("C1", "Thanks!")], reviews: [approval("R1", APPROVALS[0]!.body, "2026-01-10T12:30:00Z")] });
  const dropComment = new Map([["C1", 0.02]]);
  const promote = new Map([["C1", 0.02], ["R1", 0.98]]);

  it("drops a thank-you comment from the comments trigger and notes it on the row; version() is unchanged", () => {
    const plain = classify(p, ME);
    assert.equal(plain.kind, "comments");
    const c = classify(p, ME, dropComment);
    assert.equal(c.kind, "waiting");
    assert.equal(c.version, plain.version);
    assert.equal(version(p), plain.version);
    assert.deepEqual(c.notes?.filter((n) => n.startsWith("comment")), ["comment by bob 2026-01-10 13:00Z not counted as feedback (Jev p=0.02, comment v1)"]);
    assert.match(c.notes?.find((n) => n.startsWith("approved by alice")) ?? "", /one ask/);
  });

  it("counts an approval that asks for a change, and stops showing it as an informational note", () => {
    const c = classify(p, ME, promote);
    assert.equal(c.kind, "comments");
    assert.deepEqual(c.triggers, [{ kind: "comments", detail: "2026-01-10T12:30:00Z" }]);
    assert.ok(c.notes?.includes("approval by alice 2026-01-10 12:30Z counted as feedback (Jev p=0.98, approval v1)"));
    assert.equal(c.notes?.some((n) => n.startsWith("approved by")), false);
  });

  it("lists the same items in the comments brief", () => {
    const facts: BriefFacts = {
      baseRef: "main", headRef: "feat", threads: [],
      comments: [{ id: "C1", at: "2026-01-10T13:00:00Z", author: human("bob"), url: "u1", body: "Thanks!" }],
      reviews: [{ id: "R1", at: "2026-01-10T12:30:00Z", author: human("alice"), url: "r1", body: APPROVALS[0]!.body, state: "APPROVED" }],
    };
    assert.equal(feedbackItems(facts, HEAD_AT, ME).length, 1);
    assert.deepEqual(feedbackItems(facts, HEAD_AT, ME, dropComment), []);
    const items = feedbackItems(facts, HEAD_AT, ME, promote);
    assert.equal(items.length, 1);
    assert.match(items[0]!, /^- \*\*alice\*\* reviewed .* r1/);
  });

  it("moves the board card on the same rule", () => {
    assert.equal(openPrColumn({ ...p, judgments: dropComment })?.state, openPrColumn(pr())?.state);
    assert.equal(openPrColumn(p)?.state, "needs-attention");
  });

  it("notes nothing without judgments", () => {
    assert.deepEqual(triageNotes(p, ME, undefined), []);
  });
});

describe("scan with triage", () => {
  const cfg: Config = { accounts: [{ login: ME, owners: [], repos: ["Acme/widgets"] }], limit: DEFAULT_LIMIT, worktrees: false, rails: DEFAULT_RAILS, actions: DEFAULT_ACTIONS, dispatch: DEFAULT_DISPATCH, review: DEFAULT_REVIEW, taskStatuses: {}, worktreeStatus: DEFAULT_WORKTREE_STATUS, ignore: [] };
  const raw = prResponse({
    decision: null,
    merge: "BLOCKED",
    comments: [{ id: "C1", createdAt: "2026-01-10T13:00:00Z", body: "Thanks!", author: { login: "bob", __typename: "User" } }],
  });
  const deps = (triage?: Deps["triage"]): Deps => ({
    async gh(_login, args) {
      if (args[0] === "search") return { ok: true, stdout: args.includes("--author") ? JSON.stringify([{ number: 1, repository: { nameWithOwner: "Acme/widgets" } }]) : "[]", stderr: "" };
      return { ok: true, stdout: JSON.stringify(raw), stderr: "" };
    },
    orcaWorktrees: async () => "[]",
    gitDirty: async () => 0,
    ...(triage ? { triage } : {}),
  });

  it("attaches judgments to own PRs and plan() uses them; without triage the plan is today's", async () => {
    const plain = plan(await scan(deps(), cfg));
    assert.equal(plain[0]?.kind, "comments");
    const dir = mkdtempSync(join(tmpdir(), "prflow-triage-"));
    const store = Store.open(dir);
    try {
      const { judge, asked } = fakeJudge();
      const result = await scan(deps(makeTriage(judge, store, () => 7)), cfg);
      assert.deepEqual([...(result.prs[0]?.judgments ?? [])], [["C1", 0.02]]);
      assert.equal(plan(result)[0]?.kind, "waiting");
      assert.equal(plan(result)[0]?.version, plain[0]?.version);
      assert.equal(store.judgment("C1", QUESTIONS.comment.version, bodyHash("Thanks!")), 0.02);
      await scan(deps(makeTriage(judge, store, () => 8)), cfg);
      assert.equal(asked.length, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds the judgments table to a prflow.db written before it existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "prflow-triage-"));
    try {
      Store.open(dir).close();
      const db = new DatabaseSync(join(dir, "prflow.db"));
      db.exec("DROP TABLE judgments");
      db.close();
      const store = Store.open(dir);
      try {
        assert.equal(store.judgment("C1", "comment v1", "h"), null);
        store.putJudgment("C1", "comment v1", "h", 0.25, 1);
        assert.equal(store.judgment("C1", "comment v1", "h"), 0.25);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the plain rules when triage throws", async () => {
    const result = await scan(deps(async () => { throw new Error("db locked"); }), { ...cfg });
    assert.equal(result.prs[0]?.judgments, undefined);
    assert.equal(plan(result)[0]?.kind, "comments");
  });
});

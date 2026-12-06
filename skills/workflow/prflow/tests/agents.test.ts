import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeAct, makeVerify } from "../scripts/actions.ts";
import { parsePr } from "../scripts/adapters/gh.ts";
import { authorTriggers } from "../scripts/core/classify.ts";
import { chooseTarget, loadTemplates, makeAgentFlow } from "../scripts/agents.ts";
import { pause, recover } from "../scripts/commands.ts";
import { SKILL_DIR } from "../scripts/config.ts";
import type { Config } from "../scripts/core/config.ts";
import type { PiSession } from "../scripts/adapters/orca.ts";
import type { Store } from "../scripts/store.ts";
import { tick, type TickDeps } from "../scripts/tick.ts";
import { CI_CAUSE_QUESTION } from "../scripts/core/brief.ts";
import type { Judge } from "../../../../lib/system-one.ts";
import { AFTER, alice, comment, HEAD, LATER, ok, prResponse, run, thread } from "./fixtures.ts";
import { cfg, fakeTickDeps, MIN, T0, tempStore, world, type World } from "./state-helpers.ts";

const TEMPLATES = loadTemplates(join(SKILL_DIR, "templates", "briefs"));
const WT = "repo1::/w/x1";
const KEY = "Acme/x#1";
const JOB = "https://github.com/Acme/x/actions/runs/42/job/777";

const wtRow = (over: Record<string, unknown> = {}) => ({ id: WT, path: "/w/x1", branch: "refs/heads/feature", projectId: "github:Acme/x", linkedPR: 1, ...over });
const CI_PR = prResponse({ decision: null, checks: [ok("lint"), run("test", "COMPLETED", "FAILURE", JOB)] });
const COMMENTS_PR = prResponse({ decision: null, comments: [comment(alice, AFTER)], threads: [thread(false, comment(alice, LATER))] });
const BEHIND_PR = prResponse({ merge: "BEHIND", decision: null });
const NEW_HEAD = "beefbeef00112233445566778899aabbccddeeff";

const term = (handle: string, tab: string, lastOutputAt: number | null = null) => ({ handle, worktreeId: WT, tabId: tab, leafId: "l", agentIdentity: "pi", lastOutputAt });
const agent = (id: string, tab: string, state: string, updatedAt: number, last: string | null = null) => ({
  orcaSessionId: id, kind: "terminal", agent: "pi", state, worktreeId: WT, paneKey: `${tab}:l`, lastAssistantMessage: last, updatedAt,
});

const events = (s: Store) => s.readEventsFrom(0).events.map((e) => `${e.type}${e.dispatchId !== null ? ` #${e.dispatchId}` : ""}${e.sessionHandle ? ` ${e.sessionHandle}` : ""}: ${e.detail ?? ""}`);

function setup(pr: unknown, over: Partial<World> = {}): { w: World; s: Store } {
  return { w: world({ prs: { [KEY]: pr }, worktrees: [wtRow()], logs: { "777": "test\tRun\t2026-01-12T17:00:00.0Z FAIL src/a.test.ts\ntest\tRun\t2026-01-12T17:00:01.0Z Error: expected 2, got 3\n" }, ...over }), s: tempStore() };
}

async function runTick(w: World, s: Store, o: { live?: boolean; omitDispatchFlag?: boolean; rails?: Parameters<typeof cfg>[0]; deps?: TickDeps; config?: Config; actionsLive?: boolean } = {}) {
  const deps = o.deps ?? fakeTickDeps(w);
  const c = o.config ?? cfg(o.rails);
  const flow = makeAgentFlow(deps, s, c, TEMPLATES);
  const safe = makeAct(deps, s);
  const opts = o.omitDispatchFlag ? { dryRun: !o.actionsLive } : { dryRun: !o.actionsLive, dispatchDryRun: !o.live };
  return tick(deps, s, c, opts, {
    monitor: flow.monitor,
    verify: makeVerify(false),
    act: async (...a) => {
      await safe(...a);
      await flow.act(...a);
    },
  });
}

describe("agent dispatch: dry run", () => {
  it("is the default and announces the exact brief and target once, sending nothing", async () => {
    const { w, s } = setup(CI_PR);
    const out = (await runTick(w, s, { omitDispatchFlag: true })).stdout;
    assert.match(out, /dry-run Acme\/x#1 ci: would launch a fresh Pi session in \/w\/x1; brief ci v5:\n# CI needs attention on Acme\/x#1/);
    assert.match(out, /- \*\*test\*\*: https:\/\/github\.com\/Acme\/x\/actions\/runs\/42\/job\/777/);
    assert.match(out, /Error: expected 2, got 3/);
    assert.match(out, /Run `\/pr https:\/\/github\.com\/Acme\/widgets\/pull\/1` for the full PR lifecycle\./);
    assert.match(out, /Do not change your own workflow, skills, prompts, or agent configuration/);
    assert.deepEqual(w.effects, []);
    assert.deepEqual(s.openDispatches(), []);
    w.clock += 15 * MIN;
    assert.equal((await runTick(w, s, { omitDispatchFlag: true })).stdout, "");
  });

  it("lists a STALE check as a failed job", async () => {
    const stale = prResponse({ decision: null, checks: [run("stale-job", "COMPLETED", "STALE", JOB)] });
    const { w, s } = setup(stale);
    const out = (await runTick(w, s)).stdout;
    assert.ok(out.includes(`- **stale-job**: ${JOB}`));
  });

  it("adds an advisory Jev cause per excerpted job, asked in parallel, and only at confidence >= 0.6", async () => {
    // The five sanity-check cases from docs/reports/system-one-opportunities.md (T4), with the reported answers.
    const cases = [
      { job: "install", log: "npm ERR! code ETIMEDOUT\nnpm ERR! network request to https://registry.npmjs.org/typescript failed, reason: connect ETIMEDOUT", label: "infrastructure", p: 1.0 },
      { job: "unit", log: "not ok 3 - adds numbers\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 2 !== 3", label: "code_or_test", p: 0.99 },
      { job: "typecheck", log: "src/a.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.", label: "code_or_test", p: 0.995 },
      { job: "clock", log: "FAIL test/expiry.test.ts\nexpected token to expire after 1000ms, but it expired after 1003ms (clock drift)", label: "flaky_test", p: 0.88 },
      { job: "bare", log: "Error: Process completed with exit code 1.", label: "unclear", p: 0.99 },
    ];
    const checks = cases.map((c, i) => run(c.job, "COMPLETED", "FAILURE", `https://github.com/Acme/x/actions/runs/42/job/${900 + i}`));
    const logs = Object.fromEntries(cases.map((c, i) => [String(900 + i), c.log.split("\n").map((l) => `${c.job}\tRun\t2026-01-12T17:00:00.0Z ${l}`).join("\n")]));
    const { w, s } = setup(prResponse({ decision: null, checks: [...checks, run("e2e", "COMPLETED", "CANCELLED", JOB)] }), { logs });
    const asked: unknown[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const judge: Judge = {
      async ask(state, questions) {
        asked.push(state);
        assert.deepEqual(questions, { cause: CI_CAUSE_QUESTION });
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        const c = cases.find((x) => x.job === (state as { job_name: string }).job_name);
        return c ? { cause: { type: "choice", choice: c.label, confidence: c.p, probabilities: { [c.label]: c.p } } } : null;
      },
    };
    const out = (await runTick(w, s, { deps: { ...fakeTickDeps(w), judge } })).stdout;
    assert.equal(asked.length, 5, "cancelled jobs are not asked");
    assert.equal(maxInFlight, 5);
    // The state is the brief's `logExcerpt` output (error-like lines only), not the raw log.
    assert.deepEqual(asked[0], { job_name: "install", excerpt: "npm ERR! network request to https://registry.npmjs.org/typescript failed, reason: connect ETIMEDOUT" });
    for (const c of cases) assert.ok(out.includes(`- **${c.job}**: `), c.job);
    assert.match(out, /- \*\*install\*\*: \S+\n  Likely cause \(Jev ci-cause v1, advisory\): infrastructure 1\.00\n  Likely cause, from `gh run view --log-failed`:/);
    assert.match(out, /Likely cause \(Jev ci-cause v1, advisory\): code_or_test 0\.99\n/);
    assert.match(out, /Likely cause \(Jev ci-cause v1, advisory\): flaky_test 0\.88\n/);
    assert.match(out, /Likely cause \(Jev ci-cause v1, advisory\): unclear 0\.99\n/);
    assert.match(out, /- \*\*e2e\*\*: \S+\n  This check was cancelled\./);
  });

  it("leaves the brief unchanged without a judgment or below 0.6 confidence", async () => {
    const briefWith = async (judge: Judge | undefined) => {
      const { w, s } = setup(CI_PR);
      const deps = judge ? { ...fakeTickDeps(w), judge } : fakeTickDeps(w);
      return (await runTick(w, s, { deps })).stdout;
    };
    const none = await briefWith(undefined);
    assert.doesNotMatch(none, /Jev ci-cause/);
    assert.equal(await briefWith({ ask: async () => null }), none);
    assert.equal(await briefWith({ ask: async () => ({ cause: { type: "choice", choice: "infrastructure", confidence: 0.59, probabilities: { infrastructure: 0.6 } } }) }), none);
    assert.equal(await briefWith({ ask: async () => ({ cause: { type: "noul", noul: 0.9 } }) }), none);
    assert.equal(await briefWith({ ask: () => Promise.reject(new Error("boom")) }), none);
  });

  it("names the idle session it would message, and waits silently while one is busy", async () => {
    const { w, s } = setup(BEHIND_PR, { terminals: { [WT]: [term("term_a", "t1", T0 - 60 * MIN)] }, agents: [agent("s1", "t1", "working", T0 - MIN)] });
    assert.equal((await runTick(w, s)).stdout.includes("dry-run"), false);
    w.agents = [agent("s1", "t1", "done", T0 - MIN, "all done")];
    w.clock += 15 * MIN;
    const out = (await runTick(w, s)).stdout;
    assert.match(out, /dry-run Acme\/x#1 behind: would message idle Pi session term_a in \/w\/x1 with orchestration send; brief behind v5/);
    assert.match(out, /GitHub reports the branch as BEHIND `main`/);
    assert.match(out, /Run `\/pr https:\/\/github\.com\/Acme\/widgets\/pull\/1` for the full PR lifecycle\./);
    assert.deepEqual(w.effects, []);
  });

  it("is separate from actions.dryRun", async () => {
    const { w, s } = setup(CI_PR);
    const out = (await runTick(w, s, { actionsLive: true })).stdout;
    assert.match(out, /dry-run Acme\/x#1 ci/);
    assert.deepEqual(w.effects, []);
  });

  it("points widget project PRs at the project context", async () => {
    const { w, s } = setup(COMMENTS_PR);
    const c = cfg();
    c.dispatch.projectContext = [{ path: "/docs/sync", folder: "proj", repos: ["acme/x"], owners: [] }];
    const out = (await runTick(w, s, { config: c })).stdout;
    assert.match(out, /Project context: this PR belongs to the shared project documented in `\/docs\/sync` \(`proj\/`\)\. Run `git pull` there, then read `\/docs\/sync\/AGENTS\.md` and `\/docs\/sync\/proj\/AGENTS\.md`/);
  });

  it("lists each comment with author, file:line, URL, and text", async () => {
    const { w, s } = setup(COMMENTS_PR);
    const out = (await runTick(w, s)).stdout;
    assert.match(out, /- \*\*alice\*\* commented \(2026-01-10 13:00Z\) https:\/\/github\.com\/Acme\/x\/pull\/1#c1\n {2}> comment 1/);
    assert.match(out, /- Unresolved thread on `src\/a\.ts:7`, last comment https:\/\/github\.com\/Acme\/x\/pull\/1#c2\n {2}- \*\*alice\*\* \(2026-01-10 14:00Z\)/);
    assert.match(out, /Run `\/pr https:\/\/github\.com\/Acme\/widgets\/pull\/1`/);
  });
});

describe("agent dispatch: worktree", () => {
  it("asks once when the PR has no Orca worktree, and never creates one", async () => {
    const { w, s } = setup(CI_PR, { worktrees: [wtRow({ linkedPR: 9, branch: "refs/heads/feature" })] });
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /needs-decision Acme\/x#1 ci: ci needs a Pi session, but no Orca worktree is linked to #1 or on branch feature\. prflow does not create worktrees/);
    assert.deepEqual(w.effects, []);
    w.clock += 15 * MIN;
    assert.equal((await runTick(w, s, { live: true })).stdout, "");
  });

  it("falls back to the head branch when no worktree is linked", async () => {
    const { w, s } = setup(CI_PR, { worktrees: [wtRow({ linkedPR: null })] });
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, [`launch ${WT}`]);
  });
});

describe("agent dispatch: live", () => {
  it("writes the row and event before launching, then records the session", async () => {
    const { w, s } = setup(CI_PR);
    const base = fakeTickDeps(w);
    const seen: string[] = [];
    const deps: TickDeps = {
      ...base,
      async launchPi(wt, prompt) {
        seen.push(`${s.openDispatches()[0]?.state} ${events(s).at(-1)}`);
        return base.launchPi(wt, prompt);
      },
    };
    const out = (await runTick(w, s, { live: true, deps })).stdout;
    assert.deepEqual(seen, ["launched dispatched #1: brief ci v5: launch a fresh Pi session in /w/x1"]);
    assert.deepEqual(w.effects, [`launch ${WT}`]);
    const d = s.dispatch(1);
    assert.equal(d?.state, "launched");
    assert.equal(d?.sessionHandle, "term_new1");
    assert.match(w.sent[0] ?? "", /^launch repo1::\/w\/x1 \| # CI needs attention on Acme\/x#1/);
    assert.match(out, /## In flight \(1\)\n- Acme\/x#1 ci #1 \| session term_new1 \| launched \| age 0m \| lease until 17:45Z \| attempt 1/);
  });

  it("messages an idle Pi session with orchestration send", async () => {
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0 - 60 * MIN)] }, agents: [agent("s1", "t1", "done", T0 - 60 * MIN)] });
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, ["send term_a"]);
    assert.match(w.sent[0] ?? "", /^term_a \| prflow: ci on Acme\/x#1 \| # CI needs attention/);
    assert.equal(s.dispatch(1)?.sessionHandle, "term_a");
  });

  it("never prompts a busy session: the dispatch stays planned until it is idle", async () => {
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0)] }, agents: [agent("s1", "t1", "working", T0)] });
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /dispatched Acme\/x#1 ci #1: brief ci v5: planned; wait: Pi session term_a is working/);
    assert.deepEqual(w.effects, []);
    assert.equal(s.dispatch(1)?.state, "planned");

    w.clock += 15 * MIN;
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, []);

    w.agents = [agent("s1", "t1", "done", w.clock)];
    w.clock += 15 * MIN;
    const sent = (await runTick(w, s, { live: true })).stdout;
    assert.match(sent, /dispatched Acme\/x#1 ci #1: message idle Pi session term_a in \/w\/x1 with orchestration send \(was waiting\)/);
    assert.deepEqual(w.effects, ["send term_a"]);
    assert.equal(s.dispatch(1)?.attempts, 1);
  });

  it("does not deliver a deferred dispatch once its item is paused", async () => {
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0)] }, agents: [agent("s1", "t1", "working", T0)] });
    await runTick(w, s, { live: true });
    pause(s, w.clock, { item: KEY }, "hold");
    w.agents = [agent("s1", "t1", "done", w.clock)];
    w.clock += 15 * MIN;
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, []);
    assert.equal(s.dispatch(1)?.state, "planned");
  });

  it("a deferred retry still replaces the earlier session instead of messaging it", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    // The lease runs out while another Pi session in the worktree is busy.
    w.clock += 46 * MIN;
    w.terminals[WT] = [term("term_new1", "tab1", T0), term("term_b", "tb", w.clock)];
    w.agents = [agent("s9", "tab1", "done", T0), agent("sb", "tb", "working", w.clock)];
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /dispatched Acme\/x#1 ci #1: brief ci v5: planned; wait: Pi session term_b is working/);
    assert.equal(s.dispatch(1)?.state, "planned");
    assert.equal(s.dispatch(1)?.attempts, 2);
    w.agents = [agent("s9", "tab1", "done", T0), agent("sb", "tb", "done", w.clock)];
    w.clock += 15 * MIN;
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, [`launch ${WT}`, "close term_new1", `launch ${WT}`]);
  });

  it("treats waiting, blocked, and unknown sessions as busy", () => {
    const s = (state: PiSession["state"]): PiSession => ({ handle: "term_a", kind: "terminal", sessionId: null, state, lastActivityAt: 1, lastMessage: null });
    for (const st of ["working", "blocked", "waiting", "unknown"] as const) assert.equal(chooseTarget([s(st)], null).do, "wait", st);
    assert.equal(chooseTarget([s("done")], null).do, "message");
    const chat = { ...s("done"), handle: "orca_session_id:pi_a", kind: "chat" as const, lastActivityAt: 100 };
    const terminal = { ...s("done"), handle: "term_a", lastActivityAt: 1 };
    assert.deepEqual(chooseTarget([chat, terminal], null), { do: "message", session: terminal, restart: null });
    // A chat is never mailed: a finished structured worker would not wake, and Orca does not say which chats are workers.
    assert.deepEqual(chooseTarget([chat], null), { do: "launch", close: null });
    const newerTerminal = { ...terminal, handle: "term_b", lastActivityAt: 2 };
    assert.deepEqual(chooseTarget([terminal, newerTerminal], null), { do: "message", session: newerTerminal, restart: null });
    assert.deepEqual(chooseTarget([], null), { do: "launch", close: null });
    // A retry replaces the earlier session even when it is idle.
    assert.deepEqual(chooseTarget([s("done")], "term_a"), { do: "launch", close: s("done") });
    // ...but never when it is busy: wait, then interrupt it.
    assert.equal(chooseTarget([s("working")], "term_a").do, "wait");
    // After the busy wait: a lone busy terminal is interrupted; two are not; a chat is not.
    const M = 60_000;
    assert.equal(chooseTarget([s("working")], null, { waitedMs: 44 * M, busyWaitMs: 45 * M }).do, "wait");
    assert.equal(chooseTarget([s("working")], null, { waitedMs: 45 * M, busyWaitMs: 45 * M }).do, "interrupt");
    assert.equal(chooseTarget([s("working"), { ...s("working"), handle: "term_b" }], null, { waitedMs: 99 * M, busyWaitMs: 45 * M }).do, "wait");
    assert.equal(chooseTarget([{ ...s("working"), kind: "chat" }], null, { waitedMs: 99 * M, busyWaitMs: 45 * M }).do, "wait");
    // An earlier attempt's chat is never closed, interrupted, or mailed: a fresh Pi is launched beside it when idle, else it is waited on.
    const oldChat = { ...s("done"), handle: "orca_session_id:c", kind: "chat" as const };
    assert.deepEqual(chooseTarget([oldChat], "orca_session_id:c"), { do: "launch", close: null });
    assert.deepEqual(chooseTarget([oldChat], "orca_session_id:c", { reuse: true, busyWaitMs: 45 * M }), { do: "launch", close: null });
    for (const st of ["working", "unknown"] as const) {
      const busyChat = { ...oldChat, state: st };
      assert.deepEqual(chooseTarget([busyChat], "orca_session_id:c", { waitedMs: 99 * M, busyWaitMs: 45 * M }), { do: "wait", why: `earlier session orca_session_id:c is a ${st} chat prflow cannot interrupt` });
    }
    // Reuse: the earlier session is interrupted if busy, messaged with the restart brief if idle.
    assert.equal(chooseTarget([s("working")], "term_a", { reuse: true, busyWaitMs: 45 * M }).do, "interrupt");
    assert.deepEqual(chooseTarget([s("done")], "term_a", { reuse: true, busyWaitMs: 45 * M }), { do: "message", session: s("done"), restart: "the previous attempt ran past the 45m limit" });
  });

  it("without Orca mail: launches instead of messaging, and waits instead of interrupting", () => {
    const M = 60_000;
    const s = (state: PiSession["state"], handle = "term_a"): PiSession => ({ handle, kind: "terminal", sessionId: null, state, lastActivityAt: 1, lastMessage: null });
    const noMail = { canMail: false, busyWaitMs: 45 * M };
    // An idle session someone else opened is left alone.
    assert.deepEqual(chooseTarget([s("done")], null, noMail), { do: "launch", close: null });
    assert.deepEqual(chooseTarget([{ ...s("done"), handle: "orca_session_id:c", kind: "chat" }], null, noMail), { do: "launch", close: null });
    // The earlier attempt's own idle terminal is replaced, as with mail.
    assert.deepEqual(chooseTarget([s("done")], "term_a", noMail), { do: "launch", close: s("done") });
    assert.deepEqual(chooseTarget([s("done")], "term_a", { ...noMail, reuse: true }), { do: "launch", close: s("done") });
    // An earlier attempt's idle chat cannot be closed or mailed: launch beside it.
    assert.deepEqual(chooseTarget([{ ...s("done"), handle: "orca_session_id:c", kind: "chat" }], "orca_session_id:c", noMail), { do: "launch", close: null });
    // A busy session is never interrupted: its restart brief needs mail.
    const wait = chooseTarget([s("working")], null, { ...noMail, waitedMs: 99 * M });
    assert.equal(wait.do, "wait");
    assert.match(wait.do === "wait" ? wait.why : "", /no Orca sender/);
    assert.equal(chooseTarget([s("working")], "term_a", { ...noMail, reuse: true }).do, "wait");
  });

  it("without Orca mail: briefs a fresh Pi next to an idle session, never mails, and skips the nudge", async () => {
    const { w, s } = setup(CI_PR, { noMail: true, terminals: { [WT]: [term("term_a", "t1", T0 - 60 * MIN)] }, agents: [agent("s1", "t1", "done", T0 - 60 * MIN)] });
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /dispatched Acme\/x#1 ci #1: brief ci v5: launch a fresh Pi session in \/w\/x1/);
    assert.deepEqual(w.effects, [`launch ${WT}`]);
    assert.equal(s.dispatch(1)?.sessionHandle, "term_new1");

    // Idle with the work unfinished: no nudge (it needs mail); stale, then a fresh session. term_a stays open.
    w.clock += 10 * MIN;
    w.terminals[WT] = [term("term_a", "t1", T0 - 60 * MIN), term("term_new1", "tab1", w.clock - MIN)];
    w.agents = [agent("s1", "t1", "done", T0 - 60 * MIN), agent("s9", "tab1", "done", w.clock - MIN, "I stopped")];
    const st = (await runTick(w, s, { live: true })).stdout;
    assert.match(st, /session-stale Acme\/x#1 ci #1: idle with the work unfinished, and this run has no Orca sender/);
    assert.deepEqual(w.effects, [`launch ${WT}`, "close term_new1", `launch ${WT}`]);
    assert.equal(w.effects.some((e) => e.startsWith("send")), false);
  });

  it("renews the lease while the session shows progress, then finishes with its last message", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    const lease0 = s.dispatch(1)?.leaseUntil ?? 0;

    w.clock += 30 * MIN;
    w.terminals[WT] = [term("term_new1", "tab1", w.clock - MIN)];
    w.agents = [agent("s9", "tab1", "working", w.clock - MIN)];
    await runTick(w, s, { live: true });
    assert.equal(s.dispatch(1)?.state, "working");
    assert.ok((s.dispatch(1)?.leaseUntil ?? 0) > lease0);

    // Lease would have expired at 45m without the renewal.
    w.clock += 30 * MIN;
    w.prs[KEY] = prResponse({ head: NEW_HEAD, decision: null, merge: "BLOCKED", checks: [run("test", "IN_PROGRESS", null)] });
    w.agents = [agent("s9", "tab1", "done", w.clock - MIN, `Pushed ${"x".repeat(600)}`)];
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.equal(s.dispatch(1)?.state, "done");
    assert.match(out, /session-finished Acme\/x#1 ci #1: new head beefbeef; last message: Pushed x+\.\.\./);
    const ev = s.readEventsFrom(0).events.find((e) => e.type === "session-finished");
    assert.equal(ev?.sessionHandle, "term_new1");
    assert.ok((ev?.detail ?? "").length < 600);
  });

  it("recovery ladder: nudge once, then stale, then a fresh session with what was done, then abandoned", async () => {
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0 - 60 * MIN)] }, agents: [agent("s1", "t1", "done", T0 - 60 * MIN)] });
    await runTick(w, s, { live: true, rails: { maxAttempts: 2 } });
    assert.deepEqual(w.effects, ["send term_a"]);

    // Idle after picking up the brief, PR unchanged: one nudge.
    w.clock += 10 * MIN;
    w.agents = [agent("s1", "t1", "done", w.clock - MIN, "I looked but stopped")];
    const n = (await runTick(w, s, { live: true, rails: { maxAttempts: 2 } })).stdout;
    assert.match(n, /nudged Acme\/x#1 ci #1: idle with ci unfinished; last message: I looked but stopped/);
    assert.deepEqual(w.effects, ["send term_a", "send term_a"]);
    assert.match(w.sent[1] ?? "", /still needs the ci work/);

    // Idle again after the nudge: stale.
    w.clock += 10 * MIN;
    w.agents = [agent("s1", "t1", "done", w.clock - MIN, "Still stuck on the flaky test")];
    const st = (await runTick(w, s, { live: true, rails: { maxAttempts: 2 } })).stdout;
    assert.match(st, /session-stale Acme\/x#1 ci #1: idle again after a nudge with the work unfinished; last message: Still stuck/);
    // The same tick retries: close the old session, launch fresh with the progress.
    assert.deepEqual(w.effects.slice(2), ["close term_a", `launch ${WT}`]);
    assert.equal(s.dispatch(1)?.attempts, 2);
    assert.match(w.sent.at(-1) ?? "", /## Previous attempt\n\nThis is attempt 2\. Attempt 1 ended: idle again after a nudge with the work unfinished\. Its last message:\n\n {2}> Still stuck on the flaky test/);

    // The fresh session closes with nothing done: stale, then abandoned at maxAttempts.
    w.clock += 10 * MIN;
    w.terminals[WT] = [];
    const ab = (await runTick(w, s, { live: true, rails: { maxAttempts: 2 } })).stdout;
    assert.match(ab, /session-stale Acme\/x#1 ci #1: session term_new1 closed with the work unfinished/);
    assert.match(ab, /abandoned Acme\/x#1 ci #1: 2 attempts ended stale/);
    assert.match(ab, /paused Acme\/x#1 ci #1: dispatch #1 abandoned/);
    assert.equal(s.dispatch(1)?.state, "abandoned");
    assert.equal(s.item(KEY)?.paused, true);
    assert.equal(w.effects.length, 4);
  });

  it("restarts its own session in place when it is still busy busyWaitMinutes after the brief", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    for (let i = 1; i <= 3; i++) {
      w.clock += 15 * MIN;
      w.terminals[WT] = [term("term_new1", "tab1", w.clock - MIN)];
      w.agents = [agent("s9", "tab1", "working", w.clock - MIN, "Rewriting the whole test suite")];
      await runTick(w, s, { live: true });
    }
    const ev = events(s).join("\n");
    assert.match(ev, /session-stale #1 term_new1: still working 45m after the brief \(limit 45m\); last message: Rewriting/);
    assert.match(ev, /interrupted #1 term_new1: the previous attempt was still working after the 45m limit, so prflow stopped its turn/);
    // Same session: Escape, then the restart brief. Never closed, never a second launch.
    assert.deepEqual(w.effects, [`launch ${WT}`, "interrupt term_new1", "send term_new1"]);
    assert.equal(s.dispatch(1)?.attempts, 2);
    assert.equal(s.dispatch(1)?.sessionHandle, "term_new1");
    const msg = w.sent.at(-1) ?? "";
    assert.match(msg, /^term_new1 \| prflow: ci on Acme\/x#1 \| prflow is restarting work on Acme\/x#1 in this session/);
    assert.match(msg, /First, before anything else, reply with an immediate update/);
    assert.match(msg, /# CI needs attention on Acme\/x#1/);
    assert.match(msg, /This is attempt 2\. Attempt 1 ended: still working 45m after the brief/);
  });

  it("waits up to busyWaitMinutes on another busy Pi session, then interrupts it and briefs it in place", async () => {
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0)] }, agents: [agent("s1", "t1", "working", T0, "Working on something else")] });
    await runTick(w, s, { live: true });
    for (let i = 1; i <= 2; i++) {
      w.clock += 15 * MIN;
      await runTick(w, s, { live: true });
      assert.deepEqual(w.effects, [], `tick ${i}`);
    }
    w.clock += 15 * MIN;
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /dispatched Acme\/x#1 ci #1: interrupt Pi session term_a in \/w\/x1 with Escape, then restart it with the brief, asking for an immediate update first \(this session was working for 45m \(limit 45m\) while a brief waited/);
    assert.match(out, /interrupted Acme\/x#1 ci #1: .*last message: Working on something else/);
    assert.deepEqual(w.effects, ["interrupt term_a", "send term_a"]);
    assert.ok(w.calls.some((c) => c.join(" ") === "orca terminal wait term_a"));
    assert.equal(s.dispatch(1)?.state, "launched");
    assert.equal(s.dispatch(1)?.attempts, 1);
    assert.match(w.sent.at(-1) ?? "", /immediate update[\s\S]*# CI needs attention/);
  });

  it("never interrupts when several Pi sessions are busy, and gives up one lease later", async () => {
    const busy = { terminals: { [WT]: [term("term_a", "t1", T0), term("term_b", "t2", T0)] }, agents: [agent("s1", "t1", "working", T0), agent("s2", "t2", "waiting", T0)] };
    const { w, s } = setup(CI_PR, busy);
    await runTick(w, s, { live: true, rails: { maxAttempts: 1 } });
    for (let i = 0; i < 7; i++) {
      w.clock += 15 * MIN;
      await runTick(w, s, { live: true, rails: { maxAttempts: 1 } });
    }
    assert.deepEqual(w.effects, []);
    const ev = events(s).join("\n");
    assert.match(ev, /session-stale #1: could not deliver the brief within 105m: a busy Pi session in the worktree could not be interrupted/);
    assert.match(ev, /abandoned #1/);
  });

  it("retries a failed interrupt on the same session, never closing it, then abandons", async () => {
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0)] }, agents: [agent("s1", "t1", "working", T0)], ignoreEscape: true });
    await runTick(w, s, { live: true, rails: { maxAttempts: 2 } });
    for (let i = 0; i < 5; i++) {
      w.clock += 15 * MIN;
      await runTick(w, s, { live: true, rails: { maxAttempts: 2 } });
    }
    assert.deepEqual(w.effects, ["interrupt term_a", "interrupt term_a"]);
    const ev = events(s).join("\n");
    assert.match(ev, /action-failed #1 term_a: Pi session term_a did not show its prompt within 30s of Escape; not sending the brief/);
    assert.match(ev, /abandoned #1: 2 attempts ended failed/);
    assert.equal(s.item(KEY)?.paused, true);
  });

  it("marks a dispatch stale when its lease runs out with no activity", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    w.clock += 46 * MIN;
    await runTick(w, s, { live: true, rails: { maxAttempts: 1 } });
    assert.match(events(s).join("\n"), /session-stale #1 term_new1: lease expired with no progress/);
  });

  it("marks a brief an idle session never picked up stale at the lease, then replaces that session", async () => {
    // Orca accepts the send, but the terminal shows no activity afterwards.
    const { w, s } = setup(CI_PR, { terminals: { [WT]: [term("term_a", "t1", T0 - 60 * MIN)] }, agents: [agent("s1", "t1", "done", T0 - 60 * MIN)] });
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, ["send term_a"]);
    w.clock += 30 * MIN;
    await runTick(w, s, { live: true });
    assert.equal(s.dispatch(1)?.state, "launched");
    w.clock += 16 * MIN;
    await runTick(w, s, { live: true });
    assert.match(events(s).join("\n"), /session-stale #1 term_a: no activity from session term_a in the 46m since Orca accepted the brief: it never picked it up/);
    assert.deepEqual(w.effects, ["send term_a", "close term_a", `launch ${WT}`]);
    assert.equal(s.dispatch(1)?.attempts, 2);
  });

  it("adopts the session of an orphaned launched row", async () => {
    const { w, s } = setup(CI_PR);
    const d = s.createDispatch(KEY, "x", "ci", T0 - MIN);
    s.transition(d.id, "launched", T0 - MIN, { leaseUntil: T0 + 44 * MIN });
    s.patchDispatch(d.id, { worktree: WT, sentAt: T0 - MIN }, T0 - MIN);
    w.terminals[WT] = [term("term_z", "tz", T0)];
    w.agents = [agent("sz", "tz", "working", T0)];
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /recovered Acme\/x#1 ci #1: adopted orphaned session term_z/);
    assert.equal(s.dispatch(d.id)?.sessionHandle, "term_z");
    assert.equal(s.dispatch(d.id)?.state, "working");
  });

  it("adopts a new Pi terminal with no output yet after a crash right after launch", async () => {
    const { w, s } = setup(CI_PR);
    const d = s.createDispatch(KEY, "x", "ci", T0 - MIN);
    s.transition(d.id, "launched", T0 - MIN, { leaseUntil: T0 + 44 * MIN });
    s.patchDispatch(d.id, { worktree: WT, sentAt: T0 - MIN, knownSessions: "term_old" }, T0 - MIN);
    w.terminals[WT] = [term("term_old", "to", T0), term("term_fresh", "tf", null)];
    w.agents = [agent("so", "to", "working", T0)];
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /recovered Acme\/x#1 ci #1: adopted orphaned session term_fresh/);
  });

  it("prflow recover restarts an abandoned dispatch with fresh attempts and lifts its pause", async () => {
    const { w, s } = setup(CI_PR, { orcaFails: { launch: "boom" } });
    await runTick(w, s, { live: true, rails: { maxAttempts: 1 } });
    w.clock += 15 * MIN;
    await runTick(w, s, { live: true, rails: { maxAttempts: 1 } });
    assert.equal(s.dispatch(1)?.state, "abandoned");
    assert.equal(s.item(KEY)?.paused, true);
    // Paused and abandoned: nothing more happens on its own.
    w.orcaFails = {};
    w.clock += 15 * MIN;
    await runTick(w, s, { live: true, rails: { maxAttempts: 1 } });
    assert.deepEqual(w.effects, [`launch ${WT}`]);

    assert.equal(recover(s, w.clock, 1), `recovered dispatch #1 (${KEY} ci, was abandoned); the next tick retries it\nresumed ${KEY}`);
    assert.match(events(s).join("\n"), /recovered #1: recovered by hand \(prflow recover\): was abandoned after 1 attempt\(s\); the next tick retries it/);
    w.clock += 15 * MIN;
    await runTick(w, s, { live: true, rails: { maxAttempts: 1, loopSameVersion: 1 } });
    // Fresh attempt 1; the loop breaker count restarted at the recover.
    assert.deepEqual(w.effects, [`launch ${WT}`, `launch ${WT}`]);
    assert.equal(s.dispatch(1)?.state, "launched");
    assert.equal(s.dispatch(1)?.attempts, 1);
  });

  it("prflow recover replaces the session of an open dispatch next tick", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    w.agents = [agent("s9", "tab1", "done", w.clock)];
    assert.match(recover(s, w.clock, 1), /was launched/);
    assert.equal(s.dispatch(1)?.state, "stale");
    assert.equal(s.dispatch(1)?.attempts, 0);
    w.clock += MIN;
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, [`launch ${WT}`, "close term_new1", `launch ${WT}`]);
    assert.equal(s.dispatch(1)?.attempts, 1);
    assert.throws(() => recover(s, w.clock, 99), /dispatch #99 not found/);
  });

  it("never closes a busy session on retry: waits, then interrupts and restarts it in place", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    w.terminals[WT] = [term("term_new1", "tab1", w.clock)];
    w.agents = [agent("s9", "tab1", "working", w.clock, "Doing what Noel asked")];
    recover(s, w.clock, 1);
    // The retry plans at the first tick, then waits busyWaitMinutes from there.
    for (let i = 1; i <= 4; i++) {
      w.clock += 15 * MIN;
      w.agents = [agent("s9", "tab1", "working", w.clock - MIN, "Doing what Noel asked")];
      await runTick(w, s, { live: true });
      if (i < 4) assert.deepEqual(w.effects, [`launch ${WT}`], `tick ${i}`);
    }
    assert.deepEqual(w.effects, [`launch ${WT}`, "interrupt term_new1", "send term_new1"]);
    assert.match(events(s).join("\n"), /interrupted #1 term_new1: this session was working for 45m \(limit 45m\) while a retry waited, so prflow stopped its turn; last message: Doing what Noel asked/);
    assert.match(w.sent.at(-1) ?? "", /immediate update/);
  });

  it("prflow recover leaves an unrelated pause alone", async () => {
    const { w, s } = setup(CI_PR, { orcaFails: { launch: "boom" } });
    await runTick(w, s, { live: true });
    pause(s, w.clock, { item: KEY }, "on hold by Noel");
    assert.match(recover(s, w.clock, 1), /Acme\/x#1 stays paused \(on hold by Noel\); run prflow resume --item Acme\/x#1/);
    assert.equal(s.item(KEY)?.paused, true);
  });

  it("records a failed launch and retries it next tick", async () => {
    const { w, s } = setup(CI_PR, { orcaFails: { launch: "no such worktree" } });
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /action-failed Acme\/x#1 ci #1: orca-ide agent launch: no such worktree/);
    assert.equal(s.dispatch(1)?.state, "failed");
    w.orcaFails = {};
    w.clock += 15 * MIN;
    await runTick(w, s, { live: true });
    assert.equal(s.dispatch(1)?.state, "launched");
    assert.equal(s.dispatch(1)?.attempts, 2);
  });

  it("launches a fresh Pi beside an idle chat, such as the structured worker that opened the PR, and never mails it", async () => {
    // A finished structured worker wakes only for mail from its own Run, and Orca lists it like any chat.
    const chat = { orcaSessionId: "pi_c", kind: "chat", agent: "pi", state: "done", worktreeId: WT, paneKey: "structured-agent-session-pi_c:x", lastAssistantMessage: "opened the PR", updatedAt: T0 - 60 * MIN };
    const { w, s } = setup(BEHIND_PR, { agents: [chat] });
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /dispatched Acme\/x#1 behind #1: brief behind v\d+: launch a fresh Pi session in \/w\/x1/);
    assert.deepEqual(w.effects, [`launch ${WT}`]);
    assert.equal(s.dispatch(1)?.sessionHandle, "term_new1");
  });

  it("does not nudge a chat an older dispatch briefed: stale, then a fresh Pi beside it", async () => {
    const chat = (updatedAt: number) => ({ orcaSessionId: "pi_c", kind: "chat", agent: "pi", state: "done", worktreeId: WT, paneKey: "structured-agent-session-pi_c:x", lastAssistantMessage: "partly done", updatedAt });
    const { w, s } = setup(BEHIND_PR, { agents: [chat(T0 - 60 * MIN)] });
    await runTick(w, s, { live: true });
    // As a dispatch made before prflow stopped mailing chats: its session is the chat, which then did some work.
    s.patchDispatch(1, { sessionHandle: "orca_session_id:pi_c" }, w.clock);
    w.clock += 10 * MIN;
    w.agents = [chat(w.clock - MIN)];
    await runTick(w, s, { live: true });
    assert.match(events(s).join("\n"), /session-stale #1 orca_session_id:pi_c: idle with the work unfinished; prflow does not mail chats/);
    assert.equal(w.effects.some((e) => e.startsWith("send")), false);
  });

  it("waits on a busy chat and never interrupts, mails, or closes it", async () => {
    const chat = { orcaSessionId: "pi_c", kind: "chat", agent: "pi", state: "working", worktreeId: WT, paneKey: "structured-agent-session-pi_c:x", lastAssistantMessage: null, updatedAt: T0 - 60 * MIN };
    const { w, s } = setup(BEHIND_PR, { agents: [chat] });
    for (let i = 0; i < 6; i++) {
      await runTick(w, s, { live: true });
      w.clock += 15 * MIN;
    }
    assert.deepEqual(w.effects, []);
    assert.match(events(s).join("\n"), /planned; wait: Pi session orca_session_id:pi_c is working/);
  });

  it("does not launch a second session when closing the old one fails", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    w.clock += 46 * MIN;
    w.orcaFails = { close: "pty busy" };
    w.terminals[WT] = [term("term_new1", "tab1", T0)];
    w.agents = [agent("s9", "tab1", "done", T0)];
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /action-failed Acme\/x#1 ci #1: orca-ide terminal close term_new1: pty busy; not launching a second session/);
    assert.deepEqual(w.effects, [`launch ${WT}`, "close term_new1"]);
  });

  it("starts nothing for a paused item, and one dispatch per item at a time", async () => {
    const { w, s } = setup(CI_PR);
    pause(s, T0, { item: KEY }, "hold");
    await runTick(w, s, { live: true });
    assert.deepEqual(w.effects, []);

    const t = setup(CI_PR);
    await runTick(t.w, t.s, { live: true });
    // New feedback on the same head is a new version, but the first dispatch is still open.
    t.w.prs[KEY] = prResponse({ decision: null, checks: [ok("lint"), run("test", "COMPLETED", "FAILURE", JOB)], comments: [comment(alice, AFTER)] });
    t.w.clock += 5 * MIN;
    await runTick(t.w, t.s, { live: true });
    assert.deepEqual(t.w.effects, [`launch ${WT}`]);
  });

  it("applies the open cap", async () => {
    const s = tempStore();
    const w = world({
      prs: { [KEY]: CI_PR, "Acme/x#2": CI_PR },
      worktrees: [wtRow(), wtRow({ id: "repo1::/w/x2", path: "/w/x2", linkedPR: 2, branch: "refs/heads/other" })],
    });
    const out = (await runTick(w, s, { live: true, rails: { maxOpen: 1 } })).stdout;
    assert.equal(w.effects.length, 1);
    assert.match(out, /rail-tripped prflow: cap maxOpen=1 reached/);
  });

  it("fails the tick when Orca cannot list agents", async () => {
    const { w, s } = setup(CI_PR, { orcaFails: { agents: "orca not running" } });
    const r = await runTick(w, s, { live: true });
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /orca-ide agent list: orca not running/);
    assert.deepEqual(w.effects, []);
  });

  it("keeps an open dispatch active when the PR becomes a draft", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    w.prs[KEY] = prResponse({ isDraft: true, decision: null, checks: [ok("lint"), run("test", "COMPLETED", "FAILURE", JOB)] });
    w.terminals[WT] = [term("term_new1", "tab1", T0)];
    w.agents = [agent("s9", "tab1", "done", T0, "still working")];
    w.clock += 5 * MIN;
    await runTick(w, s, { live: true });
    assert.ok(s.openDispatches().some((d) => d.id === 1));
    assert.doesNotMatch(events(s).join("\\n"), /session-finished/);
    const draft = parsePr(JSON.stringify(w.prs[KEY]), "Acme/x", 1, "author", "octocat");
    assert.ok(draft);
    assert.deepEqual(authorTriggers(draft, "octocat"), []);
  });

  it("finishes when the PR leaves the scan while the session is gone", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    w.prs = {};
    w.terminals[WT] = [];
    w.clock += 10 * MIN;
    const out = (await runTick(w, s, { live: true })).stdout;
    assert.match(out, /session-finished Acme\/x#1 ci #1: the PR is no longer open; session term_new1 is gone/);
  });

  it("uses the head sha in the brief", async () => {
    const { w, s } = setup(CI_PR);
    await runTick(w, s, { live: true });
    assert.match(w.sent[0] ?? "", new RegExp(`head \`${HEAD.slice(0, 12)}\``));
  });
});

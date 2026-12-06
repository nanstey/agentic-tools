import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Answer, Judge, Question } from "../../../../lib/system-one.ts";
import { makeAct, makeVerify } from "../scripts/actions.ts";
import { loadTemplates, makeAgentFlow } from "../scripts/agents.ts";
import { SKILL_DIR } from "../scripts/config.ts";
import { IDLE_CHECK_VERSION, IDLE_PARK_CEILING_MS, IDLE_QUESTION, idleVerdict, type IdleLabel } from "../scripts/core/idle-check.ts";
import type { Store } from "../scripts/store.ts";
import { recover, renderStatus, status } from "../scripts/commands.ts";
import { tick } from "../scripts/tick.ts";
import { prResponse, run, ok } from "./fixtures.ts";
import { cfg, fakeTickDeps, MIN, T0, tempStore, world, type World } from "./state-helpers.ts";

const TEMPLATES = loadTemplates(join(SKILL_DIR, "templates", "briefs"));
const WT = "repo1::/w/x1";
const KEY = "Acme/x#1";
const JOB = "https://github.com/Acme/x/actions/runs/42/job/777";
const CI_PR = prResponse({ decision: null, checks: [ok("lint"), run("test", "COMPLETED", "FAILURE", JOB)] });
const wtRow = { id: WT, path: "/w/x1", branch: "refs/heads/feature", projectId: "github:Acme/x", linkedPR: 1 };
const term = (handle: string, tab: string, lastOutputAt: number | null = null) => ({ handle, worktreeId: WT, tabId: tab, leafId: "l", agentIdentity: "pi", lastOutputAt });
const agent = (state: string, updatedAt: number, last: string | null = null) => ({
  orcaSessionId: "s1", kind: "terminal", agent: "pi", state, worktreeId: WT, paneKey: "t1:l", lastAssistantMessage: last, updatedAt,
});
const events = (s: Store) => s.readEventsFrom(0).events.map((e) => `${e.type}${e.dispatchId !== null ? ` #${e.dispatchId}` : ""}${e.sessionHandle ? ` ${e.sessionHandle}` : ""}: ${e.detail ?? ""}`);

const choice = (label: IdleLabel, confidence: number): Answer => ({ type: "choice", choice: label, confidence, probabilities: { [label]: confidence } });

/** The six last messages from the System One report's sanity check, with the answers Jev gave. */
const CASES: { message: string; answer: Answer; act: "ask" | "ladder"; label: IdleLabel }[] = [
  { message: "Pushed a fix for the failing test in abc1234 and replied to the review thread.", answer: choice("finished", 0.99), act: "ask", label: "finished" },
  { message: "Should I drop the deprecated flag or keep it behind a config option? I need your call before I change the API.", answer: choice("needs_input", 0.99), act: "ask", label: "needs_input" },
  { message: "I cannot run the tests: the npm registry returns 503 and the package cannot be installed. Waiting for the outage to end.", answer: choice("blocked_external", 0.99), act: "ask", label: "blocked_external" },
  { message: "Read the CI log. Plan: 1) fix the type error in scan.ts 2) update the fixture 3) push.", answer: choice("incomplete", 0.99), act: "ladder", label: "incomplete" },
  { message: "This PR depends on #41, which must merge first; nothing to do here until then.", answer: choice("blocked_external", 0.99), act: "ask", label: "blocked_external" },
  {
    message: "blocked: needs a coordinator with Agent-tool dispatch",
    answer: { type: "choice", choice: "needs_input", confidence: 0.33, probabilities: { needs_input: 0.5, blocked_external: 0.47, finished: 0.02, incomplete: 0.01 } },
    act: "ladder",
    label: "needs_input",
  },
];

/** A judge that answers by last message and records every call. */
function fakeJudge(answers: Record<string, Answer | null>): Judge & { calls: { state: unknown; questions: Record<string, Question> }[] } {
  const calls: { state: unknown; questions: Record<string, Question> }[] = [];
  return {
    calls,
    async ask(state, questions) {
      // The ci brief asks its own failure-cause question; only the idle check is under test.
      if (!questions.idle) return null;
      calls.push({ state, questions });
      const a = answers[(state as { last_message: string }).last_message];
      return a ? { idle: a } : null;
    },
  };
}

function setup(): { w: World; s: Store } {
  return {
    w: world({ prs: { [KEY]: CI_PR }, worktrees: [wtRow], logs: { "777": "test\tRun\t2026-01-12T17:00:00.0Z FAIL src/a.test.ts\n" }, terminals: { [WT]: [term("term_a", "t1", T0 - 60 * MIN)] }, agents: [agent("done", T0 - 60 * MIN)] }),
    s: tempStore(),
  };
}

async function runTick(w: World, s: Store, judge: Judge | undefined, live = true) {
  const deps = { ...fakeTickDeps(w), ...(judge ? { judge } : {}) };
  const c = cfg({ maxAttempts: 2 });
  const flow = makeAgentFlow(deps, s, c, TEMPLATES);
  const safe = makeAct(deps, s);
  return tick(deps, s, c, { dryRun: true, dispatchDryRun: !live }, {
    monitor: flow.monitor,
    verify: makeVerify(false),
    act: async (...a) => {
      await safe(...a);
      await flow.act(...a);
    },
  });
}

/** Brief an idle session, then let it go idle again with `last`. */
async function briefedThenIdle(w: World, s: Store, judge: Judge | undefined, last: string) {
  await runTick(w, s, judge);
  assert.deepEqual(w.effects, ["send term_a"]);
  w.clock += 10 * MIN;
  w.agents = [agent("done", w.clock - MIN, last)];
  return (await runTick(w, s, judge)).stdout;
}

describe("idle-session check: gate", () => {
  it("acts on the report's six messages only at confidence >= 0.8 and never on incomplete", () => {
    for (const c of CASES) {
      const v = idleVerdict(c.answer);
      assert.equal(v.act, c.act, c.message);
      assert.equal(v.label, c.label, c.message);
    }
    assert.match((idleVerdict(choice("finished", 0.95)) as { why: string }).why, /agent reports done but the PR did not change/);
    assert.deepEqual(idleVerdict(null), { act: "ladder", label: null, confidence: null });
    assert.deepEqual(idleVerdict({ type: "noul", noul: 1 }), { act: "ladder", label: null, confidence: null });
    assert.equal(idleVerdict(choice("needs_input", 0.8)).act, "ask");
    assert.equal(idleVerdict(choice("needs_input", 0.79)).act, "ladder");
  });

  it("asks the report's question with the four labels", () => {
    assert.equal(IDLE_QUESTION.type, "choice");
    assert.deepEqual(Object.keys(IDLE_QUESTION.criteria as Record<string, string>), ["finished", "needs_input", "blocked_external", "incomplete"]);
  });
});

describe("idle-session check: monitor", () => {
  it("parks a session that waits on a person: needs-decision once, no nudge, no stale, lease kept", async () => {
    const { w, s } = setup();
    const msg = CASES[1]?.message ?? "";
    const judge = fakeJudge({ [msg]: CASES[1]?.answer ?? null });
    const out = await briefedThenIdle(w, s, judge, msg);
    assert.match(out, /needs-decision Acme\/x#1 ci #1: agent is waiting for input from a person \(idle-check v1: needs_input 0\.99\); prflow will not nudge or retry/);
    assert.deepEqual(w.effects, ["send term_a"]);
    assert.equal(s.dispatch(1)?.nudgedAt, null);
    assert.deepEqual(judge.calls[0]?.state, { brief_kind: "ci", pr_unchanged_since_brief: true, last_message: msg });
    const row = s.ledger(KEY).find((r) => r.ref?.startsWith("idle-check:"));
    assert.equal(row?.outcome, "needs-decision");
    assert.match(row?.detail ?? "", new RegExp(`^${IDLE_CHECK_VERSION}: needs_input 0\\.99`));

    // Past the lease with the same idle state: judged once, still open, said once.
    for (let i = 0; i < 3; i++) {
      w.clock += 30 * MIN;
      await runTick(w, s, judge);
    }
    assert.equal(judge.calls.length, 1);
    assert.equal(s.dispatch(1)?.state, "working");
    assert.deepEqual(w.effects, ["send term_a"]);
    assert.equal(events(s).filter((e) => e.startsWith("needs-decision")).length, 1);
    assert.equal(events(s).filter((e) => e.startsWith("session-stale")).length, 0);
  });

  it("parks for at most the 24h ceiling, then resumes the nudge ladder for the rest of the attempt", async () => {
    assert.equal(IDLE_PARK_CEILING_MS, 24 * 60 * MIN);
    const { w, s } = setup();
    const msg = CASES[1]?.message ?? "";
    const judge = fakeJudge({ [msg]: CASES[1]?.answer ?? null });
    const out = await briefedThenIdle(w, s, judge, msg);
    const parkedAt = w.clock;
    assert.match(out, /or the 24h ceiling at 2026-01-13 17:10Z, then resumes the nudge ladder/);
    assert.match(s.ledger(KEY).find((r) => r.outcome === "needs-decision")?.detail ?? "", /; ceiling 2026-01-13T17:10:00.000Z$/);

    // Just before the ceiling: still parked, lease kept, no nudge.
    w.clock = parkedAt + IDLE_PARK_CEILING_MS - MIN;
    await runTick(w, s, judge);
    assert.equal(s.dispatch(1)?.state, "working");
    assert.equal(s.dispatch(1)?.nudgedAt, null);
    assert.deepEqual(w.effects, ["send term_a"]);

    // At the ceiling: the ladder nudges, without asking the judge again.
    w.clock = parkedAt + IDLE_PARK_CEILING_MS;
    const nudged = (await runTick(w, s, judge)).stdout;
    assert.match(nudged, /nudged Acme\/x#1 ci #1: idle with ci unfinished/);
    assert.deepEqual(w.effects, ["send term_a", "send term_a"]);

    // Idle again with the same question: no second park in this attempt; stale and a fresh session.
    w.clock += 10 * MIN;
    w.agents = [agent("done", w.clock - MIN, msg)];
    const st = (await runTick(w, s, judge)).stdout;
    assert.match(st, /session-stale Acme\/x#1 ci #1: idle again after a nudge with the work unfinished/);
    assert.equal(judge.calls.length, 1);
    assert.equal(events(s).filter((e) => e.startsWith("needs-decision")).length, 1);
  });

  it("asks when the agent says it finished but the PR did not change, for one lease, then nudges", async () => {
    const { w, s } = setup();
    const msg = CASES[0]?.message ?? "";
    const judge = fakeJudge({ [msg]: CASES[0]?.answer ?? null });
    const out = await briefedThenIdle(w, s, judge, msg);
    const lease = cfg({ maxAttempts: 2 }).rails.leaseMinutes * MIN;
    const end = new Date(w.clock + lease).toISOString();
    assert.match(out, new RegExp(`needs-decision Acme/x#1 ci #1: agent reports done but the PR did not change \\(idle-check v1: finished 0\\.99\\); .*or one lease, until ${end.slice(0, 16).replace("T", " ")}Z, then resumes the nudge ladder`));
    assert.match(out, /\| waiting on you until /);
    assert.deepEqual(w.effects, ["send term_a"]);
    const parkedAt = w.clock;

    w.clock = parkedAt + lease - MIN;
    await runTick(w, s, judge);
    assert.equal(s.dispatch(1)?.nudgedAt, null);
    assert.deepEqual(w.effects, ["send term_a"]);

    w.clock = parkedAt + lease;
    const nudged = (await runTick(w, s, judge)).stdout;
    assert.match(nudged, /nudged Acme\/x#1 ci #1: idle with ci unfinished/);
    assert.deepEqual(w.effects, ["send term_a", "send term_a"]);
    assert.equal(judge.calls.length, 1);
  });

  it("a second park within the ceiling keeps the first park's end", async () => {
    const { w, s } = setup();
    const ask = CASES[1]?.message ?? "";
    const again = "I still need your call: drop the deprecated flag, or keep it behind a config option?";
    const judge = fakeJudge({ [ask]: CASES[1]?.answer ?? null, [again]: choice("needs_input", 0.95) });
    await briefedThenIdle(w, s, judge, ask);
    const parkedAt = w.clock;
    const end = new Date(parkedAt + IDLE_PARK_CEILING_MS).toISOString();

    // New activity 15 minutes in, then idle with the same kind of question: parked again, same end.
    w.clock += 15 * MIN;
    w.agents = [agent("working", w.clock - MIN, ask)];
    await runTick(w, s, judge);
    w.clock += 10 * MIN;
    w.agents = [agent("done", w.clock - MIN, again)];
    const out = (await runTick(w, s, judge)).stdout;
    assert.equal(judge.calls.length, 2, events(s).join("\n"));
    assert.equal(events(s).filter((e) => e.startsWith("needs-decision")).length, 2);
    assert.match(out, new RegExp(`ceiling at ${end.slice(0, 16).replace("T", " ")}Z`), events(s).join("\n"));
    assert.match(s.ledger(KEY).filter((r) => r.outcome === "needs-decision").at(-1)?.detail ?? "", new RegExp(`; ceiling ${end.replace(/\./g, "\\.")}$`));
    assert.match(renderStatus(status(s, w.clock)), new RegExp(`\\| waiting on you until ${end.slice(0, 16).replace("T", " ")}Z \\|`));

    // Ticks keep the park; at the first park's ceiling the ladder nudges.
    while (w.clock < parkedAt + IDLE_PARK_CEILING_MS - 30 * MIN) {
      w.clock += 30 * MIN;
      await runTick(w, s, judge);
    }
    assert.equal(s.dispatch(1)?.nudgedAt, null);
    w.clock = parkedAt + IDLE_PARK_CEILING_MS;
    const nudged = (await runTick(w, s, judge)).stdout;
    assert.match(nudged, /nudged Acme\/x#1 ci #1/);
    assert.doesNotMatch(nudged, /waiting on you/);
    assert.equal(status(s, w.clock).openDispatches[0]?.parkedUntil, null);
    assert.equal(judge.calls.length, 2);
  });

  it("prflow recover after a park starts a fresh attempt that can park again", async () => {
    const { w, s } = setup();
    const ask = CASES[1]?.message ?? "";
    const judge = fakeJudge({ [ask]: CASES[1]?.answer ?? null });
    await briefedThenIdle(w, s, judge, ask);
    assert.equal(s.dispatch(1)?.attempts, 1);

    // Past the first attempt's ceiling, the user recovers it by hand.
    w.clock += IDLE_PARK_CEILING_MS + 60 * MIN;
    recover(s, w.clock, 1);
    await runTick(w, s, judge);
    assert.equal(s.dispatch(1)?.attempts, 1);
    const sends = w.effects.length;
    assert.ok(sends > 1, `retry briefed a session: ${w.effects.join(", ")}`);

    // The retry idles with the same question: judged and parked again, not nudged.
    w.clock += 10 * MIN;
    w.agents = [{ ...agent("done", w.clock - MIN, ask), orcaSessionId: "s2", paneKey: "tab1:l" }];
    const out = (await runTick(w, s, judge)).stdout;
    assert.equal(judge.calls.length, 2, `${w.effects.join(", ")}\n${events(s).join("\n")}`);
    assert.match(out, /needs-decision Acme\/x#1 ci #1: agent is waiting for input from a person/);
    assert.doesNotMatch(out, /nudged/);
    assert.equal(w.effects.length, sends);
  });

  it("a low-confidence or incomplete answer keeps the nudge, recorded in the ledger", async () => {
    for (const c of [CASES[3], CASES[5]]) {
      const { w, s } = setup();
      const out = await briefedThenIdle(w, s, fakeJudge({ [c?.message ?? ""]: c?.answer ?? null }), c?.message ?? "");
      assert.match(out, /nudged Acme\/x#1 ci #1: idle with ci unfinished/);
      assert.doesNotMatch(out, /needs-decision/);
      assert.deepEqual(w.effects, ["send term_a", "send term_a"]);
      assert.match(s.ledger(KEY).find((r) => r.outcome === "idle-check")?.detail ?? "", /^idle-check v1: .*; nudge ladder$/);
    }
  });

  it("idle again after a nudge with an outside blocker: needs-decision instead of stale and a retry", async () => {
    const { w, s } = setup();
    const judge = fakeJudge({ [CASES[2]?.message ?? ""]: CASES[2]?.answer ?? null });
    await briefedThenIdle(w, s, judge, "Looking at it");
    assert.equal(w.effects.length, 2);
    w.clock += 10 * MIN;
    w.agents = [agent("done", w.clock - MIN, CASES[2]?.message ?? "")];
    const out = (await runTick(w, s, judge)).stdout;
    assert.match(out, /needs-decision Acme\/x#1 ci #1: agent reports it is blocked by something outside its control \(idle-check v1: blocked_external 0\.99\)/);
    assert.doesNotMatch(out, /session-stale/);
    assert.equal(s.dispatch(1)?.state, "working");
    assert.equal(w.effects.length, 2);
  });

  it("new activity after a park is judged again", async () => {
    const { w, s } = setup();
    const ask = CASES[1]?.message ?? "";
    const judge = fakeJudge({ [ask]: CASES[1]?.answer ?? null });
    await briefedThenIdle(w, s, judge, ask);
    w.clock += 10 * MIN;
    w.agents = [agent("done", w.clock - MIN, "Thanks, continuing with the second step now.")];
    const out = (await runTick(w, s, judge)).stdout;
    assert.equal(judge.calls.length, 2);
    assert.match(out, /nudged Acme\/x#1 ci #1/);
  });

  it("no judge, a null answer, or an empty last message: the ladder exactly as before", async () => {
    for (const judge of [undefined, fakeJudge({})]) {
      const { w, s } = setup();
      const out = await briefedThenIdle(w, s, judge, "I looked but stopped");
      assert.match(out, /nudged Acme\/x#1 ci #1: idle with ci unfinished; last message: I looked but stopped/);
      assert.equal(s.ledger(KEY).filter((r) => r.ref?.startsWith("idle-check:")).length, 0);
    }
    const { w, s } = setup();
    const judge = fakeJudge({});
    const out = await briefedThenIdle(w, s, judge, "   ");
    assert.match(out, /nudged Acme\/x#1 ci #1/);
    assert.equal(judge.calls.length, 0);
  });

  it("dispatch dry run announces the label once and changes nothing", async () => {
    const { w, s } = setup();
    const msg = CASES[1]?.message ?? "";
    const judge = fakeJudge({ [msg]: CASES[1]?.answer ?? null });
    await runTick(w, s, judge);
    w.clock += 10 * MIN;
    w.agents = [agent("done", w.clock - MIN, msg)];
    const out = (await runTick(w, s, judge, false)).stdout;
    assert.match(out, /dry-run Acme\/x#1 ci: idle session term_a: idle-check v1: needs_input 0\.99; would ask the user \(agent is waiting for input from a person\) instead of the nudge or retry/);
    assert.doesNotMatch(out, /needs-decision/);
    assert.equal(s.dispatch(1)?.nudgedAt, null);
    await runTick(w, s, judge, false);
    assert.equal(judge.calls.length, 1);
    assert.equal(events(s).filter((e) => e.startsWith("dry-run")).length, 1);
  });
});

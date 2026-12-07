import assert from "node:assert/strict";
import test from "node:test";
import { BY_HAND, composeFeed, decideAlerts, demote, failureOf, filterRepeats, gapLine, MAX_PENDING, nextPending, pickWaiting, planReplay, pruneList, readDispatches, renderFeed, REPEAT_WINDOW_MS, runOutcome, stamp, type PendingFeed, type RunRecord, type ToolRun, type WaitingBrief } from "../scripts/core.ts";

const run = (over: Partial<ToolRun>): ToolRun => ({ name: "prflow watch", exitCode: 0, stdout: "", stderr: "", timedOut: false, outPath: "/s/w.out", errPath: "/s/w.err", ...over });
const AT = new Date("2026-11-20T20:30:00.000Z");

test("stamp sorts by time and has no colons", () => {
  assert.equal(stamp(AT), "2026-11-20T20-30-00-000Z");
});

test("empty tool output and no failures make an empty feed", () => {
  assert.equal(composeFeed({ at: AT, runs: [run({ name: "repo-sync" }), run({})], due: [], failures: [] }), "");
  assert.equal(composeFeed({ at: AT, runs: [run({ stdout: "  \n" })], due: [], failures: [] }), "");
});

test("non-empty output becomes a section under a timestamped header", () => {
  const feed = composeFeed({ at: AT, runs: [run({ name: "repo-sync", stdout: "pulled 2\n" }), run({ stdout: "## Needs you\n- x\n" })], due: [], failures: [] });
  assert.match(feed, /^# orca-orchestrator feed 2026-11-20T20:30:00.000Z\n/);
  assert.match(feed, /## repo-sync\n\npulled 2\n\n## prflow watch\n\n## Needs you\n- x\n$/);
});

test("output of a failed run is left to the failure entry", () => {
  const feed = composeFeed({ at: AT, runs: [run({ exitCode: 1, stdout: "partial" })], due: [], failures: [] });
  assert.equal(feed, "");
});

test("failureOf covers exit codes, timeouts, and spawn errors", () => {
  assert.equal(failureOf(run({})), null);
  const exit = failureOf(run({ exitCode: 1, stderr: "warn: gh failed\nmore\n" }));
  assert.equal(exit?.signature, "prflow watch|exit 1|warn: gh failed");
  assert.match(exit?.text ?? "", /^- prflow watch exited 1\. Full errors: \/s\/w\.err\n  warn: gh failed\n  more$/);
  assert.match(failureOf(run({ exitCode: null, timedOut: true }))?.text ?? "", /still running at the precheck deadline; it was left to finish/);
  assert.match(failureOf(run({ exitCode: null, error: "spawn ENOENT" }))?.text ?? "", /could not start: spawn ENOENT/);
});

test("a failure is a feed entry", () => {
  const f = failureOf(run({ exitCode: 1, stderr: "boom" }));
  assert.ok(f);
  assert.match(composeFeed({ at: AT, runs: [], due: [], failures: [f] }), /## Failures \(1\)\n\n- prflow watch exited 1/);
});

test("filterRepeats reports a repeat only after the window and forgets fixed failures", () => {
  const f = { signature: "a", text: "- a" };
  const first = filterRepeats([f], {}, 1000);
  assert.deepEqual(first.report, [f]);
  const again = filterRepeats([f], first.memory, 1000 + REPEAT_WINDOW_MS - 1);
  assert.deepEqual(again.report, []);
  assert.deepEqual(again.memory, { a: 1000 });
  assert.deepEqual(filterRepeats([f], again.memory, 1000 + REPEAT_WINDOW_MS).report, [f]);
  const fixed = filterRepeats([], first.memory, 2000);
  assert.deepEqual(fixed.memory, {});
  assert.deepEqual(filterRepeats([f], fixed.memory, 3000).report, [f]);
});

test("readDispatches: lapsed leases are due, planned briefs with a live or no lease are waiting", () => {
  const now = 10_000;
  const json = JSON.stringify({
    openDispatches: [
      { id: 1, item: "a/b#1", kind: "ci", state: "launched", sessionHandle: "term_1", leaseUntil: now + 1 },
      { id: 2, item: "a/b#2", kind: "comments", state: "launched", sessionHandle: "term_2", leaseUntil: now },
      { id: 3, item: "a/b#3", kind: "behind", state: "planned", sessionHandle: null, leaseUntil: null, attempts: 1 },
      { id: 4, item: "a/b#4", kind: "ci", state: "planned", sessionHandle: null, leaseUntil: now + 1, attempts: 2, delivery: { deliverable: false, why: "Pi session term_x is working" } },
      { id: 5, item: "a/b#5", kind: "ci", state: "planned", sessionHandle: null, leaseUntil: now - 1, attempts: 1 },
    ],
  });
  const d = readDispatches(json, now);
  assert.deepEqual(d.due.map((x) => x.id), [2, 5]);
  assert.deepEqual(d.waiting.map((x) => [x.id, x.attempts, x.delivery.deliverable]), [[3, 1, null], [4, 2, false]]);
  assert.equal(d.waiting[0]?.delivery.why, "prflow gave no delivery check");
  assert.throws(() => readDispatches("{}", now), /no openDispatches/);
  const feed = composeFeed({ at: AT, runs: [], due: d.due, failures: [] });
  assert.match(feed, /## prflow dispatches due \(2\)/);
  assert.match(feed, /- a\/b#5 ci #5 \| planned \| session none \| lease expired/);
  assert.match(feed, /run `prflow tick` in this run/);
});

const brief = (deliverable: boolean | null, over: Partial<WaitingBrief> = {}): WaitingBrief => ({
  id: 7, item: "a/b#1", kind: "ci", state: "planned", sessionHandle: null, leaseUntil: null, attempts: 1, delivery: { deliverable, why: deliverable ? "next tick messages Pi session term_a" : "Pi session term_a is working" }, ...over,
});

test("pickWaiting starts a run for a new brief, once when it becomes deliverable, and hourly while it stays so", () => {
  const MIN = 60_000;
  const reasons = (r: ReturnType<typeof pickWaiting>) => r.report.map((x) => x.reason);
  let r = pickWaiting([brief(false)], {}, 0);
  assert.deepEqual(reasons(r), ["new"]);
  r = pickWaiting([brief(false)], r.memory, 10 * MIN);
  assert.deepEqual(reasons(r), [], "still busy: silent");
  r = pickWaiting([brief(false)], r.memory, 24 * 60 * MIN);
  assert.deepEqual(reasons(r), [], "a busy wait never repeats; prflow flips it to deliverable");
  r = pickWaiting([brief(true)], r.memory, 24 * 60 * MIN + 10 * MIN);
  assert.deepEqual(reasons(r), ["deliverable"]);
  const at = 24 * 60 * MIN + 10 * MIN;
  r = pickWaiting([brief(true)], r.memory, at + 10 * MIN);
  assert.deepEqual(reasons(r), [], "not delivered yet: wait for the window");
  r = pickWaiting([brief(true)], r.memory, at + REPEAT_WINDOW_MS);
  assert.deepEqual(reasons(r), ["still waiting"]);
  r = pickWaiting([brief(false)], r.memory, at + REPEAT_WINDOW_MS + 10 * MIN);
  r = pickWaiting([brief(true)], r.memory, at + REPEAT_WINDOW_MS + 20 * MIN);
  assert.deepEqual(reasons(r), ["deliverable"], "idle again after busy");
  assert.deepEqual(reasons(pickWaiting([brief(true, { attempts: 2 })], r.memory, at)), ["new"], "a new attempt is new");
  assert.deepEqual(pickWaiting([], r.memory, at).memory, {}, "delivered briefs are forgotten");
});

test("pickWaiting repeats an unknown delivery hourly", () => {
  let r = pickWaiting([brief(null)], {}, 0);
  assert.equal(r.report.length, 1);
  r = pickWaiting([brief(null)], r.memory, REPEAT_WINDOW_MS - 1);
  assert.equal(r.report.length, 0);
  assert.deepEqual(pickWaiting([brief(null)], r.memory, REPEAT_WINDOW_MS).report.map((x) => x.reason), ["still waiting"]);
});

test("waiting briefs are a feed section", () => {
  const feed = composeFeed({ at: AT, runs: [], due: [], waiting: [{ brief: brief(true), reason: "deliverable" }, { brief: brief(false, { id: 8 }), reason: "new" }], failures: [] });
  assert.match(feed, /## prflow briefs waiting \(2\)\n\n- a\/b#1 ci #7 \| brief waiting \(deliverable\) \| attempt 1 \| next tick messages Pi session term_a\n- a\/b#1 ci #8 \| brief waiting \(new\) \| attempt 1 \| waits: Pi session term_a is working/);
  assert.match(feed, /run `prflow tick` in this run to deliver them/);
});

test("pruneList keeps the newest entries", () => {
  assert.deepEqual(pruneList(["c", "a", "b"], 2), ["a"]);
  assert.deepEqual(pruneList(["a"], 5), []);
});

const T = { runTimeoutMs: 30 * 60_000, graceMs: 5 * 60_000 };
const NOW = AT.getTime();
const rec = (path: string, status: string, error: string | null = null): RunRecord => ({ title: "run 7", status, error, precheckResult: { stdout: `${path}\n` } });

test("runOutcome reads Orca's run for the feed path", () => {
  const shown = { path: "/f/a.txt", at: NOW - 10 * 60_000 };
  assert.equal(runOutcome(shown, [rec("/f/a.txt", "completed")], NOW, T).state, "done");
  assert.deepEqual(runOutcome(shown, [rec("/f/a.txt", "completed", "Run cancelled.")], NOW, T), { state: "failed", why: "completed: Run cancelled.", title: "run 7" });
  assert.deepEqual(runOutcome(shown, [rec("/f/a.txt", "dispatch_failed", "The agent is not signed in.")], NOW, T), { state: "failed", why: "dispatch_failed: The agent is not signed in.", title: "run 7" });
  assert.equal(runOutcome(shown, [rec("/f/a.txt", "dispatched")], NOW, T).state, "in flight");
  assert.equal(runOutcome({ ...shown, at: NOW - 31 * 60_000 }, [rec("/f/a.txt", "dispatched")], NOW, T).why, "still dispatched after 30 minutes");
  assert.equal(runOutcome({ ...shown, at: NOW - 60_000 }, [], NOW, T).state, "in flight", "no run yet inside the grace");
  assert.equal(runOutcome(shown, [rec("/f/other.txt", "completed")], NOW, T).why, "Orca started no run from this feed");
  assert.equal(runOutcome(shown, null, NOW, T).state, "in flight");
  assert.equal(runOutcome({ path: BY_HAND, at: 0 }, null, NOW, T).state, "done");
});

test("planReplay: done feeds are dropped, in-flight feeds wait, the rest replay; the replay is capped", () => {
  const e = (path: string, at = NOW - 20 * 60_000): PendingFeed => ({ at, text: `## prflow watch\n\n${path}`, shownIn: [{ path, at }] });
  const plan = planReplay({ entries: [e("/f/done"), e("/f/fly"), e("/f/fail")] }, [rec("/f/done", "completed"), rec("/f/fly", "dispatching"), rec("/f/fail", "dispatch_failed", "x")], NOW, T);
  assert.equal(plan.completed, true);
  assert.deepEqual(plan.waiting.map((x) => x.shownIn[0]?.path), ["/f/fly"]);
  assert.deepEqual(plan.replay.map((x) => x.shownIn[0]?.path), ["/f/fail"]);
  const next = nextPending(plan, "## repo-sync\n\npulled", "/f/new", NOW);
  assert.deepEqual(next.entries.map((x) => x.shownIn.map((s) => s.path)), [["/f/fly"], ["/f/fail", "/f/new"], ["/f/new"]]);
  assert.deepEqual(nextPending(plan, "own", BY_HAND, NOW).entries.map((x) => x.shownIn[0]?.path), ["/f/fly"]);
  const many = planReplay({ entries: Array.from({ length: MAX_PENDING + 3 }, (_, i) => e(`/f/${i}`, NOW - 60 * 60_000 + i)) }, [], NOW, T);
  assert.equal(many.dropped, 3);
  assert.equal(many.replay.length, MAX_PENDING);
  assert.equal(many.replay[0]?.shownIn[0]?.path, "/f/3", "the oldest are dropped");
  const flying = Array.from({ length: 2 }, (_, i) => e(`/f/fly${i}`, NOW - 60_000));
  const mixed = planReplay({ entries: [...flying, ...Array.from({ length: MAX_PENDING }, (_, i) => e(`/f/${i}`, NOW - 60 * 60_000 + i))] }, flying.map((x) => rec(x.shownIn[0]?.path ?? "", "dispatched")), NOW, T);
  assert.equal(mixed.waiting.length, 2, "in-flight feeds are kept");
  assert.equal(mixed.dropped, 2, "the drop count is what was removed");
  assert.equal(mixed.replay.length + mixed.waiting.length, MAX_PENDING);
});

test("renderFeed puts health first and nests replayed sections", () => {
  assert.equal(renderFeed(AT, { sections: [] }), "");
  const feed = renderFeed(AT, { health: ["- run failed"], sections: ["## repo-sync\n\npulled"], replay: [{ at: NOW, text: "## prflow watch\n\n## Ready\n- a/b#1", shownIn: [] }] });
  assert.match(feed, /^# orca-orchestrator feed .*\n\n## Orchestrator health \(1\)\n\n- run failed\n\n## repo-sync\n\npulled\n\n## Not handled by an earlier run \(1\)/);
  assert.match(feed, /### Feed 2026-11-20T20:30:00\.000Z\n\n#### prflow watch\n\n#### Ready\n- a\/b#1\n$/);
  assert.equal(demote("# a\nx #b\n## c"), "### a\nx #b\n#### c");
});

test("gapLine reports a gap longer than the stale window", () => {
  assert.equal(gapLine(undefined, NOW), null);
  assert.equal(gapLine(NOW - 90 * 60_000, NOW), null);
  assert.match(gapLine(NOW - 125 * 60_000, NOW) ?? "", /\(2h 5m\)/);
});

test("decideAlerts: first failure at once, repeats hourly, recovery once", () => {
  const failed = (why: string) => ({ replay: [], waiting: [], completed: false, dropped: 0, failed: [{ shown: { path: "/f", at: 0 }, outcome: { state: "failed" as const, why } }] });
  const a = decideAlerts({ alerts: {} }, { plan: failed("dispatch_failed: x"), precheckOk: true }, NOW);
  assert.equal(a.alerts.length, 1);
  const b = decideAlerts(a.health, { plan: failed("dispatch_failed: x"), precheckOk: true }, NOW + 10 * 60_000);
  assert.equal(b.alerts.length, 0);
  const c = decideAlerts(b.health, { plan: failed("dispatch_failed: y"), precheckOk: true }, NOW + 20 * 60_000);
  assert.equal(c.alerts.length, 1, "a different failure alerts at once");
  const d = decideAlerts(c.health, { plan: failed("dispatch_failed: x"), precheckOk: true }, NOW + REPEAT_WINDOW_MS);
  assert.equal(d.alerts.length, 1, "the same failure an hour later alerts again");
  const e = decideAlerts(d.health, { plan: { ...failed("z"), failed: [], completed: true }, precheckOk: true }, NOW + REPEAT_WINDOW_MS + 1);
  assert.deepEqual(e.alerts.map((x) => x.title), ["Orca orchestrator recovered"]);
  assert.deepEqual(e.health.alerts, {});
  assert.equal(decideAlerts(e.health, { plan: { ...failed("z"), failed: [], completed: true }, precheckOk: true }, NOW).alerts.length, 0);
});

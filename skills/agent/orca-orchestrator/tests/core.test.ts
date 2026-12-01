import assert from "node:assert/strict";
import test from "node:test";
import { composeFeed, failureOf, filterRepeats, pickWaiting, pruneList, readDispatches, REPEAT_WINDOW_MS, stamp, type ToolRun, type WaitingBrief } from "../scripts/core.ts";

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

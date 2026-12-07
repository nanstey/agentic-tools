import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Alert, RunRecord } from "../scripts/core.ts";
import { EXIT, parseOptions, tick, type Options } from "../scripts/tick.ts";

const TICK = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "tick.ts");

/** A fake tool: prints FAKE_<TOOL>_OUT, writes FAKE_<TOOL>_ERR to stderr, exits FAKE_<TOOL>_EXIT, logs its argv. */
const FAKE = `
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const tool = process.argv[1].includes("prflow") ? (args[0] === "status" ? "STATUS" : "WATCH") : "SYNC";
appendFileSync(process.env.FAKE_LOG, JSON.stringify([tool, ...args]) + "\\n");
const e = (k) => process.env["FAKE_" + tool + "_" + k];
const go = () => {
  if (e("REPLACE_LOCK")) writeFileSync(e("REPLACE_LOCK"), e("REPLACEMENT"));
  if (e("OUT")) process.stdout.write(e("OUT"));
  if (e("ERR")) process.stderr.write(e("ERR"));
  process.exit(Number(e("EXIT") ?? 0));
};
const sleep = Number(e("SLEEP") ?? 0);
sleep ? setTimeout(go, sleep) : go();
`;

function world(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "orca-orch-"));
  const prflow = join(dir, "prflow.mjs");
  const repoSync = join(dir, "repo-sync.mjs");
  writeFileSync(prflow, FAKE);
  writeFileSync(repoSync, FAKE);
  const log = join(dir, "calls.log");
  appendFileSync(log, "");
  let now = Date.parse("2026-11-20T20:30:00.000Z");
  /** Feed paths the precheck printed, in order: Orca starts one run from each. */
  const printed: string[] = [];
  /** Orca's record of the run started from a printed feed; default completed. `null`: no run. */
  const runFor = new Map<string, RunRecord | null>();
  const alerts: Alert[] = [];
  let history: "ok" | "broken" = "ok";
  let historyCalls = 0;
  const opts: Options = {
    stateDir: join(dir, "state"),
    keep: 3,
    timeoutMs: 5000,
    watchName: "orca-orchestrator",
    prflow,
    repoSync,
    node: process.execPath,
    env: { ...process.env, FAKE_LOG: log, FAKE_STATUS_OUT: '{"openDispatches":[]}', ...env },
    now: () => now,
    runTimeoutMs: 30 * 60 * 1000,
    graceMs: 5 * 60 * 1000,
    staleMs: 90 * 60 * 1000,
    byHand: false,
    orcaRuns: async () => {
      historyCalls++;
      if (history === "broken") throw new Error("orca-ide automations runs: runtime unreachable");
      return printed
        .map((path, i) => (runFor.has(path) ? runFor.get(path) : { title: `run ${i + 1}`, status: "completed", error: null, precheckResult: { stdout: `${path}\n` } }))
        .filter((r): r is RunRecord => r !== null && r !== undefined)
        .reverse();
    },
    notify: async (a) => {
      alerts.push(a);
    },
  };
  let out = "";
  let err = "";
  const go = async (over: Partial<Options> = {}) => {
    out = "";
    err = "";
    const code = await tick({ ...opts, ...over }, (s) => { out += s; }, (s) => { err += s; });
    if (code === EXIT.feed && !(over.byHand ?? opts.byHand)) printed.push(out.trim());
    now += 15 * 60 * 1000;
    return code;
  };
  /** Make the run Orca started from the last printed feed end this way. */
  const lastRun = (r: Partial<RunRecord> | null) => {
    const path = printed.at(-1) ?? "";
    runFor.set(path, r === null ? null : { title: `run ${printed.length}`, status: "completed", error: null, precheckResult: { stdout: `${path}\n` }, ...r });
  };
  const advance = (ms: number) => {
    now += ms;
  };
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  return {
    dir,
    opts,
    go,
    out: () => out,
    err: () => err,
    calls,
    lastRun,
    advance,
    alerts,
    breakHistory: (broken: boolean) => {
      history = broken ? "broken" : "ok";
    },
    historyCalls: () => historyCalls,
    feed: () => readFileSync(out.trim(), "utf8"),
  };
}

test("nothing to read exits 1 and writes no feed", async () => {
  const w = world();
  assert.equal(await w.go(), EXIT.empty);
  assert.equal(w.out(), "");
  assert.deepEqual(readdirSync(join(w.opts.stateDir, "feed")), []);
  assert.equal(existsSync(join(w.opts.stateDir, "latest.txt")), false);
  assert.equal(existsSync(join(w.opts.stateDir, "lock")), false);
  const calls = w.calls().sort();
  assert.deepEqual(calls, [
    ["STATUS", "status", "--format", "json", "--sessions"],
    ["SYNC", "run"],
    ["WATCH", "watch", "--name", "orca-orchestrator"],
  ]);
});

test("tool output becomes the feed: exit 0, path printed, latest updated", async () => {
  const w = world({ FAKE_SYNC_OUT: "pulled tiger-team-sync\n", FAKE_WATCH_OUT: "## Needs you\n- a/b#1 mergeable\n" });
  assert.equal(await w.go(), EXIT.feed);
  const path = w.out().trim();
  assert.equal(path, join(w.opts.stateDir, "feed", "2026-11-20T20-30-00-000Z.txt"));
  const feed = readFileSync(path, "utf8");
  assert.equal(readFileSync(join(w.opts.stateDir, "latest.txt"), "utf8"), feed);
  assert.match(feed, /## repo-sync\n\npulled tiger-team-sync/);
  assert.match(feed, /## prflow watch\n\n## Needs you\n- a\/b#1 mergeable/);
});

test("--config reaches both tools", async () => {
  const w = world();
  await w.go({ config: "/c/config.json" });
  assert.ok(w.calls().every((c) => c.at(-2) === "--config" && c.at(-1) === "/c/config.json"));
});

test("a tool failure is a feed entry with exit 0; an identical repeat waits for the window", async () => {
  const w = world({ FAKE_WATCH_EXIT: "1", FAKE_WATCH_ERR: "warn: gh search failed for noelcf\n" });
  assert.equal(await w.go(), EXIT.feed);
  const feed = readFileSync(w.out().trim(), "utf8");
  assert.match(feed, /## Failures \(1\)\n\n- prflow watch exited 1\. Full errors: .*prflow-watch\.err\n  warn: gh search failed for noelcf/);
  assert.equal(await w.go(), EXIT.empty, "same failure 15 minutes later is suppressed");
  assert.equal(await w.go(), EXIT.empty);
  assert.equal(await w.go(), EXIT.empty);
  assert.equal(await w.go(), EXIT.feed, "reported again after an hour");
});

test("a missing tool is a feed entry", async () => {
  const w = world();
  assert.equal(await w.go({ repoSync: join(w.dir, "nope.ts") }), EXIT.feed);
  assert.match(readFileSync(w.out().trim(), "utf8"), /- repo-sync exited 1\./);
});

test("dispatches past their lease ask the bot to tick", async () => {
  const status = JSON.stringify({ openDispatches: [{ id: 7, item: "a/b#1", kind: "ci", state: "sent", sessionHandle: "term_x", leaseUntil: 1 }] });
  const w = world({ FAKE_STATUS_OUT: status });
  assert.equal(await w.go(), EXIT.feed);
  assert.match(readFileSync(w.out().trim(), "utf8"), /## prflow dispatches due \(1\)\n\n- a\/b#1 ci #7 \| sent \| session term_x/);
});

test("a waiting brief starts a run when new and when its session goes idle, not every tick", async () => {
  const planned = (deliverable: boolean) =>
    JSON.stringify({ openDispatches: [{ id: 52, item: "a/b#52", kind: "ci", state: "planned", attempts: 1, sessionHandle: null, leaseUntil: Date.parse("2026-11-21T00:00:00.000Z"), delivery: { deliverable, why: deliverable ? "next tick messages Pi session term_a" : "Pi session term_a is working" } }] });
  const w = world({ FAKE_STATUS_OUT: planned(false) });
  assert.equal(await w.go(), EXIT.feed);
  assert.match(readFileSync(w.out().trim(), "utf8"), /## prflow briefs waiting \(1\)\n\n- a\/b#52 ci #52 \| brief waiting \(new\)/);
  assert.equal(await w.go(), EXIT.empty, "still busy: no run");
  w.opts.env.FAKE_STATUS_OUT = planned(true);
  assert.equal(await w.go(), EXIT.feed);
  assert.match(readFileSync(w.out().trim(), "utf8"), /brief waiting \(deliverable\) \| attempt 1 \| next tick messages Pi session term_a/);
  assert.equal(await w.go(), EXIT.empty, "reported; wait for the window");
});

test("an unreadable status keeps the waiting memory", async () => {
  const planned = JSON.stringify({ openDispatches: [{ id: 9, item: "a/b#9", kind: "ci", state: "planned", attempts: 1, leaseUntil: null, delivery: { deliverable: false, why: "busy" } }] });
  const w = world({ FAKE_STATUS_OUT: planned });
  assert.equal(await w.go(), EXIT.feed);
  w.opts.env.FAKE_STATUS_EXIT = "1";
  assert.equal(await w.go(), EXIT.feed, "the failure is reported");
  delete w.opts.env.FAKE_STATUS_EXIT;
  assert.equal(await w.go(), EXIT.empty, "the brief is not new again");
});

test("unreadable prflow status is a failure entry", async () => {
  const w = world({ FAKE_STATUS_OUT: "not json" });
  assert.equal(await w.go(), EXIT.feed);
  assert.match(readFileSync(w.out().trim(), "utf8"), /- prflow status: unreadable reply/);
});

test("a slow tool is left running and reported, not killed", async () => {
  const w = world({ FAKE_SYNC_SLEEP: "1500", FAKE_SYNC_OUT: "late\n" });
  const t0 = Date.now();
  assert.equal(await w.go({ timeoutMs: 300 }), EXIT.feed);
  assert.ok(Date.now() - t0 < 1400, "tick returned at the deadline");
  const feed = readFileSync(w.out().trim(), "utf8");
  assert.match(feed, /- repo-sync was still running at the precheck deadline; it was left to finish\. Output so far: (\S+repo-sync\.out)/);
  const outFile = /Output so far: (\S+), errors/.exec(feed)?.[1] ?? "";
  await new Promise((r) => setTimeout(r, 1800));
  assert.equal(readFileSync(outFile, "utf8"), "late\n", "the abandoned tool finished and its output landed in its file");
});

test("a live lock skips without changing the matching run directory", async () => {
  const w = world();
  const runDir = join(w.opts.stateDir, "runs", "2026-11-20T20-30-00-000Z");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "marker"), "keep");
  const lock = join(w.opts.stateDir, "lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.parse("2026-11-20T20:30:00.000Z") }));
  assert.equal(await w.go(), EXIT.busy);
  assert.match(w.err(), /another tick is running/);
  assert.equal(readFileSync(join(runDir, "marker"), "utf8"), "keep");
  assert.equal(w.calls().length, 0);
});

test("a live lock skips with 75; a dead holder is taken over", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  const lock = join(w.opts.stateDir, "lock");
  await w.go();
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.parse("2026-11-20T20:40:00.000Z") }));
  assert.equal(await w.go(), EXIT.busy);
  assert.match(w.err(), /another tick is running/);
  assert.equal(readFileSync(lock, "utf8").includes(String(process.pid)), true, "the live lock is kept");
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
  assert.equal(await w.go(), EXIT.feed);
});

test("a tick does not remove a lock replaced while its tools run", async () => {
  const replacement = JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() });
  const w = world({ FAKE_STATUS_REPLACEMENT: replacement, FAKE_WATCH_OUT: "x\n" });
  const lock = join(w.opts.stateDir, "lock");
  w.opts.env.FAKE_STATUS_REPLACE_LOCK = lock;
  assert.equal(await w.go(), EXIT.feed);
  assert.equal(readFileSync(lock, "utf8"), replacement);
});

test("a lock without content is judged by its file age", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  const lock = join(w.opts.stateDir, "lock");
  await w.go();
  writeFileSync(lock, "");
  assert.equal(await w.go({ now: Date.now }), EXIT.busy, "a just-created empty lock belongs to a tick still writing it");
  const old = new Date(Date.now() - 31 * 60 * 1000);
  utimesSync(lock, old, old);
  assert.equal(await w.go({ now: Date.now }), EXIT.feed);
});

test("only the newest feeds and run outputs are kept", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  for (let i = 0; i < 5; i++) assert.equal(await w.go(), EXIT.feed);
  assert.equal(readdirSync(join(w.opts.stateDir, "feed")).length, 3);
  assert.equal(readdirSync(join(w.opts.stateDir, "runs")).length, 3);
});

test("a feed whose run failed to start is replayed with an alert until a run completes", async () => {
  // The 2026-12-07 incident: the run gated by the feed that showed #646 ended dispatch_failed,
  // and prflow watch had already marked #646 seen, so the next prechecks printed nothing.
  const w = world({ FAKE_WATCH_OUT: "## Ready to act\n- Checkfront/guest-widgets#646 launch reviewer session\n" });
  assert.equal(await w.go(), EXIT.feed);
  const first = w.out().trim();
  w.lastRun({ status: "dispatch_failed", error: "The agent is not signed in." });
  delete w.opts.env.FAKE_WATCH_OUT;
  assert.equal(await w.go(), EXIT.feed, "the unhandled feed starts a run");
  const feed = w.feed();
  assert.match(feed, new RegExp(`## Orchestrator health \\(2\\)\\n\\n- run 1 for feed ${first} did not complete: dispatch_failed: The agent is not signed in\\.`));
  assert.match(feed, /## Not handled by an earlier run \(1\)[\s\S]*### Feed 2026-11-20T20:30:00\.000Z\n\n#### prflow watch\n\n#### Ready to act\n- Checkfront\/guest-widgets#646/);
  assert.ok(feed.indexOf("## Orchestrator health") < feed.indexOf("## Not handled"), "health comes first");
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0]?.title, "Orca orchestrator runs are not completing");
  assert.match(w.alerts[0]?.body ?? "", /dispatch_failed: The agent is not signed in\./);
  w.lastRun({ status: "dispatch_failed", error: "The agent is not signed in." });
  assert.equal(await w.go(), EXIT.feed, "replayed again while runs keep failing");
  assert.match(w.feed(), /Checkfront\/guest-widgets#646/);
  assert.equal(w.alerts.length, 1, "an identical failure alerts again only after the hour");
  w.lastRun({ status: "completed" });
  assert.equal(await w.go(), EXIT.empty, "a completed run consumed it");
  assert.deepEqual(w.alerts.map((a) => a.title), ["Orca orchestrator runs are not completing", "Orca orchestrator recovered"]);
  assert.deepEqual(JSON.parse(readFileSync(join(w.opts.stateDir, "pending.json"), "utf8")), { entries: [] });
  assert.equal(await w.go(), EXIT.empty);
  assert.equal(w.alerts.length, 2, "recovery alerts once");
  assert.match(readFileSync(join(w.opts.stateDir, "alerts.log"), "utf8"), /Orca orchestrator recovered/);
});

test("a run still in flight holds its feed; past the run timeout the feed is replayed", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  assert.equal(await w.go(), EXIT.feed);
  w.lastRun({ status: "dispatched" });
  delete w.opts.env.FAKE_WATCH_OUT;
  assert.equal(await w.go(), EXIT.empty, "15 minutes in: still running");
  assert.equal(await w.go(), EXIT.feed, "30 minutes in: counted as failed");
  assert.match(w.feed(), /did not complete: still dispatched after 30 minutes\./);
  assert.equal(w.alerts.length, 1);
});

test("a feed with no Orca run after the grace is replayed", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  assert.equal(await w.go(), EXIT.feed);
  w.lastRun(null);
  delete w.opts.env.FAKE_WATCH_OUT;
  assert.equal(await w.go(), EXIT.feed);
  assert.match(w.feed(), /did not complete: Orca started no run from this feed\./);
});

test("an unreadable run history is a failure; pending feeds replay only after the run timeout", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  assert.equal(await w.go(), EXIT.feed);
  delete w.opts.env.FAKE_WATCH_OUT;
  w.breakHistory(true);
  assert.equal(await w.go(), EXIT.feed, "the history failure is reported");
  const feed = w.feed();
  assert.match(feed, /- orca automations runs could not be read: orca-ide automations runs: runtime unreachable/);
  assert.doesNotMatch(feed, /Not handled/, "the first feed may still be in flight");
  assert.equal(await w.go(), EXIT.feed, "past the run timeout the first feed replays; the second is still young");
  assert.match(w.feed(), /did not complete: Orca run history unreadable, and the feed is older than the run timeout\./);
  assert.match(w.feed(), /## Not handled by an earlier run \(1\)/);
  w.breakHistory(false);
  assert.equal(await w.go(), EXIT.empty, "with the history back, both feeds' runs completed");
});

test("the run history is read only when a feed is pending", async () => {
  const w = world();
  assert.equal(await w.go(), EXIT.empty);
  assert.equal(await w.go(), EXIT.empty);
  assert.equal(w.historyCalls(), 0);
});

test("a feed an agent produced by hand is read, so nothing stays pending", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  assert.equal(await w.go(), EXIT.feed);
  w.lastRun({ status: "dispatch_failed", error: "The agent is not signed in." });
  assert.equal(await w.go({ byHand: true }), EXIT.feed, "the agent sees the replay");
  assert.match(w.feed(), /Not handled by an earlier run/);
  assert.deepEqual(JSON.parse(readFileSync(join(w.opts.stateDir, "pending.json"), "utf8")), { entries: [] });
});

test("a long gap since the last precheck is reported once as downtime", async () => {
  const w = world();
  assert.equal(await w.go(), EXIT.empty, "the first precheck has nothing to compare");
  w.advance(41 * 60 * 60 * 1000);
  assert.equal(await w.go(), EXIT.feed);
  assert.match(w.feed(), /## Orca was not running\n\n- No precheck ran from 2026-11-20T20:30:00\.000Z to 2026-11-22T13:45:00\.000Z \(41h 15m\)\./);
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0]?.title, "Orca orchestrator was not running");
  assert.equal(await w.go(), EXIT.empty);
});

test("a precheck that cannot write state alerts, with no agent run needed", async () => {
  const w = world();
  const file = join(w.dir, "not-a-dir");
  writeFileSync(file, "");
  assert.equal(await w.go({ stateDir: join(file, "state") }), EXIT.internal);
  assert.match(w.err(), /cannot write state/);
  assert.equal(w.alerts.length, 1);
  assert.equal(w.alerts[0]?.title, "Orca orchestrator precheck failed");
});

test("a precheck crash alerts once an hour and alerts on recovery", async () => {
  const w = world();
  // latest.txt as a directory makes the feed write fail inside the tick.
  mkdirSync(join(w.opts.stateDir, "latest.txt"), { recursive: true });
  w.opts.env.FAKE_WATCH_OUT = "x\n";
  assert.equal(await w.go(), EXIT.internal);
  assert.equal(await w.go(), EXIT.internal);
  assert.deepEqual(w.alerts.map((a) => a.title), ["Orca orchestrator precheck failed"]);
  rmSync(join(w.opts.stateDir, "latest.txt"), { recursive: true });
  assert.equal(await w.go(), EXIT.feed);
  assert.deepEqual(w.alerts.map((a) => a.title), ["Orca orchestrator precheck failed", "Orca orchestrator recovered"]);
});

test("parseOptions defaults resolve the sibling skills and the XDG state dir", () => {
  const here = "/repo/skills/agent/orca-orchestrator/scripts";
  const o = parseOptions([], { XDG_STATE_HOME: "/xdg" }, here);
  assert.equal(o.stateDir, "/xdg/orca-orchestrator");
  assert.equal(o.prflow, "/repo/skills/workflow/prflow/scripts/prflow.ts");
  assert.equal(o.repoSync, "/repo/skills/workflow/repo-sync/scripts/repo-sync.ts");
  assert.equal(o.keep, 200);
  assert.equal(o.timeoutMs, 150_000);
  assert.throws(() => parseOptions(["--keep", "0"], {}, here), /--keep/);
  assert.throws(() => parseOptions(["--watch-name", "a b"], {}, here), /--watch-name/);
  assert.throws(() => parseOptions(["extra"], {}, here), /unexpected argument/);
});

test("the CLI prints the feed path and uses the exit contract", async () => {
  const w = world({ FAKE_WATCH_OUT: "x\n" });
  const res = await new Promise<{ code: number; stdout: string }>((done) => {
    const c = execFile(process.execPath, [TICK, "--state-dir", w.opts.stateDir, "--prflow", w.opts.prflow, "--repo-sync", w.opts.repoSync, "--notify", "none", "--orca", "/bin/false"], { env: w.opts.env }, (e, stdout) => done({ code: e ? Number((e as { code?: number }).code) : 0, stdout }));
    c.stdin?.end();
  });
  assert.equal(res.code, 0);
  assert.match(res.stdout, /feed\/.*\.txt\n$/);
});

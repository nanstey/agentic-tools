/**
 * Pure parts of the orca-orchestrator precheck: feed text, due dispatches,
 * waiting briefs, repeated-failure suppression, and pruning. No I/O.
 */

/** One child tool run by the precheck. */
export interface ToolRun {
  /** Section title, such as `repo-sync` or `prflow watch`. */
  name: string;
  /** Exit code; `null` when the tool was still running at the deadline or could not start. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Spawn error, when the tool could not start. */
  error?: string;
  /** Files that hold the full output. */
  outPath: string;
  errPath: string;
}

/** An open prflow dispatch that needs `prflow tick` now. */
export interface DueDispatch {
  id: number;
  item: string;
  kind: string;
  state: string;
  sessionHandle: string | null;
  leaseUntil: number | null;
}

/** A tool failure for the feed. `signature` identifies a repeat of the same failure. */
export interface Failure {
  signature: string;
  text: string;
}

/** When each failure signature was last reported (ms). */
export type FailureMemory = Record<string, number>;

/** Identical failures are reported again only after this long. */
export const REPEAT_WINDOW_MS = 60 * 60 * 1000;

const STDERR_LINES = 20;

/** `2026-11-20T20-30-00-000Z`: an ISO time that sorts by name and is safe as a file name. */
export const stamp = (d: Date): string => d.toISOString().replace(/[:.]/g, "-");

const lastLines = (s: string, n: number): string => s.trimEnd().split("\n").slice(-n).join("\n");
const firstLine = (s: string): string => s.trim().split("\n")[0] ?? "";
const indent = (s: string): string => s.split("\n").map((l) => `  ${l}`).join("\n");

/** The failure of one tool run, or `null` when it succeeded. */
export function failureOf(r: ToolRun): Failure | null {
  if (r.exitCode === 0 && !r.timedOut && !r.error) return null;
  if (r.error) return { signature: `${r.name}|error|${r.error}`, text: `- ${r.name} could not start: ${r.error}` };
  if (r.timedOut)
    return {
      signature: `${r.name}|timeout`,
      text: `- ${r.name} was still running at the precheck deadline; it was left to finish. Output so far: ${r.outPath}, errors: ${r.errPath}`,
    };
  const err = lastLines(r.stderr, STDERR_LINES) || "(no stderr)";
  return {
    signature: `${r.name}|exit ${r.exitCode}|${firstLine(r.stderr)}`,
    text: `- ${r.name} exited ${r.exitCode ?? "abnormally"}. Full errors: ${r.errPath}\n${indent(err)}`,
  };
}

/**
 * Drop failures already reported within `windowMs`, so a persistent failure
 * does not start an agent run every tick. A failure that stopped happening is
 * forgotten, so its return is reported at once.
 */
export function filterRepeats(failures: Failure[], memory: FailureMemory, now: number, windowMs = REPEAT_WINDOW_MS): { report: Failure[]; memory: FailureMemory } {
  const next: FailureMemory = {};
  const report: Failure[] = [];
  for (const f of failures) {
    const last = memory[f.signature];
    if (last !== undefined && now - last < windowMs) {
      next[f.signature] = last;
      continue;
    }
    next[f.signature] = now;
    report.push(f);
  }
  return { report, memory: next };
}

/** Whether the next `prflow tick` delivers a waiting brief, from `prflow status --sessions`. */
export interface Delivery {
  /** `null`: prflow could not tell (Orca or config unreadable, or an older prflow). */
  deliverable: boolean | null;
  why: string;
}

/** An open prflow dispatch in state `planned` with a live or no lease: its brief is not delivered yet. */
export interface WaitingBrief extends DueDispatch {
  attempts: number;
  delivery: Delivery;
}

/** Open prflow dispatches split into those due for `prflow tick` and briefs still waiting. */
export interface Dispatches {
  due: DueDispatch[];
  waiting: WaitingBrief[];
}

/**
 * Read `prflow status --format json --sessions`. Due: an expired lease, or no
 * lease on a dispatch that is not `planned` (only `prflow tick` can move it).
 * Waiting: a `planned` dispatch whose lease has not expired, with prflow's
 * judgment of whether the next tick delivers it. Throws on output that is not
 * prflow status JSON.
 */
export function readDispatches(statusJson: string, now: number): Dispatches {
  const s = JSON.parse(statusJson) as { openDispatches?: unknown };
  if (!Array.isArray(s.openDispatches)) throw new Error("prflow status: no openDispatches in the reply");
  const out: Dispatches = { due: [], waiting: [] };
  for (const raw of s.openDispatches as Record<string, unknown>[]) {
    const lease = typeof raw.leaseUntil === "number" ? raw.leaseUntil : null;
    const d: DueDispatch = {
      id: Number(raw.id),
      item: String(raw.item ?? ""),
      kind: String(raw.kind ?? ""),
      state: String(raw.state ?? ""),
      sessionHandle: typeof raw.sessionHandle === "string" ? raw.sessionHandle : null,
      leaseUntil: lease,
    };
    const expired = lease !== null && lease <= now;
    if (d.state === "planned" && !expired) {
      const v = (raw.delivery ?? {}) as Record<string, unknown>;
      const delivery: Delivery = {
        deliverable: typeof v.deliverable === "boolean" ? v.deliverable : null,
        why: typeof v.why === "string" ? v.why : "prflow gave no delivery check",
      };
      out.waiting.push({ ...d, attempts: Number(raw.attempts ?? 1), delivery });
    } else if (lease === null || expired) out.due.push(d);
  }
  return out;
}

/** Why a waiting brief is in the feed. */
export type WaitReason = "new" | "deliverable" | "still waiting";

/** Per waiting brief (`<id>:<attempt>`): the last delivery state seen and when it was last reported (ms). */
export type WaitMemory = Record<string, { deliverable: boolean | null; reportedAt: number }>;

/**
 * Pick the waiting briefs worth an agent run, so one stuck brief does not
 * start a run every tick:
 * - `new`: first seen (a new dispatch, or a new attempt of one);
 * - `deliverable`: prflow now says the next tick delivers it, and it did not
 *   say so last time (its busy session went idle, or its busy wait ran out);
 * - `still waiting`: deliverable or unknown, and last reported `windowMs` ago
 *   (the last run did not deliver it).
 * A brief that keeps waiting on a busy session stays silent: prflow reports it
 * deliverable once the session is idle or `busyWaitMinutes` has passed, and its
 * expired lease makes it due. Briefs that left `planned` are forgotten.
 */
export function pickWaiting(waiting: WaitingBrief[], memory: WaitMemory, now: number, windowMs = REPEAT_WINDOW_MS): { report: { brief: WaitingBrief; reason: WaitReason }[]; memory: WaitMemory } {
  const next: WaitMemory = {};
  const report: { brief: WaitingBrief; reason: WaitReason }[] = [];
  for (const w of waiting) {
    const key = `${w.id}:${w.attempts}`;
    const del = w.delivery.deliverable;
    const prev = memory[key];
    let reason: WaitReason | null = null;
    if (!prev) reason = "new";
    else if (del === true && prev.deliverable !== true) reason = "deliverable";
    else if (del !== false && now - prev.reportedAt >= windowMs) reason = "still waiting";
    next[key] = { deliverable: del, reportedAt: reason ? now : (prev?.reportedAt ?? now) };
    if (reason) report.push({ brief: w, reason });
  }
  return { report, memory: next };
}

export interface FeedInput {
  at: Date;
  /** Successful tool runs; their stdout becomes a section when non-empty. */
  runs: ToolRun[];
  due: DueDispatch[];
  /** Waiting briefs picked by `pickWaiting`. */
  waiting?: { brief: WaitingBrief; reason: WaitReason }[];
  failures: Failure[];
}

/** The feed text, or `""` when there is nothing to read. */
export function composeFeed(f: FeedInput): string {
  return renderFeed(f.at, { sections: feedSections(f) });
}

/** The feed's own sections (tool output, dispatches, briefs, failures), without the header. */
export function feedSections(f: FeedInput): string[] {
  const sections: string[] = [];
  for (const r of f.runs) {
    const body = r.exitCode === 0 && !r.timedOut ? r.stdout.trim() : "";
    if (body) sections.push(`## ${r.name}\n\n${body}`);
  }
  if (f.due.length) {
    const rows = f.due.map((d) => `- ${d.item} ${d.kind} #${d.id} | ${d.state} | session ${d.sessionHandle ?? "none"} | ${d.leaseUntil === null ? "no lease" : `lease expired ${new Date(d.leaseUntil).toISOString()}`}`);
    sections.push(`## prflow dispatches due (${f.due.length})\n\n${rows.join("\n")}\n\nnext: run \`prflow tick\` in this run; the precheck cannot message sessions.`);
  }
  if (f.waiting?.length) {
    const next = (d: Delivery) => (d.deliverable === null ? `unknown: ${d.why}` : d.deliverable ? d.why : `waits: ${d.why}`);
    const rows = f.waiting.map(({ brief: b, reason }) => `- ${b.item} ${b.kind} #${b.id} | brief waiting (${reason}) | attempt ${b.attempts} | ${next(b.delivery)}`);
    sections.push(`## prflow briefs waiting (${f.waiting.length})\n\n${rows.join("\n")}\n\nnext: run \`prflow tick\` in this run to deliver them; the precheck cannot message sessions.`);
  }
  if (f.failures.length) sections.push(`## Failures (${f.failures.length})\n\n${f.failures.map((x) => x.text).join("\n")}`);
  return sections;
}

/**
 * The whole feed: `health` first (runs that did not complete, downtime), then
 * this tick's sections, then the replayed sections of feeds no run handled.
 * `""` when all three are empty.
 */
export function renderFeed(at: Date, p: { health?: string[]; sections: string[]; replay?: PendingFeed[] }): string {
  const parts: string[] = [];
  if (p.health?.length) parts.push(`## Orchestrator health (${p.health.length})\n\n${p.health.join("\n")}`);
  parts.push(...p.sections);
  if (p.replay?.length) {
    const feeds = p.replay.map((e) => `### Feed ${new Date(e.at).toISOString()}\n\n${demote(e.text)}`);
    parts.push(`## Not handled by an earlier run (${p.replay.length})\n\nThe runs that should have read these feeds did not complete. \`prflow tick\` reads the current state, so some items may be done already.\n\n${feeds.join("\n\n")}`);
  }
  if (!parts.length) return "";
  return `# orca-orchestrator feed ${at.toISOString()}\n\n${parts.join("\n\n")}\n`;
}

/** Push markdown headings two levels down, so replayed sections nest under their feed. */
export const demote = (text: string): string => text.replace(/^(#{1,4}) /gm, "$1## ");

// ---- Runs that did not complete -------------------------------------------

/** The fields of an `orca-ide automations runs --json` row the precheck reads. */
export interface RunRecord {
  title?: string;
  status: string;
  error?: string | null;
  createdAt?: number;
  precheckResult?: { stdout?: string | null } | null;
}

/** Where a feed's content went: printed by a precheck (`path`) or read by an agent that ran the tick by hand (`BY_HAND`). */
export interface Shown {
  path: string;
  at: number;
}

/** A feed's own sections, kept until a run that read them completes. */
export interface PendingFeed {
  at: number;
  text: string;
  shownIn: Shown[];
}

/** `<state>/pending.json`. */
export interface Pending {
  entries: PendingFeed[];
}

/** `shownIn` path of a feed an agent produced by running the tick itself: that agent read it. */
export const BY_HAND = "by-hand";

/** Orca run statuses that never change again (Orca's `isFinalAutomationRunStatus`). */
const FINAL = new Set(["completed", "dispatch_failed", "skipped_precheck", "skipped_missed", "skipped_unavailable", "skipped_needs_interactive_auth"]);

export interface RunTimes {
  /** A run still pending, dispatching, or dispatched this long after its feed counts as failed. */
  runTimeoutMs: number;
  /** A feed younger than this with no Orca run yet is still being dispatched. */
  graceMs: number;
}

export const RUN_TIMEOUT_MS = 30 * 60 * 1000;
export const GRACE_MS = 5 * 60 * 1000;
/** Feeds kept for replay; older ones are dropped with a note. */
export const MAX_PENDING = 24;
/** Places one feed was shown that are kept: older ones failed already. */
const MAX_SHOWN = 5;

export type RunState = "done" | "in flight" | "failed";

export interface RunOutcome {
  state: RunState;
  /** Why it failed, without times or run numbers, so repeats share it. */
  why: string;
  /** The Orca run title, when one matched. */
  title?: string;
}

/**
 * What happened to the run Orca started from the feed at `shown.path`: Orca
 * records the precheck's stdout, the feed path, on the run it gates. `runs`
 * is `null` when the run history could not be read; the feed then counts as
 * failed once `runTimeoutMs` has passed.
 */
export function runOutcome(shown: Shown, runs: RunRecord[] | null, now: number, t: RunTimes): RunOutcome {
  if (shown.path === BY_HAND) return { state: "done", why: "read by the agent that ran the tick" };
  const age = now - shown.at;
  if (runs === null) return age < t.runTimeoutMs ? { state: "in flight", why: "Orca run history unreadable" } : { state: "failed", why: "Orca run history unreadable, and the feed is older than the run timeout" };
  const r = runs.find((x) => (x.precheckResult?.stdout ?? "").trim() === shown.path);
  if (!r) return age < t.graceMs ? { state: "in flight", why: "no run yet" } : { state: "failed", why: "Orca started no run from this feed" };
  const title = r.title ?? "an Orca run";
  if (r.status === "completed" && !r.error) return { state: "done", why: "completed", title };
  if (!FINAL.has(r.status)) {
    const minutes = Math.round(t.runTimeoutMs / 60000);
    return age < t.runTimeoutMs ? { state: "in flight", why: r.status, title } : { state: "failed", why: `still ${r.status} after ${minutes} minutes`, title };
  }
  return { state: "failed", why: r.error ? `${r.status}: ${r.error}` : r.status, title };
}

export interface ReplayPlan {
  /** Feeds to show again in this tick's feed. */
  replay: PendingFeed[];
  /** Feeds whose run is still in flight: kept, not shown. */
  waiting: PendingFeed[];
  /** One per shown feed whose run failed. */
  failed: { shown: Shown; outcome: RunOutcome }[];
  /** A run that read a pending feed completed: runs work again. */
  completed: boolean;
  /** Replayed feeds dropped so replayed plus in-flight feeds stay within `MAX_PENDING`. */
  dropped: number;
}

/**
 * Sort pending feeds by what happened to the runs that should have read them.
 * A feed whose run (any of the places it was shown) completed is done and
 * forgotten. A feed with a run still in flight waits. Every other feed is
 * replayed, so a run that failed to start, failed, or hung never loses work.
 */
export function planReplay(pending: Pending, runs: RunRecord[] | null, now: number, t: RunTimes): ReplayPlan {
  const plan: ReplayPlan = { replay: [], waiting: [], failed: [], completed: false, dropped: 0 };
  const seen = new Set<string>();
  for (const e of pending.entries) {
    const outs = e.shownIn.map((s) => ({ shown: s, outcome: runOutcome(s, runs, now, t) }));
    if (outs.some((o) => o.outcome.state === "done")) {
      plan.completed = true;
      continue;
    }
    if (outs.some((o) => o.outcome.state === "in flight")) {
      plan.waiting.push(e);
      continue;
    }
    plan.replay.push(e);
    for (const o of outs) {
      if (seen.has(o.shown.path)) continue;
      seen.add(o.shown.path);
      plan.failed.push(o);
    }
  }
  // In-flight feeds are never dropped; the oldest replayed ones make room.
  const room = Math.max(0, MAX_PENDING - plan.waiting.length);
  if (plan.replay.length > room) {
    plan.dropped = plan.replay.length - room;
    plan.replay = plan.replay.slice(plan.dropped);
  }
  return plan;
}

/**
 * The pending feeds after this tick wrote `path`: waiting ones as they were,
 * replayed ones also shown in `path`, and this tick's own sections as a new
 * entry. A feed an agent produced by hand (`path` is `BY_HAND`) was read, so
 * nothing it showed stays pending.
 */
export function nextPending(plan: ReplayPlan, own: string, path: string | null, now: number): Pending {
  if (path === BY_HAND) return { entries: plan.waiting };
  const shown = (e: PendingFeed): PendingFeed => (path ? { ...e, shownIn: [...e.shownIn, { path, at: now }].slice(-MAX_SHOWN) } : e);
  const entries = [...plan.waiting, ...plan.replay.map(shown)];
  if (path && own) entries.push({ at: now, text: own, shownIn: [{ path, at: now }] });
  return { entries: entries.sort((a, b) => a.at - b.at) };
}

/** Feed lines for runs that did not complete. */
export function failedRunLines(plan: ReplayPlan): string[] {
  const lines = plan.failed.map(({ shown, outcome }) => `- ${outcome.title ?? "The run"} for feed ${shown.path} did not complete: ${outcome.why.replace(/\.$/, "")}.`);
  if (plan.replay.length) lines.push(`- ${plan.replay.length} unhandled feed(s) are replayed under "Not handled by an earlier run".`);
  if (plan.dropped) lines.push(`- ${plan.dropped} older unhandled feed(s) were dropped from the replay; they are still in the feed directory.`);
  return lines;
}

/** Prechecks normally run at least hourly (every 10 minutes in office hours, hourly off hours). */
export const STALE_MS = 90 * 60 * 1000;

/** A feed line when no precheck ran for longer than `staleMs`: Orca was down or not scheduling. */
export function gapLine(lastPrecheckAt: number | undefined, now: number, staleMs = STALE_MS): string | null {
  if (lastPrecheckAt === undefined || now - lastPrecheckAt <= staleMs) return null;
  const mins = Math.round((now - lastPrecheckAt) / 60000);
  const span = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
  return `- No precheck ran from ${new Date(lastPrecheckAt).toISOString()} to ${new Date(now).toISOString()} (${span}). Orca was not running or not scheduling, so work due then waited until now.`;
}

/** Entries to delete so only the newest `keep` remain (names sort by time). */
export function pruneList(names: readonly string[], keep: number): string[] {
  const sorted = [...names].sort();
  return keep >= sorted.length ? [] : sorted.slice(0, sorted.length - keep);
}

// ---- Alerts -----------------------------------------------------------------

/** `<state>/health.json`: when a precheck last ran and which alerts went out. */
export interface Health {
  lastPrecheckAt?: number;
  /** Alert signature (`run|…`, `precheck|…`) to when it was last sent (ms). */
  alerts: FailureMemory;
}

/** A desktop alert: sent outside the agent run, so it works when no run can start. */
export interface Alert {
  title: string;
  body: string;
}

const isRun = (sig: string) => sig.startsWith("run|");
const isPrecheck = (sig: string) => sig.startsWith("precheck|");

/**
 * Alerts for this tick, and the health memory after them. The first failure of
 * a kind alerts at once, an identical one again after `windowMs`, and recovery
 * (a run completed, or the precheck finished after crashing) alerts once.
 */
export function decideAlerts(health: Health, p: { plan?: ReplayPlan; gap?: string | null; precheckOk: boolean }, now: number, windowMs = REPEAT_WINDOW_MS): { alerts: Alert[]; health: Health } {
  const alerts: Alert[] = [];
  const memory: FailureMemory = { ...health.alerts };
  const recover = (match: (sig: string) => boolean, body: string) => {
    const sigs = Object.keys(memory).filter(match);
    if (!sigs.length) return;
    for (const sig of sigs) delete memory[sig];
    alerts.push({ title: "Orca orchestrator recovered", body });
  };
  if (p.precheckOk) recover(isPrecheck, "The precheck runs again.");
  if (p.plan?.completed) recover(isRun, "An orchestrator run completed again.");
  const fresh: string[] = [];
  for (const { outcome } of p.plan?.failed ?? []) {
    const sig = `run|${outcome.why}`;
    const last = memory[sig];
    if (last !== undefined && now - last < windowMs) continue;
    memory[sig] = now;
    if (!fresh.includes(outcome.why)) fresh.push(outcome.why);
  }
  if (fresh.length) alerts.push({ title: "Orca orchestrator runs are not completing", body: `${fresh.join("\n")}\nPR work is held and replayed until a run completes.` });
  if (p.gap) alerts.push({ title: "Orca orchestrator was not running", body: p.gap.replace(/^- /, "") });
  return { alerts, health: { ...(health.lastPrecheckAt === undefined ? {} : { lastPrecheckAt: health.lastPrecheckAt }), alerts: memory } };
}

/** The alert for a precheck that could not finish, or `null` while an identical one is inside `windowMs`. */
export function precheckAlert(health: Health, message: string, now: number, windowMs = REPEAT_WINDOW_MS): { alert: Alert | null; health: Health } {
  const sig = `precheck|${message.split("\n")[0]}`;
  const last = health.alerts?.[sig];
  if (last !== undefined && now - last < windowMs) return { alert: null, health };
  return { alert: { title: "Orca orchestrator precheck failed", body: `${message}\nNo orchestrator run starts until this is fixed.` }, health: { ...health, alerts: { ...health.alerts, [sig]: now } } };
}

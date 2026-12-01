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
  if (!sections.length) return "";
  return `# orca-orchestrator feed ${f.at.toISOString()}\n\n${sections.join("\n\n")}\n`;
}

/** Entries to delete so only the newest `keep` remain (names sort by time). */
export function pruneList(names: readonly string[], keep: number): string[] {
  const sorted = [...names].sort();
  return keep >= sorted.length ? [] : sorted.slice(0, sorted.length - keep);
}

/**
 * `prflow tick`: scan, reconcile, act, report. stdout is the feed the scheduler
 * delivers: new events since the last tick, then the grouped report when it
 * changed. Empty when nothing happened. Exit 1 on failure.
 */
import type { BlockedFile } from "../../../../lib/blocked.ts";
import type { Judge } from "../../../../lib/system-one.ts";
import type { Config } from "./core/config.ts";
import { renderEvent } from "./core/events.ts";
import { idleParkedUntil } from "./core/idle-check.ts";
import { backoffMs } from "./core/rails.ts";
import { changeNote, renderTickReport, snapshotOf, sortItems, tickFingerprint, type Snapshot } from "./core/report.ts";
import type { Classification } from "../../../../lib/pr/types.ts";
import { reconcile, type TickContext } from "./dispatch.ts";
import { itemIgnored, plan, scan, type CmdResult, type Deps, type ScanResult, type SearchCache } from "./scan.ts";
import type { SearchHit } from "./adapters/gh.ts";
import type { Dispatch, ItemRow, Store } from "./store.ts";

export interface TickDeps extends Deps {
  /** Advisory System One (Jev) judgments; absent or answering `null` keeps behaviour without System One. */
  judge?: Judge;
  /** Milliseconds since the epoch. */
  now(): number;
  /**
   * Commits in the worktree at `path` that are on no remote, `0` when HEAD is the
   * PR head (`prHeadSha`) or an ancestor of it, `null` when unknown.
   */
  gitUnpushed(path: string, prHeadSha: string | null): Promise<number | null>;
  /** `orca-ide worktree rm --worktree path:<path> --json`; never forced. */
  archiveWorktree(path: string): Promise<CmdResult>;
  /**
   * The repository's common git dir, the branch checked out in the worktree at
   * `path`, and its commit. `branch` is `null` for a detached HEAD; `null` when unknown.
   */
  branchInfo(path: string): Promise<{ gitDir: string; branch: string | null; sha: string } | null>;
  /**
   * Delete local `refs/heads/<branch>` only while it points at `sha` and no
   * worktree has it checked out (`git update-ref -d`).
   */
  deleteBranch(gitDir: string, branch: string, sha: string): Promise<CmdResult>;
  /** `orca-ide agent list --json` (read). */
  orcaAgents(): Promise<CmdResult>;
  /** `orca-ide terminal list --worktree id:<worktreeId> --json` (read). */
  orcaTerminals(worktreeId: string): Promise<CmdResult>;
  /** `orca-ide agent launch --agent pi --surface terminal --worktree id:<worktreeId> --prompt <brief> --json`. */
  launchPi(worktreeId: string, prompt: string): Promise<CmdResult>;
  /**
   * `orca-ide orchestration send --to <handle> --subject <s> --body <b> --json`
   * (run as `$ORCA_CLI_COMMAND` when set); never `terminal send`, never `--from`.
   */
  sendToAgent(handle: string, subject: string, body: string): Promise<CmdResult>;
  /**
   * Whether this run can send Orca mail: it runs in an Orca terminal or chat
   * (`orcaSender`). When `false`, prflow never messages a session: it launches
   * a fresh Pi instead, never interrupts, and skips nudges. Absent means `true`.
   */
  canMail?: boolean;
  /** `orca-ide terminal close --terminal <handle> --json`. */
  closeTerminal(handle: string): Promise<CmdResult>;
  /** `orca-ide terminal send --terminal <handle> --text <Escape> --json`: stop a busy Pi turn. */
  interruptTerminal(handle: string): Promise<CmdResult>;
  /** `orca-ide terminal wait --terminal <handle> --for tui-idle --timeout-ms <n> --json`. */
  waitIdle(handle: string): Promise<CmdResult>;
  /**
   * `orca-ide worktree create` for one review worktree (`reviewWorktreeArgs`):
   * repo id, `<repo>-<n>` slug, PR number. The only worktree prflow creates.
   * Runs without the caller's Orca identity (`detachedEnv`) so it is top-level.
   */
  createReviewWorktree(repoId: string, slug: string, pr: number): Promise<CmdResult>;
  /** `orca-ide worktree set --worktree path:<p> --no-parent --json` on a review worktree Orca still nested. */
  unparentReviewWorktree(path: string, branch: string): Promise<CmdResult>;
  reviewFetch(path: string, number: number, branch: string): Promise<CmdResult>;
  reviewReset(path: string, sha: string, branch: string): Promise<CmdResult>;
  reviewHead(path: string): Promise<string | null>;
  setReviewWorktree(path: string, branch: string, status: string, comment: string, unread?: "--unread" | "--read"): Promise<CmdResult>;
  /** `orca-ide worktree set --display-name` on a review worktree (`worktreeNameArgs`): the PR's head branch name. */
  nameReviewWorktree(path: string, branch: string, name: string): Promise<CmdResult>;
  /** `orca-ide worktree set --pr <n>` on a review worktree (`worktreeLinkPrArgs`), so Orca shows its PR card. */
  linkReviewWorktree(path: string, branch: string, pr: number): Promise<CmdResult>;
  /** `git rev-parse HEAD` in the worktree at `path`; `null` when unknown. */
  worktreeHead(path: string): Promise<string | null>;
  /**
   * Move a Blocked worktree's card out (`taskStatusSetArgs`): status id, a
   * comment saying what changed, and `--unread`. Never a review worktree
   * (`isReviewWorktree` on `branch` and the folder); a refused call throws.
   */
  setTaskStatus(worktreeId: string, branch: string, status: string, comment: string): Promise<CmdResult>;
  /**
   * Move a development worktree's card to another column (`worktreeStatusArgs`):
   * status id only, no comment, no unread flag. Never a review worktree
   * (`isReviewWorktree` on `branch` and the folder); a refused call throws.
   */
  setWorktreeStatus(worktreeId: string, branch: string, status: string): Promise<CmdResult>;
  /** Blocked records written by orca-task-status (`lib/blocked.ts`). */
  readBlocked(): BlockedFile;
  /** Remove one Blocked record, only while it is still the one set at `setAt`. */
  clearBlocked(worktreeId: string, setAt: string): boolean;
}

export interface TickOptions {
  /** No external side effects for cleanup; actions are only announced. */
  dryRun: boolean;
  /** No Pi session is launched, messaged, nudged, or closed; briefs are only announced. Default `true`. */
  dispatchDryRun?: boolean;
  /** No review worktree is created and no reviewer launched, nudged, closed, or archived; only announced. Default `true`. */
  reviewDryRun?: boolean;
  /** No worktree board column is written; moves are only announced. Default `true`. */
  worktreeStatusDryRun?: boolean;
}

export interface TickOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Meta keys. */
export const META = {
  eventsOffset: "events_offset",
  reportFp: "report_fp",
  failures: "failures",
  nextTickAt: "next_tick_at",
  lastScanAt: "last_scan_at",
  /** JSON `Snapshot` of the rows the last printed report showed. */
  reportItems: "report_items",
} as const;

/** Meta key prefix for a search's last good hits (`searchKey`). */
export const SEARCH_CACHE_PREFIX = "search:";

/** Last good search hits kept in the store's meta table. */
export function searchCache(store: Store): SearchCache {
  return {
    get(key) {
      const v = store.getMeta(SEARCH_CACHE_PREFIX + key);
      if (v === null) return null;
      try {
        return JSON.parse(v) as SearchHit[];
      } catch {
        return null;
      }
    },
    put(key, hits) {
      store.setMeta(SEARCH_CACHE_PREFIX + key, JSON.stringify(hits));
    },
  };
}

/** Reject when `p` takes longer than `ms`. */
export function withBudget<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} exceeded its ${Math.round(ms / 1000)}s budget`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16) + "Z";

/** `95` -> `1h35m`. */
export function age(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** Open dispatches parked by the idle-session check, with when each park ends. */
export function idleParks(store: Store, open: Dispatch[], now: number): Map<number, number> {
  const parked = new Map<number, number>();
  for (const d of open) {
    const until = idleParkedUntil(d, store.ledger(d.item), now);
    if (until !== null) parked.set(d.id, until);
  }
  return parked;
}

/** In flight row: item, kind, session handle, state (or a park's end), age, lease, attempt. */
export function inFlightRow(d: Dispatch, now: number, parkedUntil: number | null = null): string {
  const lease = d.leaseUntil !== null ? `lease until ${hhmm(d.leaseUntil)}` : "no lease";
  const state = parkedUntil !== null ? `waiting on you until ${new Date(parkedUntil).toISOString().slice(0, 16).replace("T", " ")}Z` : d.state;
  return `- ${d.item} ${d.kind} #${d.id} | session ${d.sessionHandle ?? "none"} | ${state} | age ${age(now - d.createdAt)} | ${lease} | attempt ${d.attempts}`;
}

export function pausedRow(i: ItemRow): string {
  return `- ${i.key} paused: ${i.pausedReason ?? "no reason"} | next: \`prflow resume --item ${i.key}\` when resolved | owner: you`;
}

/**
 * Report text and its change fingerprint. Lease times are left out of the
 * fingerprint. `prev` is what the last printed report showed: rows note what
 * changed since then, and `waiting` items may keep a review request counted
 * (`tickFingerprint`).
 */
export function tickReport(actionable: Classification[], open: Dispatch[], paused: ItemRow[], now: number, prev: Snapshot | null = null, waiting: Classification[] = [], parked: Map<number, number> = new Map()) {
  const changes = new Map<string, string>();
  for (const c of actionable) {
    const note = changeNote(prev, c);
    if (note) changes.set(c.key.toLowerCase(), note);
  }
  const text = renderTickReport(actionable, {
    inFlight: open.map((d) => inFlightRow(d, now, parked.get(d.id) ?? null)),
    paused: paused.map(pausedRow),
    changes,
  });
  const fp = [
    tickFingerprint(actionable, waiting, prev),
    ...open.map((d) => `dispatch ${d.id} ${parked.has(d.id) ? "parked" : d.state} ${d.attempts} ${d.sessionHandle ?? ""}`),
    ...paused.map((i) => `paused ${i.key.toLowerCase()} ${i.pausedReason ?? ""}`),
  ]
    .filter(Boolean)
    .join("\n");
  return { text, fp };
}

/** Actions run after reconcile. Phase 2 has none; later phases plug in here. */
export type Act = (ctx: TickContext, result: ScanResult, items: Classification[], opts: TickOptions) => Promise<void>;

/** Settle open dispatches from fresh facts before leases are checked. */
export type Verify = Parameters<typeof reconcile>[2];

/** Watch open dispatches' sessions (renew leases, settle, recover). Runs before `reconcile`. */
export type Monitor = Act;

function readSnapshot(store: Store): Snapshot {
  try {
    return JSON.parse(store.getMeta(META.reportItems) ?? "{}") as Snapshot;
  } catch {
    return {};
  }
}

/** Adjust items before the report (for example, a review draft is ready). Pure over the store's state. */
export type Annotate = (items: Classification[]) => Classification[];

/** Pauses that start with this text came from the removed loop rail. */
const OBSOLETE_PAUSE_PREFIX = "loop breaker";

/** Lift pauses set by the removed loop rail, so those items are not stuck. */
export function liftObsoletePauses(store: Store, now: number, cfg: Pick<Config, "ignore">): void {
  for (const item of store.pausedItems()) {
    if (!(item.pausedReason ?? "").startsWith(OBSOLETE_PAUSE_PREFIX) || itemIgnored(cfg, item.key)) continue;
    if (store.resumeItem(item.key)) store.appendEvent(now, { type: "resumed", item: item.key, detail: "lifted a pause from a removed rail" });
  }
}

export async function tick(
  deps: TickDeps,
  store: Store,
  cfg: Config,
  opts: TickOptions,
  hooks: { act?: Act; verify?: (result: ScanResult) => Verify; monitor?: Monitor; annotate?: Annotate } = {},
): Promise<TickOutput> {
  const quiet: TickOutput = { stdout: "", stderr: "", exitCode: 0 };
  // A paused prflow does nothing: no scan, no run row, no output. Events wait
  // for the first tick after `prflow resume`.
  if (store.systemPaused() !== null) return quiet;
  const start = deps.now();
  const nextAt = Number(store.getMeta(META.nextTickAt) ?? 0);
  // Backing off after failed ticks: the failure was already reported.
  if (start < nextAt) return quiet;
  // Another tick is still running and will report.
  if (!store.tryLock(start)) return quiet;
  const runId = store.startRun(start, opts.dryRun);
  let rateLimitedOnly = false;
  try {
    liftObsoletePauses(store, start, cfg);
    const result = await withBudget(scan({ ...deps, searchCache: searchCache(store) }, cfg), cfg.rails.pollBudgetSeconds * 1000, "scan");
    if (result.errors.length) {
      rateLimitedOnly = result.rateLimited.length === result.errors.length;
      throw new Error(`scan incomplete:\n${result.errors.map((e) => `warn: ${e}`).join("\n")}`);
    }
    const now = deps.now();
    // A partial scan: a rate-limited search used its last good results.
    for (const w of result.warnings) store.appendEvent(now, { type: "scan-partial", detail: w });
    const items = plan(result);
    store.upsertItems(items, now);
    store.setMeta(META.lastScanAt, String(now));
    const ctx: TickContext = { now, tickId: runId, rails: cfg.rails };
    if (hooks.monitor) await hooks.monitor(ctx, result, items, opts);
    reconcile(store, ctx, hooks.verify?.(result), (d) => itemIgnored(cfg, d.item));
    if (hooks.act) await hooks.act(ctx, result, items, opts);

    const shown = hooks.annotate ? hooks.annotate(items) : items;
    const actionable = sortItems(shown).filter((c) => c.kind !== "waiting");
    const prevFp = store.getMeta(META.reportFp);
    const prevRows = readSnapshot(store);
    const open = store.openDispatches().filter((d) => !itemIgnored(cfg, d.item));
    const reportAt = deps.now();
    const report = tickReport(actionable, open, store.pausedItems().filter((i) => !itemIgnored(cfg, i.key)), reportAt, prevFp === null ? null : prevRows, shown.filter((c) => c.kind === "waiting"), idleParks(store, open, reportAt));
    const changed = report.fp !== (prevFp ?? "");
    const { events, offset } = store.readEventsFrom(Number(store.getMeta(META.eventsOffset) ?? 0));
    const parts: string[] = [];
    const feed = events.filter((e) => e.item === null || !itemIgnored(cfg, e.item));
    if (feed.length) parts.push(`## New events (${feed.length})`, ...feed.map(renderEvent), "");
    if (changed && prevFp !== null) parts.push(report.text || "Nothing to report.");
    else if (changed && report.text) parts.push(report.text);
    store.setMeta(META.eventsOffset, String(offset));
    store.setMeta(META.reportFp, report.fp);
    if (changed || prevFp === null) store.setMeta(META.reportItems, JSON.stringify(snapshotOf(actionable)));
    store.setMeta(META.failures, "0");
    store.setMeta(META.nextTickAt, "0");
    store.finishRun(runId, deps.now(), { ok: true, items: items.length, events: events.length });
    const stdout = parts.join("\n").trimEnd();
    return { stdout: stdout ? `${stdout}\n` : "", stderr: "", exitCode: 0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const now = deps.now();
    store.finishRun(runId, now, { ok: false, error: msg });
    // A search rate limit clears within minutes: it does not count as a failed
    // tick, so the next scheduled tick tries again instead of backing off.
    if (rateLimitedOnly) return { stdout: "", stderr: `prflow tick failed (rate limited, no backoff): ${msg}\n`, exitCode: 1 };
    const failures = Number(store.getMeta(META.failures) ?? 0) + 1;
    const wait = backoffMs(cfg.rails, failures);
    store.setMeta(META.failures, String(failures));
    store.setMeta(META.nextTickAt, String(now + wait));
    const until = new Date(now + wait).toISOString().slice(0, 16).replace("T", " ") + "Z";
    return { stdout: "", stderr: `prflow tick failed (${failures} in a row; next tick after ${until}): ${msg}\n`, exitCode: 1 };
  } finally {
    store.unlock();
  }
}

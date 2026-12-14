/** prflow configuration: GitHub accounts and the projects each one covers. Pure, no I/O. */

import { accountFor as selectAccount, NAME, strings } from "../../../../../lib/accounts.ts";
import type { Account } from "../../../../../lib/accounts.ts";
import { parseSharedConfig, toolSection } from "../../../../../lib/config.ts";
import { DEFAULT_STATUSES, parseTaskStatuses, type State } from "../../../../../lib/task-status.ts";
export type { Account } from "../../../../../lib/accounts.ts";

export interface Config {
  /** Order matters: when two accounts find the same PR, the first one wins. */
  accounts: Account[];
  /** Search result cap per query. */
  limit: number;
  /** Include Orca worktree cleanup candidates. */
  worktrees: boolean;
  /** Safety limits for `prflow tick`. */
  rails: Rails;
  /** Side-effect switches for `prflow tick`. */
  actions: Actions;
  /** Pi session dispatch for `ci`, `comments`, and `behind`. */
  dispatch: DispatchConfig;
  /** Reviewer sessions for `review-requested`. */
  review: ReviewConfig;
  /**
   * Orca board status ids per task state, from the shared `taskStatus` section
   * (orca-task-status). Unblocking runs only when `blocked` is set.
   */
  taskStatuses: Partial<Record<State, string>>;
  /** Board column sync for development worktrees (`scripts/worktree-status.ts`). */
  worktreeStatus: WorktreeStatusConfig;
  /**
   * Repos (`owner/repo`, case-insensitive) prflow leaves out entirely: no scan,
   * ledger items, dispatches, or events. The shared `orchestrator.ignore` list.
   */
  ignore: string[];
}

export interface WorktreeStatusConfig {
  /**
   * Announce column moves without writing them. Defaults to `true`, separate
   * from `actions.dryRun`, `dispatch.dryRun`, and `review.dryRun`.
   */
  dryRun: boolean;
  /**
   * Repos (Orca folder name, repo name, or `owner/repo`, case-insensitive) whose
   * worktrees are never moved: `prflow.worktreeStatus.ignore` plus the shared
   * `orchestrator.ignore`.
   */
  ignore: string[];
}

export const DEFAULT_WORKTREE_STATUS: WorktreeStatusConfig = { dryRun: true, ignore: [] };

const nonEmptyStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

/** Validated `orchestrator.ignore`, without case-insensitive duplicates. */
function parseRepoIgnore(v: unknown, top: (msg: string) => never): string[] {
  if (v === undefined) return [];
  if (!nonEmptyStrings(v)) return top("orchestrator.ignore must be an array of non-empty strings");
  return v.filter((r, i) => v.findIndex((x) => x.toLowerCase() === r.toLowerCase()) === i);
}

function parseWorktreeStatus(v: unknown, orchestratorIgnore: unknown, fail: (msg: string) => never, top: (msg: string) => never): WorktreeStatusConfig {
  const out: WorktreeStatusConfig = { ...DEFAULT_WORKTREE_STATUS, ignore: [] };
  if (v !== undefined) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("worktreeStatus must be an object");
    for (const [k, x] of Object.entries(v)) {
      if (k === "$comment") continue;
      if (k === "dryRun") {
        if (typeof x !== "boolean") fail("worktreeStatus.dryRun must be a boolean");
        out.dryRun = x as boolean;
      } else if (k === "ignore") {
        if (!nonEmptyStrings(x)) fail("worktreeStatus.ignore must be an array of non-empty strings");
        out.ignore.push(...(x as string[]));
      } else fail(`worktreeStatus: unknown key "${k}"`);
    }
  }
  if (orchestratorIgnore !== undefined) {
    if (!nonEmptyStrings(orchestratorIgnore)) top("orchestrator.ignore must be an array of non-empty strings");
    for (const r of orchestratorIgnore as string[]) if (!out.ignore.some((x) => x.toLowerCase() === r.toLowerCase())) out.ignore.push(r);
  }
  return out;
}

export { DEFAULT_STATUSES } from "../../../../../lib/task-status.ts";

export interface ReviewConfig {
  /**
   * Announce reviewer sessions without creating a worktree or launching Pi.
   * Defaults to `true`, separate from `dispatch.dryRun` and `actions.dryRun`.
   */
  dryRun: boolean;
  /** Reviewer dispatches open at once. */
  maxConcurrent: number;
  sessionReviews: number;
  idleCloseHours: number;
  statuses: { draft: string; reviewing: string; changes: string; approved: string };
}

export const DEFAULT_REVIEW: ReviewConfig = { dryRun: true, maxConcurrent: 2, sessionReviews: 5, idleCloseHours: 24, statuses: { draft: "review-draft", reviewing: "reviewing", changes: "review-changes", approved: "review-approved" } };

function parseReview(v: unknown, fail: (msg: string) => never): ReviewConfig {
  if (v === undefined) return { ...DEFAULT_REVIEW };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("review must be an object");
  const out: ReviewConfig = { ...DEFAULT_REVIEW };
  for (const [k, x] of Object.entries(v)) {
    if (k === "$comment") continue;
    if (k === "dryRun") {
      if (typeof x !== "boolean") fail("review.dryRun must be a boolean");
      out.dryRun = x as boolean;
    } else if (k === "maxConcurrent") {
      if (typeof x !== "number" || !Number.isInteger(x) || x < 1 || x > 20) fail("review.maxConcurrent must be an integer from 1 to 20");
      out.maxConcurrent = x as number;
    } else if (k === "sessionReviews") {
      if (typeof x !== "number" || !Number.isInteger(x) || x < 1) fail("review.sessionReviews must be an integer >= 1");
      out.sessionReviews = x as number;
    } else if (k === "idleCloseHours") {
      if (typeof x !== "number" || !Number.isFinite(x) || x <= 0) fail("review.idleCloseHours must be a number > 0");
      out.idleCloseHours = x as number;
    } else if (k === "statuses") {
      if (typeof x !== "object" || x === null || Array.isArray(x)) fail("review.statuses must be an object");
      const statuses = { ...DEFAULT_REVIEW.statuses };
      for (const [name, id] of Object.entries(x)) {
        if (!(name in statuses)) fail(`review.statuses: unknown key "${name}"`);
        if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) fail(`review.statuses.${name} must match ^[a-z0-9][a-z0-9-]{0,40}$`);
        statuses[name as keyof typeof statuses] = id;
      }
      out.statuses = statuses;
    } else fail(`review: unknown key "${k}"`);
  }
  return out;
}

/** A shared project that some repos' PRs belong to; briefs point agents at it. */
export interface ProjectContext {
  /** Absolute path of the project's checkout (for example a docs repo). */
  path: string;
  /** Folder inside `path` with the project's own docs, or `null`. */
  folder: string | null;
  /** `owner/repo` entries whose PRs belong to this project. */
  repos: string[];
  /** Owners (users or orgs) all of whose repos belong to this project. */
  owners: string[];
}

export interface DispatchConfig {
  /**
   * Announce briefs and targets without launching or messaging any session.
   * Defaults to `true`, separate from `actions.dryRun`; set `false` to dispatch.
   */
  dryRun: boolean;
  projectContext: ProjectContext[];
}

export const DEFAULT_DISPATCH: DispatchConfig = { dryRun: true, projectContext: [] };

function parseDispatch(v: unknown, fail: (msg: string) => never): DispatchConfig {
  if (v === undefined) return { ...DEFAULT_DISPATCH, projectContext: [] };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("dispatch must be an object");
  const out: DispatchConfig = { ...DEFAULT_DISPATCH, projectContext: [] };
  for (const [k, x] of Object.entries(v)) {
    if (k === "$comment") continue;
    if (k === "dryRun") {
      if (typeof x !== "boolean") fail("dispatch.dryRun must be a boolean");
      out.dryRun = x as boolean;
    } else if (k === "projectContext") {
      if (!Array.isArray(x)) fail("dispatch.projectContext must be an array");
      out.projectContext = (x as unknown[]).map((p, i) => {
        const where = `dispatch.projectContext[${i}]`;
        if (typeof p !== "object" || p === null || Array.isArray(p)) return fail(`${where} must be an object`);
        const r = p as Record<string, unknown>;
        for (const key of Object.keys(r)) if (!["$comment", "path", "folder", "repos", "owners"].includes(key)) fail(`${where}: unknown key "${key}"`);
        if (typeof r.path !== "string" || !r.path.startsWith("/") || /[\n\0]/.test(r.path)) fail(`${where}.path must be an absolute path`);
        if (r.folder !== undefined && (typeof r.folder !== "string" || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(r.folder) || r.folder.split("/").includes("..")))
          fail(`${where}.folder must be a relative folder name`);
        let repos: string[] = [];
        let owners: string[] = [];
        try {
          repos = strings(r.repos, `${where}.repos`);
          owners = strings(r.owners, `${where}.owners`);
        } catch (e) {
          fail((e as Error).message);
        }
        for (const o of owners) if (!NAME.test(o)) fail(`${where}.owners entry "${o}" must be a GitHub user or org`);
        if (!repos.length && !owners.length) fail(`${where} needs repos or owners`);
        for (const repo of repos) {
          const parts = repo.split("/");
          if (parts.length !== 2 || !parts.every((q) => NAME.test(q))) fail(`${where}.repos entry "${repo}" must be owner/repo`);
        }
        return { path: r.path as string, folder: (r.folder as string | undefined) ?? null, repos, owners };
      });
    } else fail(`dispatch: unknown key "${k}"`);
  }
  return out;
}

/** The project a repo's PRs belong to, if any (case-insensitive). */
/** The project of `repo`: an exact repo entry first, then an owner entry. */
export function projectFor(d: DispatchConfig, repo: string): ProjectContext | null {
  const r = repo.toLowerCase();
  const owner = r.split("/")[0] ?? "";
  return d.projectContext.find((p) => p.repos.some((x) => x.toLowerCase() === r)) ?? d.projectContext.find((p) => p.owners.some((x) => x.toLowerCase() === owner)) ?? null;
}

export interface Actions {
  /** Announce actions without running them. Defaults to `true`; set `false` to act. */
  dryRun: boolean;
}

export const DEFAULT_ACTIONS: Actions = { dryRun: true };

function parseActions(v: unknown, fail: (msg: string) => never): Actions {
  if (v === undefined) return { ...DEFAULT_ACTIONS };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("actions must be an object");
  const out: Actions = { ...DEFAULT_ACTIONS };
  for (const [k, x] of Object.entries(v)) {
    if (k === "$comment") continue;
    if (k !== "dryRun") fail(`actions: unknown key "${k}"`);
    if (typeof x !== "boolean") fail("actions.dryRun must be a boolean");
    out.dryRun = x as boolean;
  }
  return out;
}

export const DEFAULT_LIMIT = 50;

/** Safety limits for `prflow tick`. Every field has a conservative default. */
export interface Rails {
  /** Session dispatches open (planned, launched, working) at once. */
  maxOpen: number;
  /** Delay after the first failed tick; doubles per further failure. */
  backoffBaseMinutes: number;
  backoffMaxMinutes: number;
  /** Time allowed for the scan of one tick. */
  pollBudgetSeconds: number;
  /** Time allowed for one child process (gh, git, orca-ide). */
  childTimeoutSeconds: number;
  /** Lease a launched dispatch holds before it counts as stale. */
  leaseMinutes: number;
  /** Starts of one dispatch (item, version, kind) before it is abandoned. */
  maxAttempts: number;
  /**
   * How long a busy Pi session may hold up a brief: a session busy in the
   * worktree before delivery, or the briefed session still busy after it.
   * Then prflow interrupts it and restarts it with the brief.
   */
  busyWaitMinutes: number;
  /** Pause between consecutive GitHub searches in one scan. */
  searchGapSeconds: number;
  /** Retries of a rate-limited search (HTTP 403 secondary limit or 429). */
  searchRetries: number;
  /**
   * Wait before retrying a rate-limited search when GitHub sends no
   * `Retry-After`. Retry waits in one scan stay within half of `pollBudgetSeconds`.
   */
  searchRetrySeconds: number;
}

export const DEFAULT_RAILS: Rails = {
  maxOpen: 6,
  backoffBaseMinutes: 15,
  backoffMaxMinutes: 240,
  pollBudgetSeconds: 120,
  childTimeoutSeconds: 60,
  leaseMinutes: 45,
  maxAttempts: 3,
  busyWaitMinutes: 45,
  searchGapSeconds: 2,
  searchRetries: 2,
  searchRetrySeconds: 30,
};

/** Removed rails keys an older config may still set; they are ignored. */
export const OBSOLETE_RAILS: readonly string[] = ["startsPerTick", "perHour", "perDay", "loopSameVersion", "loopAcrossVersions"];

/**
 * Validate a `rails` object: known keys only, positive integers. Missing keys
 * use defaults; obsolete keys are ignored.
 */
function parseRails(v: unknown, fail: (msg: string) => never): Rails {
  if (v === undefined) return { ...DEFAULT_RAILS };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail("rails must be an object");
  const out: Rails = { ...DEFAULT_RAILS };
  for (const [k, x] of Object.entries(v)) {
    if (k === "$comment" || OBSOLETE_RAILS.includes(k)) continue;
    if (!(k in DEFAULT_RAILS)) fail(`rails: unknown key "${k}"`);
    if (typeof x !== "number" || !Number.isInteger(x) || x < 1 || x > 100000)
      fail(`rails.${k} must be an integer from 1 to 100000`);
    out[k as keyof Rails] = x as number;
  }
  return out;
}

/** An account with no owners and no repos covers every repo. */
export { isUnscoped } from "../../../../../lib/accounts.ts";

/**
 * The account that covers `repo` (`owner/repo`, case-insensitive): an exact repo
 * entry first, then an owner entry, then the first unscoped account.
 */
export function accountFor(cfg: Config, repo: string): Account | null {
  return selectAccount(cfg.accounts, repo);
}

/** Parse and validate a config file. Errors name the file and the bad field. */
export function parseConfig(text: string, source: string): Config {
  const shared = parseSharedConfig(text, source);
  const top = (msg: string): never => { throw new Error(`${source}: ${msg}`); };
  const fail = (msg: string): never => top(`prflow.${msg}`);
  const o = toolSection(shared, "prflow", source);
  if (shared.accounts.length === 0) top("accounts must be a non-empty array");
  for (const k of Object.keys(o))
    if (!["$comment", "limit", "worktrees", "rails", "actions", "dispatch", "review", "worktreeStatus"].includes(k)) fail(`unknown key "${k}"`);
  const accounts = shared.accounts;
  if (o.limit !== undefined && (typeof o.limit !== "number" || !Number.isInteger(o.limit) || o.limit < 1 || o.limit > 1000))
    fail("limit must be an integer from 1 to 1000");
  if (o.worktrees !== undefined && typeof o.worktrees !== "boolean") fail("worktrees must be a boolean");
  return {
    accounts,
    limit: (o.limit as number | undefined) ?? DEFAULT_LIMIT,
    worktrees: (o.worktrees as boolean | undefined) ?? true,
    rails: parseRails(o.rails, fail),
    actions: parseActions(o.actions, fail),
    dispatch: parseDispatch(o.dispatch, fail),
    review: parseReview(o.review, fail),
    taskStatuses: parseTaskStatuses(toolSection(shared, "taskStatus", source), (msg) => top(`taskStatus.${msg}`)),
    worktreeStatus: parseWorktreeStatus(o.worktreeStatus, toolSection(shared, "orchestrator", source).ignore, fail, top),
    ignore: parseRepoIgnore(toolSection(shared, "orchestrator", source).ignore, top),
  };
}

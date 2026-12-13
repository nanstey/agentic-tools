import { classify, classifyWorktree } from "./core/classify.ts";
import { isIgnored } from "./core/worktree-status.ts";
import { readPrStore, summarizePrStore, type PrStateSummary } from "../../../../lib/pr/store.ts";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { accountFor, type Account, type Config } from "./core/config.ts";
import type { Classification, PrSnapshot, Role, WorktreeItem } from "../../../../lib/pr/types.ts";
import { parsePr, parsePrRefs, parseSearch, prArgs, type SearchHit } from "./adapters/gh.ts";
import { isReviewBranch, parseWorktrees, repoFromPrUrl } from "./adapters/orca.ts";
import type { Judgments } from "../../../../lib/pr/facts.ts";
import { askBudget, type Triage } from "./triage.ts";

export type { CmdResult } from "../../../../lib/runtime.ts";
import type { CmdResult } from "../../../../lib/runtime.ts";

/** All I/O the scanner needs. Real implementations live in `deps.ts`; tests fake them. */
export interface Deps {
  /** Run a read-only `gh` command as GitHub account `login`. */
  gh(login: string, args: string[]): Promise<CmdResult>;
  /** `orca-ide worktree list --json` output. */
  orcaWorktrees(): Promise<string>;
  /** Uncommitted file count in a worktree, `null` when unknown. */
  gitDirty(path: string): Promise<number | null>;
  /** Optional shared PR state directory. Omit to keep isolated fixture scans state-free. */
  prStateDir?: string;
  /** Wait between searches and before rate-limit retries. Omitted: no wait (fixtures). */
  sleep?(ms: number): Promise<void>;
  /** Last good results per search, for rate-limit fallback. Omitted: no fallback. */
  searchCache?: SearchCache;
  /** Optional System One feedback triage for own PRs (`triage.ts`). Omit to keep the plain rules. */
  triage?: Triage;
}

export interface ScannedPr extends PrSnapshot {
  runState?: PrStateSummary;
  /** Feedback-triage answers by review or comment node id (own PRs, when `Deps.triage` is set). */
  judgments?: Judgments;
}

export interface ScanResult {
  prs: ScannedPr[];
  worktrees: WorktreeItem[];
  errors: string[];
  /** Searches that used their last good results after a rate limit: the scan is partial. */
  warnings: string[];
  /** The subset of `errors` from rate-limited searches with no cached results. */
  rateLimited: string[];
}

/** Whether `repo` (`owner/repo`) is in the shared `orchestrator.ignore` list: prflow skips it entirely. */
export const repoIgnored = (cfg: Pick<Config, "ignore">, repo: string): boolean => isIgnored(cfg.ignore, [repo]);

/** Item key (`owner/repo#number` or `owner/repo@branch`) of an ignored repo. */
export const itemIgnored = (cfg: Pick<Config, "ignore">, item: string): boolean => repoIgnored(cfg, item.replace(/(?:#\d+|@.*)$/, ""));

/** Search scopes for one account: owners and repos are separate queries; none means unscoped. */
export function scopes(a: Account): string[][] {
  if (a.owners.length === 0 && a.repos.length === 0) return [[]];
  const out: string[][] = [];
  if (a.owners.length) out.push(a.owners.flatMap((o) => ["--owner", o]));
  if (a.repos.length) out.push(a.repos.flatMap((r) => ["--repo", r]));
  return out;
}

/** gh stderr for a GitHub rate limit (primary or secondary, HTTP 403 or 429). */
export const RATE_LIMITED = /rate limit|HTTP 429/i;

/** Seconds from a `Retry-After` value in gh stderr, `null` when absent. */
export function retryAfterSeconds(stderr: string): number | null {
  const m = /retry[- ]after:?\s*(\d+)/i.exec(stderr);
  return m ? Number(m[1]) : null;
}

/** Last good hits of each search, keyed by `searchKey`; the tick backs it with the store. */
export interface SearchCache {
  get(key: string): SearchHit[] | null;
  put(key: string, hits: SearchHit[]): void;
}

export const searchKey = (login: string, args: string[]): string => `${login} ${args.join(" ")}`;

/**
 * Search state shared by every account in one scan. Searches run one at a
 * time, `searchGapSeconds` apart: GitHub's secondary rate limits penalize
 * bursts of search requests. A rate-limited search waits (`Retry-After`, else
 * `searchRetrySeconds`) and retries up to `searchRetries` times, while the
 * total wait stays within half the poll budget. A search still limited after
 * that, and every later search in the scan, uses its last good hits from the
 * cache (a warning) or, with none cached, fails the scan.
 */
interface SearchQueue {
  limited: boolean;
  started: boolean;
  /** Milliseconds slept on rate-limit retries so far. */
  waited: number;
}

const noSleep = async () => {};

async function search(deps: Deps, cfg: Config, q: SearchQueue, login: string, args: string[], out: ScanResult): Promise<{ hits: SearchHit[]; stale: boolean }> {
  const sleep = deps.sleep ?? noSleep;
  const key = searchKey(login, args);
  const what = `${login}: gh ${args.slice(0, 4).join(" ")}`;
  const fallback = (stderr: string) => {
    const cached = deps.searchCache?.get(key) ?? null;
    if (cached) {
      out.warnings.push(`${what}: rate limited; using its last good results (${cached.length} PRs): ${stderr}`);
      return { hits: cached, stale: true };
    }
    out.errors.push(`${what}: ${stderr}`);
    out.rateLimited.push(`${what}: ${stderr}`);
    return { hits: [], stale: false };
  };
  if (q.limited) return fallback("skipped after an earlier search stayed rate limited");
  const rails = cfg.rails;
  for (let attempt = 0; ; attempt++) {
    if (q.started) await sleep(rails.searchGapSeconds * 1000);
    q.started = true;
    const r = await deps.gh(login, args);
    if (r.ok) {
      const hits = parseSearch(r.stdout);
      deps.searchCache?.put(key, hits);
      return { hits, stale: false };
    }
    const stderr = r.stderr.trim();
    if (!RATE_LIMITED.test(stderr)) {
      out.errors.push(`${what}: ${stderr}`);
      return { hits: [], stale: false };
    }
    const wait = (retryAfterSeconds(stderr) ?? rails.searchRetrySeconds) * 1000;
    if (attempt >= rails.searchRetries || q.waited + wait > (rails.pollBudgetSeconds * 1000) / 2) {
      q.limited = true;
      return fallback(stderr);
    }
    q.waited += wait;
    await sleep(wait);
  }
}

interface Job {
  hit: SearchHit;
  role: Role;
  account: string;
  /** Found only through a stale (cached) search: dropped unless the fresh fetch shows it open. */
  stale: boolean;
}

async function searchAccount(deps: Deps, q: SearchQueue, cfg: Config, a: Account, out: ScanResult): Promise<Job[]> {
  const base = ["--state", "open", "--limit", String(cfg.limit), "--json", "number,repository"];
  const runs = scopes(a).flatMap((scope) => [
    { role: "author" as const, args: ["search", "prs", "--author", a.login, ...base, ...scope] },
    { role: "reviewer" as const, args: ["search", "prs", "--review-requested", a.login, ...base, ...scope] },
    { role: "reviewer" as const, args: ["search", "prs", "--reviewed-by", a.login, ...base, ...scope] },
  ]);
  const results: SearchHit[][] = [];
  const stale: boolean[] = [];
  for (const r of runs) {
    const res = await search(deps, cfg, q, a.login, r.args, out);
    results.push(res.hits);
    stale.push(res.stale);
  }
  // A repo belongs to exactly one account; drop hits in repos another account covers.
  const mine = (repo: string) => !repoIgnored(cfg, repo) && accountFor(cfg, repo)?.login === a.login;
  const authored = new Set(runs.flatMap((r, i) => r.role === "author" ? (results[i] ?? []).map((hit) => `${hit.repo}#${hit.number}`.toLowerCase()) : []));
  return runs.flatMap((r, i) =>
    (results[i] ?? []).filter((hit) => mine(hit.repo) && !(r.role === "reviewer" && authored.has(`${hit.repo}#${hit.number}`.toLowerCase()))).map((hit) => ({ hit, role: r.role, account: a.login, stale: stale[i] ?? false })),
  );
}

async function fetchPr(deps: Deps, j: Job, errors: string[]): Promise<PrSnapshot | null> {
  const r = await deps.gh(j.account, prArgs(j.hit.repo, j.hit.number));
  if (!r.ok) {
    errors.push(`${j.account}: ${j.hit.repo}#${j.hit.number}: ${r.stderr.trim()}`);
    return null;
  }
  return parsePr(r.stdout, j.hit.repo, j.hit.number, j.role, j.account);
}

/** Read the current snapshot for an Orca review worktree even if search no longer returns it. */
export async function fetchReviewPr(deps: Pick<Deps, "gh">, cfg: Config, repo: string, number: number): Promise<PrSnapshot | null> {
  const account = accountFor(cfg, repo);
  if (!account || repoIgnored(cfg, repo)) return null;
  const r = await deps.gh(account.login, prArgs(repo, number));
  if (!r.ok) throw new Error(`${account.login}: ${repo}#${number}: ${r.stderr.trim()}`);
  return parsePr(r.stdout, repo, number, "reviewer", account.login);
}

/** gh errors meaning the repo does not exist or the account cannot see it. */
export const NOT_VISIBLE = /GraphQL: Could not resolve to a Repository with the name|HTTP 404: Not Found/;

async function scanWorktrees(deps: Deps, cfg: Config, errors: string[]): Promise<WorktreeItem[]> {
  let rows;
  try {
    rows = parseWorktrees(await deps.orcaWorktrees(), []);
  } catch (e) {
    errors.push(`orca-ide worktree list: ${(e as Error).message}`);
    return [];
  }
  const out = await Promise.all(
    rows.map(async (w): Promise<WorktreeItem | null> => {
      const account = accountFor(cfg, w.repo);
      if (!account || repoIgnored(cfg, w.repo)) return null;
      const fields = ["--json", "number,state,title,url,headRefOid"];
      const args =
        w.linkedPr !== null
          ? ["pr", "view", String(w.linkedPr), "-R", w.repo, ...fields]
          : ["pr", "list", "-R", w.repo, "--head", w.branch, "--state", "all", "--limit", "10", ...fields];
      const r = await deps.gh(account.login, args);
      // A repo this account cannot see is not its work; skip it rather than fail the scan.
      if (!r.ok && NOT_VISIBLE.test(r.stderr)) return null;
      if (!r.ok) {
        errors.push(`${account.login}: ${w.repo} ${w.branch}: ${r.stderr.trim()}`);
        return null;
      }
      const refs = parsePrRefs(r.stdout);
      if (refs.length === 0 || refs.some((p) => p.state === "OPEN")) return null;
      const ref = refs.reduce((a, b) => (b.number > a.number ? b : a));
      const pr = { number: ref.number, state: ref.state, title: ref.title, url: ref.url, headSha: ref.headRefOid ?? null };
      return {
        path: w.path,
        branch: w.branch,
        repo: repoFromPrUrl(pr.url) ?? w.repo,
        account: account.login,
        pr,
        dirtyFiles: await deps.gitDirty(w.path),
      };
    }),
  );
  return out.filter((w): w is WorktreeItem => w !== null);
}

/**
 * Read-only scan for every configured account: its open authored PRs and review
 * requests within its scope, plus Orca worktrees of closed PRs in covered repos.
 * A PR found by several searches is fetched once; the first account and the
 * author role win. Searches run sequentially across all accounts.
 */
export async function scan(deps: Deps, cfg: Config): Promise<ScanResult> {
  const result: ScanResult = { prs: [], worktrees: [], errors: [], warnings: [], rateLimited: [] };
  const errors = result.errors;
  const searchAll = async () => {
    const q: SearchQueue = { limited: false, started: false, waited: 0 };
    const out: Job[][] = [];
    for (const a of cfg.accounts) out.push(await searchAccount(deps, q, cfg, a, result));
    return out;
  };
  const [found, worktrees] = await Promise.all([
    searchAll(),
    cfg.worktrees ? scanWorktrees(deps, cfg, errors) : Promise.resolve([]),
  ]);
  const all = found.flat();
  // A fresh hit wins over a stale one for the same PR and role.
  const fresh = (js: Job[]) => [...js.filter((j) => !j.stale), ...js.filter((j) => j.stale)];
  const ordered = [...fresh(all.filter((j) => j.role === "author")), ...fresh(all.filter((j) => j.role === "reviewer"))];
  const seen = new Set<string>();
  const jobs = ordered.filter((j) => {
    const k = `${j.hit.repo}#${j.hit.number}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const fetched = await Promise.all(jobs.map(async (j) => {
    const p = await fetchPr(deps, j, errors);
    // A cached hit is only a hint: keep it only while GitHub still shows it open.
    return p && j.stale && p.state !== "OPEN" ? null : p;
  }));
  const prs: ScannedPr[] = fetched.filter((p): p is PrSnapshot => p !== null);
  if (deps.triage) await triageAll(deps.triage, prs);
  if (deps.prStateDir) for (const pr of prs) {
    const [owner, repo] = pr.repo.split("/");
    try {
      const identity = { owner: owner!, repo: repo!, number: pr.number };
      const path = join(deps.prStateDir, `${identity.owner}-${identity.repo}-${identity.number}.json`);
      if (existsSync(path)) pr.runState = summarizePrStore(readPrStore(path, identity), pr.headSha);
    } catch (e) { console.warn(`${pr.repo}#${pr.number}: cannot read optional PR state: ${(e as Error).message}`); }
  }
  result.prs = prs;
  result.worktrees = worktrees;
  return result;
}

/** Attach triage answers to own PRs. A failure keeps the plain rules for that PR. */
async function triageAll(triage: Triage, prs: ScannedPr[]): Promise<void> {
  const budget = askBudget();
  await Promise.all(prs.filter((pr) => pr.role === "author").map(async (pr) => {
    try {
      const j = await triage(pr, budget);
      if (j.size) pr.judgments = j;
    } catch (e) { console.warn(`${pr.repo}#${pr.number}: feedback triage skipped: ${(e as Error).message}`); }
  }));
}

export function plan(result: ScanResult): Classification[] {
  const items = result.prs.map((p) => ({ ...classify(p, p.account, p.judgments), ...(p.runState ? { runState: p.runState } : {}) }));
  for (const w of result.worktrees) {
    const c = classifyWorktree(w);
    if (c) items.push(c);
  }
  return items;
}

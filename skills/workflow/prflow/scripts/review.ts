/**
 * Review flow for `review-requested`: one persistent Orca worktree per PR,
 * with reviewer dispatches versioned per head. The reviewer session runs
 * `/pr review <url>`, so the `pr` skill reviews and publishes the review itself;
 * prflow writes nothing to the PR. A head is reviewed once GitHub shows a
 * submitted review by the reviewing account on it.
 *
 * Act (after the agent flow), per PR where the account is a requested
 * reviewer, not draft, required checks finished, head not yet reviewed:
 * 1. Dedupe on (item, head8, kind); one reviewer per PR at a time, a newer head
 *    waits for the older reviewer to settle. At most `review.maxConcurrent`
 *    reviewers are open; the `maxOpen` cap applies (`beginDispatch`).
 * 2. Create the review worktree (`orca-ide worktree create`, the only worktree
 *    prflow creates; run without the caller's Orca identity so it is top-level,
 *    and unparented if Orca still nests it) and set its Orca display name to the
 *    PR's head branch, then launch Pi with
 *    the review brief (`templates/briefs/review.md`) and set the worktree to
 *    `statuses.reviewing`. Row and event first.
 *
 * Monitor (before reconcile): the agent monitor with review rules. Done once
 * GitHub shows the account's review on the head (or the review is no longer
 * requested) and the session is idle or gone; one nudge when idle without a
 * review; stale when the
 * session closes, idles again, or the lease runs out; retried until
 * `maxAttempts`, then abandoned and the item paused.
 *
 * Dedup (in monitor, before the ladder): when `/pr review` posts nothing
 * because its review would repeat the account's latest one, the reviewer ends
 * with `DEDUP <full head sha>` (`dedupHead`). An idle or gone reviewer whose
 * last message carries the marker for the PR's current head finishes its
 * dispatch as `done` (`review-deduped`): no nudge, no stale, no second review
 * of that head. A marker for any other head counts for nothing.
 *
 * Reap (after monitor): emit `review-posted`; keep the worktree while the PR
 * is open. Close only idle prflow-launched terminal sessions after the idle
 * threshold. Cleanup archives after PR close/merge only when clean, no session
 * is busy or open, and every Pi session is prflow-launched.
 *
 * Status sync (with monitor): each open PR's review worktree gets its board
 * status and comment from the review GitHub shows, and its display name
 * follows the PR's head branch.
 *
 * Review dry run (`review.dryRun`, default true) makes the same reads and
 * announces the exact target and brief once per head as a `dry-run` event.
 */
import { briefArgs, parseBriefFacts } from "./adapters/gh.ts";
import { safeBranch } from "./adapters/git.ts";
import {
  findReviewWorktree,
  isBusy,
  isDisplayName,
  isReviewBranch,
  parseCreatedWorktree,
  repoIdFor,
  reviewBranch,
  reviewSlug,
  reviewWorktreeArgs,
  reviewWorktreeName,
  type OrcaWorktree,
} from "./adapters/orca.ts";
import { dryRunBlocked, dryRunSlot, once } from "./actions.ts";
import { chooseTarget, deliver, ev, monitorOne, NO_MAIL, OrcaView, short, type Ctx, type Templates } from "./agents.ts";
import { approvalsText, previousText, render, reviewProjectContextText } from "./core/brief.ts";
import { otherApprovals } from "./core/classify.ts";
import { projectFor, type Config } from "./core/config.ts";
import { MINUTE_MS, OPEN_STATES } from "./core/rails.ts";
import type { Classification, PrSnapshot, Review } from "../../../../lib/pr/types.ts";
import { beginDispatch, finishDispatch } from "./dispatch.ts";
import { fetchReviewPr, itemIgnored, repoIgnored, type ScanResult } from "./scan.ts";
import type { Dispatch, Store } from "./store.ts";
import type { Act, Annotate, Monitor, TickDeps, TickOptions } from "./tick.ts";

export const REVIEW_KIND = "review-requested";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// ---- flow ----

const head8 = (c: Classification) => c.version.slice(0, 8);

/** Target text for a review dispatch. */
function describeReview(target: ReturnType<typeof chooseTarget>, wt: OrcaWorktree | null, slug: string, repo: string, repoId: string | null, number: number, sha: string, headBranch: string | null, reviewing: string): string {
  if (target.do === "wait") return `wait: ${target.why}`;
  return `${describeStart(target, wt, slug, repo, repoId, number, sha, headBranch)}; set status ${reviewing}, comment reviewing ${sha.slice(0, 8)}`;
}

function describeStart(target: Exclude<ReturnType<typeof chooseTarget>, { do: "wait" }>, wt: OrcaWorktree | null, slug: string, repo: string, repoId: string | null, number: number, sha: string, headBranch: string | null): string {
  if (!wt) return `create top-level Orca worktree ${reviewWorktreeName(slug)} on branch ${reviewBranch(slug)} (orca-ide ${reviewWorktreeArgs(repoId ?? "<repo id>", slug, number).join(" ")}, without the caller's Orca identity) for ${repo}${headBranch && isDisplayName(headBranch) ? `, name it ${headBranch}` : ""}, then fetch origin pull/${number}/head, reset --hard ${sha}, verify HEAD, and launch a fresh Pi reviewer there`;
  if (target.do === "launch") return `git -C ${wt.path} fetch origin pull/${number}/head; git -C ${wt.path} reset --hard ${sha}; git -C ${wt.path} rev-parse HEAD; ${target.close ? `close ${target.close.handle}, then ` : ""}launch a fresh Pi reviewer in ${wt.path}`;
  if (target.do === "message") return `git -C ${wt.path} fetch origin pull/${number}/head; git -C ${wt.path} reset --hard ${sha}; git -C ${wt.path} rev-parse HEAD; message Pi session ${target.session.handle} in ${wt.path}${target.restart ? ` to restart it (${target.restart})` : ""}`;
  return `git -C ${wt.path} fetch origin pull/${number}/head; git -C ${wt.path} reset --hard ${sha}; git -C ${wt.path} rev-parse HEAD; interrupt Pi session ${target.session.handle} in ${wt.path}, then restart it (${target.restart})`;
}

async function buildReviewBrief(c: Ctx, item: Classification, pr: PrSnapshot, slug: string, prior: Dispatch | null): Promise<string> {
  const r = await c.deps.gh(item.account, briefArgs(pr.repo, pr.number));
  if (!r.ok) throw new Error(`${item.key}: brief facts: ${r.stderr.trim()}`);
  const facts = parseBriefFacts(r.stdout);
  if (!facts) throw new Error(`${item.key}: brief facts: PR not found`);
  const attempt = prior ? prior.attempts + 1 : 1;
  return render(c.templates.review, {
    repo: pr.repo,
    number: String(pr.number),
    pr_url: pr.url,
    title: pr.title,
    branch: facts.headRef,
    base: facts.baseRef,
    head: pr.headSha,
    head_short: pr.headSha.slice(0, 8),
    account: item.account,
    worktree_name: reviewWorktreeName(slug),
    review_branch: reviewBranch(slug),
    approvals: approvalsText(otherApprovals(pr, item.account)),
    project_context: reviewProjectContextText(projectFor(c.cfg.dispatch, pr.repo)),
    previous: previousText(attempt, prior?.detail ?? null, prior?.lastMessage ?? null),
  });
}

interface ReviewCtx extends Ctx {
  /** Review dry-run announcements made in this tick (they count against `maxConcurrent`). */
  announced: { n: number };
}

function fail(c: Ctx, d: Dispatch, why: string): void {
  const t = c.deps.now();
  finishDispatch(c.store, t, c.store.dispatch(d.id) as Dispatch, "failed", why);
  c.store.appendEvent(t, { ...ev(d), type: "action-failed", detail: short(why, 300) });
}

/** Create the worktree if needed, then launch (or message) the reviewer. The row is `planned`. */
async function startReviewer(c: ReviewCtx, d: Dispatch, item: Classification, pr: PrSnapshot, wt: OrcaWorktree | null, repoId: string | null, slug: string, target: Exclude<ReturnType<typeof chooseTarget>, { do: "wait" }>, brief: string): Promise<void> {
  if (!wt) {
    if (!repoId) return fail(c, d, "no Orca repo id for the review worktree");
    let r;
    try {
      r = await c.deps.createReviewWorktree(repoId, slug, pr.number);
    } catch (e) {
      return fail(c, d, `orca-ide worktree create: ${(e as Error).message}`);
    } finally {
      c.view.invalidateWorktrees();
    }
    if (!r.ok) return fail(c, d, `orca-ide worktree create: ${r.stderr.trim() || r.stdout.trim()}`);
    let created: { id: string; path: string; nested: boolean } | null = null;
    try {
      created = parseCreatedWorktree(r.stdout);
    } catch (e) {
      return fail(c, d, (e as Error).message);
    }
    wt = findReviewWorktree(await c.view.worktrees(), pr.repo, pr.number, slug) ?? (created ? { id: created.id, path: created.path, branch: reviewBranch(slug), repo: pr.repo.toLowerCase(), linkedPr: null } : null);
    if (!wt) return fail(c, d, `Orca created ${reviewWorktreeName(slug)} but did not report or list it; the next attempt looks for it by branch`);
    d = c.store.patchDispatch(d.id, { worktree: wt.id }, c.ctx.now);
    if (created?.nested) await unparentWorktree(c, wt, d.item, d.version);
    if (wt.linkedPr !== pr.number) await linkWorktree(c, wt, pr.number, d.item, d.version);
    if (pr.branch && wt.displayName !== pr.branch) await nameWorktree(c, wt, pr.branch, d.item, d.version);
  }
  if (!isReviewBranch(wt.branch)) return fail(c, d, `refusing to reset non-review branch ${wt.branch}`);
  const sessions = await c.view.sessions(wt.id);
  if (sessions.some(isBusy)) return;
  const dirty = await c.deps.gitDirty(wt.path);
  if (dirty !== 0) {
    once(c.store, c.ctx.now, `ask:review-dirty:${d.item}:${d.version}`, "needs-decision", { type: "needs-decision", item: d.item, version: d.version, kind: REVIEW_KIND, detail: `review worktree ${wt.path} is ${dirty === null ? "unknown" : `${dirty} file(s) dirty`}; prflow will not reset it` });
    return;
  }
  const fetch = await c.deps.reviewFetch(wt.path, pr.number, wt.branch);
  if (!fetch.ok) return fail(c, d, `git fetch pull/${pr.number}/head: ${fetch.stderr.trim() || fetch.stdout.trim()}`);
  const head = await c.deps.reviewHead(wt.path);
  if (head !== pr.headSha) {
    const reset = await c.deps.reviewReset(wt.path, pr.headSha, wt.branch);
    if (!reset.ok) return fail(c, d, `git reset --hard ${pr.headSha}: ${reset.stderr.trim() || reset.stdout.trim()}`);
    if (await c.deps.reviewHead(wt.path) !== pr.headSha) return fail(c, d, `git rev-parse HEAD did not match ${pr.headSha}`);
  }
  await deliver(c, d, wt, target, brief);
  const after = c.store.dispatch(d.id);
  if (after && after.state === "launched" && after.sessionHandle) {
    c.store.appendEvent(c.deps.now(), { ...ev(after), type: "review-started", sessionHandle: after.sessionHandle, detail: `reviewer ${after.sessionHandle} in ${wt.path} (Orca worktree ${reviewWorktreeName(slug)}), posts with /pr review${item.lowPriority ? "; low priority" : ""}` });
    // Status sync ran before this worktree existed (or before this head started); show it as reviewing now, not next tick.
    await markReviewing(c, wt, d.item, d.version);
  }
}

/** Set a review worktree to `statuses.reviewing`, `reviewing <head8>`, unless it already shows that. */
async function markReviewing(c: Ctx, wt: OrcaWorktree, item: string, version: string): Promise<void> {
  const status = c.cfg.review.statuses.reviewing;
  const comment = `reviewing ${version}`;
  if (wt.workspaceStatus === status && wt.comment === comment) return;
  let res;
  try {
    res = await c.deps.setReviewWorktree(wt.path, wt.branch, status, comment);
  } catch (e) {
    res = { ok: false, stdout: "", stderr: (e as Error).message };
  }
  if (res.ok) {
    wt.workspaceStatus = status;
    wt.comment = comment;
    return;
  }
  const detail = `orca-ide worktree set ${wt.path}: ${short(res.stderr.trim() || res.stdout.trim(), 200)}`;
  if (c.store.addLedger({ at: c.ctx.now, item, version, kind: REVIEW_KIND, outcome: "failed", detail, source: "prflow", ref: `failed:review-status:${wt.id}:${status}:${comment}` }))
    c.store.appendEvent(c.ctx.now, { type: "action-failed", item, version, kind: REVIEW_KIND, detail });
}

/**
 * Link a review worktree to its PR (`orca-ide worktree set --pr <n>`): `worktree
 * create --pr` fills only Orca's `linkedItems`, and Orca shows the PR card from
 * `linkedPR`. A failure is reported once and never blocks the review; status
 * sync tries again next tick.
 */
async function linkWorktree(c: Ctx, wt: OrcaWorktree, number: number, item: string, version: string): Promise<void> {
  if (!isReviewBranch(wt.branch)) return;
  let res;
  try {
    res = await c.deps.linkReviewWorktree(wt.path, wt.branch, number);
  } catch (e) {
    res = { ok: false, stdout: "", stderr: (e as Error).message };
  }
  if (res.ok) {
    wt.linkedPr = number;
    return;
  }
  const detail = `orca-ide worktree set ${wt.path} --pr ${number}: ${short(res.stderr.trim() || res.stdout.trim(), 200)}`;
  if (c.store.addLedger({ at: c.ctx.now, item, version, kind: REVIEW_KIND, outcome: "failed", detail, source: "prflow", ref: `failed:review-link:${wt.id}:${number}` }))
    c.store.appendEvent(c.ctx.now, { type: "action-failed", item, version, kind: REVIEW_KIND, detail });
}

/**
 * Drop the Orca parent of a review worktree Orca nested despite `--no-parent`
 * (`orca-ide worktree set --no-parent`). A failure is reported once and never
 * blocks the review.
 */
async function unparentWorktree(c: Ctx, wt: OrcaWorktree, item: string, version: string): Promise<void> {
  let res;
  try {
    res = await c.deps.unparentReviewWorktree(wt.path, wt.branch);
  } catch (e) {
    res = { ok: false, stdout: "", stderr: (e as Error).message };
  }
  if (res.ok) return;
  const detail = `orca-ide worktree set ${wt.path} --no-parent: ${short(res.stderr.trim() || res.stdout.trim(), 200)}`;
  if (c.store.addLedger({ at: c.ctx.now, item, version, kind: REVIEW_KIND, outcome: "failed", detail, source: "prflow", ref: `failed:review-unparent:${wt.id}` }))
    c.store.appendEvent(c.ctx.now, { type: "action-failed", item, version, kind: REVIEW_KIND, detail });
}

async function dispatchReview(c: ReviewCtx, item: Classification, pr: PrSnapshot): Promise<void> {
  const { store, ctx } = c;
  const key = item.key;
  const version = head8(item);
  const kind = REVIEW_KIND;
  // One reviewer per PR at a time; a newer head waits for the older one to settle.
  const open = store.openDispatches().filter((d) => same(d.item, key) && d.kind === kind);
  const mine = open.find((d) => d.version === version);
  if (open.some((d) => d !== mine)) return;
  if (mine && mine.state !== "planned") return;

  const existing = mine ?? store.findDispatch(key, version, kind);
  if (c.dryRun) {
    if (dryRunBlocked(store, key, version, kind, null)) return;
  } else if (!mine) {
    if (store.systemPaused() !== null || store.item(key)?.paused) return;
    if (existing && (existing.state === "done" || existing.state === "abandoned")) return;
    if (existing && existing.attempts >= ctx.rails.maxAttempts) {
      beginDispatch(store, ctx, { item: key, version, kind, trigger: null, event: { type: "dispatched" } });
      return;
    }
  }
  {
    // Waiting (planned) rows do not hold a slot, so a waiting row checks the cap again before it starts.
    const running = store.dispatchesOfKind(kind, OPEN_STATES).filter((d) => d.state !== "planned" && d.id !== mine?.id).length + c.announced.n;
    if (running >= c.cfg.review.maxConcurrent) {
      const metaKey = `cap-announced:reviewMaxConcurrent:${ctx.tickId}`;
      if (!c.dryRun && store.getMeta(metaKey) === null) {
        store.setMeta(metaKey, String(ctx.now));
        store.appendEvent(ctx.now, { type: "rail-tripped", detail: `cap review.maxConcurrent=${c.cfg.review.maxConcurrent} reached; further reviewers wait` });
      }
      return;
    }
  }

  const slug = reviewSlug(pr.repo, pr.number, version);
  const wt = findReviewWorktree(await c.view.worktrees(), pr.repo, pr.number, slug);
  let repoId: string | null = null;
  if (!wt) {
    repoId = repoIdFor(await c.view.rawWorktrees(), pr.repo)?.id ?? null;
    if (!repoId) {
      once(store, ctx.now, `ask:review:${key}:${version}`, "needs-decision", {
        type: "needs-decision",
        item: key,
        version,
        kind,
        detail: `the review needs its own worktree, but Orca has no single clone of ${pr.repo} to create it from. Add the repo to Orca (orca-ide repo add) or review it by hand; prflow does not add repos`,
      });
      return;
    }
  }
  const prior = existing && (existing.state === "failed" || existing.state === "stale") ? existing : null;
  const ref = mine ?? prior;
  const busyWaitMs = ctx.rails.busyWaitMinutes * MINUTE_MS;
  const canMail = c.deps.canMail !== false;
  let target = wt
    ? chooseTarget(await c.view.sessions(wt.id), ref?.restartHandle ?? ref?.sessionHandle ?? null, {
        reuse: !!ref?.restartHandle,
        waitedMs: mine?.waitSince != null ? ctx.now - mine.waitSince : 0,
        busyWaitMs,
      })
    : ({ do: "launch", close: null } as const);
  if (target.do === "launch" && target.close && !store.hasLedgerRef(`prflow-launched:${target.close.handle}`))
    target = { do: "message", session: target.close, restart: null };
  if (wt && target.do === "message" && !target.restart) {
    const reusable = target.session;
    const used = store.dispatchesOfKind(REVIEW_KIND, ["done"]).filter((x) => x.sessionHandle === reusable.handle && store.hasLedgerRef(`prflow-launched:${reusable.handle}`)).length;
    if (used >= c.cfg.review.sessionReviews && reusable.kind === "terminal") target = { do: "launch", close: reusable };
  }
  // No Orca mail (`TickDeps.canMail`): never message or interrupt. Replace an idle
  // reviewer prflow launched; leave any other session alone and launch beside it.
  if (!canMail && target.do === "message") {
    const old = target.session;
    target = { do: "launch", close: old.kind === "terminal" && store.hasLedgerRef(`prflow-launched:${old.handle}`) ? old : null };
  }
  if (!canMail && target.do === "interrupt") target = { do: "wait", why: `Pi session ${target.session.handle} is ${target.session.state}, and ${NO_MAIL} to restart it after an interrupt` };
  const waitLease = (since: number) => since + busyWaitMs + ctx.rails.leaseMinutes * MINUTE_MS;
  const plan = describeReview(target, wt, slug, pr.repo, repoId, pr.number, pr.headSha, pr.branch ?? null, c.cfg.review.statuses.reviewing);

  if (mine) {
    if (target.do === "wait" && mine.waitSince === null && !c.dryRun) store.patchDispatch(mine.id, { waitSince: ctx.now, leaseUntil: waitLease(ctx.now) }, ctx.now);
    if (target.do === "wait" || c.dryRun || store.item(key)?.paused) return;
    const resumeRef = `review-resumed:${mine.id}:${mine.waitSince ?? "initial"}`;
    if (store.addLedger({ at: ctx.now, item: mine.item, version: mine.version, kind: mine.kind, outcome: "resumed", detail: plan, source: "prflow", ref: resumeRef }))
      store.appendEvent(ctx.now, { ...ev(mine), type: "dispatched", detail: `${plan} (was waiting)` });
    await startReviewer(c, mine, item, pr, wt, repoId, slug, target, mine.brief ?? (await buildReviewBrief(c, item, pr, slug, null)));
    return;
  }

  if (c.dryRun) {
    if (target.do === "wait") return;
    const dref = `dry-run:review:${key}:${version}`;
    if (!dryRunSlot(c, dref)) return;
    c.announced.n++;
    const brief = await buildReviewBrief(c, item, pr, slug, prior);
    once(store, ctx.now, dref, "dry-run", {
      type: "dry-run",
      item: key,
      version,
      kind,
      detail: `would ${plan}${item.lowPriority ? "; low priority" : ""}; brief ${c.templates.review.id}:\n${brief.trimEnd()}`,
    });
    return;
  }

  const brief = await buildReviewBrief(c, item, pr, slug, prior);
  const start = beginDispatch(store, ctx, {
    item: key,
    version,
    kind,
    trigger: null,
    event: { type: "dispatched", detail: `brief ${c.templates.review.id}: ${target.do === "wait" ? `planned; ${plan}` : plan}` },
  });
  if (!start.ok) return;
  const d = store.patchDispatch(
    start.dispatch.id,
    target.do === "wait" ? { worktree: wt?.id ?? null, brief, detail: plan, waitSince: ctx.now, leaseUntil: waitLease(ctx.now) } : { worktree: wt?.id ?? null, brief, detail: plan },
    ctx.now,
  );
  if (target.do === "wait") return;
  await startReviewer(c, d, item, pr, wt, repoId, slug, target, brief);
}

/** The account's newest submitted review of the PR on the dispatched head, if GitHub shows one. */
export function reviewOnHead(pr: PrSnapshot | undefined, head8: string): Review | null {
  if (!pr) return null;
  const mine = pr.reviews.filter((r) => r.author?.login.toLowerCase() === pr.account.toLowerCase() && r.at !== null && r.state !== "PENDING" && r.commitOid?.startsWith(head8));
  return mine.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0] ?? null;
}

/** Why a reviewer dispatch is finished, or `null` while its review is still due. */
export function reviewFinished(d: Dispatch, item: Classification | undefined, pr: PrSnapshot | undefined): string | null {
  const posted = reviewOnHead(pr, d.version);
  if (posted) return `review posted (${posted.state} at ${d.version})`;
  if (!item) return "the review is no longer requested (PR closed, merged, back to draft, or request removed)";
  if (item.kind === "waiting" && !/required checks pending/.test(item.status)) return `the review is no longer needed (${item.status.split(";")[0]})`;
  return null;
}

/** The `/pr review` dedup marker: a line `DEDUP <full 40-hex head sha>` (see the `pr` skill, `references/06-review.md`). */
const DEDUP_LINE = /^DEDUP ([0-9a-f]{40})[ \t]*$/gim;

/** The head sha of the last dedup marker line in a reviewer's message, lowercase, or `null`. */
export function dedupHead(text: string | null | undefined): string | null {
  const all = [...(text ?? "").matchAll(DEDUP_LINE)];
  return all.length ? (all[all.length - 1]?.[1] ?? "").toLowerCase() : null;
}

/** The account's newest submitted review of the PR on any head. */
export function latestReview(pr: PrSnapshot): Review | null {
  const mine = pr.reviews.filter((r) => r.author?.login.toLowerCase() === pr.account.toLowerCase() && r.at !== null && r.state !== "PENDING");
  return mine.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0] ?? null;
}

const dedupRef = (d: Dispatch) => `review-deduped:${d.id}`;

/**
 * Finish a reviewer dispatch whose session ended with the dedup marker for the
 * PR's current head: record the head as reviewed (ledger `review-deduped:<id>`),
 * close the dispatch `done`, and emit `review-deduped`. `false` leaves the
 * dispatch to the normal monitor.
 */
async function finishDeduped(c: Ctx, d: Dispatch, pr: PrSnapshot | undefined): Promise<boolean> {
  if (!pr || d.state === "planned" || !d.worktree || !d.sessionHandle || reviewOnHead(pr, d.version)) return false;
  const head = pr.headSha.toLowerCase();
  if (!head.startsWith(d.version.toLowerCase())) return false;
  const s = (await c.view.sessions(d.worktree)).find((x) => x.handle === d.sessionHandle);
  // A live session counts only once idle with activity since the brief.
  if (s && (s.state !== "done" || (s.lastActivityAt ?? 0) <= (d.sentAt ?? d.updatedAt))) return false;
  const last = s ? s.lastMessage : d.lastMessage;
  if (dedupHead(last) !== head) return false;
  const now = c.ctx.now;
  const prior = latestReview(pr);
  const why = `/pr review posted nothing at ${d.version}: no new findings since ${prior ? `the ${prior.state} review at ${prior.commitOid?.slice(0, 8) ?? "?"}` : "the latest review"}`;
  c.store.patchDispatch(d.id, { lastMessage: last }, now);
  finishDispatch(c.store, now, c.store.dispatch(d.id) as Dispatch, "done", why);
  c.store.addLedger({ at: now, item: d.item, version: d.version, kind: d.kind, outcome: "deduped", detail: why, dispatchId: d.id, source: "prflow", ref: dedupRef(d) });
  c.store.appendEvent(now, { ...ev(d), type: "review-deduped", sessionHandle: d.sessionHandle, detail: why });
  return true;
}

function nudgeText(c: Ctx, d: Dispatch, item: Classification | undefined, pr: PrSnapshot | undefined): string {
  const [repo, number] = d.item.split("#");
  return render(c.templates["review-nudge"], {
    repo: repo ?? d.item,
    number: number ?? "",
    head_short: d.version,
    pr_url: item?.url ?? `https://github.com/${repo}/pull/${number}`,
    account: pr?.account ?? item?.account ?? "",
  });
}

/** Emit `review-posted` once when GitHub shows the reviewer's review on a finished dispatch's head. */
async function reap(c: ReviewCtx, prs: Map<string, PrSnapshot>): Promise<void> {
  const { store, deps, ctx } = c;
  for (const d of store.dispatchesOfKind(REVIEW_KIND, ["done"])) {
    if (store.hasLedgerRef(`review-reaped:${d.id}`)) continue;
    const posted = reviewOnHead(prs.get(d.item.toLowerCase()), d.version);
    if (posted && store.addLedger({ at: ctx.now, item: d.item, version: d.version, kind: d.kind, outcome: "posted", detail: `${posted.state} at ${d.version}`, dispatchId: d.id, source: "prflow", ref: `review-posted:${d.id}` }))
      store.appendEvent(ctx.now, { ...ev(d), type: "review-posted", sessionHandle: d.sessionHandle, detail: `${posted.state} review by ${posted.author?.login ?? "?"} at ${d.version}` });
    // The PR's review worktree persists until the PR closes or merges.
  }
  const completed = store.dispatchesOfKind(REVIEW_KIND, ["done", "failed", "stale", "abandoned"]);
  for (const wt of await c.view.worktrees()) {
    if (!isReviewBranch(wt.branch) || repoIgnored(c.cfg, wt.repo)) continue;
    const launched = new Set(completed.filter((d) => d.worktree === wt.id && d.sessionHandle && store.hasLedgerRef(`prflow-launched:${d.sessionHandle}`)).map((d) => d.sessionHandle as string));
    for (const session of await c.view.sessions(wt.id)) {
      if (session.kind !== "terminal" || !launched.has(session.handle) || store.openDispatches().some((d) => d.sessionHandle === session.handle) || isBusy(session) || session.lastActivityAt === null) continue;
      const age = ctx.now - session.lastActivityAt;
      if (age < c.cfg.review.idleCloseHours * 60 * 60 * 1000) continue;
      const ref = `review-idle-close:${wt.id}:${session.handle}`;
      const detail = `would close idle reviewer ${session.handle} in ${wt.path} (idle ${Math.floor(age / 3600000)}h)`;
      if (c.dryRun) { once(store, ctx.now, `dry-run:${ref}`, "dry-run", { type: "dry-run", item: "", version: "", kind: REVIEW_KIND, detail }); continue; }
      if (store.hasLedgerRef(ref)) continue;
      try {
        const r = await deps.closeTerminal(session.handle);
        c.view.invalidate(wt.id);
        if (!r.ok) throw new Error(r.stderr.trim() || r.stdout.trim() || "Orca close failed");
        store.addLedger({ at: deps.now(), item: "", version: "", kind: REVIEW_KIND, outcome: "closed", detail: session.handle, source: "prflow", ref });
      } catch (e) {
        const failureRef = `action-failed:${ref}`;
        if (store.addLedger({ at: deps.now(), item: "", version: "", kind: REVIEW_KIND, outcome: "failed", detail, source: "prflow", ref: failureRef })) store.appendEvent(deps.now(), { type: "action-failed", item: "", version: "", kind: REVIEW_KIND, detail: `could not close idle reviewer ${session.handle}: ${short((e as Error).message, 200)}` });
      }
    }
  }
}

/**
 * Set a review worktree's Orca display name to the PR head branch. A failure is
 * reported once and never blocks the review; status sync tries again next tick.
 */
async function nameWorktree(c: Ctx, wt: OrcaWorktree, name: string, item: string, version: string): Promise<void> {
  if (!isDisplayName(name) || !isReviewBranch(wt.branch)) return;
  let res;
  try {
    res = await c.deps.nameReviewWorktree(wt.path, wt.branch, name);
  } catch (e) {
    res = { ok: false, stdout: "", stderr: (e as Error).message };
  }
  if (res.ok) {
    wt.displayName = name;
    return;
  }
  const detail = `orca-ide worktree set ${wt.path} --display-name ${name}: ${short(res.stderr.trim() || res.stdout.trim(), 200)}`;
  if (c.store.addLedger({ at: c.ctx.now, item, version, kind: REVIEW_KIND, outcome: "failed", detail, source: "prflow", ref: `failed:review-name:${wt.id}:${name}` }))
    c.store.appendEvent(c.ctx.now, { type: "action-failed", item, version, kind: REVIEW_KIND, detail });
}

const reviewerPrs = (result: ScanResult) => new Map(result.prs.filter((p) => p.role === "reviewer").map((p) => [`${p.repo}#${p.number}`.toLowerCase(), p]));

async function syncStatuses(c: ReviewCtx, result: ScanResult, items: Classification[]): Promise<void> {
  const prs = reviewerPrs(result);
  const classifications = new Map(items.filter((i) => i.role === "reviewer").map((i) => [i.key.toLowerCase(), i]));
  for (const wt of await c.view.worktrees()) {
    if (!isReviewBranch(wt.branch)) continue;
    const repoSlug = wt.repo.split("/")[1]?.toLowerCase().replace(/[^a-z0-9._-]/g, "-") ?? "";
    const canonicalPrefix = `prflow-review/${repoSlug}-`;
    const suffix = wt.branch.startsWith(canonicalPrefix) ? wt.branch.slice(canonicalPrefix.length) : "";
    const number = wt.linkedPr ?? (/^[1-9]\d*$/.test(suffix) ? Number(suffix) : null);
    if (number === null) continue;
    let pr = [...prs.values()].find((p) => p.repo.toLowerCase() === wt.repo.toLowerCase() && p.number === number);
    if (!pr) {
      try { pr = await fetchReviewPr(c.deps, c.cfg, wt.repo, number) ?? undefined; }
      catch (e) { result.errors.push(`review status ${wt.repo}#${number}: ${(e as Error).message}`); continue; }
    }
    if (!pr || pr.state !== "OPEN") continue;
    const key = `${pr.repo}#${pr.number}`.toLowerCase();
    const item = classifications.get(key);
    const h8 = pr.headSha.slice(0, 8);
    if (wt.linkedPr === null) {
      if (c.dryRun) once(c.store, c.ctx.now, `dry-run:review-link:${wt.id}:${pr.number}`, "dry-run", { type: "dry-run", item: key, version: h8, kind: REVIEW_KIND, detail: `would link ${wt.path} to PR #${pr.number} (orca-ide worktree set --pr ${pr.number})` });
      else await linkWorktree(c, wt, pr.number, key, h8);
    }
    if (pr.branch && isDisplayName(pr.branch) && wt.displayName !== pr.branch) {
      if (c.dryRun) once(c.store, c.ctx.now, `dry-run:review-name:${wt.id}:${pr.branch}`, "dry-run", { type: "dry-run", item: key, version: h8, kind: REVIEW_KIND, detail: `would set ${wt.path} display name ${pr.branch} (was ${wt.displayName ?? "unset"})` });
      else await nameWorktree(c, wt, pr.branch, key, h8);
    }
    const dispatch = c.store.findDispatch(`${pr.repo}#${pr.number}`, h8, REVIEW_KIND);
    const own = pr.reviews.filter((r) => r.author?.login.toLowerCase() === pr.account.toLowerCase() && r.at !== null && r.state !== "PENDING" && r.commitOid === pr.headSha).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
    // A deduplicated head shows the account's latest review, from an earlier head.
    const deduped = !own.length && dispatch?.state === "done" && c.store.hasLedgerRef(dedupRef(dispatch)) ? latestReview(pr) : null;
    const posted = own[0] ?? deduped ?? undefined;
    let status: string, comment: string;
    let unread: "--unread" | "--read" | undefined;
    let desiredUnread: boolean | undefined;
    const postedRef = `review-status-posted:${wt.id}:${h8}${own.length > 1 ? `:${posted?.at}` : ""}`;
    if (pr.isDraft) { status = c.cfg.review.statuses.draft; comment = "PR in draft"; }
    else if (!posted) {
      status = c.cfg.review.statuses.reviewing;
      comment = dispatch && OPEN_STATES.includes(dispatch.state as typeof OPEN_STATES[number]) ? `reviewing ${h8}` : item?.status.includes("required checks pending") ? `checks running on ${h8}` : `queued ${h8}`;
    } else {
      const mapping = posted.state === "APPROVED" ? [c.cfg.review.statuses.approved, "approved"] : posted.state === "CHANGES_REQUESTED" ? [c.cfg.review.statuses.changes, "changes requested"] : [c.cfg.review.statuses.reviewing, "commented"];
      status = mapping[0] as string; comment = deduped ? `${mapping[1]} at ${deduped.commitOid?.slice(0, 8) ?? "?"}, no new findings at ${h8}` : `${mapping[1]} at ${h8}`;
      desiredUnread = false;
      if (!c.store.hasLedgerRef(postedRef) && wt.isUnread !== false) unread = "--read";
    }
    if (desiredUnread === false && !c.store.hasLedgerRef(postedRef) && wt.isUnread === false) c.store.addLedger({ at: c.ctx.now, item: key, version: h8, kind: REVIEW_KIND, outcome: "posted-status-seen", detail: comment, source: "prflow", ref: postedRef });
    if (wt.workspaceStatus === status && wt.comment === comment && unread === undefined) continue;
    const ref = `review-status:${wt.id}:${h8}`;
    const writeKey = `${wt.id}:${status}:${comment}`;
    if (c.dryRun) { once(c.store, c.ctx.now, `dry-run:review-status:${writeKey}`, "dry-run", { type: "dry-run", item: key, version: h8, kind: REVIEW_KIND, detail: `would set ${wt.path} status ${status}, comment ${comment}${unread ? ` ${unread}` : ""}` }); continue; }
    const res = await c.deps.setReviewWorktree(wt.path, wt.branch, status, comment, unread);
    if (!res.ok) {
      const detail = `orca-ide worktree set ${wt.path}: ${short(res.stderr.trim() || res.stdout.trim(), 200)}`;
      if (c.store.addLedger({ at: c.ctx.now, item: key, version: h8, kind: REVIEW_KIND, outcome: "failed", detail, source: "prflow", ref: `failed:review-status:${writeKey}` })) c.store.appendEvent(c.ctx.now, { type: "action-failed", item: key, version: h8, kind: REVIEW_KIND, detail });
      continue;
    }
    if (desiredUnread === false && !c.store.hasLedgerRef(postedRef)) c.store.addLedger({ at: c.ctx.now, item: key, version: h8, kind: REVIEW_KIND, outcome: "posted-status-seen", detail: comment, source: "prflow", ref: postedRef });
  }
}

/** The review flow: monitor (before reconcile), act (after the agent flow), and the report annotation. */
export function makeReviewFlow(deps: TickDeps, store: Store, cfg: Config, templates: Templates): { monitor: Monitor; act: Act; annotate: Annotate } {
  let view = new OrcaView(deps);
  const announced = { n: 0 };
  const ctxOf = (ctx: Parameters<Act>[0], opts: TickOptions): ReviewCtx => ({ deps, store, cfg, templates, view, ctx, dryRun: opts.reviewDryRun ?? cfg.review.dryRun, announced });
  const reviewItems = (items: Classification[]) => new Map(items.filter((i) => i.role === "reviewer").map((i) => [i.key.toLowerCase(), i]));
  return {
    async monitor(ctx, _result: ScanResult, items, opts) {
      view = new OrcaView(deps);
      announced.n = 0;
      const c = ctxOf(ctx, opts);
      const byKey = reviewItems(items);
      const prs = reviewerPrs(_result);
      for (const d of store.dispatchesOfKind(REVIEW_KIND, OPEN_STATES)) {
        if (itemIgnored(cfg, d.item)) continue;
        const item = byKey.get(d.item.toLowerCase());
        const pr = prs.get(d.item.toLowerCase());
        if (await finishDeduped(c, d, pr)) continue;
        await monitorOne(c, d, { moved: reviewFinished(d, item, pr), nudge: () => nudgeText(c, d, item, pr), busyLimit: false });
      }
      await reap(c, prs);
      await syncStatuses(c, _result, items);
    },
    async act(ctx, result, items, opts) {
      const c = ctxOf(ctx, opts);
      const prs = reviewerPrs(result);
      // Normal requests first, then ones another reviewer already approved.
      const todo = items.filter((i) => i.role === "reviewer" && i.kind === REVIEW_KIND).sort((a, b) => Number(a.lowPriority ?? false) - Number(b.lowPriority ?? false));
      for (const item of todo) {
        const pr = prs.get(item.key.toLowerCase());
        if (pr) await dispatchReview(c, item, pr);
      }
    },
    annotate(items) {
      return items.map((i) => {
        if (i.role !== "reviewer" || i.kind !== REVIEW_KIND) return i;
        const d = store.findDispatch(i.key, head8(i), REVIEW_KIND);
        if (!d || d.state !== "done") return i;
        if (store.hasLedgerRef(dedupRef(d))) return { ...i, kind: "waiting", status: `head already reviewed (no new findings); ${i.status}`, nextAction: "none", owner: "others" };
        // The reviewer finished, but the item is still a review request: GitHub shows no review by the account on this head.
        return { ...i, owner: "you", nextAction: `reviewer #${d.id} finished but GitHub shows no review by ${i.account} on ${head8(i)}; review by hand or \`prflow recover ${d.id}\`` };
      });
    },
  };
}

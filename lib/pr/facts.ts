import { checkState } from "../pr-state.ts";
import type { Actor, Check, Comment, PrSnapshot, Review } from "./types.ts";

export interface CheckSummary {
  pending: boolean;
  /** Failed job ids. */
  failed: string[];
  cancelled: string[];
  total: number;
  requiredPending: number;
}

/** Job id: last URL path segment, else the check name. */
export function jobId(url: string | null, name: string): string {
  return (url ?? "").replace(/.*\//, "") || name;
}

/** Summarize checks. Every check counts the same; repo-specific caveats belong in each repo's docs. */
export function summarizeChecks(checks: Check[]): CheckSummary {
  const s: CheckSummary = { pending: false, failed: [], cancelled: [], total: checks.length, requiredPending: 0 };
  for (const c of checks) {
    const state = c.typename === "CheckRun"
      ? checkState({ __typename: "CheckRun", status: c.status, conclusion: c.conclusion })
      : checkState({ __typename: "StatusContext", state: c.state });
    if (state === "pending") {
      s.pending = true;
      if (c.isRequired) s.requiredPending++;
      continue;
    }
    const id = jobId(c.url, c.name);
    if (state === "fail") s.failed.push(id);
    else if (state === "cancelled") s.cancelled.push(id);
  }
  return s;
}

const human = (a: Actor, me: string): boolean => a !== null && a.typename !== "Bot" && a.login !== me;
const bot = (a: Actor): boolean => a !== null && a.typename === "Bot";

/**
 * System One judgments: GraphQL node id of a human approval or issue comment ->
 * probability that it asks the PR author to act. Missing ids keep the plain rules.
 */
export type Judgments = ReadonlyMap<string, number>;

/** An approval counts as feedback at or above this probability, or when `CHANGES_ASKED` matches. */
export const APPROVAL_ASKS_AT = 0.5;
/** A human issue comment stops counting as feedback only at or below this probability. */
export const COMMENT_IGNORED_AT = 0.1;

const judged = (id: string | undefined, judgments: Judgments | undefined): number | undefined =>
  id === undefined ? undefined : judgments?.get(id);

/**
 * True when a review asks for an answer: a human's non-informational review
 * with text or a change request, or a bot's change request. A bot's COMMENTED
 * review only summarizes its inline threads, which count on their own;
 * counting the summary too would retrigger after every thread reply.
 */
export function reviewFeedback(r: Pick<Review, "author" | "state" | "body" | "id">, me: string, judgments?: Judgments): boolean {
  if (human(r.author, me)) return !informationalApproval(r, judgments) && (r.body !== "" || r.state === "CHANGES_REQUESTED");
  return bot(r.author) && r.state === "CHANGES_REQUESTED";
}

/**
 * True when a human's issue comment counts as feedback: always, unless a
 * judgment says it asks for nothing (`p <= COMMENT_IGNORED_AT`).
 */
export function commentFeedback(c: Pick<Comment, "author" | "id">, me: string, judgments?: Judgments): boolean {
  if (!human(c.author, me)) return false;
  const p = judged(c.id, judgments);
  return p === undefined || p > COMMENT_IGNORED_AT;
}

/** True when the last comment of an unresolved thread by `a` waits for an answer: a human's or a bot's. */
export function threadFeedback(a: Actor, me: string): boolean {
  return human(a, me) || bot(a);
}
const mine = (a: Actor, me: string): boolean => a !== null && a.login === me;
const maxOf = (xs: string[]): string => xs.reduce((m, x) => (x > m ? x : m));
const CHANGES_ASKED = /\bchanges?\s+(?:needed|requested|required)\b|\brequest(?:ed|ing)?\s+changes\b|\bplease\s+(?:fix|change|address)\b/i;

/** True when an approval body matches the plain change-request pattern. */
export function asksForChanges(body: string): boolean {
  return CHANGES_ASKED.test(body);
}

/**
 * An approval whose body asks for no changes is informational. It asks when
 * `CHANGES_ASKED` matches or a judgment gives `p >= APPROVAL_ASKS_AT`.
 */
export function informationalApproval(r: Pick<Review, "state" | "body" | "id">, judgments?: Judgments): boolean {
  if (r.state !== "APPROVED" || CHANGES_ASKED.test(r.body)) return false;
  const p = judged(r.id, judgments);
  return p === undefined || p < APPROVAL_ASKS_AT;
}

function feedbackTimes(pr: PrSnapshot, me: string, judgments?: Judgments): { ours: string[]; theirs: string[] } {
  const ours: string[] = [];
  const theirs: string[] = [];
  collectCommentTimes(pr, me, ours, theirs, judgments);
  collectReviewTimes(pr, me, ours, theirs, judgments);
  collectThreadTimes(pr, me, theirs);
  return { ours, theirs };
}
function collectCommentTimes(pr: PrSnapshot, me: string, ours: string[], theirs: string[], judgments?: Judgments): void {
  for (const comment of pr.comments) {
    if (commentFeedback(comment, me, judgments)) theirs.push(comment.at);
    else if (mine(comment.author, me)) ours.push(comment.at);
  }
}
function collectReviewTimes(pr: PrSnapshot, me: string, ours: string[], theirs: string[], judgments?: Judgments): void {
  for (const review of pr.reviews) {
    if (review.at === null) continue;
    if (reviewFeedback(review, me, judgments)) theirs.push(review.at);
    else if (mine(review.author, me)) ours.push(review.at);
  }
}
function collectThreadTimes(pr: PrSnapshot, me: string, theirs: string[]): void {
  for (const thread of pr.threads) {
    const last = thread.comments.at(-1);
    if (!thread.isResolved && last && threadFeedback(last.author, me)) theirs.push(last.at);
  }
}

/**
 * Latest unanswered feedback newer than the head commit, or `null`. Feedback is
 * a human's, or any bot's change request or unresolved inline thread.
 * Bot issue comments (such as a walkthrough summary) never count. Optional
 * `judgments` refine human approvals and issue comments (see `Judgments`).
 */
export function unansweredFeedback(pr: PrSnapshot, me: string, judgments?: Judgments): string | null {
  const { ours, theirs } = feedbackTimes(pr, me, judgments);
  const newer = theirs.filter((time) => time > pr.headCommittedDate);
  if (newer.length === 0) return null;
  const latest = maxOf(newer);
  return ours.length > 0 && maxOf(ours) > latest ? null : latest;
}

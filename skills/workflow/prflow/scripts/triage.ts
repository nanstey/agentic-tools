/**
 * Ask System One (Jev) about an own PR's new human approvals and issue comments,
 * once per node id, question version, and body hash. Answers are cached, so a
 * tick never asks twice. No answer (no key, error, timeout) leaves the note out
 * of the map, which keeps today's rules for it.
 */
import type { Judgments } from "../../../../lib/pr/facts.ts";
import type { PrSnapshot } from "../../../../lib/pr/types.ts";
import { QUESTIONS, triageTargets, type NoulQuestion } from "./core/triage.ts";

/** Cached answers: probability that the note asks the author to act. */
export interface JudgmentCache {
  judgment(id: string, question: string, hash: string): number | null;
  putJudgment(id: string, question: string, hash: string, p: number, at: number): void;
}

/**
 * Most uncached Jev questions one scan may ask, across all PRs. Notes over the
 * cap get no judgment (today's rules) and are asked on a later scan.
 */
export const MAX_ASKS_PER_SCAN = 20;

/** Questions this scan may still ask; shared by every PR of one scan. */
export interface AskBudget {
  left: number;
}

export const askBudget = (): AskBudget => ({ left: MAX_ASKS_PER_SCAN });

/** Judgments for one PR. Without `budget`, the PR gets a fresh `MAX_ASKS_PER_SCAN`. */
export type Triage = (pr: PrSnapshot, budget?: AskBudget) => Promise<Judgments>;

/**
 * The part of `lib/system-one.ts`'s `Judge` this module uses: answers by
 * question id, or `null`. A noul answer carries `noul`, the probability of yes.
 */
export interface NoulJudge {
  ask(state: unknown, questions: Record<string, NoulQuestion>): Promise<Record<string, unknown> | null>;
}

/** Probability from a noul answer, or `null` when it is missing or malformed. */
function noul(a: unknown): number | null {
  const p = (a as { noul?: unknown } | null | undefined)?.noul;
  return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1 ? p : null;
}

export function makeTriage(judge: NoulJudge, cache: JudgmentCache, now: () => number): Triage {
  return async (pr, budget = askBudget()) => {
    const out = new Map<string, number>();
    await Promise.all(
      triageTargets(pr, pr.account).map(async (t) => {
        const { version, question } = QUESTIONS[t.kind];
        const hit = cache.judgment(t.id, version, t.hash);
        if (hit !== null) {
          out.set(t.id, hit);
          return;
        }
        // Spent synchronously, before any await, so the cap holds across parallel PRs.
        if (budget.left <= 0) return;
        budget.left--;
        const p = noul((await judge.ask({ kind: t.kind, body: t.body }, { asks: question }))?.asks);
        if (p === null) return;
        cache.putJudgment(t.id, version, t.hash, p, now());
        out.set(t.id, p);
      }),
    );
    return out;
  };
}

/**
 * Ask System One (Jev) about an own PR's new human approvals and issue comments,
 * once per node id, question version, and body hash. Answers are cached, so a
 * tick never asks twice. No answer (no key, error, timeout) leaves the note out
 * of the map, which keeps today's rules for it.
 */
import type { Judgments } from "../../../../lib/pr/facts.ts";
import type { PrSnapshot } from "../../../../lib/pr/types.ts";
import type { Judge } from "../../../../lib/system-one.ts";
import { QUESTIONS, triageTargets } from "./core/triage.ts";

/** Cached answers: probability that the note asks the author to act. */
export interface JudgmentCache {
  judgment(id: string, question: string, hash: string): number | null;
  putJudgment(id: string, question: string, hash: string, p: number, at: number): void;
}

export type Triage = (pr: PrSnapshot) => Promise<Judgments>;

export function makeTriage(judge: Judge, cache: JudgmentCache, now: () => number): Triage {
  return async (pr) => {
    const out = new Map<string, number>();
    await Promise.all(
      triageTargets(pr, pr.account).map(async (t) => {
        const { version, question } = QUESTIONS[t.kind];
        const hit = cache.judgment(t.id, version, t.hash);
        if (hit !== null) {
          out.set(t.id, hit);
          return;
        }
        const a = await judge.ask({ kind: t.kind, body: t.body }, { asks: question });
        if (!a) return;
        cache.putJudgment(t.id, version, t.hash, a.asks.noul, now());
        out.set(t.id, a.asks.noul);
      }),
    );
    return out;
  };
}

/**
 * Minimal TypeSafe System One (Jev) client for skill scripts. No dependencies;
 * Node 22 `fetch`.
 *
 * `ask` never throws. It returns `null` when the key is unset, the feature is
 * switched off (`AGENTIC_TOOLS_SYSTEM_ONE=0`), the request fails or times out,
 * or any answer is malformed. Callers treat `null` as "keep today's behaviour".
 */

export type NoulQuestion = { type: "noul"; instructions: string; criteria?: { true: string; false: string } };
export type ChoiceQuestion = { type: "choice"; instructions: string; criteria: Record<string, string> };
export type Question = NoulQuestion | ChoiceQuestion;

export type NoulAnswer = { noul: number };
export type ChoiceAnswer = { choice: string; confidence: number; probabilities: Record<string, number> };
export type Answer = NoulAnswer | ChoiceAnswer;

/** Answers keyed like the questions; a noul question yields `NoulAnswer`, a choice `ChoiceAnswer`. */
export type Answers<Q extends Record<string, Question>> = { [K in keyof Q]: Q[K] extends NoulQuestion ? NoulAnswer : ChoiceAnswer };

export interface Judge {
  ask<Q extends Record<string, Question>>(state: unknown, questions: Q): Promise<Answers<Q> | null>;
}

export const DEFAULT_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_MODEL = "jev-latest";
export const TIMEOUT_MS = 3000;

const prob = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;

function valid(q: Question, a: unknown): boolean {
  if (typeof a !== "object" || a === null) return false;
  const r = a as Record<string, unknown>;
  if (q.type === "noul") return prob(r.noul);
  if (typeof r.choice !== "string" || !(r.choice in q.criteria) || !prob(r.confidence)) return false;
  const p = r.probabilities;
  return typeof p === "object" && p !== null && Object.values(p).every(prob);
}

/** Keep only the fields the contract names, so callers never see extra server fields. */
function pick(q: Question, a: Record<string, unknown>): Answer {
  return q.type === "noul"
    ? { noul: a.noul as number }
    : { choice: a.choice as string, confidence: a.confidence as number, probabilities: { ...(a.probabilities as Record<string, number>) } };
}

/** A judge that always answers `null`. */
export const offJudge: Judge = { ask: async () => null };

/**
 * Build a judge from the environment: `TYPESAFE_API_KEY` (required),
 * `TYPESAFE_BASE_URL`, `AGENTIC_TOOLS_JEV_MODEL`, `AGENTIC_TOOLS_SYSTEM_ONE=0` to disable.
 */
export function jevFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Judge {
  const key = env.TYPESAFE_API_KEY?.trim();
  if (!key || env.AGENTIC_TOOLS_SYSTEM_ONE === "0") return offJudge;
  const url = `${(env.TYPESAFE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "")}/v1/systemone`;
  const model = env.AGENTIC_TOOLS_JEV_MODEL || DEFAULT_MODEL;
  return {
    async ask(state, questions) {
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ model, state, questions }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { answers?: Record<string, unknown> };
        const out: Record<string, Answer> = {};
        for (const [id, q] of Object.entries(questions)) {
          const a = body?.answers?.[id];
          if (!valid(q, a)) return null;
          out[id] = pick(q, a as Record<string, unknown>);
        }
        return out as Answers<typeof questions>;
      } catch {
        return null;
      }
    },
  };
}

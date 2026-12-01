/**
 * Minimal TypeSafe System One (Jev) client for skill scripts. No dependencies;
 * Node 22 `fetch`.
 *
 * `ask` never throws. It returns `null` when no key is set, when
 * `AGENTIC_TOOLS_SYSTEM_ONE=0`, on a non-2xx response, a network error, a
 * timeout, or an answer that is missing an expected id or holds a non-finite
 * number. Callers treat `null` as "no judgment" and keep their current behaviour.
 *
 * Environment: `TYPESAFE_API_KEY` (required), `TYPESAFE_BASE_URL` (default
 * `https://api.typesafe.ai`), `AGENTIC_TOOLS_JEV_MODEL` (default `jev-latest`),
 * `AGENTIC_TOOLS_SYSTEM_ONE=0` (disable every call).
 */

export type Question =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type Answer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: Record<string, number> };

export interface Judge {
  /** Answers by question id, or null when unconfigured, disabled, timed out, or malformed. Never throws. */
  ask(state: unknown, questions: Record<string, Question>): Promise<Record<string, Answer> | null>;
}

export const DEFAULT_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_TIMEOUT_MS = 3_000;

/** A judge that never answers: every caller keeps its current behaviour. */
export const noJudge: Judge = { ask: async () => null };

export interface JevOptions {
  /** Request timeout in ms (default 3 s). */
  timeoutMs?: number;
  /** `fetch` to use; tests pass a stub. */
  fetch?: typeof fetch;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function probabilities(p: unknown): Record<string, number> | null {
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(p)) {
    if (!finite(v)) return null;
    out[k] = v;
  }
  return out;
}

/** One answer checked against its question, or null when malformed. */
function parseAnswer(q: Question, raw: unknown): Answer | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (q.type === "noul") return finite(a.noul) ? { type: "noul", noul: a.noul } : null;
  const probs = probabilities(a.probabilities);
  if (!probs || !finite(a.confidence)) return null;
  if (q.type === "choice") {
    if (typeof a.choice !== "string" || !(a.choice in q.criteria)) return null;
    return { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: probs };
  }
  return finite(a.score) ? { type: "score", score: a.score, confidence: a.confidence, probabilities: probs } : null;
}

/** Every expected answer, or null when any is missing or malformed. */
export function parseAnswers(questions: Record<string, Question>, body: unknown): Record<string, Answer> | null {
  const answers = body && typeof body === "object" ? (body as { answers?: unknown }).answers : undefined;
  if (!answers || typeof answers !== "object") return null;
  const out: Record<string, Answer> = {};
  for (const [id, q] of Object.entries(questions)) {
    const a = parseAnswer(q, (answers as Record<string, unknown>)[id]);
    if (!a) return null;
    out[id] = a;
  }
  return out;
}

/** A judge configured from the environment; `noJudge` behaviour when no key is set or System One is disabled. */
export function jevFromEnv(env: NodeJS.ProcessEnv = process.env, opts: JevOptions = {}): Judge {
  const key = env.TYPESAFE_API_KEY?.trim();
  if (!key || env.AGENTIC_TOOLS_SYSTEM_ONE === "0") return noJudge;
  const base = (env.TYPESAFE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = env.AGENTIC_TOOLS_JEV_MODEL?.trim() || DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = opts.fetch ?? fetch;
  return {
    async ask(state, questions) {
      if (!Object.keys(questions).length) return null;
      try {
        const res = await doFetch(`${base}/v1/systemone`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ model, state, questions }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        return parseAnswers(questions, await res.json());
      } catch {
        return null;
      }
    },
  };
}

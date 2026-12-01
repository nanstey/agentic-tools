/**
 * Minimal TypeSafe System One (Jev) client. No dependencies; uses Node 22 `fetch`.
 *
 * `ask` never throws. It returns `null` when the client is unconfigured
 * (`TYPESAFE_API_KEY` unset), disabled (`AGENTIC_TOOLS_SYSTEM_ONE=0`), the
 * request fails or times out, or any answer is missing or malformed. Callers
 * treat `null` as "no judgment" and keep their existing behaviour.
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
export interface JevOptions {
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Request timeout in milliseconds; default 3000. */
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://api.typesafe.ai";
const DEFAULT_MODEL = "jev-latest";
const DEFAULT_TIMEOUT_MS = 3000;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const probabilities = (value: unknown): value is Record<string, number> => record(value) && Object.values(value).every(finite);

function parseAnswer(question: Question, raw: unknown): Answer | null {
  if (!record(raw)) return null;
  if (question.type === "noul") return finite(raw.noul) ? { type: "noul", noul: raw.noul } : null;
  if (question.type === "choice") {
    return typeof raw.choice === "string" && finite(raw.confidence) && probabilities(raw.probabilities)
      ? { type: "choice", choice: raw.choice, confidence: raw.confidence, probabilities: raw.probabilities } : null;
  }
  return finite(raw.score) && finite(raw.confidence) && probabilities(raw.probabilities)
    ? { type: "score", score: raw.score, confidence: raw.confidence, probabilities: raw.probabilities } : null;
}

/** Parses an API response body into answers for every question, or null if any is missing or malformed. */
export function parseAnswers(questions: Record<string, Question>, body: unknown): Record<string, Answer> | null {
  if (!record(body) || !record(body.answers)) return null;
  const answers: Record<string, Answer> = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = parseAnswer(question, body.answers[id]);
    if (!answer) return null;
    answers[id] = answer;
  }
  return answers;
}

/** A judge that never answers; `ask` always resolves to null. */
export const NO_JUDGE: Judge = { ask: async () => null };

export function jevFromEnv(env: NodeJS.ProcessEnv = process.env, options: JevOptions = {}): Judge {
  const key = env.TYPESAFE_API_KEY?.trim();
  if (!key || env.AGENTIC_TOOLS_SYSTEM_ONE === "0") return NO_JUDGE;
  const url = `${(env.TYPESAFE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "")}/v1/systemone`;
  const model = env.AGENTIC_TOOLS_JEV_MODEL?.trim() || DEFAULT_MODEL;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    async ask(state, questions) {
      try {
        const response = await doFetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model, state, questions }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) return null;
        return parseAnswers(questions, await response.json());
      } catch {
        return null;
      }
    },
  };
}

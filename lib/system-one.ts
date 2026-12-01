/**
 * Minimal TypeSafe System One (Jev) client shared by skill scripts.
 *
 * `jevFromEnv(env).ask(state, questions)` POSTs to
 * `${TYPESAFE_BASE_URL:-https://api.typesafe.ai}/v1/systemone` with
 * `Authorization: Bearer $TYPESAFE_API_KEY` and model
 * `${AGENTIC_TOOLS_JEV_MODEL:-jev-latest}`, and returns the answers by question
 * id. It returns `null`, and never throws, when the key is unset,
 * `AGENTIC_TOOLS_SYSTEM_ONE=0`, the response is not 2xx, the call times out
 * (3 s by default), or an answer is missing or malformed. Callers treat `null`
 * as "no judgment" and keep their behaviour without System One.
 *
 * Tests inject a fake `Judge`; CI never calls the network.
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
  /** Defaults to the global `fetch`; tests pass a stub. */
  fetch?: typeof fetch;
  /** Request timeout in milliseconds; default 3000. */
  timeoutMs?: number;
}

export const DEFAULT_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_TIMEOUT_MS = 3000;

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

/** The answer to `q`, or null when `raw` does not match its type. */
export function parseAnswer(q: Question, raw: unknown): Answer | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (q.type === "noul") return finite(a.noul) ? { type: "noul", noul: a.noul } : null;
  const probs = probabilities(a.probabilities);
  if (!probs || !finite(a.confidence)) return null;
  if (q.type === "choice") {
    return typeof a.choice === "string" && a.choice in q.criteria ? { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: probs } : null;
  }
  return finite(a.score) ? { type: "score", score: a.score, confidence: a.confidence, probabilities: probs } : null;
}

/** A Judge configured from the environment; a no-op Judge (always null) without a key or when disabled. */
export function jevFromEnv(env: NodeJS.ProcessEnv = process.env, opts: JevOptions = {}): Judge {
  const key = env.TYPESAFE_API_KEY?.trim();
  if (!key || env.AGENTIC_TOOLS_SYSTEM_ONE === "0") return { ask: async () => null };
  const base = (env.TYPESAFE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = env.AGENTIC_TOOLS_JEV_MODEL?.trim() || DEFAULT_MODEL;
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    async ask(state, questions) {
      // A ref'd timer (unlike `AbortSignal.timeout`) keeps the process alive until the timeout fires.
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(new Error("System One timeout")), timeoutMs);
      try {
        const res = await doFetch(`${base}/v1/systemone`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model, state, questions }),
          signal: ctl.signal,
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { answers?: Record<string, unknown> } | null;
        const raw = body?.answers;
        if (!raw || typeof raw !== "object") return null;
        const out: Record<string, Answer> = {};
        for (const [id, q] of Object.entries(questions)) {
          const a = parseAnswer(q, raw[id]);
          if (!a) return null;
          out[id] = a;
        }
        return out;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Typed extraction from text, behind a provider interface. The one provider is
 * Cloudflare Workers AI Clairic (`@cf/cloudflare/clairic`), off unless its
 * credentials are set. Callers treat `null` as "no extraction" and keep their
 * existing behaviour, so a missing key, an error, or an odd response never
 * changes output. No dependencies; Node 22 `fetch`.
 *
 * Text answers are spans of the state. Callers must re-slice the text from the
 * state by span (`groundedList`) and never trust the generated `value`.
 */

export type Span = [number, number];

/** A field spec as Clairic accepts it. Only the keys prflow uses are typed; others pass through. */
export interface FieldSpec {
  type: string;
  items?: string;
  instructions?: string;
  [key: string]: unknown;
}

/** The subset of a Clairic answer that callers read. Unknown or malformed keys are dropped. */
export interface ExtractAnswer {
  type: string;
  value: unknown;
  span?: Span | null;
  /** Lists: one span or `null` per item. */
  spans?: (Span | null)[];
  p_null?: number;
  /** Lists: null probability per item. */
  p_nulls?: number[];
  confidence?: number;
  /** Lists: confidence per item. */
  confidences?: number[];
}

export interface Extractor {
  /** Answers by field name, or `null` when extraction is off or failed. Never throws. */
  extract(state: string, fields: Record<string, FieldSpec>): Promise<Record<string, ExtractAnswer> | null>;
}

/** Always `null`: the extractor when no provider is configured. Makes no network calls. */
export const noExtractor: Extractor = { extract: async () => null };

export const CLAIRIC_MODEL = "@cf/cloudflare/clairic";
export const CLAIRIC_TIMEOUT_MS = 10_000;

type Fetch = typeof fetch;

/**
 * Clairic from the environment. Returns `noExtractor` when `AGENTIC_TOOLS_CLAIRIC=0`
 * or when neither `AGENTIC_TOOLS_CLAIRIC_URL` nor both `CLOUDFLARE_ACCOUNT_ID` and
 * `CLOUDFLARE_AUTH_TOKEN` are set. `AGENTIC_TOOLS_CLAIRIC_URL` replaces the
 * Workers AI endpoint (a gateway or proxy); the token is sent when set.
 */
export function clairicFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl: Fetch = fetch, timeoutMs = CLAIRIC_TIMEOUT_MS): Extractor {
  if (env.AGENTIC_TOOLS_CLAIRIC === "0") return noExtractor;
  const token = env.CLOUDFLARE_AUTH_TOKEN?.trim() || null;
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim() || null;
  const override = env.AGENTIC_TOOLS_CLAIRIC_URL?.trim() || null;
  const url = override ?? (account && token ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${CLAIRIC_MODEL}` : null);
  if (!url) return noExtractor;
  return {
    async extract(state, fields) {
      // A ref'd timer (unlike AbortSignal.timeout) keeps the process alive until the request settles or aborts.
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(new Error("clairic timeout")), timeoutMs);
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ model: "clairic", state, fields }),
          signal: abort.signal,
        });
        if (!res.ok) return null;
        return parseClairic(await res.json(), state, Object.keys(fields));
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isSpan = (x: unknown): x is Span => Array.isArray(x) && x.length === 2 && Number.isInteger(x[0]) && Number.isInteger(x[1]);

/**
 * Parse a Clairic response. UNVERIFIED shape: taken from the Workers AI model
 * page and output schema (developers.cloudflare.com/workers-ai/models/clairic),
 * not from a live call. The REST API may wrap the model output in
 * `{ result, success }`; both forms are accepted. Returns `null` when any
 * requested field is missing or malformed, or when the model saw a different
 * state than was sent (`state_text`), since spans would then point elsewhere.
 */
export function parseClairic(body: unknown, state: string, fieldNames: string[]): Record<string, ExtractAnswer> | null {
  if (!isObj(body)) return null;
  if (body.success === false) return null;
  const out = isObj(body.result) ? body.result : body;
  if (!isObj(out.answers)) return null;
  if (typeof out.state_text === "string" && out.state_text !== state) return null;
  const answers: Record<string, ExtractAnswer> = {};
  for (const name of fieldNames) {
    const a = parseAnswer(out.answers[name]);
    if (!a) return null;
    answers[name] = a;
  }
  return answers;
}

function parseAnswer(x: unknown): ExtractAnswer | null {
  if (!isObj(x) || typeof x.type !== "string" || !("value" in x)) return null;
  const a: ExtractAnswer = { type: x.type, value: x.value };
  if (x.span === null || isSpan(x.span)) a.span = x.span;
  if (Array.isArray(x.spans) && x.spans.every((s) => s === null || isSpan(s))) a.spans = x.spans as (Span | null)[];
  if (isNum(x.p_null)) a.p_null = x.p_null;
  if (Array.isArray(x.p_nulls) && x.p_nulls.every(isNum)) a.p_nulls = x.p_nulls;
  if (isNum(x.confidence)) a.confidence = x.confidence;
  if (Array.isArray(x.confidences) && x.confidences.every(isNum)) a.confidences = x.confidences;
  return a;
}

/**
 * The items of a list answer, each re-sliced from `state` by its span, or
 * `null` unless every item is grounded: the answer is a list whose value is an
 * array, it has one span per item, each span lies inside `state` and is
 * non-empty, and the answer's and each item's null probability is below
 * `maxPNull`. An empty list is `[]`.
 */
export function groundedList(state: string, a: ExtractAnswer | undefined, maxPNull = 0.5): string[] | null {
  if (!a || a.type !== "list" || !Array.isArray(a.value)) return null;
  if (a.p_null !== undefined && !(a.p_null < maxPNull)) return null;
  const n = a.value.length;
  if (!a.spans || a.spans.length !== n) return null;
  if (a.p_nulls && a.p_nulls.length !== n) return null;
  const items: string[] = [];
  for (let i = 0; i < n; i++) {
    const s = a.spans[i];
    if (!s || s[0] < 0 || s[1] <= s[0] || s[1] > state.length) return null;
    const p = a.p_nulls?.[i];
    if (p !== undefined && !(p < maxPNull)) return null;
    items.push(state.slice(s[0], s[1]));
  }
  return items;
}

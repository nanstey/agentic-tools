import assert from "node:assert/strict";
import test from "node:test";
import { jevFromEnv, noJudge, parseAnswers, type Question } from "../system-one.ts";

const Q: Record<string, Question> = {
  kind: { type: "choice", instructions: "Pick one.", criteria: { a: "A", b: "B" } },
  yes: { type: "noul", instructions: "Is it?" },
};
const GOOD = {
  model: "jev-latest",
  answers: {
    kind: { type: "choice", choice: "a", confidence: 0.9, probabilities: { a: 0.95, b: 0.05 } },
    yes: { type: "noul", noul: 0.2 },
  },
};

interface Call { url: string; init: RequestInit }

function stub(respond: (c: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(url), init: init ?? {} };
    calls.push(c);
    return respond(c);
  }) as typeof fetch;
  return { fetch: f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("no key or AGENTIC_TOOLS_SYSTEM_ONE=0 answers null without a request", async () => {
  const s = stub(() => json(GOOD));
  assert.equal(await jevFromEnv({}, { fetch: s.fetch }).ask({}, Q), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: "  " }, { fetch: s.fetch }).ask({}, Q), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: "k", AGENTIC_TOOLS_SYSTEM_ONE: "0" }, { fetch: s.fetch }).ask({}, Q), null);
  assert.equal(await noJudge.ask({}, Q), null);
  assert.equal(s.calls.length, 0);
});

test("posts state, questions, and model with the bearer key, and returns answers by id", async () => {
  const s = stub(() => json(GOOD));
  const out = await jevFromEnv({ TYPESAFE_API_KEY: "k1" }, { fetch: s.fetch }).ask({ x: 1 }, Q);
  assert.deepEqual(out, GOOD.answers);
  const c = s.calls[0];
  assert.equal(c?.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(c?.init.method, "POST");
  assert.equal((c?.init.headers as Record<string, string>).Authorization, "Bearer k1");
  assert.deepEqual(JSON.parse(String(c?.init.body)), { model: "jev-latest", state: { x: 1 }, questions: Q });
});

test("base URL and model come from the environment", async () => {
  const s = stub(() => json(GOOD));
  await jevFromEnv({ TYPESAFE_API_KEY: "k", TYPESAFE_BASE_URL: "http://local:9/", AGENTIC_TOOLS_JEV_MODEL: "jev-x" }, { fetch: s.fetch }).ask("s", Q);
  assert.equal(s.calls[0]?.url, "http://local:9/v1/systemone");
  assert.equal(JSON.parse(String(s.calls[0]?.init.body)).model, "jev-x");
});

test("non-2xx, network errors, bad JSON, and timeouts answer null", async () => {
  const env = { TYPESAFE_API_KEY: "k" };
  assert.equal(await jevFromEnv(env, { fetch: stub(() => json({ error: "no" }, 401)).fetch }).ask({}, Q), null);
  assert.equal(await jevFromEnv(env, { fetch: stub(() => { throw new Error("ECONNREFUSED"); }).fetch }).ask({}, Q), null);
  assert.equal(await jevFromEnv(env, { fetch: stub(() => new Response("not json")).fetch }).ask({}, Q), null);
  // A request that never answers. The ref'd timer stands in for the open socket that keeps a real fetch alive.
  const hang = stub((c) => new Promise<Response>((_, reject) => {
    const alive = setTimeout(() => reject(new Error("test stub was never aborted")), 5_000);
    c.init.signal?.addEventListener("abort", () => {
      clearTimeout(alive);
      reject(new Error("aborted"));
    });
  }));
  assert.equal(await jevFromEnv(env, { fetch: hang.fetch, timeoutMs: 20 }).ask({}, Q), null);
});

test("an answer missing an id, of an unknown label, or with a non-finite number is malformed", () => {
  assert.deepEqual(parseAnswers(Q, GOOD), GOOD.answers);
  assert.equal(parseAnswers(Q, { answers: { kind: GOOD.answers.kind } }), null);
  assert.equal(parseAnswers(Q, { answers: { ...GOOD.answers, kind: { ...GOOD.answers.kind, choice: "c" } } }), null);
  assert.equal(parseAnswers(Q, { answers: { ...GOOD.answers, yes: { noul: "0.5" } } }), null);
  assert.equal(parseAnswers(Q, { answers: { ...GOOD.answers, kind: { ...GOOD.answers.kind, probabilities: { a: null } } } }), null);
  assert.equal(parseAnswers(Q, { answers: { ...GOOD.answers, kind: { ...GOOD.answers.kind, confidence: Number.NaN } } }), null);
  assert.equal(parseAnswers(Q, null), null);
  const score: Record<string, Question> = { s: { type: "score", instructions: "How much?", criteria: ["none", "some", "all"] } };
  assert.deepEqual(parseAnswers(score, { answers: { s: { score: 1.2, confidence: 0.7, probabilities: { 0: 0.1, 1: 0.6, 2: 0.3 } } } }), {
    s: { type: "score", score: 1.2, confidence: 0.7, probabilities: { 0: 0.1, 1: 0.6, 2: 0.3 } },
  });
});

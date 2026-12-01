import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_BASE_URL, DEFAULT_MODEL, jevFromEnv, type Question } from "../system-one.ts";

const Q = {
  asks: { type: "noul", instructions: "Does it ask?", criteria: { true: "yes", false: "no" } },
  kind: { type: "choice", instructions: "Which?", criteria: { a: "A", b: "B" } },
} satisfies Record<string, Question>;

const ANSWERS = { asks: { type: "noul", noul: 0.9 }, kind: { type: "choice", choice: "a", confidence: 0.8, probabilities: { a: 0.8, b: 0.2 } } };

function stub(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test("jevFromEnv posts state, questions, and model and returns answers by id", async () => {
  const s = stub(200, { model: "jev-x", answers: ANSWERS, usage: {} });
  const judge = jevFromEnv({ TYPESAFE_API_KEY: "k" }, s.fetchImpl);
  const out = await judge.ask({ body: "hi" }, Q);
  assert.deepEqual(out, { asks: { noul: 0.9 }, kind: { choice: "a", confidence: 0.8, probabilities: { a: 0.8, b: 0.2 } } });
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.url, `${DEFAULT_BASE_URL}/v1/systemone`);
  assert.equal((s.calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer k");
  assert.deepEqual(JSON.parse(String(s.calls[0]!.init.body)), { model: DEFAULT_MODEL, state: { body: "hi" }, questions: Q });
});

test("jevFromEnv honours base URL and model overrides", async () => {
  const s = stub(200, { answers: ANSWERS });
  await jevFromEnv({ TYPESAFE_API_KEY: "k", TYPESAFE_BASE_URL: "http://local/", AGENTIC_TOOLS_JEV_MODEL: "jev-test" }, s.fetchImpl).ask("x", Q);
  assert.equal(s.calls[0]!.url, "http://local/v1/systemone");
  assert.equal(JSON.parse(String(s.calls[0]!.init.body)).model, "jev-test");
});

test("jevFromEnv returns null without a key or when switched off, and never calls fetch", async () => {
  const s = stub(200, { answers: ANSWERS });
  assert.equal(await jevFromEnv({}, s.fetchImpl).ask("x", Q), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: " " }, s.fetchImpl).ask("x", Q), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: "k", AGENTIC_TOOLS_SYSTEM_ONE: "0" }, s.fetchImpl).ask("x", Q), null);
  assert.equal(s.calls.length, 0);
});

test("jevFromEnv returns null on non-2xx, bad JSON, malformed answers, or a thrown fetch", async () => {
  const env = { TYPESAFE_API_KEY: "k" };
  assert.equal(await jevFromEnv(env, stub(500, { answers: ANSWERS }).fetchImpl).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, stub(200, "not json").fetchImpl).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, stub(200, { answers: { asks: ANSWERS.asks } }).fetchImpl).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, stub(200, { answers: { ...ANSWERS, asks: { noul: 1.5 } } }).fetchImpl).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, stub(200, { answers: { ...ANSWERS, kind: { ...ANSWERS.kind, choice: "z" } } }).fetchImpl).ask("x", Q), null);
  const boom = (async () => { throw new Error("timeout"); }) as unknown as typeof fetch;
  assert.equal(await jevFromEnv(env, boom).ask("x", Q), null);
});

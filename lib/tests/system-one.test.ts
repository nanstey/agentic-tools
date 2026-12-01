import assert from "node:assert/strict";
import test from "node:test";
import { jevFromEnv, type Question } from "../system-one.ts";

const Q: Record<string, Question> = {
  ok: { type: "noul", instructions: "Is it ok?", criteria: { true: "yes", false: "no" } },
  kind: { type: "choice", instructions: "Which kind?", criteria: { a: "A", b: "B" } },
};
const GOOD = {
  model: "jev-latest",
  answers: {
    ok: { type: "noul", noul: 0.9 },
    kind: { type: "choice", choice: "a", confidence: 0.8, probabilities: { a: 0.9, b: 0.1 } },
  },
};

interface Call { url: string; init: RequestInit }
function stub(respond: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("posts model, state, and questions with the bearer key and returns answers by id", async () => {
  const s = stub(() => json(GOOD));
  const j = jevFromEnv({ TYPESAFE_API_KEY: "k1", TYPESAFE_BASE_URL: "https://example.test/", AGENTIC_TOOLS_JEV_MODEL: "jev-x" }, { fetch: s.fetch });
  const out = await j.ask({ text: "hi" }, Q);
  assert.deepEqual(out, {
    ok: { type: "noul", noul: 0.9 },
    kind: { type: "choice", choice: "a", confidence: 0.8, probabilities: { a: 0.9, b: 0.1 } },
  });
  assert.equal(s.calls.length, 1);
  const c = s.calls[0]!;
  assert.equal(c.url, "https://example.test/v1/systemone");
  assert.equal(c.init.method, "POST");
  assert.equal((c.init.headers as Record<string, string>).authorization, "Bearer k1");
  assert.deepEqual(JSON.parse(String(c.init.body)), { model: "jev-x", state: { text: "hi" }, questions: Q });
});

test("defaults the base URL and model", async () => {
  const s = stub(() => json(GOOD));
  await jevFromEnv({ TYPESAFE_API_KEY: "k" }, { fetch: s.fetch }).ask("x", Q);
  assert.equal(s.calls[0]!.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(JSON.parse(String(s.calls[0]!.init.body)).model, "jev-latest");
});

test("returns null without calling when unconfigured or disabled", async () => {
  const s = stub(() => json(GOOD));
  assert.equal(await jevFromEnv({}, { fetch: s.fetch }).ask("x", Q), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: "  " }, { fetch: s.fetch }).ask("x", Q), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: "k", AGENTIC_TOOLS_SYSTEM_ONE: "0" }, { fetch: s.fetch }).ask("x", Q), null);
  assert.equal(s.calls.length, 0);
});

test("returns null on non-2xx, network errors, bad JSON, and timeouts", async () => {
  const env = { TYPESAFE_API_KEY: "k" };
  assert.equal(await jevFromEnv(env, { fetch: stub(() => json({ error: "no" }, 500)).fetch }).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, { fetch: stub(() => json({ error: "no" }, 422)).fetch }).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, { fetch: stub(() => Promise.reject(new Error("offline"))).fetch }).ask("x", Q), null);
  assert.equal(await jevFromEnv(env, { fetch: stub(() => new Response("not json")).fetch }).ask("x", Q), null);
  const hang = ((_u: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as unknown as typeof fetch;
  assert.equal(await jevFromEnv(env, { fetch: hang, timeoutMs: 20 }).ask("x", Q), null);
});

test("returns null when an answer is missing or malformed", async () => {
  const env = { TYPESAFE_API_KEY: "k" };
  const ask = (answers: unknown) => jevFromEnv(env, { fetch: stub(() => json({ answers })).fetch }).ask("x", Q);
  assert.equal(await ask({ ok: GOOD.answers.ok }), null);
  assert.equal(await ask({ ...GOOD.answers, ok: { type: "noul", noul: "high" } }), null);
  assert.equal(await ask({ ...GOOD.answers, kind: { ...GOOD.answers.kind, choice: "c" } }), null);
  assert.equal(await ask({ ...GOOD.answers, kind: { ...GOOD.answers.kind, confidence: null } }), null);
  assert.equal(await ask({ ...GOOD.answers, kind: { ...GOOD.answers.kind, probabilities: { a: "x" } } }), null);
  assert.equal(await ask(null), null);
});

import assert from "node:assert/strict";
import test from "node:test";
import { jevFromEnv, type Question } from "../system-one.ts";

const questions: Record<string, Question> = {
  ui: { type: "noul", instructions: "Is it UI?", criteria: { true: "yes", false: "no" } },
  kind: { type: "choice", instructions: "Which kind?", criteria: { a: "A", b: "B" } },
};
const goodBody = { answers: { ui: { type: "noul", noul: 0.03 }, kind: { type: "choice", choice: "a", confidence: 0.9, probabilities: { a: 0.9, b: 0.1 } } } };
type Call = { url: string; init: RequestInit };
function stub(respond: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init: init ?? {} }); return respond(); }) as typeof fetch;
  return { fetch: fake, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("posts state and questions with key, default URL, and default model", async () => {
  const { fetch, calls } = stub(() => json(goodBody));
  const answers = await jevFromEnv({ TYPESAFE_API_KEY: "k" }, { fetch }).ask({ x: 1 }, questions);
  assert.deepEqual(answers, { ui: { type: "noul", noul: 0.03 }, kind: { type: "choice", choice: "a", confidence: 0.9, probabilities: { a: 0.9, b: 0.1 } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer k");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { model: "jev-latest", state: { x: 1 }, questions });
});

test("honours base URL and model overrides", async () => {
  const { fetch, calls } = stub(() => json(goodBody));
  await jevFromEnv({ TYPESAFE_API_KEY: "k", TYPESAFE_BASE_URL: "http://localhost:9/", AGENTIC_TOOLS_JEV_MODEL: "jev-1.14.0" }, { fetch }).ask({}, questions);
  assert.equal(calls[0]!.url, "http://localhost:9/v1/systemone");
  assert.equal(JSON.parse(String(calls[0]!.init.body)).model, "jev-1.14.0");
});

test("returns null without calling the network when unconfigured or disabled", async () => {
  const { fetch, calls } = stub(() => json(goodBody));
  assert.equal(await jevFromEnv({}, { fetch }).ask({}, questions), null);
  assert.equal(await jevFromEnv({ TYPESAFE_API_KEY: "k", AGENTIC_TOOLS_SYSTEM_ONE: "0" }, { fetch }).ask({}, questions), null);
  assert.equal(calls.length, 0);
});

test("returns null on non-2xx, network error, timeout, and malformed answers", async () => {
  const env = { TYPESAFE_API_KEY: "k" };
  assert.equal(await jevFromEnv(env, stub(() => json({ error: "nope" }, 500))).ask({}, questions), null);
  assert.equal(await jevFromEnv(env, stub(() => { throw new Error("offline"); })).ask({}, questions), null);
  // AbortSignal.timeout is unref'd; a real fetch keeps the event loop alive, so the stub must too.
  const hang: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
    const alive = setTimeout(() => reject(new Error("timeout did not abort")), 5000);
    init?.signal?.addEventListener("abort", () => { clearTimeout(alive); reject(init.signal!.reason); });
  });
  assert.equal(await jevFromEnv(env, { fetch: hang, timeoutMs: 10 }).ask({}, questions), null);
  assert.equal(await jevFromEnv(env, stub(() => new Response("not json"))).ask({}, questions), null);
  assert.equal(await jevFromEnv(env, stub(() => json({ answers: { ui: goodBody.answers.ui } }))).ask({}, questions), null);
  assert.equal(await jevFromEnv(env, stub(() => json({ answers: { ...goodBody.answers, ui: { noul: null } } }))).ask({}, questions), null);
  assert.equal(await jevFromEnv(env, stub(() => json({ answers: { ...goodBody.answers, kind: { choice: "a", confidence: 0.9, probabilities: { a: "x" } } } }))).ask({}, questions), null);
});

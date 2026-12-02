import assert from "node:assert/strict";
import test from "node:test";
import { clairicFromEnv, groundedList, noExtractor, parseClairic, type ExtractAnswer } from "../extract.ts";

const STATE = "FAIL src/a.test.ts > adds\nError at src/a.ts:12:3";
const FIELDS = { failing_tests: { type: "list", items: "text", instructions: "Names of tests that failed" } };
const ANSWERS = { failing_tests: { type: "list", value: ["src/a.test.ts > adds"], spans: [[5, 25]], p_nulls: [0.01], confidence: 0.98 } };

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(url), init: init ?? {} };
    calls.push(c);
    return respond(c);
  }) as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const CREDS = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_AUTH_TOKEN: "tok" };

test("without credentials, or when disabled, the extractor is the no-op one and makes no calls", async () => {
  const { f, calls } = fakeFetch(() => json({ answers: ANSWERS }));
  for (const env of [{}, { CLOUDFLARE_ACCOUNT_ID: "acct" }, { CLOUDFLARE_AUTH_TOKEN: "tok" }, { ...CREDS, AGENTIC_TOOLS_CLAIRIC: "0" }, { AGENTIC_TOOLS_CLAIRIC_URL: "https://x", AGENTIC_TOOLS_CLAIRIC: "0" }]) {
    const x = clairicFromEnv(env, f);
    assert.equal(x, noExtractor);
    assert.equal(await x.extract(STATE, FIELDS), null);
  }
  assert.equal(calls.length, 0);
});

test("with credentials it posts state and fields to Workers AI and returns parsed answers", async () => {
  const { f, calls } = fakeFetch(() => json({ result: { model: "clairic-27b", answers: ANSWERS, truncated: false, usage: {} }, success: true }));
  const got = await clairicFromEnv(CREDS, f).extract(STATE, FIELDS);
  assert.deepEqual(got?.failing_tests?.spans, [[5, 25]]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clairic");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { model: "clairic", state: STATE, fields: FIELDS });
});

test("AGENTIC_TOOLS_CLAIRIC_URL replaces the endpoint and needs no token", async () => {
  const { f, calls } = fakeFetch(() => json({ answers: ANSWERS }));
  assert.notEqual(await clairicFromEnv({ AGENTIC_TOOLS_CLAIRIC_URL: "https://gw.example/clairic" }, f).extract(STATE, FIELDS), null);
  assert.equal(calls[0]?.url, "https://gw.example/clairic");
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, undefined);
});

test("errors, non-2xx, timeouts, and malformed bodies give null and never throw", async () => {
  const cases: ((c: Call) => Response | Promise<Response>)[] = [
    () => json({ errors: ["nope"] }, 401),
    () => new Response("not json", { status: 200 }),
    () => json({ success: false, result: { answers: ANSWERS } }),
    () => json({ answers: {} }),
    () => json({ answers: { failing_tests: { value: ["x"] } } }),
    () => json(["array"]),
    () => {
      throw new Error("network down");
    },
    // Hangs until the extractor's timeout aborts it.
    (c) => new Promise<Response>((_, reject) => c.init.signal?.addEventListener("abort", () => reject(c.init.signal?.reason))),
  ];
  for (const respond of cases) {
    const { f } = fakeFetch(respond);
    assert.equal(await clairicFromEnv(CREDS, f, 20).extract(STATE, FIELDS), null);
  }
});

test("parseClairic drops malformed keys and rejects a state the model rewrote", () => {
  const got = parseClairic({ answers: { failing_tests: { type: "list", value: [], spans: "bad", p_null: "x", extra: 1 } } }, STATE, ["failing_tests"]);
  assert.deepEqual(got, { failing_tests: { type: "list", value: [] } });
  assert.equal(parseClairic({ answers: ANSWERS, state_text: "other" }, STATE, ["failing_tests"]), null);
  assert.notEqual(parseClairic({ answers: ANSWERS, state_text: STATE }, STATE, ["failing_tests"]), null);
});

test("groundedList re-slices items from the state and rejects ungrounded answers", () => {
  const list = (over: Partial<ExtractAnswer>): ExtractAnswer => ({ type: "list", value: ["made up"], spans: [[5, 25]], ...over });
  // The value is ignored: the text comes from the state.
  assert.deepEqual(groundedList(STATE, list({})), ["src/a.test.ts > adds"]);
  assert.deepEqual(groundedList(STATE, list({ value: [], spans: [] })), []);
  for (const bad of [
    list({ spans: [[5, STATE.length + 1]] }),
    list({ spans: [[-1, 4]] }),
    list({ spans: [[9, 9]] }),
    list({ spans: [null] }),
    list({ spans: undefined }),
    list({ value: ["a", "b"] }),
    list({ p_nulls: [0.5] }),
    list({ p_nulls: [0.1, 0.1] }),
    list({ p_null: 0.9 }),
    list({ type: "text" }),
    list({ value: null }),
  ])
    assert.equal(groundedList(STATE, bad), null, JSON.stringify(bad));
  assert.equal(groundedList(STATE, undefined), null);
});

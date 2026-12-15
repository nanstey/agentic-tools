import test from "node:test";
import assert from "node:assert/strict";
import type { Judge } from "../../../../lib/system-one.ts";
import { assertReviewTextClean, checkReviewText, judgedText, patternHits } from "../scripts/core/review-hygiene.ts";

const none: Judge = { ask: async () => null };
const jev = (noul: number): Judge => ({ ask: async () => ({ process_detail: { type: "noul", noul } }) });

const LEAK = "Candidate verification for this nit ran on anthropic/claude-sonnet-5-5 (the Codex verifier hit its usage limit; cross-family exception approved for this review).";

test("flags the review-process sentence that leaked into a posted review", async () => {
  const r = await checkReviewText(`Looks good.\n\n${LEAK}\n`, [], none);
  assert.equal(r.ok, false);
  assert.equal(r.judge, "unavailable");
  assert.ok(r.hits.some((h) => h.rule === "usage limit or quota"));
  assert.throws(() => assertReviewTextClean(r), /blocked: review text — describes how the review was produced/);
});

test("flags process wording in inline comments", async () => {
  const r = await checkReviewText("Fine.", [{ body: "Nit: rename this. (verified by the candidate verifier on gpt-6.1-terra)" }], none);
  assert.equal(r.ok, false);
  assert.equal(r.hits[0]?.source, "inline");
});

test("lets code-focused text through, including words that only look similar", async () => {
  const body = "> [!NOTE]\n> 🤖 Written by me's Agent\n\nThe retry loop in `fetchAll` never backs off, so a 429 from the API spins the CPU.\nAdd a test for the empty page case.\n\n<!-- pr-review: v2 head=" + "a".repeat(40) + " event=COMMENT findings= sha256=" + "0".repeat(64) + " -->\n";
  const r = await checkReviewText(body, [{ body: "`rows.map` is called twice here." }], none);
  assert.deepEqual(r.hits, []);
  assert.equal(r.ok, true);
});

test("the disclosure header and marker are not judged", () => {
  const t = "> [!NOTE]\n> 🤖 Written by x's Agent\n\nBody.\n<!-- pr-review: v2 head=a event=COMMENT findings= sha256=0 -->";
  assert.equal(judgedText(t), "Body.");
  assert.deepEqual(patternHits("body", t), []);
});

test("Jev can reject text the patterns miss, and clears nothing the patterns caught", async () => {
  const subtle = "I re-ran this check twice because the first attempt timed out.";
  const high = await checkReviewText(subtle, [], jev(0.9));
  assert.equal(high.ok, false);
  assert.equal(high.judge, "jev");
  assert.equal((await checkReviewText(subtle, [], jev(0.1))).ok, true);
  assert.equal((await checkReviewText(LEAK, [], jev(0.0))).ok, false);
});

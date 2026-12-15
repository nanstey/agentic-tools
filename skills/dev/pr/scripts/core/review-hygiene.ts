import type { Judge, Question } from "../../../../../lib/system-one.ts";
import { blocked } from "./runner.ts";

// Gate for text about to be posted as a review (body and inline comments).
// A published review states findings about the code. It never describes how
// the review was produced: models, providers, usage limits, fallbacks,
// review rows, verifiers, approvals, or tooling. Two judges run in order:
// deterministic patterns (always), then a Jev yes/no question (when a key is
// set). Either one rejects. Without Jev the patterns decide alone; the
// caller reports `judge: "unavailable"` so the coordinator can add a quick
// small-model judgment before posting (see references/06-review.md).

export const HYGIENE_QUESTION_VERSION = "review-hygiene/v1";
export const HYGIENE_JEV_BLOCK_MIN = 0.5;
export const HYGIENE_QUESTION: Question = {
  type: "noul",
  instructions: "Does any sentence in this review text describe how the review itself was produced or run, rather than the code under review? Examples: which AI model or provider ran a check, usage limits or quotas, fallback or substitute providers, review rows or verifier passes, approvals or exceptions for the review, tool failures, or retries.",
  criteria: {
    true: "At least one sentence describes the review process, its models, providers, limits, rows, verifiers, or approvals.",
    false: "Every sentence is about the code, its behavior, tests, risks, or requested changes.",
  },
};

const MODEL_ID = String.raw`(?:claude-[\w.-]+|gpt-[\w.-]+|gemini-[\w.-]+|(?:openai-codex|anthropic|openai|google)/[\w.-]+)`;
const PATTERNS: Array<[string, RegExp]> = [
  ["usage limit or quota", /\b(?:usage|rate|token|quota)[ -]?limits?\b|\bquota\b|\bout of (?:extra )?usage\b/i],
  ["provider fallback", /\b(?:fallback|fall back|fell back|substitute|switched)\b[^.\n]{0,60}\b(?:provider|model|family|reviewer|verifier)\b|\b(?:provider|model|family)\b[^.\n]{0,40}\b(?:fallback|unavailable|exhausted)\b/i],
  ["cross-family or model exception", /\bcross-?(?:family|model|provider)\b|\bsame-family\b|\bexception (?:approved|granted)\b|\bapproved for this review\b/i],
  ["review process term", /\b(?:candidate verif\w+|verifier|review-code|risk-review|review rows?|(?:refactor|security|bugs|context-engineering) row|sub-?agents?|validator|REVIEW INCOMPLETE|coverage ledger)\b/i],
  ["model attribution", new RegExp(String.raw`\b(?:ran|run|runs|verified|checked|reviewed|judged|produced|generated|written)\s+(?:on|by|with|using)\s+(?:the\s+)?${MODEL_ID}`, "i")],
  ["model name", new RegExp(String.raw`\b${MODEL_ID}\b`, "i")],
  ["agent or tool attribution", /\b(?:Jev|System One|Codex|Sonnet|Opus|Haiku)\b(?=[^.\n]{0,80}\b(?:verif|review|ran|judg|limit|hit)\w*)/i],
];

const MARKER_LINE = /^\s*<!-- pr-review:.*-->\s*$/;
const DISCLOSURE_LINE = /^\s*>\s*(?:\[!NOTE\]|🤖.*)\s*$/;

/** Text that the gate judges: the body minus the hidden marker and the disclosure header. */
export function judgedText(text: string): string {
  return text.split("\n").filter((line) => !MARKER_LINE.test(line) && !DISCLOSURE_LINE.test(line)).join("\n").trim();
}

export interface HygieneHit { source: "body" | "inline"; rule: string; excerpt: string }
export interface HygieneResult { ok: boolean; hits: HygieneHit[]; judge: "jev" | "unavailable"; jev?: number }

/** Deterministic pattern hits, one per sentence-like line and rule. */
export function patternHits(source: "body" | "inline", text: string): HygieneHit[] {
  const hits: HygieneHit[] = [];
  for (const line of judgedText(text).split(/\n+/)) {
    for (const [rule, re] of PATTERNS) {
      const m = re.exec(line);
      if (m) hits.push({ source, rule, excerpt: line.trim().slice(0, 200) });
    }
  }
  return hits;
}

export async function checkReviewText(body: string, comments: unknown[], judge: Judge): Promise<HygieneResult> {
  const inline = comments.map((c) => (c && typeof c === "object" && typeof (c as { body?: unknown }).body === "string" ? (c as { body: string }).body : ""));
  const hits = [...patternHits("body", body), ...inline.flatMap((t) => patternHits("inline", t))];
  const all = [judgedText(body), ...inline.map(judgedText)].filter(Boolean).join("\n\n---\n\n");
  const answers = all ? await judge.ask({ review_text: all }, { process_detail: HYGIENE_QUESTION }) : null;
  const answer = answers?.process_detail;
  if (answer?.type !== "noul") return { ok: hits.length === 0, hits, judge: "unavailable" };
  if (answer.noul >= HYGIENE_JEV_BLOCK_MIN && hits.length === 0) hits.push({ source: "body", rule: "jev: describes the review process", excerpt: "(judged over the whole review text)" });
  return { ok: hits.length === 0, hits, judge: "jev", jev: answer.noul };
}

/** Blocks, with exact lines to revise, when the text describes the review process. */
export function assertReviewTextClean(result: HygieneResult): void {
  if (result.ok) return;
  const lines = result.hits.map((h) => `${h.source}: [${h.rule}] ${h.excerpt}`).join(" | ");
  blocked("review text", `describes how the review was produced: ${lines}`, "review text about the code only: remove or reword the flagged lines (no models, providers, limits, fallbacks, rows, verifiers, or approvals), then post again; report the process details to the coordinator in your reply instead");
}

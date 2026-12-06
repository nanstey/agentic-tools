/**
 * Feedback triage with System One (Jev): does a human approval or issue comment
 * ask the PR author to act? Pure: the questions, which notes need a judgment,
 * and the report notes. `../triage.ts` asks and caches.
 */
import { createHash } from "node:crypto";
import { APPROVAL_ASKS_AT, asksForChanges, COMMENT_IGNORED_AT, type Judgments } from "../../../../../lib/pr/facts.ts";
import type { Actor, PrSnapshot } from "../../../../../lib/pr/types.ts";

export type TriageKind = "approval" | "comment";

/** A System One Noul question, as `lib/system-one.ts` sends it. */
export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria: { true: string; false: string };
}

/** Versioned questions. Change the version whenever the wording changes, so cached answers are not reused. */
export const QUESTIONS: Record<TriageKind, { version: string; question: NoulQuestion }> = {
  approval: {
    version: "approval v1",
    question: {
      type: "noul",
      instructions: "This is the body of a GitHub review that APPROVED a pull request. Does the body ask the PR author to change something in this PR before merging it?",
      criteria: {
        true: "The reviewer asks for a fix, change, or addition in this PR, even politely or as a condition of the approval.",
        false: "The body only approves, praises, comments, mentions optional nits explicitly marked optional, or defers work to a separate follow-up.",
      },
    },
  },
  comment: {
    version: "comment v1",
    question: {
      type: "noul",
      instructions: "A person left `comment` on a pull request authored by someone else. Does the comment ask the PR author to do something: change code, answer a question, or respond?",
      criteria: {
        true: "It requests a change, asks a question, reports a problem, or expects a reply.",
        false: "It only thanks, acknowledges, approves, gives status, or says the matter is closed.",
      },
    },
  },
};

export interface TriageTarget {
  /** GraphQL node id of the review or comment. */
  id: string;
  kind: TriageKind;
  /** `judgeBody` text: the only state Jev sees. */
  body: string;
  /** Hash of `body`; an edited body is asked again. */
  hash: string;
  login: string;
  at: string;
}

export const bodyHash = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 16);

/** The `pr` skill's agent disclosure: a NOTE alert whose line reads `🤖 Written by <user>'s Agent`. */
const DISCLOSURE = /^[ \t]*>[ \t]*\[!NOTE\][ \t]*\r?\n[ \t]*>[ \t]*🤖 Written by [^\n]*$/gm;

/**
 * The text Jev judges: the body without HTML comments and the agent
 * disclosure, whitespace collapsed. Unlike `cleanBody`, it keeps GitHub alert
 * blocks, since a reviewer may write the ask itself inside one (`> [!WARNING]`).
 */
export function judgeBody(raw: string): string {
  return raw.replace(/<!--[\s\S]*?-->/g, "").replace(DISCLOSURE, "").replace(/\s+/g, " ").trim();
}

const human = (a: Actor, me: string): boolean => a !== null && a.typename !== "Bot" && a.login !== me;

/**
 * What to ask about on an own PR: each human approval with text the plain
 * pattern does not already flag, and each human issue comment with text newer
 * than the head commit (older ones cannot trigger). Notes without a node id
 * keep the plain rules.
 */
export function triageTargets(pr: PrSnapshot, me: string): TriageTarget[] {
  if (pr.role !== "author") return [];
  const out: TriageTarget[] = [];
  const add = (kind: TriageKind, id: string | undefined, raw: string, author: Actor, at: string) => {
    const body = judgeBody(raw);
    if (!id || !body) return;
    out.push({ id, kind, body, hash: bodyHash(body), login: author?.login ?? "ghost", at });
  };
  for (const r of pr.reviews)
    if (r.at !== null && r.state === "APPROVED" && human(r.author, me) && !asksForChanges(r.body)) add("approval", r.id, r.body, r.author, r.at);
  for (const c of pr.comments)
    if (human(c.author, me) && c.at > pr.headCommittedDate) add("comment", c.id, c.body ?? "", c.author, c.at);
  return out;
}

const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")}Z`;

/**
 * Report notes for judgments that changed the plain outcome on feedback newer
 * than the head: an approval now counted as feedback, or a comment no longer
 * counted. The item still shows on the report, so a wrong "no" stays visible.
 */
export function triageNotes(pr: PrSnapshot, me: string, judgments: Judgments | undefined): string[] {
  if (!judgments?.size) return [];
  const notes: string[] = [];
  for (const t of triageTargets(pr, me)) {
    const p = judgments.get(t.id);
    if (p === undefined || t.at <= pr.headCommittedDate) continue;
    const tag = `Jev p=${p.toFixed(2)}, ${QUESTIONS[t.kind].version}`;
    if (t.kind === "approval" && p >= APPROVAL_ASKS_AT) notes.push(`approval by ${t.login} ${when(t.at)} counted as feedback (${tag})`);
    if (t.kind === "comment" && p <= COMMENT_IGNORED_AT) notes.push(`comment by ${t.login} ${when(t.at)} not counted as feedback (${tag})`);
  }
  return notes;
}

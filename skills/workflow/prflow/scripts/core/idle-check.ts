/**
 * Idle-session check: before the recovery ladder nudges an idle session or
 * marks it stale, ask System One (Jev) what the session's last message says
 * about the brief. Pure question and gate; `agents.ts` makes the call.
 *
 * `null` from the judge, a low-confidence answer, `incomplete`, or an empty
 * last message all keep the ladder unchanged.
 */
import type { Answer, Question } from "../../../../../lib/system-one.ts";

/** Bump when the question or a criterion changes; recorded with every answer. */
export const IDLE_CHECK_VERSION = "idle-check v1";

/**
 * Longest a dispatch attempt stays parked as `needs-decision`, counted from its
 * first park. After it the attempt is never parked again and the nudge/stale
 * ladder runs as if no judge were set.
 */
export const IDLE_PARK_CEILING_MS = 24 * 60 * 60 * 1000;

/** `24h`, for event detail and docs. */
export const IDLE_PARK_CEILING_TEXT = `${IDLE_PARK_CEILING_MS / (60 * 60 * 1000)}h`;

/** Answers at or above this confidence change the ladder. */
export const IDLE_CHECK_MIN_CONFIDENCE = 0.8;

export const IDLE_LABELS = ["finished", "needs_input", "blocked_external", "incomplete"] as const;
export type IdleLabel = (typeof IDLE_LABELS)[number];

export const IDLE_QUESTION: Question = {
  type: "choice",
  instructions:
    "A coding agent was sent a brief to fix one pull request and its terminal is now idle. `last_message` is the agent's final message. What does the message say about the work?",
  criteria: {
    finished: "The agent says it completed the work, for example it pushed a fix, rebased, or replied to the feedback.",
    needs_input:
      "The agent asks a question or says it needs a decision, credential, permission, or other input from a person before it can continue.",
    blocked_external:
      "The agent says it cannot continue because of something outside its control that no answer from a person would fix right now, such as a missing tool, outage, or another PR that must merge first.",
    incomplete:
      "The agent stopped partway, reports progress or a plan without saying it finished, or the message is empty or unrelated.",
  },
};

/** State for one idle session. The PR is unchanged by construction: a moved PR settles the dispatch first. */
export function idleState(briefKind: string, lastMessage: string): { brief_kind: string; pr_unchanged_since_brief: true; last_message: string } {
  return { brief_kind: briefKind, pr_unchanged_since_brief: true, last_message: lastMessage };
}

/** What the monitor does with one answer. */
export type IdleVerdict =
  /** Ask the user; skip the nudge and the retry. */
  | { act: "ask"; label: IdleLabel; confidence: number; why: string }
  /** Today's ladder. */
  | { act: "ladder"; label: IdleLabel | null; confidence: number | null };

/** Gate one answer (`null`: no judgment). */
export function idleVerdict(answer: Answer | null | undefined): IdleVerdict {
  if (!answer || answer.type !== "choice" || !(IDLE_LABELS as readonly string[]).includes(answer.choice)) return { act: "ladder", label: null, confidence: null };
  const label = answer.choice as IdleLabel;
  const { confidence } = answer;
  if (confidence < IDLE_CHECK_MIN_CONFIDENCE || label === "incomplete") return { act: "ladder", label, confidence };
  const why =
    label === "finished"
      ? "agent reports done but the PR did not change"
      : label === "needs_input"
        ? "agent is waiting for input from a person"
        : "agent reports it is blocked by something outside its control";
  return { act: "ask", label, confidence, why };
}

/** `idle-check v1: needs_input 0.97`, for event and ledger detail. */
export const idleNote = (v: IdleVerdict): string => `${IDLE_CHECK_VERSION}: ${v.label ?? "no answer"}${v.confidence === null ? "" : ` ${v.confidence.toFixed(2)}`}`;

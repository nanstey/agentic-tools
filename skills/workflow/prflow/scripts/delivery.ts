/**
 * `prflow status --sessions`: for each open `planned` brief dispatch (a Pi
 * brief or a reviewer brief not yet delivered), whether the next `prflow tick`
 * would deliver it. Read-only: it reads Orca sessions (`agent list`,
 * `terminal list`) and applies the same target rule as the tick
 * (`chooseTarget`; a review also waits while any session is busy; a chat is
 * never mailed, so an idle one gets a fresh Pi beside it), the pause
 * switches, and the dry runs. It never writes
 * prflow state.
 */
import { isBusy } from "./adapters/orca.ts";
import { chooseTarget, isAgentKind, OrcaView } from "./agents.ts";
import type { Config } from "./core/config.ts";
import { MINUTE_MS } from "./core/rails.ts";
import { REVIEW_KIND } from "./review.ts";
import type { Dispatch } from "./store.ts";
import type { TickDeps } from "./tick.ts";

/** `deliverable`: the next tick delivers it (`true`), keeps it waiting (`false`), or unknown (`null`). */
export interface Delivery {
  deliverable: boolean | null;
  why: string;
}

/** Status fields this module reads. */
export interface StatusLike {
  paused: string | null;
  pausedItems: { item: string }[];
  openDispatches: Dispatch[];
}

const isBriefKind = (kind: string): boolean => isAgentKind(kind) || kind === REVIEW_KIND;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim();

/** Whether the next tick would deliver one planned brief dispatch. `canMail` is `TickDeps.canMail`. */
export async function deliveryOf(d: Dispatch, s: StatusLike, view: OrcaView, cfg: Config, now: number, canMail = true): Promise<Delivery> {
  if (s.paused !== null) return { deliverable: false, why: `prflow is paused: ${s.paused}` };
  if (s.pausedItems.some((p) => same(p.item, d.item))) return { deliverable: false, why: `${d.item} is paused` };
  const review = d.kind === REVIEW_KIND;
  if (review ? cfg.review.dryRun : cfg.dispatch.dryRun) return { deliverable: false, why: `${review ? "review" : "dispatch"} dry run is on` };
  if (review) {
    const running = s.openDispatches.filter((x) => x.kind === REVIEW_KIND && x.state !== "planned").length;
    if (running >= cfg.review.maxConcurrent) return { deliverable: false, why: `review.maxConcurrent=${cfg.review.maxConcurrent} reached` };
  }
  if (!d.worktree)
    return review ? { deliverable: true, why: "next tick creates the review worktree" } : { deliverable: null, why: "no worktree recorded yet" };
  let sessions;
  try {
    sessions = await view.sessions(d.worktree);
  } catch (e) {
    return { deliverable: null, why: `cannot read Pi sessions: ${message(e)}` };
  }
  // A reviewer tick never interrupts: it resets the review worktree only when no session is busy (startReviewer).
  const busy = review ? sessions.find(isBusy) : undefined;
  if (busy) return { deliverable: false, why: `Pi session ${busy.handle} is ${busy.state}; a review waits until no session in its worktree is busy` };
  const t = chooseTarget(sessions, d.restartHandle ?? d.sessionHandle, {
    reuse: !!d.restartHandle,
    waitedMs: d.waitSince !== null ? now - d.waitSince : 0,
    busyWaitMs: cfg.rails.busyWaitMinutes * MINUTE_MS,
    canMail,
  });
  if (t.do === "wait") return { deliverable: false, why: t.why };
  if (t.do === "launch") {
    // prflow never mails a chat (`CHAT_UNREACHABLE`); say so when one sits idle in the worktree.
    const chat = t.close ? undefined : sessions.find((x) => x.kind === "chat" && x.state === "done");
    return { deliverable: true, why: chat ? `next tick launches a Pi session beside idle chat ${chat.handle}, which prflow does not mail` : "next tick launches a Pi session" };
  }
  if (t.do === "interrupt") return { deliverable: true, why: `next tick interrupts Pi session ${t.session.handle}` };
  return { deliverable: true, why: `next tick messages Pi session ${t.session.handle}${t.restart ? " to restart it" : ""}` };
}

/**
 * Add `delivery` to every open planned brief dispatch of a `status` result.
 * `cfg` is the loaded config, or the error that stopped it loading.
 */
export async function withDeliveries<S extends StatusLike>(s: S, deps: TickDeps, cfg: Config | Error, now: number): Promise<Omit<S, "openDispatches"> & { openDispatches: (S["openDispatches"][number] & { delivery?: Delivery })[] }> {
  const view = new OrcaView(deps);
  const openDispatches: (S["openDispatches"][number] & { delivery?: Delivery })[] = [];
  for (const d of s.openDispatches) {
    if (d.state !== "planned" || !isBriefKind(d.kind)) {
      openDispatches.push(d);
      continue;
    }
    const delivery = cfg instanceof Error ? { deliverable: null, why: `config unavailable: ${message(cfg)}` } : await deliveryOf(d, s, view, cfg, now, deps.canMail !== false);
    openDispatches.push({ ...d, delivery });
  }
  return { ...s, openDispatches };
}

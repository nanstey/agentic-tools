import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pause, renderStatus, status } from "../scripts/commands.ts";
import type { Config } from "../scripts/core/config.ts";
import { withDeliveries } from "../scripts/delivery.ts";
import type { Store } from "../scripts/store.ts";
import { cfg, fakeTickDeps, MIN, T0, tempStore, world, type World } from "./state-helpers.ts";

const WT = "repo1::/w/x1";
const term = (handle: string, tab: string) => ({ handle, worktreeId: WT, tabId: tab, leafId: "l", agentIdentity: "pi", lastOutputAt: T0 });
const agent = (id: string, tab: string, state: string) => ({ orcaSessionId: id, kind: "terminal", agent: "pi", state, worktreeId: WT, paneKey: `${tab}:l`, lastAssistantMessage: null, updatedAt: T0 });

const live = (): Config => {
  const c = cfg();
  return { ...c, dispatch: { ...c.dispatch, dryRun: false }, review: { ...c.review, dryRun: false } };
};

/** One planned ci dispatch waiting since T0 in WT. */
function waiting(): Store {
  const s = tempStore();
  const d = s.createDispatch("Acme/x#1", "v1", "ci", T0);
  s.patchDispatch(d.id, { worktree: WT, brief: "# brief", waitSince: T0, leaseUntil: T0 + 90 * MIN }, T0);
  return s;
}

async function deliveries(s: Store, w: World, c: Config | Error, now: number) {
  const out = await withDeliveries(status(s, now), fakeTickDeps(w), c, now);
  return out.openDispatches.map((d) => d.delivery);
}

describe("status --sessions: planned brief delivery", () => {
  it("waits while a Pi session in the worktree is busy, and delivers once it is idle", async () => {
    const s = waiting();
    const w = world({ terminals: { [WT]: [term("term_a", "t1")] }, agents: [agent("s1", "t1", "working")] });
    assert.deepEqual(await deliveries(s, w, live(), T0 + 10 * MIN), [{ deliverable: false, why: "Pi session term_a is working" }]);
    w.agents = [agent("s1", "t1", "done")];
    assert.deepEqual(await deliveries(s, w, live(), T0 + 20 * MIN), [{ deliverable: true, why: "next tick messages Pi session term_a" }]);
    assert.deepEqual(w.effects, [], "read-only");
    assert.equal(s.dispatch(1)?.state, "planned");
  });

  it("delivers after busyWaitMinutes by interrupting a lone busy terminal", async () => {
    const s = waiting();
    const w = world({ terminals: { [WT]: [term("term_a", "t1")] }, agents: [agent("s1", "t1", "working")] });
    assert.deepEqual(await deliveries(s, w, live(), T0 + 45 * MIN), [{ deliverable: true, why: "next tick interrupts Pi session term_a" }]);
  });

  it("keeps a review waiting while any session is busy, even past busyWaitMinutes, because the review tick never interrupts", async () => {
    const s = tempStore();
    const d = s.createDispatch("Acme/x#5", "c0ffee11", "review-requested", T0);
    s.patchDispatch(d.id, { worktree: WT, brief: "# brief", waitSince: T0, leaseUntil: T0 + 90 * MIN }, T0);
    const w = world({ terminals: { [WT]: [term("term_a", "t1")] }, agents: [agent("s1", "t1", "working")] });
    assert.deepEqual(await deliveries(s, w, live(), T0 + 50 * MIN), [{ deliverable: false, why: "Pi session term_a is working; a review waits until no session in its worktree is busy" }]);
    w.agents = [agent("s1", "t1", "done")];
    assert.equal((await deliveries(s, w, live(), T0 + 60 * MIN))[0]?.deliverable, true);
  });

  it("launches beside an idle session when the run has no Orca sender", async () => {
    const w = world({ noMail: true, terminals: { [WT]: [term("term_a", "t1")] }, agents: [agent("s1", "t1", "done")] });
    assert.deepEqual(await deliveries(waiting(), w, live(), T0 + 10 * MIN), [{ deliverable: true, why: "next tick launches a Pi session" }]);
  });

  it("launches a retry beside the idle chat of an earlier attempt, never mailing it, and waits while that chat is busy", async () => {
    const s = waiting();
    s.patchDispatch(1, { sessionHandle: "orca_session_id:pi_c" }, T0);
    const chat = (state: string) => ({ orcaSessionId: "pi_c", kind: "chat", agent: "pi", state, worktreeId: WT, paneKey: "structured:x", lastAssistantMessage: null, updatedAt: T0 });
    const w = world({ agents: [chat("done")] });
    assert.deepEqual(await deliveries(s, w, live(), T0 + 10 * MIN), [{ deliverable: true, why: "next tick launches a Pi session beside idle chat orca_session_id:pi_c, which prflow does not mail" }]);
    w.agents = [chat("working")];
    assert.deepEqual(await deliveries(s, w, live(), T0 + 60 * MIN), [{ deliverable: false, why: "earlier session orca_session_id:pi_c is a working chat prflow cannot interrupt" }]);
    assert.deepEqual(w.effects, [], "read-only");
  });

  it("launches when the worktree has no Pi session", async () => {
    assert.deepEqual(await deliveries(waiting(), world(), live(), T0), [{ deliverable: true, why: "next tick launches a Pi session" }]);
  });

  it("does not deliver while paused or in dry run", async () => {
    const w = world();
    assert.deepEqual(await deliveries(waiting(), w, cfg(), T0), [{ deliverable: false, why: "dispatch dry run is on" }]);
    const s = waiting();
    pause(s, T0, { item: "Acme/x#1" }, "hold");
    assert.deepEqual(await deliveries(s, w, live(), T0), [{ deliverable: false, why: "Acme/x#1 is paused" }]);
  });

  it("is unknown when Orca or the config cannot be read", async () => {
    const w = world({ orcaFails: { agents: "no orca" } });
    assert.deepEqual(await deliveries(waiting(), w, live(), T0), [{ deliverable: null, why: "cannot read Pi sessions: orca-ide agent list: no orca" }]);
    assert.deepEqual(await deliveries(waiting(), world(), new Error("bad config"), T0), [{ deliverable: null, why: "config unavailable: bad config" }]);
  });

  it("leaves delivered dispatches alone and shows the delivery in text status", async () => {
    const s = waiting();
    const sent = s.createDispatch("Acme/x#2", "v1", "ci", T0);
    s.transition(sent.id, "launched", T0, { leaseUntil: T0 + 45 * MIN, sessionHandle: "term_b" });
    const out = await withDeliveries(status(s, T0), fakeTickDeps(world()), live(), T0);
    assert.equal(out.openDispatches.find((d) => d.id === sent.id)?.delivery, undefined);
    assert.match(renderStatus(out), /Acme\/x#1 ci #1 .*\| next tick: delivers \(next tick launches a Pi session\)/);
  });
});

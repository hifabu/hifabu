import assert from "node:assert/strict";
import { test } from "node:test";
import { release, service } from "./helpers/feedback-fixture.mjs";

test("ACC-userfb-api-01 第一批的六种状态逐一验证所有者迁移和本人撤回", async (t) => {
  const s = await service(t);
  const moves = {
    received: ["scheduled", "declined"],
    needs_info: ["scheduled", "declined"],
    scheduled: ["in_progress", "declined"],
    in_progress: ["released", "declined"],
    released: [],
    declined: [],
  };
  const evidence = { scheduled: { basis: "#1" }, released: release, declined: { reason: "演示原因" } };
  async function inState(status, suffix) {
    const { id } = await s.submit(`matrix-${status}-${suffix}`);
    if (status === "needs_info") return s.ask(id, 1);
    if (status === "declined") return s.move(id, 1, "declined", evidence.declined);
    if (status === "received") return { id, revision: 1 };
    const scheduled = await s.move(id, 1, "scheduled", evidence.scheduled);
    if (status === "scheduled") return scheduled;
    const progress = await s.move(id, 2, "in_progress");
    if (status === "in_progress") return progress;
    return s.move(id, 3, "released", release);
  }

  for (const [from, allowed] of Object.entries(moves)) {
    for (const to of ["scheduled", "in_progress", "released", "declined", "received", "needs_info", "evaluating"]) {
      const { id, revision } = await inState(from, to);
      const changing = s.move(id, revision, to, evidence[to]);
      if (allowed.includes(to)) assert.equal((await changing).status, to);
      else await assert.rejects(changing, { code: "feedback_state_conflict" });
    }
    const { id, revision } = await inState(from, "withdraw");
    if (["received", "needs_info"].includes(from)) {
      assert.equal((await s.call("feedback.withdraw", { id, revision })).withdrawn, true);
      await assert.rejects(s.call("feedback.show", { id }), { code: "feedback_not_found" });
    } else {
      await assert.rejects(s.call("feedback.withdraw", { id, revision }), { code: "feedback_state_conflict" });
    }
    const ask = await inState(from, "ask");
    if (from === "received") assert.equal((await s.ask(ask.id, ask.revision)).status, "needs_info");
    else await assert.rejects(s.ask(ask.id, ask.revision), { code: "feedback_state_conflict" });

    if (allowed.includes("declined")) {
      const decline = await inState(from, "reason");
      await assert.rejects(s.move(decline.id, decline.revision, "declined", { reason: " " }),
        { code: "feedback_evidence_required", field: "reason" });
    }
  }
});

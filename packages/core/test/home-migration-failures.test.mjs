import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateHome } from "../src/home-migration.mjs";
import { assertCompleted, assertRolledBack, fixture, options } from "./helpers/home-migration-fixture.mjs";

const forward = ["check", "recovery", "quiesce", "copy", "database", "move", "rewrite", "profile", "selfCheck", "commit", "open", "cleanup"];

test("每个步骤返回失败，每次只处理这一轮", async (t) => {
  for (const step of forward) {
    await t.test(step, async (t) => {
      const f = fixture(t, { maker: false });
      const before = f.snapshots();
      let fails = 0;
      const result = await migrateHome(options(f.root, { checkpoint(context) {
        if (context.step === step && context.phase === "partial") {
          fails++;
          throw new Error("fixture injected failure");
        }
      } }));
      assert.equal(fails, 1);
      if (step === "open" || step === "cleanup") {
        assert.equal(result.status, step === "open" ? "needs_attention" : "complete");
        assertCompleted(f, await migrateHome(options(f.root)));
      } else {
        assertRolledBack(f, before, result, { maker: false });
        assertCompleted(f, await migrateHome(options(f.root)));
      }
    });
  }
});

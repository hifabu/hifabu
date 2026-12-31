import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { acquireHomeUse, homePaths, setHomeMigrationRecovery } from "../src/home-paths.mjs";
import { migrateHome } from "../src/home-migration.mjs";
import { assertCompleted, assertRolledBack, crash, fixture, json, options, recoveryDir } from "./helpers/home-migration-fixture.mjs";

test("停机、还原、标记同步、自检退出和注册边界断电后按持久状态放行", async (t) => {
  const boundaries = [
    { step: "quiesce", phase: "partial" },
    { step: "restoreSettings", phase: "partial", flags: { selfCheckFailure: true } },
    { step: "commit", phase: "visible", committed: true },
    { step: "usable", phase: "marker-synced", committed: true },
    { step: "usable", phase: "self-check-stopped", committed: true },
    { step: "usable", phase: "registered", committed: true },
    { step: "usable", phase: "recorded", committed: true, available: true },
  ];
  for (const { step, phase, flags, committed, available } of boundaries) {
    await t.test(`${step} ${phase}`, async (t) => {
      const f = fixture(t);
      const before = f.snapshots();
      const env = { HIFABU_HOME: f.root };
      await crash(t, f.root, step, phase, flags);
      if (!available) {
        await assert.rejects(acquireHomeUse(env), /上次整理没有做完，正在等待恢复/);
      }
      let result;
      setHomeMigrationRecovery(async (_state, changeLock) => {
        result = await migrateHome(options(f.root, { changeLock }));
        assert.equal(result.status, committed ? "complete" : "rolled_back", JSON.stringify(result));
      });
      t.after(() => setHomeMigrationRecovery());

      const { release } = await acquireHomeUse(env);
      try {
        assert.equal(homePaths(env).db, committed ? f.current.db : f.legacy.db);
        if (available) {
          assert.equal(result, undefined);
          assert.equal(json(join(recoveryDir(f.root), "journal.json")).steps.usable, "done");
        } else if (committed) {
          assertCompleted(f, result);
        } else {
          assertRolledBack(f, before, result);
        }
      } finally {
        release();
      }
      if (available) assertCompleted(f, await migrateHome(options(f.root)));
    });
  }
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { migrateHome } from "../src/home-migration.mjs";
import {
  assertRolledBack, crash, fixture, json, options, phases, put, recoveryDir,
  snapshot, systemFile, testCrashSteps,
} from "./helpers/home-migration-fixture.mjs";

test("检查、恢复入口、停机与复制在四个边界强制结束子进程后可以恢复", (t) =>
  testCrashSteps(t, ["check", "recovery", "quiesce", "copy"]));

test("回退的三个步骤在四个边界断电后都能从重启恢复", { concurrency: 2 }, async (t) => {
  const cases = [];
  for (const step of ["stopNew", "restoreFiles", "restoreSystem"]) {
    for (const phase of phases) {
      cases.push(t.test(`${step} ${phase}`, async (t) => {
        const f = fixture(t);
        const before = f.snapshots();
        const makerBefore = snapshot(f.makerRoot);
        await crash(t, f.root, step, phase, { selfCheckFailure: true });

        const stateFile = systemFile(f.root);
        put(stateFile, JSON.stringify({ ...json(stateFile), legacyService: "stopped", currentService: "stopped" }));

        assertRolledBack(f, before, await migrateHome(options(f.root)));
        assert.deepEqual(snapshot(f.makerRoot), makerBefore);
        assert.equal(existsSync(join(recoveryDir(f.root), "journal.json")), false);
      }));
    }
  }
  await Promise.all(cases);
});

test("迁移前已经停止的旧服务在回退后保持停止", async (t) => {
  const f = fixture(t, { legacyService: "stopped" });
  const before = f.snapshots();
  await crash(t, f.root, "selfCheck", "recorded");

  assertRolledBack(f, before, await migrateHome(options(f.root)), { legacyService: "stopped" });
  assert.equal(existsSync(join(recoveryDir(f.root), "journal.json")), false);
});

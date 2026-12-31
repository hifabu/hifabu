import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { migrateHome } from "../src/home-migration.mjs";
import {
  assertRolledBack, crash, fixture, json, options, phases, put, recoveryDir,
  snapshot, systemFile,
} from "./helpers/home-migration-fixture.mjs";

test("回退的四个步骤在四个边界断电后都能从重启恢复", { concurrency: 2 }, async (t) => {
  const cases = [];
  for (const step of ["stopNew", "restoreFiles", "restoreSettings", "restoreService"]) {
    for (const phase of phases) {
      cases.push(t.test(`${step} ${phase}`, async (t) => {
        const f = fixture(t);
        const before = f.snapshots();
        const makerBefore = snapshot(f.makerRoot);
        await crash(t, f.root, step, phase, { selfCheckFailure: true });

        const stateFile = systemFile(f.root);
        const state = json(stateFile);
        const journalFile = join(recoveryDir(f.root), "journal.json");
        if (step === "restoreService" && phase === "executed") {
          assert.equal(state.legacyService, "running");
          assert.equal(state.recovery, "absent");
          assert.equal(json(journalFile).steps.restoreService, "intent");
          assert.deepEqual(snapshot(f.makerRoot), makerBefore);
        }
        put(stateFile, JSON.stringify({ ...state, legacyService: "stopped", currentService: "stopped" }));

        assertRolledBack(f, before, await migrateHome(options(f.root)));
        assert.deepEqual(snapshot(f.makerRoot), makerBefore);
        assert.equal(existsSync(journalFile), false);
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

test("退回还原文件或系统动作期间也能再次断电", async (t) => {
  for (const step of ["restoreFiles", "restoreSettings", "restoreService"]) {
    await t.test(step, async (t) => {
      const f = fixture(t);
      const before = f.snapshots();
      const makerBefore = snapshot(f.makerRoot);
      await crash(t, f.root, "selfCheck", "recorded");
      await crash(t, f.root, step, "partial");
      assertRolledBack(f, before, await migrateHome(options(f.root)));
      assert.deepEqual(snapshot(f.makerRoot), makerBefore);
    });
  }
});

test("系统退回已记为完成后再次断电，重跑会恢复旧服务", async (t) => {
  const f = fixture(t);
  const before = f.snapshots();
  const makerBefore = snapshot(f.makerRoot);
  await crash(t, f.root, "selfCheck", "recorded");
  await crash(t, f.root, "restoreService", "recorded");

  const stateFile = systemFile(f.root);
  const state = json(stateFile);
  assert.equal(state.legacyService, "running");
  put(stateFile, JSON.stringify({ ...state, legacyService: "stopped" }));

  assertRolledBack(f, before, await migrateHome(options(f.root)));
  assert.deepEqual(snapshot(f.makerRoot), makerBefore);
  assert.equal(existsSync(join(recoveryDir(f.root), "journal.json")), false);
});

test("断电重启后磁盘设备号变了，仍能退回或做完收尾", async (t) => {
  function changeDeviceNumber(t) {
    const { lstatSync } = fs;
    fs.lstatSync = (...args) => {
      const info = lstatSync(...args);
      if (info) info.dev += typeof info.dev === "bigint" ? 1n : 1;
      return info;
    };
    syncBuiltinESMExports();
    t.after(() => {
      fs.lstatSync = lstatSync;
      syncBuiltinESMExports();
    });
  }

  await t.test("退回", async (t) => {
    const f = fixture(t);
    const before = f.snapshots();
    await crash(t, f.root, "selfCheck", "recorded");
    changeDeviceNumber(t);
    assertRolledBack(f, before, await migrateHome(options(f.root)));
  });

  await t.test("收尾", async (t) => {
    const f = fixture(t);
    await crash(t, f.root, "cleanup", "intent");
    changeDeviceNumber(t);
    const result = await migrateHome(options(f.root));
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.equal(result.cleanupPending, undefined);
    assert.equal(existsSync(f.legacy.db), false);
  });
});

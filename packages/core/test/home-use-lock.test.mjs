import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  acquireHomeUse, acquireHomeUseSync, homePathLayouts, homePaths, migrationDirectory, programPaths,
  setHomeMigrationRecovery, tryExclusiveHomeUse, tryMigrationLock,
} from "../src/home-paths.mjs";
import { close, open } from "../src/index.mjs";
import { readConfig, updateConfig } from "../src/config.mjs";
import { migrateHome } from "../src/home-migration.mjs";
import { assertCompleted, fixture, options, put } from "./helpers/home-migration-fixture.mjs";

const id = "00000000-0000-4000-a000-000000000001";
const envFor = (root) => ({ ...process.env, HIFABU_HOME: root });
const here = fileURLToPath(import.meta.url);

function layoutFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "h-use-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const { legacy, current } = homePathLayouts(root);
  const directory = migrationDirectory(root);
  const location = [legacy.config, legacy.state, legacy.program, current.config, current.state, current.program,
    directory, legacy.db, current.db, legacy.build, current.build];
  const base = { version: 1, id, location };
  return {
    root, directory, legacy, current, env: envFor(root),
    marker: () => put(join(directory, "complete.json"), JSON.stringify({ ...base, result: {} })),
    journal: (steps) => put(join(directory, "journal.json"), JSON.stringify({ ...base, steps })),
  };
}

async function user(t, root, mode) {
  const child = spawn(process.execPath, [here, "--use-child", mode], {
    env: envFor(root), stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const done = once(child, "exit");
  t.after(async () => {
    if (child.connected) child.disconnect();
    await done;
  });
  const [db] = await Promise.race([
    once(child, "message"), done.then(([code]) => assert.fail(`user exited early (${code}): ${stderr}`)),
  ]);
  return { child, done, db };
}

if (process.argv[2] === "--use-child") {
  process.once("disconnect", () => process.exit(0));
  const mode = process.argv[3];
  if (mode === "readonly") {
    open({ readonly: true }).exec("BEGIN; SELECT * FROM work");
  } else if (mode === "cached") {
    open();
  } else {
    const first = acquireHomeUseSync();
    const second = acquireHomeUseSync();
    first.release();
    process.once("message", second.release);
  }
  process.send(homePaths().db);
} else {
  test("迁移目录选择和日志阶段分别判断，未放行由唯一恢复者处理", async (t) => {
    const cases = [
      { name: "旧目录，无日志", current: false },
      { name: "标记已落盘，无日志", marker: true, current: true },
      { name: "标记已可见，尚未放行", marker: true, steps: { commit: "intent" }, recover: true, current: true },
      { name: "标记已同步，服务已注册，仅剩清理", marker: true, steps: { usable: "done" }, current: true },
      { name: "旧目录，还没停服务", steps: { recovery: "done" }, current: false },
      { name: "旧目录，正在停服务，迁移锁仍在", steps: { quiesce: "intent" }, live: true, current: false },
      { name: "停机中断，尚未复制", steps: { quiesce: "intent" }, recover: true, current: false },
      { name: "复制或还原设置中断", steps: { quiesce: "done", copy: "intent", restoreSettings: "intent" }, recover: true, current: false },
      { name: "旧环境已还原，尚未重启旧服务", steps: { quiesce: "done", copy: "done", restoreSettings: "done" }, live: true, current: false },
    ];
    for (const sample of cases) {
      await t.test(sample.name, async (t) => {
        const f = layoutFixture(t);
        put(f.legacy.db, "old");
        put(join(f.legacy.program, "bin", "forward"), "");
        if (sample.steps) f.journal(sample.steps);
        if (sample.marker) f.marker();
        const live = sample.live ? tryMigrationLock(f.directory) : null;
        let recoveries = 0;
        setHomeMigrationRecovery(async (_state, change) => {
          recoveries++;
          assert.equal(tryMigrationLock(f.directory), null);
          const unlock = tryExclusiveHomeUse(change);
          assert.ok(unlock, "恢复前已经释放共享锁");
          try {
            await new Promise((resolve) => setImmediate(resolve));
            if (sample.marker) f.journal({ usable: "done" });
            else f.journal({ quiesce: "done", restoreSettings: "done" });
          } finally {
            unlock();
          }
        });
        t.after(() => setHomeMigrationRecovery());
        try {
          const leases = await Promise.all([acquireHomeUse(f.env, { program: true }), acquireHomeUse(f.env)]);
          try {
            const expected = sample.current ? f.current : f.legacy;
            assert.equal(homePaths(f.env).db, expected.db);
            assert.equal(programPaths({ ...f.env, HIFABU_PREFIX: f.legacy.program }).prefix, expected.program);
            assert.equal(recoveries, sample.recover ? 1 : 0);
            assert.equal(existsSync(join(f.directory, "use.lock")), !(sample.marker && !sample.steps));
          } finally {
            leases.forEach(({ release }) => release());
          }
        } finally {
          live?.release();
        }
      });
    }
  });

  test("全新安装和仅制作机运行不建锁，迁移记录损坏时连配置也不新建", (t) => {
    const fresh = layoutFixture(t);
    acquireHomeUseSync(fresh.env).release();
    put(join(fresh.current.state, "maker", "device.json"), "{}");
    acquireHomeUseSync(fresh.env).release();
    assert.equal(existsSync(fresh.directory), false);

    const original = process.env.HIFABU_HOME;
    t.after(() => {
      if (original === undefined) delete process.env.HIFABU_HOME;
      else process.env.HIFABU_HOME = original;
    });
    for (const filename of ["complete.json", "journal.json"]) {
      for (const data of ["{truncated", '{"version":2}']) {
        const f = layoutFixture(t);
        process.env.HIFABU_HOME = f.root;
        put(join(f.directory, filename), data);
        assert.throws(() => homePaths(), /迁移记录读不出来/);
        assert.throws(() => readConfig(), /迁移记录读不出来/);
        assert.throws(() => updateConfig({}), /迁移记录读不出来/);
        assert.throws(() => open(), /迁移记录读不出来/);
        close();
        assert.equal(existsSync(f.current.configFile), false);
        assert.equal(existsSync(f.current.db), false);
      }
    }
  });

  test("真实并发用户、空闲缓存和长时只读连接让迁移推迟，强制结束后可继续", async (t) => {
    const f = fixture(t);
    const before = readFileSync(f.legacy.db);
    const cached = await user(t, f.root, "cached");
    const readonly = await user(t, f.root, "readonly");
    assert.equal(cached.db, f.legacy.db);
    assert.equal(readonly.db, f.legacy.db);
    const expectDeferred = async () => {
      const result = await migrateHome(options(f.root));
      assert.equal(result.deferred, true, JSON.stringify(result));
      assert.match(result.reason, /有程序正在使用，稍后再整理/);
      assert.deepEqual(readFileSync(f.legacy.db), before);
      assert.equal(existsSync(f.current.db), false);
    };
    await expectDeferred();
    readonly.child.kill("SIGKILL");
    await readonly.done;
    await expectDeferred();
    const another = await user(t, f.root, "readonly");
    cached.child.kill("SIGKILL");
    await cached.done;
    await expectDeferred();
    another.child.kill("SIGKILL");
    await another.done;
    assertCompleted(f, await migrateHome(options(f.root)));
  });

  test("同一进程释放一个共享引用仍占锁，关闭数据库缓存才释放最后一份", async (t) => {
    const f = layoutFixture(t);
    put(f.legacy.db, "");
    const peer = await user(t, f.root, "references");
    const change = tryMigrationLock(f.directory);
    try {
      assert.equal(tryExclusiveHomeUse(change), null);
      peer.child.disconnect();
      await peer.done;
      const unlock = tryExclusiveHomeUse(change);
      assert.ok(unlock);
      unlock();
    } finally {
      change.release();
    }

    const original = process.env.HIFABU_HOME;
    process.env.HIFABU_HOME = f.root;
    const cached = open();
    const owned = tryMigrationLock(f.directory);
    try {
      assert.equal(open(), cached);
      assert.equal(tryExclusiveHomeUse(owned), null);
      close();
      const unlock = tryExclusiveHomeUse(owned);
      assert.ok(unlock);
      unlock();
    } finally {
      owned.release();
      close();
      if (original === undefined) delete process.env.HIFABU_HOME;
      else process.env.HIFABU_HOME = original;
    }
  });

  test("迁移锁先取得、日志先移除的两个窗口均可使用", async (t) => {
    const f = fixture(t);
    for (const phase of ["before", "after"]) {
      let checked = false;
      const result = await migrateHome(options(f.root, { async checkpoint(context) {
        const boundary = phase === "before" ? "acquired" : "journal-removed";
        if (context.step !== "migrationLock" || context.phase !== boundary) return;
        const expected = phase === "before" ? f.legacy.db : f.current.db;
        const peer = await user(t, f.root, "cached");
        assert.equal(peer.db, expected);
        peer.child.disconnect();
        await peer.done;
        checked = true;
        if (phase === "before") throw new Error("test ends before its first journal write");
      } }));
      assert.equal(checked, true, JSON.stringify(result));
      if (phase === "after") assertCompleted(f, result);
    }
  });
}

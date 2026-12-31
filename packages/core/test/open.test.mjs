// The first-run path is the one every new user walks, and it used to create an empty database
// just by asking "am I initialised?" — which then made the answer permanently yes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const core = await import("../src/index.mjs");

const freshHome = () => {
  const home = mkdtempSync(join(tmpdir(), "vk-open-"));
  process.env.HIFABU_HOME = home;
  return home;
};

async function holdDatabase(t) {
  const home = freshHome();
  let child, exited;
  t.after(async () => {
    try {
      if (child?.connected) child.disconnect();
      if (exited) assert.deepEqual(await exited, [0, null]);
    } finally {
      core.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  core.migrate();
  // Rollback journal mode lets BEGIN EXCLUSIVE reliably block the schema read.
  assert.equal(core.open().prepare("PRAGMA journal_mode = DELETE").get().journal_mode, "delete");
  core.close();
  const conn = core.open({ readonly: true });
  const originalTimeout = 25;
  conn.exec(`PRAGMA busy_timeout = ${originalTimeout}`);

  child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { DatabaseSync } from "node:sqlite";
    import { setTimeout } from "node:timers/promises";
    const db = new DatabaseSync(process.argv[1]);
    process.once("disconnect", () => {
      db.close();
      process.exit(0);
    });
    db.exec("BEGIN EXCLUSIVE");
    process.once("message", async () => {
      await setTimeout(500);
      db.exec("ROLLBACK");
    });
    process.send("locked");
  `, core.paths().db], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([
    once(child, "message"),
    exited.then(([code, signal]) => assert.fail(`lock holder exited early: ${code ?? signal}`)),
  ]);
  assert.equal(ready, "locked");
  assert.throws(() => conn.prepare("SELECT 1 FROM sqlite_master").get(), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  return { child, conn, originalTimeout };
}

test("只读打开绝不创建数据库文件", () => {
  freshHome();
  const p = core.paths();
  assert.throws(() => core.open({ readonly: true }), /还没有初始化/);
  assert.equal(existsSync(p.db), false, "doctor 跑一次就留下空库，会把 isInitialised 变成谎话");
});

test("未初始化时 getMeta 返回 null，而不是抛 no such table", () => {
  freshHome();
  assert.equal(core.getMeta("schema_version"), null);
  assert.equal(existsSync(core.paths().db), false);
});

test("空文件不算已初始化：认 schema，不认文件存在", () => {
  freshHome();
  const p = core.paths();
  mkdirSync(dirname(p.db), { recursive: true });
  writeFileSync(p.db, "");
  assert.equal(core.isInitialised(), false);
  assert.equal(core.getMeta("schema_version"), null);
});

test("迁移之后读写连接可以并存，schema_version 可读", () => {
  freshHome();
  core.migrate();
  assert.equal(core.isInitialised(), true);
  assert.equal(core.getMeta("schema_version"), "1");
  const w = core.open();
  const r = core.open({ readonly: true });
  assert.equal(w.prepare("SELECT COUNT(*) n FROM meta").get().n > 0, true);
  assert.equal(r.prepare("SELECT COUNT(*) n FROM meta").get().n > 0, true);
});

test("换一个 HIFABU_HOME 不会沿用上一个库的连接", () => {
  freshHome();
  core.migrate();
  assert.equal(core.getMeta("schema_version"), "1");

  freshHome();
  assert.equal(core.isInitialised(), false);
  assert.equal(core.getMeta("schema_version"), null);
});

test("close() 之后重新打开仍然可用", () => {
  freshHome();
  core.migrate();
  core.close();
  assert.equal(core.isInitialised(), true);
  assert.equal(core.getMeta("schema_version"), "1");
});

test("重复 open() 返回同一个写连接（单进程单写入口）", () => {
  freshHome();
  core.migrate();
  assert.equal(core.open(), core.open());
});

test("初始化探测等待另一个进程释放数据库，并还原连接的 busy_timeout", async (t) => {
  const { child, conn, originalTimeout } = await holdDatabase(t);
  child.send("release");
  assert.equal(core.isInitialised(), true);
  assert.equal(conn.prepare("PRAGMA busy_timeout").get().timeout, originalTimeout);
});

test("另一个进程持续占用数据库时，初始化探测抛出重试提示", async (t) => {
  const { conn, originalTimeout } = await holdDatabase(t);
  assert.throws(() => core.isInitialised(), { code: "ERR_SQLITE_ERROR", message: "数据库正忙，请再试一次" });
  assert.equal(conn.prepare("PRAGMA busy_timeout").get().timeout, originalTimeout);
});

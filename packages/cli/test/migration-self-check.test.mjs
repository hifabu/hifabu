import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { daemonSocketAddress, SELF_CHECK_IPC, selfCheckSocket } from "../../core/src/daemon.mjs";
import { homePathLayouts, homeUseIsExclusive, migrationDirectory, tryExclusiveHomeUse, tryMigrationLock } from "../../core/src/home-paths.mjs";
import { migrateHome } from "../../core/src/home-migration.mjs";
import { fixture, options, put, snapshot } from "../../core/test/helpers/home-migration-fixture.mjs";

const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const here = fileURLToPath(import.meta.url);
const id = "00000000-0000-4000-a000-000000000042";

function prepare(root) {
  const { legacy, current } = homePathLayouts(root);
  const directory = migrationDirectory(root);
  const base = { version: 1, id, location: [legacy.config, legacy.state, legacy.program, current.config, current.state,
    current.program, directory, legacy.db, current.db, legacy.build, current.build] };
  return {
    root, legacy, current, directory,
    env: { ...process.env, HIFABU_HOME: root, VK_HOME: root, HIFABU_OFFLINE: "1" },
    journal(steps) { put(join(directory, "journal.json"), JSON.stringify({ ...base, steps })); },
    marker() { put(join(directory, "complete.json"), JSON.stringify({ ...base, result: {} })); },
  };
}

function home(t) {
  // Keep the IPC path within the platform's native Unix socket path length.
  const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "h-sc-"));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  return prepare(root);
}

function launch(t, f, args, { isolated = false } = {}) {
  const preload = `
    import cp from "node:child_process";
    import { Socket } from "node:net";
    import { syncBuiltinESMExports } from "node:module";
    process.once("disconnect", () => process.exit(0));
    process.channel?.unref();
    if (${isolated}) {
      const disallowed = () => { process.stderr.write("UNEXPECTED SIDE EFFECT\\n"); process.exit(42); };
      globalThis.fetch = disallowed;
      Socket.prototype.connect = disallowed;
      for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"]) cp[name] = disallowed;
      syncBuiltinESMExports();
    }`;
  const proc = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), ...args], {
    env: f.env, stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  let stdout = "", stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
  proc.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  let exited = false;
  const done = once(proc, "close").then(([code, signal]) => {
    exited = true;
    return { code, signal, stdout, stderr };
  });
  t.after(async () => {
    if (proc.connected) proc.disconnect();
    await done;
  });
  async function until(condition) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (exited) assert.fail(`child exited early: ${JSON.stringify(await done)}`);
      const result = await condition(stderr);
      if (result) return result;
      await wait(30);
    }
    assert.fail(`child did not become ready: ${stderr}`);
  }
  return { proc, done, until };
}

const startCheck = (t, f, number = id, port = 0) =>
  launch(t, f, [cli, "serve", "--offline", "--self-check", number, "--port", String(port)], { isolated: true });

function get(options, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = request({ ...options, path, method, timeout: 1000 }, (res) => {
      let content = "";
      res.setEncoding("utf8").on("data", (chunk) => { content += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, data: JSON.parse(content) }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.end();
  });
}

async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

function sampleDatabase(f, mode) {
  const file = mode === "missing-shm" ? join(f.root, "source.db") : f.current.db;
  const credential = join(f.current.credentials, "very-private.json");
  put(credential, "secret-token");
  put(join(f.current.browserProfile, "acc_private_id", "Cookies"), "browser-data");
  put(f.current.configFile, '{"untouched":true}');
  const db = new DatabaseSync(file);
  try {
    if (mode !== "delete") db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    db.exec(`
      CREATE TABLE account(id TEXT, handle TEXT, platform TEXT, state TEXT, credential_ref TEXT, last_ok_at INTEGER);
      CREATE TABLE work(title TEXT);
      CREATE TABLE publish(state TEXT);
      INSERT INTO work VALUES ('private title');
      INSERT INTO publish VALUES ('queued'), ('published');
    `);
    db.prepare("INSERT INTO account VALUES (?, ?, ?, ?, ?, ?)").run("acc_private_id", "private account", "douyin", "ok", credential, 1);
    db.prepare("INSERT INTO account VALUES (?, ?, ?, ?, ?, ?)").run("acc_x", "hidden handle", "youtube", "malformed-private-state", null, null);
    if (mode === "missing-shm") {
      copyFileSync(file, f.current.db);
      copyFileSync(file + "-wal", f.current.db + "-wal");
    }
  } finally {
    db.close();
  }
}

function currentBytes(f) {
  return [snapshot(f.current.config), snapshot(f.current.state).filter(([name]) => !/(?:-shm|-wal|check\.sock)$/.test(name))];
}

if (process.argv[2] === "--self-check-owner") {
  process.once("disconnect", () => process.exit(0));
  process.channel?.ref();
  const f = prepare(process.env.HIFABU_HOME);
  const change = tryMigrationLock(f.directory);
  const unlock = tryExclusiveHomeUse(change);
  if (!unlock) throw new Error("cannot take test use lock");
  process.send("locked");
  process.once("message", () => {
    unlock();
    change.release();
    process.disconnect();
  });
} else {
  test("自检入口核对编号、步骤、成功标记和独占锁，缺库失败且不建库", async (t) => {
    const f = home(t);
    f.journal({ quiesce: "done", copy: "done", selfCheck: "intent" });
    const assertInvalid = async (number, error) => {
      const exit = await startCheck(t, f, number).done;
      assert.equal(exit.code, 1, JSON.stringify(exit));
      assert.equal(JSON.parse(exit.stdout).error.code, error);
      assert.doesNotMatch(exit.stderr, /UNEXPECTED SIDE EFFECT/);
      assert.equal(existsSync(f.current.db), false);
      assert.equal(existsSync(f.current.daemonReady), false);
    };
    await assertInvalid(id, "migration_self_check_invalid");
    const change = tryMigrationLock(f.directory);
    const unlock = tryExclusiveHomeUse(change);
    try {
      await assertInvalid("wrong-id", "migration_self_check_invalid");
      f.journal({ quiesce: "done", copy: "done" });
      await assertInvalid(id, "migration_self_check_invalid");
      f.journal({ quiesce: "done", copy: "done", selfCheck: "intent" });
      await assertInvalid(id, "migration_self_check_database");
      f.marker();
      await assertInvalid(id, "migration_self_check_invalid");
    } finally {
      unlock();
      change.release();
    }
  });

  test("自检只读普通库、WAL 库和缺少 shm 的未合并 WAL，独占进程退出后自动关闭", async (t) => {
    for (const mode of ["delete", "wal", "missing-shm"]) {
      await t.test(mode, async (t) => {
        const f = home(t);
        sampleDatabase(f, mode);
        if (mode === "missing-shm") {
          assert.equal(existsSync(f.current.db + "-shm"), false);
          assert.ok(readFileSync(f.current.db + "-wal").length > 0);
        }
        const before = currentBytes(f);
        f.journal({ quiesce: "done", copy: "done", selfCheck: "intent" });
        const owner = launch(t, f, [here, "--self-check-owner"]);
        const [locked] = await Promise.race([
          once(owner.proc, "message"),
          owner.done.then((result) => assert.fail(`owner exited early: ${JSON.stringify(result)}`)),
        ]);
        assert.equal(locked, "locked");
        const port = await freePort();
        const check = startCheck(t, f, id, port);
        const local = { host: "127.0.0.1", port };
        const ipc = { socketPath: daemonSocketAddress(selfCheckSocket(f.root)) };
        const health = await check.until(() => get(local, "/api/now").catch(() => null));
        assert.deepEqual(health, { status: 200, data: { ok: true, mode: "self-check" } });
        const result = await get(ipc, SELF_CHECK_IPC);
        assert.equal(result.status, 200);
        assert.deepEqual(result.data, {
          ok: true, accounts: 2, works: 1, pending: 1, credentialsReadable: true, browserProfilesPresent: true,
          login: { ok: 1, expiring: 0, expired: 0, banned: 0, manual: 0, unknown: 1 },
        });
        for (const [options, path, method] of [[local, SELF_CHECK_IPC], [local, "/today"], [ipc, "/api/bootstrap"], [ipc, SELF_CHECK_IPC, "POST"]]) {
          assert.deepEqual(await get(options, path, method), {
            status: 503, data: { ok: false, error: { code: "restarting", message: "正在重启" } },
          });
        }
        assert.equal(existsSync(f.current.daemonReady), false);
        assert.equal(existsSync(f.legacy.state), false);
        owner.proc.kill("SIGKILL");
        await owner.done;
        const exited = await check.done;
        assert.equal(exited.code, 0, JSON.stringify(exited));
        assert.doesNotMatch(exited.stderr, /UNEXPECTED SIDE EFFECT|private account|secret-token/);
        assert.deepEqual(currentBytes(f), before);
      });
    }
  });

  test("迁移主动关闭真实自检进程，仍独占时注册，放开使用锁后正式启动", async (t) => {
    const scenario = fixture(t);
    const f = prepare(scenario.root);
    const actions = options(f.root).actions;
    const connect = () => get({ socketPath: daemonSocketAddress(selfCheckSocket(f.root)) }, SELF_CHECK_IPC);
    let check;
    let stopped = false;
    let registered = false;
    const set = actions.currentService.set;
    actions.currentService.set = async (state, context) => {
      if (state === "self-check") {
        check = startCheck(t, f, context.migrationId);
        await check.until(() => connect().catch(() => null));
      }
      if (state === "stopped" && check) {
        assert.equal(homeUseIsExclusive(f.directory), true);
        check.proc.kill("SIGTERM");
        await check.done;
        await assert.rejects(connect());
        stopped = true;
      }
      if (state === "registered") {
        assert.equal(stopped, true);
        assert.equal(homeUseIsExclusive(f.directory), true);
        registered = true;
      }
      if (state === "business") {
        assert.equal(registered, true);
        assert.equal(homeUseIsExclusive(f.directory), false);
      }
      return set(state);
    };
    // The engine fixture's old database has only the columns used by path
    // rewriting. Add the old business tables inspected by the real service.
    const db = new DatabaseSync(f.legacy.db);
    db.exec(`
      ALTER TABLE account ADD COLUMN platform TEXT DEFAULT 'youtube';
      ALTER TABLE account ADD COLUMN state TEXT DEFAULT 'ok';
      CREATE TABLE publish(state TEXT);
    `);
    db.close();
    const result = await migrateHome(options(f.root, { actions }));
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.equal(stopped, true);
    assert.equal(registered, true);
  });

  test("锁等待结束后用新程序执行一次并传递参数、输入输出和退出码", async (t) => {
    const f = home(t);
    put(f.legacy.configFile, '{"location":"old"}');
    const executable = process.platform === "win32"
      ? join(f.current.program, "node", "node.exe") : join(f.current.program, "node", "bin", "node");
    if (process.platform === "win32") {
      put(join(dirname(executable), ".directory"), "");
      try { linkSync(process.execPath, executable); } catch { copyFileSync(process.execPath, executable); }
    } else {
      const localNode = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
      put(executable, `#!/bin/sh\nexec ${localNode} "$@"\n`, 0o755);
    }
    const entry = join(f.current.program, "app", "packages", "cli", "src", "hifabu.mjs");
    const receipt = join(f.current.state, "receipt.jsonl");
    put(f.current.configFile, '{"location":"new"}');
    put(join(f.current.state, "prepared"), "");
    put(entry, `
      import { appendFileSync, readFileSync } from "node:fs";
      const result = { args: process.argv.slice(2), input: readFileSync(0, "utf8"),
        config: JSON.parse(readFileSync(${JSON.stringify(f.current.configFile)}, "utf8")) };
      appendFileSync(${JSON.stringify(receipt)}, JSON.stringify(result) + "\\n");
      console.log(JSON.stringify(result));
      console.error("new program");
      process.exitCode = 17;
    `);
    f.journal({ quiesce: "done", copy: "intent" });
    const change = tryMigrationLock(f.directory);
    const unlock = tryExclusiveHomeUse(change);
    const args = ["now", "--human"];
    const waiting = launch(t, f, [cli, ...args]);
    waiting.proc.stdin.end("sample input");
    try {
      await waiting.until((stderr) => stderr.includes("正在整理数据目录，稍等"));
      assert.equal(existsSync(receipt), false);
      f.marker();
      f.journal({ usable: "done" });
    } finally {
      unlock();
      change.release();
    }
    const result = await waiting.done;
    assert.equal(result.code, 17, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.stdout), { args, input: "sample input", config: { location: "new" } });
    assert.deepEqual(readFileSync(receipt, "utf8").trim().split("\n"), [result.stdout.trim()]);
    assert.equal(result.stderr.match(/正在整理数据目录，稍等/g)?.length, 1);
    assert.match(result.stderr, /new program/);
  });

  test("两个正式服务启动方得到同一守护进程，只有持锁方执行启动", async (t) => {
    const f = home(t);
    const init = await launch(t, f, [cli, "init"]).done;
    assert.equal(init.code, 0, JSON.stringify(init));
    f.marker();
    f.journal({ usable: "done" });
    const change = tryMigrationLock(f.directory);
    try {
      const first = launch(t, f, [cli, "serve", "--offline", "--port", "0"]);
      const second = launch(t, f, [cli, "serve", "--offline", "--port", "0"]);
      const loser = await Promise.race([first.done, second.done]);
      assert.equal(loser.code, 0, JSON.stringify(loser));
      assert.match(loser.stderr, /已经在跑/, JSON.stringify(loser));
      const ready = JSON.parse(readFileSync(f.current.daemonReady, "utf8"));
      assert.ok([first.proc.pid, second.proc.pid].includes(ready.pid));
      const winner = ready.pid === first.proc.pid ? first : second;
      await winner.until((stderr) => stderr.includes("守护进程已启动"));
      assert.match(loser.stderr, new RegExp(`127.0.0.1:${ready.port}\\b`));
      assert.equal((await get({ host: "127.0.0.1", port: ready.port }, "/api/now")).status, 200);
      winner.proc.kill("SIGTERM");
      await winner.done;
    } finally {
      change.release();
    }
  });
}

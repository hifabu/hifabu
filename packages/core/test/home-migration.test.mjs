import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { homePathLayouts } from "../src/home-paths.mjs";
import { migrateHome } from "../src/home-migration.mjs";

const put = (file, data, mode = 0o600) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data);
  chmodSync(file, mode);
};
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const recoveryDir = (root) => join(dirname(homePathLayouts(root).current.state), "hifabu-migration");
const marker = (root) => join(recoveryDir(root), "complete.json");
const systemFile = (root) => join(root, "system.json");
const forward = ["check", "recovery", "quiesce", "copy", "database", "move", "rewrite", "profile", "selfCheck", "commit", "open", "cleanup"];
const phases = ["intent", "partial", "executed", "recorded"];
const stateContents = [
  "assets/movie.mp4", "evidence/run.txt", "geo/sample.mmdb", "browser/account/Cookies",
  "inbox-files/local/hash/movie.mp4", "relay-inbox/local/movie.mp4", "route-salt",
  "inbox-publisher.json", "service.json", "tasks/" + "a".repeat(24) + ".js",
];
const relayRecord = join("relay", "deliveries", "history.json");
const inboxRecord = join("inbox-relay", "local", "deliveries", "history.json");

function dbQuery(file, sql) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
}

function actionsFor(root, flags = {}) {
  function set(name, state) {
    const system = json(systemFile(root));
    if (name === "legacyService" && state === "running") assert.equal(system.currentService, "stopped");
    if (name === "currentService" && state !== "stopped") assert.equal(system.legacyService, "stopped");
    if (name === "currentService" && state === "business") assert.ok(existsSync(marker(root)));
    if (name === "profile" && state === "current" && flags.profileUnavailable) throw new Error("name is occupied");
    if (name === "currentService" && state === "stopped" && flags.unknownStop) return false;
    if (name === "database") assert.fail("database confirmation must only inspect");
    const staged = systemFile(root) + ".next";
    put(staged, JSON.stringify({ ...system, [name]: state }));
    renameSync(staged, systemFile(root));
    if (name === "profile" && state === "current" && flags.profileLostReply) throw new Error("lost reply");
    return true;
  }
  return Object.fromEntries(Object.keys(json(systemFile(root))).map((name) => [name, {
    read() {
      if (name === "currentService" && flags.unknownStop) return "unknown";
      return json(systemFile(root))[name];
    },
    set: (state) => set(name, state),
  }]));
}

function options(root, overrides = {}) {
  const { flags, ...rest } = overrides;
  return {
    ...homePathLayouts(root), actions: actionsFor(root, flags),
    programFiles: ["app/program.mjs", "node/node"],
    ...rest,
  };
}

function snapshot(dir) {
  const entries = [];
  function visit(file) {
    const stat = lstatSync(file);
    const tail = relative(dir, file);
    const data = stat.isFile() ? readFileSync(file).toString("base64") : null;
    entries.push([tail, stat.mode & 0o777, data, stat.isSymbolicLink() ? readlinkSync(file) : null]);
    if (stat.isDirectory()) for (const name of readdirSync(file).sort()) visit(join(file, name));
  }
  if (existsSync(dir)) visit(dir);
  return entries;
}

function fixture(t, { maker = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "home-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }));
  const { legacy, current } = homePathLayouts(root);
  const credential = join(legacy.credentials, "youtube", "acc_a.json");
  const asset = join(legacy.state, stateContents[0]);
  const makerRoot = join(current.state, "maker");
  put(legacy.configFile, JSON.stringify({ inboxDir: join(legacy.state, "inbox-files"), makerPath: join(legacy.state, "maker") }));
  put(credential, "fixture credential", 0o640);
  put(credential + ".refresh.json", "renewal record", 0o600);
  put(credential + ".logout", "logout marker", 0o600);
  put(join(legacy.credentials, "bilibili", "_state.json"), "submission ledger");
  put(join(legacy.config, "my-config.txt"), "user config");
  put(legacy.build, '{"version":"1.2.3"}');
  put(join(dirname(legacy.build), "release-manifest.json"), "{}");
  put(join(legacy.program, "app", "program.mjs"), "program", 0o744);
  put(join(legacy.program, "node", "node"), "node", 0o755);
  put(join(legacy.program, "app", "user.txt"), "user program file");
  put(join(legacy.program, "bin", "forward"), "compatibility entry");
  put(legacy.log, "old log");
  put(legacy.socket, "runtime socket placeholder");
  put(legacy.socket + ".lock", "daemon lock");
  put(legacy.socket + ".pid", "daemon pid");
  put(legacy.daemonReady, "daemon readiness");
  put(join(legacy.state, "inbox.json"), "old plugin pointer");
  put(join(legacy.state, "maker", "original.txt"), "old maker");
  put(join(legacy.state, "personal.txt"), "user state");
  put(join(legacy.state, "tasks", "a".repeat(24) + ".js.pid.json"), "old process receipt");
  for (const name of stateContents) put(join(legacy.state, name), "data:" + name);
  for (const name of [relayRecord, inboxRecord]) {
    put(join(legacy.state, name), JSON.stringify({ manifest: { source: asset, cuts: [] }, title: "fixture private title" }), 0o640);
  }
  if (maker) put(join(makerRoot, "existing.txt"), "current maker");
  const db = new DatabaseSync(legacy.db);
  try {
    db.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE work(id INTEGER PRIMARY KEY, asset_path TEXT, source TEXT, meta_json TEXT);
      CREATE TABLE account(id INTEGER PRIMARY KEY, credential_ref TEXT);
      CREATE TABLE "unusual""name"(x INTEGER);
      INSERT INTO "unusual""name" VALUES (1);
    `);
    db.prepare("INSERT INTO work VALUES(1, ?, ?, ?)").run(asset, asset, JSON.stringify({ cover: asset }));
    db.prepare("INSERT INTO account VALUES(1, ?)").run(credential);
  } finally {
    db.close();
  }
  put(systemFile(root), JSON.stringify({
    recovery: "absent", legacyService: "running", currentService: "stopped",
    browsers: "running", database: "closed", profile: "legacy", path: "legacy", selfCheck: "pending",
  }));
  const snapshots = () => [snapshot(legacy.config), snapshot(legacy.state), snapshot(legacy.program)];
  return { root, legacy, current, makerRoot, snapshots };
}

function assertRolledBack(f, before, result, { maker = true } = {}) {
  assert.equal(result.status, "rolled_back", JSON.stringify(result));
  assert.match(result.reason, /[\u4e00-\u9fff]/);
  assert.deepEqual(f.snapshots(), before);
  assert.equal(existsSync(f.current.config), false);
  assert.equal(existsSync(f.current.program), false);
  assert.deepEqual(existsSync(f.current.state) ? readdirSync(f.current.state) : [], maker ? ["maker"] : []);
  assert.equal(existsSync(marker(f.root)), false);
  const system = json(systemFile(f.root));
  assert.equal(system.legacyService, "running");
  assert.equal(system.currentService, "stopped");
  assert.equal(system.path, "legacy");
  assert.equal(system.profile, "legacy");
  assert.equal(system.recovery, "absent");
}

function assertCompleted(f, result) {
  assert.equal(result.status, "complete", JSON.stringify(result));
  assert.equal(result.cleanupPending, undefined);
  assert.equal(existsSync(marker(f.root)), true);
  assert.equal(existsSync(join(recoveryDir(f.root), "journal.json")), false);
  assert.equal(existsSync(f.legacy.db), false);
  assert.equal(existsSync(f.legacy.configFile), false);
  assert.equal(existsSync(f.legacy.build), false);
  assert.equal(existsSync(join(f.legacy.program, "app", "program.mjs")), false);
  assert.equal(readFileSync(join(f.legacy.program, "app", "user.txt"), "utf8"), "user program file");
  assert.equal(readFileSync(join(f.legacy.program, "bin", "forward"), "utf8"), "compatibility entry");
  assert.equal(readFileSync(join(f.legacy.config, "my-config.txt"), "utf8"), "user config");
  assert.equal(readFileSync(f.current.build, "utf8"), '{"version":"1.2.3"}');
  assert.equal(readFileSync(f.current.log, "utf8"), "old log");
  assert.equal(readFileSync(join(f.legacy.state, "inbox.json"), "utf8"), "old plugin pointer");
  assert.equal(readFileSync(join(f.legacy.state, "maker", "original.txt"), "utf8"), "old maker");
  assert.equal(readFileSync(join(f.legacy.state, "personal.txt"), "utf8"), "user state");
  assert.equal(result.unmovedCount, 1);
  assert.match(result.note, /1 项未确认归属/);
  for (const name of stateContents) assert.equal(readFileSync(join(f.current.state, name), "utf8"), "data:" + name);
  for (const file of [f.legacy.socket, f.legacy.socket + ".lock", f.legacy.socket + ".pid", f.legacy.daemonReady,
    join(f.legacy.state, "tasks", "a".repeat(24) + ".js.pid.json")]) assert.ok(existsSync(file));
  for (const name of [relayRecord, inboxRecord]) {
    const record = join(f.current.state, name);
    assert.equal(json(record).manifest.source, join(f.current.state, stateContents[0]));
    assert.equal(json(record).title, "fixture private title");
  }
  assert.equal(json(f.current.configFile).inboxDir, join(f.current.state, "inbox-files"));
  assert.equal(json(f.current.configFile).makerPath, join(f.legacy.state, "maker"));
  const credential = join(f.current.credentials, "youtube", "acc_a.json");
  assert.equal(readFileSync(credential, "utf8"), "fixture credential");
  assert.equal(readFileSync(credential + ".refresh.json", "utf8"), "renewal record");
  assert.equal(readFileSync(credential + ".logout", "utf8"), "logout marker");
  assert.equal(readFileSync(join(f.current.credentials, "bilibili", "_state.json"), "utf8"), "submission ledger");
  if (process.platform !== "win32") assert.equal(statSync(credential).mode & 0o777, 0o640);
  assert.deepEqual(dbQuery(f.current.db, "SELECT credential_ref FROM account"), [{ credential_ref: credential }]);
  assert.ok(dbQuery(f.current.db, "SELECT asset_path FROM work WHERE id = 1")[0].asset_path.startsWith(f.current.state));
  const system = json(systemFile(f.root));
  assert.equal(system.legacyService, "stopped");
  assert.equal(system.currentService, "business");
  assert.equal(system.path, "current");
  assert.equal(system.recovery, "absent");
}

function child(t, mode, root, detail = {}) {
  const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), "--migration-child", mode, root, JSON.stringify(detail)], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  proc.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  const done = once(proc, "exit");
  const close = () => proc.kill("SIGKILL");
  const message = () => Promise.race([
    once(proc, "message").then(([value]) => value),
    done.then(([code, signal]) => assert.fail(`worker exited before its checkpoint: ${code ?? signal}\n${stderr}`)),
  ]);
  t.after(async () => {
    if (proc.exitCode == null && proc.signalCode == null) close();
    await done;
  });
  return { proc, done, close, message };
}

async function crash(t, root, step, phase, flags) {
  const worker = child(t, "hold", root, { step, phase, flags });
  assert.deepEqual(await worker.message(), { step, phase });
  worker.close();
  const [code, signal] = await worker.done;
  assert.ok(signal || code !== 0);
}

if (process.argv[2] === "--migration-child") {
  const [, , , task, root, payload] = process.argv;
  const detail = JSON.parse(payload);
  if (task === "writer") {
    let count = 0;
    function write() {
      put(join(homePathLayouts(root).current.state, "maker", `entry-${count}`), `maker data ${count}`);
      count++;
    }
    write();
    const timer = setInterval(write, 2);
    process.send({ ready: true });
    process.once("message", () => {
      clearInterval(timer);
      process.send({ count }, () => process.disconnect());
    });
  } else if (task === "wal") {
    const db = new DatabaseSync(homePathLayouts(root).legacy.db);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO work(id, asset_path, source) VALUES(2, '/outside/a', '/outside/a')");
    process.send({ ready: true });
    process.on("message", () => {});
  } else {
    const result = await migrateHome(options(root, { flags: detail.flags, async checkpoint(context) {
      if (context.step === detail.step && context.phase === detail.phase) {
        process.send(context);
        await once(process, "message");
      }
    } }));
    process.send(result, () => process.disconnect());
  }
} else {
  test("完成并清理，只搬已知项目并保留两边 maker 和兼容入口", async (t) => {
    const f = fixture(t);
    // Current installers write both build-name variants in the legacy tree.
    put(join(dirname(f.legacy.build), basename(f.current.build)), readFileSync(f.legacy.build));
    put(join(f.current.state, "my-new-file.txt"), "already in new state");
    assertCompleted(f, await migrateHome(options(f.root)));
    assert.equal(readFileSync(join(f.makerRoot, "existing.txt"), "utf8"), "current maker");
    assert.equal(readFileSync(join(f.current.state, "my-new-file.txt"), "utf8"), "already in new state");
    assert.equal(existsSync(join(dirname(f.current.build), basename(f.legacy.build))), false);
  });

  test("每个步骤在四个边界强制结束子进程后可以恢复", async (t) => {
    for (const step of forward) {
      for (const phase of phases) {
        await t.test(`${step} ${phase}`, async (t) => {
          const f = fixture(t);
          const before = f.snapshots();
          await crash(t, f.root, step, phase);
          const committed = existsSync(marker(f.root));
          assert.equal(committed, ["open", "cleanup"].includes(step) || step === "commit" && ["executed", "recorded"].includes(phase));
          const result = await migrateHome(options(f.root));
          if (committed) assertCompleted(f, result);
          else assertRolledBack(f, before, result);
        });
      }
    }
  });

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

  test("退回还原文件或系统动作期间也能再次断电", async (t) => {
    for (const step of ["restoreFiles", "restoreSystem"]) {
      await t.test(step, async (t) => {
        const f = fixture(t);
        const before = f.snapshots();
        await crash(t, f.root, "selfCheck", "recorded");
        await crash(t, f.root, step, "partial");
        assertRolledBack(f, before, await migrateHome(options(f.root)));
      });
    }
  });

  test("两种迁移方向都与持续写入 maker 的另一个进程共存", async (t) => {
    for (const direction of ["complete", "rolled_back"]) {
      await t.test(direction, async (t) => {
        const f = fixture(t);
        const before = f.snapshots();
        const writer = child(t, "writer", f.root);
        assert.deepEqual(await writer.message(), { ready: true });
        if (direction === "rolled_back") await crash(t, f.root, "rewrite", "recorded");
        const result = await migrateHome(options(f.root));
        if (direction === "rolled_back") assertRolledBack(f, before, result);
        else assertCompleted(f, result);
        const reply = writer.message();
        writer.proc.send({ stop: true });
        const { count } = await reply;
        await writer.done;
        assert.ok(count > 1);
        for (let i = 0; i < count; i++) assert.equal(readFileSync(join(f.makerRoot, `entry-${i}`), "utf8"), `maker data ${i}`);
        assert.equal(readFileSync(join(f.makerRoot, "existing.txt"), "utf8"), "current maker");
      });
    }
  });

  test("新位置冲突、分区、空间或旧根目录链接不适用时保持原样", async (t) => {
    for (const scenario of ["conflict", "partition", "space", "config-link", "state-link"]) {
      await t.test(scenario, async (t) => {
        const f = fixture(t);
        if (scenario === "conflict") put(join(f.current.state, "route-salt"), "preexisting");
        if (scenario.endsWith("-link")) {
          const source = f.legacy[scenario.split("-")[0]];
          renameSync(source, source + "-real");
          symlinkSync(source + "-real", source, process.platform === "win32" ? "junction" : "dir");
        }
        const before = snapshot(f.root);
        const result = await migrateHome(options(f.root, {
          filesystem: {
            device: (dir) => scenario === "partition" && dir === realpathSync(f.current.state) ? 1n : 0n,
            available: () => scenario === "space" ? 0n : 1_000_000_000n,
          },
        }));
        assert.equal(result.status, "not_applicable", JSON.stringify(result));
        assert.match(result.reason, /继续使用旧目录/);
        assert.deepEqual(snapshot(f.root), before);
      });
    }
  });

  test("搬迁对象在两边都存在或都不存在时保留现场", async (t) => {
    for (const scenario of ["both", "neither"]) {
      await t.test(scenario, async (t) => {
        const f = fixture(t);
        await crash(t, f.root, "move", "recorded");
        const from = join(f.legacy.state, "route-salt");
        const to = join(f.current.state, "route-salt");
        if (scenario === "both") put(from, "unexpected old file");
        else rmSync(to);
        const before = snapshot(f.current.state);
        const result = await migrateHome(options(f.root));
        assert.equal(result.status, "needs_attention");
        assert.match(result.reason, /现场已保留/);
        assert.deepEqual(snapshot(f.current.state), before);
        assert.equal(existsSync(f.legacy.db), true);
        assert.equal(existsSync(from), scenario === "both");
        assert.equal(json(systemFile(f.root)).legacyService, "stopped");
      });
    }
  });

  test("两个进程只有持锁者执行，强制结束后另一进程能接手", async (t) => {
    const f = fixture(t);
    const before = f.snapshots();
    const owner = child(t, "hold", f.root, { step: "move", phase: "partial" });
    assert.deepEqual(await owner.message(), { step: "move", phase: "partial" });
    const contender = child(t, "run", f.root);
    const busy = await contender.message();
    assert.equal(busy.status, "needs_attention");
    assert.match(busy.reason, /正在运行/);
    await contender.done;
    owner.close();
    await owner.done;
    const next = child(t, "run", f.root);
    assertRolledBack(f, before, await next.message());
    await next.done;
  });

  test("旧库含未合并 WAL，直到标记落盘旧库及事务文件保持原样", async (t) => {
    const f = fixture(t);
    const writer = child(t, "wal", f.root);
    assert.deepEqual(await writer.message(), { ready: true });
    writer.close();
    await writer.done;
    assert.ok(statSync(f.legacy.db + "-wal").size > 0);
    const before = f.snapshots();
    const canceled = await migrateHome(options(f.root, { checkpoint({ step, phase }) {
      if (step === "selfCheck" && phase === "recorded") throw new Error("power lost");
    } }));
    assertRolledBack(f, before, canceled);
    assertCompleted(f, await migrateHome(options(f.root)));
    assert.deepEqual(dbQuery(f.current.db, "SELECT id, asset_path FROM work WHERE id=2"), [{ id: 2, asset_path: "/outside/a" }]);
  });

  test("飞书没改成可继续，返回不明时查询实际结果", async (t) => {
    for (const flags of [{ profileUnavailable: true }, { profileLostReply: true }]) {
      await t.test(Object.keys(flags)[0], async (t) => {
        const f = fixture(t);
        const result = await migrateHome(options(f.root, { flags }));
        assertCompleted(f, result);
        const profile = flags.profileUnavailable ? "legacy" : "current";
        assert.equal(result.profile, profile);
        assert.equal(json(systemFile(f.root)).profile, profile);
      });
    }
  });

  test("复制目录里的链接改指向副本，硬链接和旧原件保持不变", async (t) => {
    const f = fixture(t);
    const dir = join(f.legacy.config, "own");
    put(join(dir, "file.txt"), "old original");
    symlinkSync(dir, join(f.legacy.config, "alias"), process.platform === "win32" ? "junction" : "dir");
    linkSync(f.legacy.configFile, join(dir, "config-hardlink.json"));
    const external = join(f.root, "original.json");
    linkSync(join(f.legacy.state, relayRecord), external);
    const before = f.snapshots();
    let verified = false;
    const rolledBack = await migrateHome(options(f.root, { checkpoint({ step, phase }) {
      if (step === "rewrite" && phase === "recorded") {
        assert.equal(readFileSync(join(f.current.config, "alias", "file.txt"), "utf8"), "old original");
        put(join(f.current.config, "alias", "file.txt"), "new copy");
        assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "old original");
        assert.equal(json(external).manifest.source, join(f.legacy.state, stateContents[0]));
        assert.equal(json(join(dir, "config-hardlink.json")).inboxDir, join(f.legacy.state, "inbox-files"));
        verified = true;
        throw new Error("roll back after link verification");
      }
    } }));
    assert.equal(verified, true, JSON.stringify(rolledBack));
    assertRolledBack(f, before, rolledBack);
    assert.equal(statSync(join(f.legacy.state, relayRecord)).ino, statSync(external).ino);
    assertCompleted(f, await migrateHome(options(f.root)));
    assert.equal(json(external).manifest.source, join(f.legacy.state, stateContents[0]));
  });

  test("链接到 maker 或旧目录中的可写状态文件时安全退回", async (t) => {
    for (const direction of ["config", "state"]) {
      await t.test(direction, async (t) => {
        const f = fixture(t);
        const type = process.platform === "win32" ? "junction" : "dir";
        if (direction === "config") symlinkSync(f.makerRoot, join(f.legacy.config, "to-maker"), type);
        else {
          const deliveries = dirname(join(f.legacy.state, relayRecord));
          const originals = join(f.legacy.state, "unrecognized-deliveries");
          renameSync(deliveries, originals);
          symlinkSync(originals, deliveries, type);
        }
        const before = f.snapshots();
        assertRolledBack(f, before, await migrateHome(options(f.root)));
        assert.equal(readFileSync(join(f.makerRoot, "existing.txt"), "utf8"), "current maker");
      });
    }
  });

  test("状态文件换名边界断电后还原原件，日志不含标题或凭据内容", async (t) => {
    for (const phase of ["intent", "executed"]) {
      await t.test(phase, async (t) => {
        const f = fixture(t);
        const before = f.snapshots();
        await crash(t, f.root, "rewrite-state", phase);
        const recovery = recoveryDir(f.root);
        const journal = join(recovery, "journal.json");
        const data = readFileSync(journal, "utf8");
        assert.doesNotMatch(data, /fixture private title|fixture credential|renewal record/);
        if (process.platform !== "win32") {
          assert.equal(statSync(recovery).mode & 0o777, 0o700);
          for (const file of [journal, join(recovery, "migration.lock")]) {
            assert.equal(statSync(file).mode & 0o777, 0o600);
          }
        }
        assertRolledBack(f, before, await migrateHome(options(f.root)));
      });
    }
  });

  test("没能确认新服务退出时留下现场且不启动旧服务", async (t) => {
    const f = fixture(t);
    const before = f.snapshots();
    await crash(t, f.root, "selfCheck", "recorded");
    const result = await migrateHome(options(f.root, { flags: { unknownStop: true } }));
    assert.equal(result.status, "needs_attention");
    assert.match(result.reason, /不能确认新服务已退出/);
    assert.equal(json(systemFile(f.root)).legacyService, "stopped");
    assert.ok(existsSync(f.current.db));
    assertRolledBack(f, before, await migrateHome(options(f.root)));
  });

  test("清理中断后不覆盖新服务写入的数据", async (t) => {
    const f = fixture(t);
    await crash(t, f.root, "cleanup", "partial");
    const db = new DatabaseSync(f.current.db);
    try { db.exec("INSERT INTO work(id, asset_path) VALUES(7, '/new-content')"); } finally { db.close(); }
    assertCompleted(f, await migrateHome(options(f.root)));
    assert.deepEqual(dbQuery(f.current.db, "SELECT asset_path FROM work WHERE id=7"), [{ asset_path: "/new-content" }]);
  });

  test("有未关闭的数据库连接时不复制旧库", async (t) => {
    const f = fixture(t);
    const db = new DatabaseSync(f.legacy.db, { readOnly: true });
    const before = f.snapshots();
    const actions = actionsFor(f.root);
    actions.database.read = () => "open";
    try {
      assertRolledBack(f, before, await migrateHome(options(f.root, { actions })));
    } finally {
      db.close();
    }
  });

  test("自定义程序前缀只复制，成功后仍完整保留", async (t) => {
    const f = fixture(t);
    const source = join(f.root, "custom-prefix");
    const dest = join(f.root, "new-custom-prefix");
    renameSync(f.legacy.program, source);
    const before = snapshot(source);
    const result = await migrateHome(options(f.root, { programs: { legacy: source, current: dest } }));
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.deepEqual(snapshot(source), before);
    assert.equal(readFileSync(join(dest, "app", "program.mjs"), "utf8"), "program");
  });

  test("已复制的旧程序或配置后来被改写，清理时保留用户的新内容", async (t) => {
    const f = fixture(t);
    const oldProgram = join(f.legacy.program, "app", "program.mjs");
    const result = await migrateHome(options(f.root, { checkpoint({ step, phase }) {
      if (step === "copy" && phase === "recorded") {
        put(oldProgram, "user edited program");
        put(f.legacy.configFile, '{"userEdit":true}');
      }
    } }));
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.equal(readFileSync(oldProgram, "utf8"), "user edited program");
    assert.equal(json(f.legacy.configFile).userEdit, true);
    assert.equal(readFileSync(join(f.current.program, "app", "program.mjs"), "utf8"), "program");
    assert.equal(json(f.current.configFile).inboxDir, join(f.current.state, "inbox-files"));
  });
}

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { acquireHomeUseSync, homePathLayouts, homePaths, homeUseIsExclusive } from "../../src/home-paths.mjs";
import { migrateHome } from "../../src/home-migration.mjs";

const put = (file, data, mode = 0o600) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, data);
  chmodSync(file, mode);
};
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const recoveryDir = (root) => join(dirname(homePathLayouts(root).current.state), "hifabu-migration");
const marker = (root) => join(recoveryDir(root), "complete.json");
const systemFile = (root) => join(root, "system.json");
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
  function assertServiceCanUse(layout) {
    const env = { HIFABU_HOME: root };
    const { release } = acquireHomeUseSync(env);
    try {
      assert.equal(homePaths(env).db, homePathLayouts(root)[layout].db);
    } finally {
      release();
    }
  }

  function set(name, state) {
    const system = json(systemFile(root));
    if (name === "legacyService" && state === "running") {
      assert.equal(system.currentService, "stopped");
      assert.equal(homeUseIsExclusive(recoveryDir(root)), false, "旧服务启动前须先释放使用锁");
      assertServiceCanUse("legacy");
    }
    if (name === "currentService" && state !== "stopped") assert.equal(system.legacyService, "stopped");
    if (name === "currentService" && ["self-check", "registered"].includes(state)) {
      assert.equal(homeUseIsExclusive(recoveryDir(root)), true);
    }
    if (name === "currentService" && state === "registered") {
      assert.equal(system.currentService, "stopped");
      assert.ok(existsSync(marker(root)));
    }
    if (name === "currentService" && state === "business") {
      assert.ok(existsSync(marker(root)));
      assert.equal(homeUseIsExclusive(recoveryDir(root)), false, "正式服务启动前须先释放使用锁");
      assertServiceCanUse("current");
    }
    if (name === "profile" && state === "current" && flags.profileUnavailable) throw new Error("name is occupied");
    if (name === "currentService" && state === "stopped" && flags.unknownStop) return false;
    if (name === "selfCheck" && flags.selfCheckFailure) return false;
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

function fixture(t, { maker = true, legacyService = "running" } = {}) {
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
    recovery: "absent", legacyService, currentService: "stopped",
    browsers: "running", database: "closed", profile: "legacy", path: "legacy", selfCheck: "pending",
  }));
  const snapshots = () => [snapshot(legacy.config), snapshot(legacy.state), snapshot(legacy.program)];
  return { root, legacy, current, makerRoot, snapshots };
}

function assertRolledBack(f, before, result, { maker = true, legacyService = "running" } = {}) {
  assert.equal(result.status, "rolled_back", JSON.stringify(result));
  assert.match(result.reason, /[\u4e00-\u9fff]/);
  assert.deepEqual(f.snapshots(), before);
  assert.equal(existsSync(f.current.config), false);
  assert.equal(existsSync(f.current.program), false);
  assert.deepEqual(existsSync(f.current.state) ? readdirSync(f.current.state) : [], maker ? ["maker"] : []);
  assert.equal(existsSync(marker(f.root)), false);
  const system = json(systemFile(f.root));
  assert.equal(system.legacyService, legacyService);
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
  // 测试进程被强制结束时轮不到 t.after 清理；子进程自己退出，否则 writer 会一直写到磁盘满。
  process.once("disconnect", () => process.exit());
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
    // 闭包一直引用 db：否则垃圾回收会关库，WAL 文件随之消失。
    process.on("message", () => db.isOpen);
  } else {
    const result = await migrateHome(options(root, { flags: detail.flags, async checkpoint(context) {
      if (context.step === detail.step && context.phase === detail.phase) {
        process.send(context);
        await once(process, "message");
      }
    } }));
    process.send(result, () => process.disconnect());
  }
}

async function testCrashSteps(t, steps) {
  for (const step of steps) {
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
}

export {
  actionsFor, assertCompleted, assertRolledBack, child, crash, dbQuery, fixture, json,
  options, phases, put, recoveryDir, relayRecord, snapshot, stateContents, systemFile, testCrashSteps,
};

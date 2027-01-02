import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import {
  acquireHomeUse, homeChangeEnv, homePathLayouts, migrationDirectory, tryMigrationLock,
} from "../../core/src/home-paths.mjs";
import {
  installFileIdentity, installMove, installStage, saveInstallRecovery, trackInstallStage,
} from "../../core/src/update.mjs";

const cli = fileURLToPath(new URL("../src/hifabu.mjs", import.meta.url));
const pathsModule = new URL("../../core/src/home-paths.mjs", import.meta.url).href;
const serviceModule = new URL("../src/service.mjs", import.meta.url).href;

function tempHome(t) {
  const root = mkdtempSync(join(tmpdir(), "hifabu-change-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const { current, legacy } = homePathLayouts(root);
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, HIFABU_HOME: root, HIFABU_PREFIX: current.program,
    HIFABU_OFFLINE: "1", HIFABU_SERVICE_MANAGER: "detach", HIFABU_CHANGE_ID: undefined,
  };
  const directory = migrationDirectory(root);
  return { env, current, legacy, directory, recovery: join(directory, "install.recovery.json") };
}

function start(t, env, args = [cli, "service", "uninstall", "--service-only"]) {
  const child = spawn(process.execPath, ["--no-warnings", ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await finished;
  });
  return { child, finished, output: () => stdout + stderr };
}

async function waitFor(command, pattern) {
  for (let i = 0; i < 120 && !pattern.test(command.output()); i++) await sleep(50);
  assert.match(command.output(), pattern);
}

function put(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function installRecovery(f, { phase = "changing" } = {}) {
  const id = randomUUID();
  const prefix = f.current.program;
  const stage = installStage(prefix, id);
  const marker = join(f.current.state, "install.in-progress");
  const entries = ["node", "bin/biliup.exe", "app.prev", "app", "bin/hifabu.cmd"].map((name, index) => {
    const original = join(prefix, name);
    if (index < 4) put(original, "old:" + name);
    return { name, original, backup: join(stage, "backup", name), before: installFileIdentity(original) };
  });
  const record = { version: 2, id, prefix, stage, marker, entries, phase, previous: null, next: null, servicePhase: null };
  mkdirSync(f.directory, { recursive: true });
  put(marker, "1234\n");
  saveInstallRecovery(f.directory, record);
  return record;
}

function swap(item, phase = "published") {
  if (item.before !== null) {
    mkdirSync(dirname(item.backup), { recursive: true });
    installMove(item.original, item.backup);
  }
  if (phase === "published" && item.name !== "app.prev") put(item.original, "new:" + item.name);
}

test("ACC-brand-24 持锁者死亡后令牌失效，服务变更等待紧随其后的持锁者", { timeout: 12000 }, async (t) => {
  const f = tempHome(t);
  const owner = start(t, f.env, ["--input-type=module", "-e", `
    import { tryMigrationLock } from ${JSON.stringify(pathsModule)};
    const lock = tryMigrationLock(process.argv[1]);
    console.log(lock.id);
    setInterval(() => {}, 1000);
  `, f.directory]);
  await waitFor(owner, /[\da-f-]{36}/);
  const token = owner.output().trim();
  const record = installRecovery(f);
  const [node] = record.entries;
  swap(node);
  const inherited = await start(t, homeChangeEnv({ id: token }, f.env)).finished;
  assert.equal(inherited.code, 0, inherited.stderr + inherited.stdout);
  assert.ok(existsSync(f.recovery), "继承持锁者编号的命令跳过恢复");
  assert.equal(readFileSync(node.original, "utf8"), "new:node");

  const waiting = start(t, f.env);
  await waitFor(waiting, /正在整理数据目录或变更安装，稍等/);
  assert.ok(existsSync(f.recovery));
  owner.child.kill("SIGKILL");
  await owner.finished;
  const recovered = await waiting.finished;
  assert.equal(recovered.code, 0, recovered.stderr + recovered.stdout);
  assert.equal(recovered.stderr.match(/正在整理数据目录或变更安装，稍等/g)?.length, 1);
  assert.equal(readFileSync(node.original, "utf8"), "old:node");
  assert.ok(!existsSync(f.recovery));

  const next = tryMigrationLock(f.directory);
  try {
    const stale = await start(t, homeChangeEnv({ id: token }, f.env)).finished;
    assert.equal(stale.code, 1, stale.stderr + stale.stdout);
    assert.equal(JSON.parse(stale.stdout).error.code, "install_lock_lost");
  } finally {
    next.release();
  }
});

test("ACC-brand-24 换文件或还原中断后可重试，已提交只清理，备份缺失时保留现场", { timeout: 16000 }, async (t) => {
  const cases = [
    "before-stop", "after-node-backup", "after-component", "after-app-backup", "after-app-publish",
    "after-restore", "committed", "missing", "replaced", "device-renumbered",
  ];
  for (const point of cases) {
    await t.test(point, async (t) => {
      const f = tempHome(t);
      const committed = point === "committed";
      const record = installRecovery(f, { phase: committed ? "committed" : "changing" });
      const [node, component, previous, app, wrapper] = record.entries;
      if (point !== "before-stop") swap(node, point === "after-node-backup" ? "backed-up" : "published");
      if (!["before-stop", "after-node-backup"].includes(point)) swap(component);
      if (!["before-stop", "after-node-backup", "after-component"].includes(point)) {
        swap(previous);
        swap(app, point === "after-app-backup" ? "backed-up" : "published");
        swap(wrapper);
      }
      if (point === "after-restore") {
        rmSync(app.original);
        installMove(app.backup, app.original);
      }
      if (point === "missing") rmSync(app.backup);
      if (point === "replaced") {
        // Allocate the wrong file before removing the original to prevent inode reuse.
        put(app.backup + ".foreign", "replaced");
        rmSync(app.backup);
        installMove(app.backup + ".foreign", app.backup);
      }

      const shiftedDevice = ["--input-type=module", "-e", `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        for (const name of ["statSync", "lstatSync"]) {
          const stat = fs[name];
          fs[name] = (...args) => {
            const result = stat(...args);
            if (typeof result?.dev === "bigint") result.dev += 12345n;
            return result;
          };
        }
        syncBuiltinESMExports();
        process.argv.splice(1, 0, ${JSON.stringify(cli)});
        await import(${JSON.stringify(new URL("../src/hifabu.mjs", import.meta.url).href)});
      `, "service", "uninstall", "--service-only"];
      const tried = await start(t, f.env, point === "device-renumbered" ? shiftedDevice : undefined).finished;
      if (point === "missing" || point === "replaced") {
        assert.equal(tried.code, 1);
        assert.match(JSON.parse(tried.stdout).error.message, /备份对不上.*app/);
        assert.equal(readFileSync(node.backup, "utf8"), "old:node");
        assert.equal(readFileSync(node.original, "utf8"), "new:node");
        assert.equal(readFileSync(app.original, "utf8"), "new:app");
        assert.ok(existsSync(f.recovery));
      } else {
        assert.equal(tried.code, 0, tried.stderr + tried.stdout);
        assert.equal(readFileSync(node.original, "utf8"), committed ? "new:node" : "old:node");
        assert.equal(readFileSync(component.original, "utf8"), committed ? "new:bin/biliup.exe" : "old:bin/biliup.exe");
        assert.equal(readFileSync(app.original, "utf8"), committed ? "new:app" : "old:app");
        assert.equal(existsSync(previous.original), !committed);
        assert.equal(existsSync(wrapper.original), committed);
        assert.ok(!existsSync(record.stage));
        assert.ok(!existsSync(record.marker));
        assert.ok(!existsSync(f.recovery));
      }
    });
  }
});

const interruptInstaller = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join } from "node:path";
  const [phase, entry, parent, stage, prefix] = process.argv.slice(1);
  const rename = fs.renameSync;
  function checkpoint() {
    fs.writeFileSync(join(stage, "checkpoint"), phase);
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(join(stage, "resume"))) Atomics.wait(sleeper, 0, 0, 20);
  }
  fs.renameSync = (from, to) => {
    const original = join(prefix, entry);
    const selected = (phase === "before-record" && to.endsWith("install.recovery.json")) ||
      (phase.includes("backup") && from === original) ||
      (phase.includes("publish") && to === original);
    if (selected && phase.startsWith("before")) checkpoint();
    rename(from, to);
    if (selected && phase.startsWith("after")) checkpoint();
  };
  syncBuiltinESMExports();
  const { installPrepared } = await import(${JSON.stringify(serviceModule)});
  await installPrepared({
    shellPid: Number(parent), app: join(stage, "app"), node: join(stage, "node"),
    bin: { "bin/biliup.exe": join(stage, "biliup.exe") }, result: join(stage, "result"),
  });
`;

async function waitCheckpoint(helper, path) {
  for (let attempt = 0; attempt < 120 && helper.child.exitCode === null && !existsSync(path); attempt++) await sleep(25);
  assert.ok(existsSync(path), helper.output());
}

test("ACC-brand-24 真实安装助手在每次备份及发布边界被强制结束后恢复", { timeout: 15000, concurrency: 3 }, async (t) => {
  const entries = ["node", join("bin", "biliup.exe"), "app"];
  const cases = [];
  for (const phase of ["before-backup", "after-backup", "before-publish", "after-publish"]) {
    for (const entry of entries) {
      cases.push(t.test(`${phase} ${entry}`, async (t) => {
        const f = tempHome(t);
        const prefix = f.current.program;
        if (phase === "after-backup" && entry === "app") {
          const real = join(f.current.root, "another-volume", "program");
          mkdirSync(real, { recursive: true });
          symlinkSync(real, prefix, process.platform === "win32" ? "junction" : "dir");
        }
        const itemFile = (dir, item) => join(dir, item, ...(item === "node" || item === "app" ? ["bytes"] : []));
        for (const file of entries) {
          put(itemFile(prefix, file), "old:" + file);
        }
        const download = join(f.current.root, "download");
        put(itemFile(download, "app"), "new app");
        put(itemFile(download, "node"), "new node");
        put(join(download, "biliup.exe"), "new component");
        const helper = start(t, f.env,
          ["--input-type=module", "-e", interruptInstaller, phase, entry, String(process.pid), download, prefix]);
        await waitCheckpoint(helper, join(download, "checkpoint"));
        helper.child.kill("SIGKILL");
        const interrupted = await helper.finished;
        assert.equal(interrupted.code, null, interrupted.stderr + interrupted.stdout);
        assert.equal(helper.child.signalCode, "SIGKILL");
        const record = JSON.parse(readFileSync(f.recovery, "utf8"));
        assert.equal(dirname(record.stage), realpathSync.native(prefix));
        const recovered = await start(t, f.env).finished;
        assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr);
        for (const file of entries) assert.equal(readFileSync(itemFile(prefix, file), "utf8"), "old:" + file);
        assert.ok(!existsSync(f.recovery));
      }));
    }
  }
  await Promise.all(cases);
});

test("ACC-brand-24 强制结束在写安装恢复记录前，下一条命令清理暂存", { timeout: 8000 }, async (t) => {
  const f = tempHome(t);
  const prefix = f.current.program;
  const download = join(f.current.root, "download");
  put(join(download, "app", "new"), "new app");
  put(join(download, "node", "new"), "new node");
  put(join(download, "biliup.exe"), "new component");
  const helper = start(t, f.env,
    ["--input-type=module", "-e", interruptInstaller, "before-record", "app", String(process.pid), download, prefix]);
  await waitCheckpoint(helper, join(download, "checkpoint"));
  assert.equal(readdirSync(prefix).filter((name) => name.startsWith(".install-")).length, 1);
  assert.ok(!existsSync(f.recovery));
  helper.child.kill("SIGKILL");
  await helper.finished;
  const recovered = await start(t, f.env).finished;
  assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr);
  assert.ok(!existsSync(prefix));
  assert.ok(!readdirSync(f.directory).some((name) => name.startsWith("install.cleanup-")));
});

test("ACC-brand-24 已提交的备份被占用时保留清理记录，下个命令完成清理", { timeout: 10000 }, async (t) => {
  const f = tempHome(t);
  const record = installRecovery(f, { phase: "committed" });
  trackInstallStage(f.directory, record);
  swap(record.entries.find(({ name }) => name === "app"));
  let tried;
  if (process.platform === "win32") {
    const runningNode = join(record.stage, "backup-node.exe");
    copyFileSync(process.execPath, runningNode);
    const busy = spawn(runningNode, ["-e", "console.log('ready');setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    const closed = new Promise((resolve) => busy.once("close", resolve));
    t.after(async () => {
      if (busy.exitCode === null && busy.signalCode === null) busy.kill("SIGKILL");
      await closed;
    });
    await new Promise((resolve, reject) => {
      busy.stdout.once("data", resolve);
      busy.once("error", reject);
      busy.once("exit", () => reject(new Error("备份中的 Node 未能保持运行")));
    });
    tried = await start(t, f.env).finished;
    assert.ok(existsSync(runningNode), "运行中的 Windows 私有 Node 应能阻止删除备份");
    busy.kill("SIGKILL");
    await closed;
  } else {
    tried = await start(t, f.env, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const remove = fs.rmSync;
      fs.rmSync = (path, options) => {
        if (path === ${JSON.stringify(record.stage)}) throw Object.assign(new Error("备份被占用"), { code: "EBUSY" });
        remove(path, options);
      };
      syncBuiltinESMExports();
      process.argv.splice(1, 0, ${JSON.stringify(cli)});
      await import(${JSON.stringify(new URL("../src/hifabu.mjs", import.meta.url).href)});
    `, "service", "uninstall", "--service-only"]).finished;
  }
  assert.equal(tried.code, 0, tried.stdout + tried.stderr);
  assert.match(tried.stderr, /暂存目录稍后清理/);
  assert.ok(!existsSync(f.recovery));
  assert.ok(existsSync(record.stage));
  assert.ok(readdirSync(f.directory).some((name) => name.startsWith("install.cleanup-")));
  const cleaned = await start(t, f.env).finished;
  assert.equal(cleaned.code, 0, cleaned.stdout + cleaned.stderr);
  assert.ok(!existsSync(record.stage));
  assert.ok(!readdirSync(f.directory).some((name) => name.startsWith("install.cleanup-")));
  assert.equal(readFileSync(join(record.prefix, "app"), "utf8"), "new:app");
});

test("ACC-brand-24 更新持锁者或安装脚本中断后，仍在运行的助手停止改动并保留恢复记录", { timeout: 12000 }, async (t) => {
  for (const role of ["updater", "installer"]) {
    await t.test(role, async (t) => {
      const f = tempHome(t);
      const prefix = f.current.program;
      const download = join(f.current.root, "download");
      put(join(prefix, "app", "old"), "old app");
      put(join(prefix, "bin", "biliup.exe"), "old component");
      put(join(download, "app", "new"), "new app");
      put(join(download, "node", "new"), "new node");
      put(join(download, "biliup.exe"), "new component");
      const ownsLock = role === "updater";
      const interrupted = start(t, f.env, ["--input-type=module", "-e", `
        import { tryMigrationLock } from ${JSON.stringify(pathsModule)};
        if (process.argv[2] === "updater") console.log(tryMigrationLock(process.argv[1]).id);
        else console.log("installer");
        setInterval(() => {}, 1000);
      `, f.directory, role]);
      await waitFor(interrupted, ownsLock ? /[a-f\d-]{36}/ : /installer/);
      const env = ownsLock ? homeChangeEnv({ id: interrupted.output().trim() }, f.env) : f.env;
      const helper = start(t, env, ["--input-type=module", "-e", interruptInstaller, "after-backup", "app",
        String(ownsLock ? process.pid : interrupted.child.pid), download, prefix]);
      await waitCheckpoint(helper, join(download, "checkpoint"));
      interrupted.child.kill("SIGKILL");
      await interrupted.finished;
      put(join(download, "resume"), "");
      const stopped = await helper.finished;
      assert.equal(stopped.code, 1);
      assert.match(stopped.stderr, /已退出/);
      assert.ok(!existsSync(join(prefix, "app")), "子进程没有在失去上游后发布或还原应用");
      assert.ok(existsSync(f.recovery));
      assert.equal(readFileSync(join(prefix, "bin", "biliup.exe"), "utf8"), "old component");
      const recovered = await start(t, f.env).finished;
      assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr);
      assert.equal(readFileSync(join(prefix, "app", "old"), "utf8"), "old app");
      assert.ok(!existsSync(f.recovery));
    });
  }
});

test("ACC-brand-24 正式守护进程和独立更新入口清除继承编号", { timeout: 6000 }, async (t) => {
  const f = tempHome(t);
  const env = homeChangeEnv({ id: randomUUID() }, f.env);
  const serve = await start(t, env, [cli, "serve", "--offline"]).finished;
  assert.match(serve.stdout + serve.stderr, /还没有初始化/);
  assert.doesNotMatch(serve.stdout + serve.stderr, /install_lock_lost/);
  const update = await start(t, env, [cli, "update", "--now"]).finished;
  assert.equal(update.code, 1);
  assert.match(JSON.parse(update.stdout).error.message, /不是用安装命令装出来的/);
});

test("ACC-brand-24 已迁移的 purge 等待使用锁，清理旧产品项并保留 maker、其他文件与两把锁", { timeout: 12000 }, async (t) => {
  const f = tempHome(t);
  const { current, legacy } = f;
  put(legacy.configFile, "{}");
  put(legacy.db, "old database");
  put(current.db, "new database");
  const unrelated = join(legacy.state, "unrelated");
  const maker = join(current.state, "maker", "keep");
  put(unrelated, "keep");
  put(maker, "keep");
  put(join(legacy.program, "bin", "vk"), "old launcher");
  const user = await acquireHomeUse(f.env);
  try {
    const marker = join(f.directory, "complete.json");
    const location = [legacy.config, legacy.state, legacy.program, current.config, current.state, current.program,
      f.directory, legacy.db, current.db, legacy.build, current.build];
    writeFileSync(marker, JSON.stringify({ id: randomUUID(), version: 1, location, result: {} }));
    const purge = start(t, f.env, [cli, "service", "uninstall", "--purge"]);
    await waitFor(purge, /有进程正在使用数据目录，稍等/);
    assert.ok(existsSync(current.db));
    assert.ok(existsSync(legacy.db));
    user.release();
    const purged = await purge.finished;
    assert.equal(purged.code, 0, purged.stdout + purged.stderr);
    assert.deepEqual(JSON.parse(purged.stdout).kept_locks, ["migration.lock", "use.lock"].map((name) => join(f.directory, name)));
    for (const file of [current.db, legacy.db, legacy.configFile, marker, join(legacy.program, "bin", "vk")]) {
      assert.ok(!existsSync(file), file);
    }
    for (const file of [unrelated, maker, join(f.directory, "migration.lock"), join(f.directory, "use.lock")]) {
      assert.ok(existsSync(file), file);
    }
  } finally {
    user.release();
  }
});

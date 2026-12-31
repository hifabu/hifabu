import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { acquireHomeUseSync, buildPaths, homePathLayouts, homePaths, migrationDirectory, programPaths } from "../src/home-paths.mjs";
import { stripRcBlock } from "../../cli/src/service.mjs";

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "hifabu-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function touch(file) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
}

test("ACC-brand-12 全新安装使用新目录，路径解析不创建设备文件", (t) => {
  const root = home(t);
  const paths = homePaths({ HIFABU_HOME: root });
  const state = join(root, ".local", "state", "hifabu");
  assert.equal(paths.state, state);
  assert.equal(paths.config, join(root, ".config", "hifabu"));
  assert.equal(paths.db, join(state, "hifabu.db"));
  assert.equal(paths.socket, join(state, "hifabu.sock"));
  assert.equal(paths.log, join(state, "hifabu.log"));
  assert.equal(paths.conflict, false);
  assert.ok(!existsSync(paths.config) && !existsSync(state));
});

test("ACC-brand-12 旧配置、登录态或数据库都让整套路径继续用旧目录", (t) => {
  for (const file of [
    [".config", "versekit", "config.json"],
    [".local", "state", "versekit", "browser", "default", "Cookies"],
    [".local", "state", "versekit", "vk.db"],
  ]) {
    const root = home(t);
    touch(join(root, ...file));
    const paths = homePaths({ HIFABU_HOME: root });
    assert.equal(paths.config, join(root, ".config", "versekit"));
    assert.equal(paths.db, join(root, ".local", "state", "versekit", "vk.db"));
    assert.equal(paths.socket, join(paths.state, "vk.sock"));
    assert.equal(paths.log, join(paths.state, "vk.log"));
    assert.equal(paths.conflict, false);
  }
});

test("ACC-brand-12 新配置不可读取时仍使用旧目录，并检查可读的新状态", (t) => {
  for (const newPublisherState of [false, true]) {
    const root = home(t);
    const legacyDb = join(root, ".local", "state", "versekit", "vk.db");
    const config = join(root, ".config", "hifabu");
    touch(legacyDb);
    if (newPublisherState) touch(join(root, ".local", "state", "hifabu", "hifabu.db"));
    const permissionTest = process.platform !== "win32" && process.getuid() !== 0;
    if (permissionTest) {
      touch(join(config, "marker"));
      chmodSync(config, 0);
    } else {
      // A file in place of the directory exercises an unreadable optional probe on Windows and as root.
      touch(config);
    }
    try {
      assert.throws(() => readdirSync(config), { code: permissionTest ? "EACCES" : "ENOTDIR" });
      const paths = homePaths({ HIFABU_HOME: root });
      assert.equal(paths.db, legacyDb);
      assert.equal(paths.conflict, newPublisherState);
    } finally {
      if (permissionTest) chmodSync(config, 0o700);
    }
  }
});

test("ACC-brand-12 旧目录列不出内容时仍使用旧目录", { skip: process.platform === "win32" || process.getuid() === 0 }, (t) => {
  for (const [directory, mode] of [["config", 0o300], ["state", 0o300], ["config", 0], ["state", 0]]) {
    const root = home(t);
    const paths = { config: join(root, ".config", "versekit"), state: join(root, ".local", "state", "versekit") };
    touch(join(paths[directory], directory === "config" ? "config.json" : "vk.db"));
    chmodSync(paths[directory], mode);
    try {
      assert.throws(() => readdirSync(paths[directory]), { code: "EACCES" });
      const selected = homePaths({ HIFABU_HOME: root });
      assert.equal(selected.config, paths.config);
      assert.equal(selected.db, join(paths.state, "vk.db"));
    } finally {
      chmodSync(paths[directory], 0o700);
    }
  }
});

test("ACC-brand-12 maker 目录不算发布机数据，有实际冲突时继续选择旧数据", (t) => {
  for (const scenario of ["maker alone", "maker and old", "both"]) {
    const root = home(t);
    touch(join(root, ".local", "state", "hifabu", "maker", "device.json"));
    if (scenario !== "maker alone") touch(join(root, ".local", "state", "versekit", "vk.db"));
    if (scenario === "both") touch(join(root, ".local", "state", "hifabu", "hifabu.db"));
    const paths = homePaths({ HIFABU_HOME: root });
    assert.equal(paths.conflict, scenario === "both");
    assert.equal(paths.state, join(root, ".local", "state", scenario === "maker alone" ? "hifabu" : "versekit"));
  }
});

test("ACC-brand-23 路径只在持锁期间缓存，其他 HIFABU_HOME 独立选择", (t) => {
  const original = home(t);
  const alternate = home(t);
  const first = homePaths({ HIFABU_HOME: original });
  const legacy = join(original, ".local", "state", "versekit", "vk.db");
  touch(legacy);
  touch(join(alternate, ".local", "state", "versekit", "vk.db"));
  const env = { HIFABU_HOME: original };
  assert.equal(homePaths(env).db, legacy);
  const { release } = acquireHomeUseSync(env);
  try {
    const cached = homePaths(env);
    rmSync(legacy);
    assert.equal(homePaths(env), cached);
  } finally {
    release();
  }
  assert.deepEqual(homePaths(env), first);
  assert.equal(homePaths({ HIFABU_HOME: alternate, VK_HOME: original }).db,
    join(alternate, ".local", "state", "versekit", "vk.db"));
});

test("ACC-brand-12 从自定义程序目录运行时保留该目录，显式覆盖优先", (t) => {
  const root = home(t);
  const prefix = join(root, "my programs");
  const runningApp = join(prefix, "app");
  assert.deepEqual(programPaths({}, { runningApp }), {
    prefix, app: runningApp, node: join(prefix, "node"), bin: join(prefix, "bin"), installed: true,
  });
  const custom = join(root, "other programs");
  assert.equal(programPaths({ HIFABU_PREFIX: custom }, { runningApp }).prefix, custom);
  assert.deepEqual(buildPaths(runningApp), [
    join(runningApp, ".hifabu-build.json"), join(runningApp, ".versekit-build.json"),
  ]);
});

test("ACC-brand-23 迁移标记经过主目录链接时，真实路径仍识别为当前已安装程序", (t) => {
  const root = home(t);
  const target = join(root, "physical");
  const linked = join(root, "linked");
  mkdirSync(target);
  symlinkSync(target, linked, process.platform === "win32" ? "junction" : "dir");
  const { legacy, current } = homePathLayouts(linked);
  const directory = migrationDirectory(linked);
  const currentApp = join(current.program, "app");
  const legacyApp = join(legacy.program, "app");
  for (const dir of [currentApp, legacyApp, directory]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(directory, "complete.json"), JSON.stringify({
    version: 1,
    id: "00000000-0000-4000-a000-000000000001",
    location: [legacy.config, legacy.state, legacy.program, current.config, current.state, current.program,
      directory, legacy.db, current.db, legacy.build, current.build],
    result: {},
  }));

  const env = { HIFABU_HOME: linked };
  const currentPaths = programPaths(env, { runningApp: realpathSync(currentApp) });
  assert.equal(currentPaths.prefix, current.program);
  assert.equal(currentPaths.installed, true);
  const legacyPaths = programPaths(env, { runningApp: realpathSync(legacyApp) });
  assert.equal(legacyPaths.prefix, current.program);
  assert.equal(legacyPaths.installed, false);
});

test("ACC-brand-12 卸载可以清理新旧 PATH 标记并保留用户内容", () => {
  const content = "before\n# >>> versekit >>>\nlegacy\n# <<< versekit <<<\n" +
    "middle\n# >>> hifabu >>>\ncurrent\n# <<< hifabu <<<\nafter\n";
  assert.equal(stripRcBlock(content), "before\nmiddle\nafter\n");
});

import { atomicWriteSync, isWindowsFileBusy, readStateFileSync, retryFile } from "../../core/src/atomic-file.mjs";
// hifabu service：后台服务的安装 / 状态 / 启停 / 卸载（ACC-install-02 / 04）。
//
// 托管方式按环境自动选（HIFABU_SERVICE_MANAGER 可强制）：
//   launchd  macOS LaunchAgent（RunAtLoad + KeepAlive）：关终端、重登、重启都还在，崩了被拉起
//   systemd  Linux `systemd --user`（Restart=always）
//   schtasks Windows 当前用户的交互式登录任务
//   detach   没有 systemd 时退回：自己 spawn 一个脱离终端的进程；重启电脑后要再运行一次安装命令
//
// 所有路径、服务名、端口都能用环境变量覆盖，开发机上用测试服务名 + 临时 HOME 就不会碰真实环境。

import {
  acquireHomeChange, acquireHomeUse, assertHomeChange, buildPaths, changeNeedsHomeUse, homeChangeEnv, homePathLayouts, homePaths,
  migrationDirectory, migrationState, programPaths, tryExclusiveHomeUse, withoutHomeChange,
} from "../../core/src/home-paths.mjs";
import { readEnv } from "../../core/src/env.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, rmSync, openSync, closeSync, readdirSync, rmdirSync, mkdtempSync, renameSync, cpSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { request } from "node:http";
import { paths, emit, close as closeCoreDatabase } from "../../core/src/index.mjs";
import * as updates from "../../core/src/update.mjs";
import { createCloudHandlers } from "./cloud.mjs";
import { APP_ROOT, cliEntry } from "./entry.mjs";

export const DEFAULT_LABEL = "com.hifabu.daemon";
const LEGACY_LABEL = "com.versekit.daemon";
export const DEFAULT_PORT = 8787;
export const RC_BEGIN = "# >>> hifabu >>>";
export const RC_END = "# <<< hifabu <<<";
const RC_MARKERS = [[RC_BEGIN, RC_END], ["# >>> versekit >>>", "# <<< versekit <<<"]];
const FISH_FILES = ["hifabu.fish", "versekit.fish"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const changeScope = new AsyncLocalStorage();
function guardChange() {
  const scope = changeScope.getStore();
  if (!scope) return;
  scope.checkParent?.();
  scope.interruption?.check();
  assertHomeChange(scope.env);
}
const run = (cmd, args, opts = {}) => {
  guardChange();
  return spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts });
};

async function withExclusiveUse(scope, operation, { force = false } = {}) {
  guardChange();
  if (!force && !changeNeedsHomeUse(scope.env)) return operation();
  // A child uses the outer owner's lease. Only that process can retain SQLite handles.
  if (scope.inherited) {
    if (!scope.handoff) return operation();
    const path = (name) => join(scope.handoff, name);
    guardChange();
    writeFileSync(path("use-requested"), "");
    try {
      await waitForInstallerFile(path("use-granted"), guardChange);
      return await operation();
    } finally {
      assertHomeChange(scope.env);
      writeFileSync(path("use-finished"), "");
    }
  }
  // The update state write opened a cached connection and retained a shared
  // use lease. This process cannot upgrade that lease to exclusive in place.
  closeCoreDatabase();
  let release;
  while (!(release = tryExclusiveHomeUse(scope.change))) {
    if (!scope.waitedForUse) scope.log("有进程正在使用数据目录，稍等");
    scope.waitedForUse = true;
    await sleep(50);
    guardChange();
  }
  try {
    return await operation();
  } finally {
    release();
  }
}

async function withChange(env, operation, options = {}) {
  const active = changeScope.getStore();
  if (active) {
    guardChange();
    return operation(active);
  }
  const log = options.log ?? ((message) => process.stderr.write(message + "\n"));
  const check = () => {
    options.checkParent?.();
    options.interruption?.check();
  };
  const lease = await acquireHomeChange(env, { log, check });
  const scope = { ...lease, env: homeChangeEnv(lease.change, env), log, checkParent: options.checkParent, handoff: options.handoff,
    logRestored: options.logRestored ?? log, interruption: options.interruption };
  try {
    return await changeScope.run(scope, async () => {
      guardChange();
      if (!scope.inherited) {
        sweepInstallStages(scope);
        await resumeInstallation(scope, options.reinstall);
      }
      guardChange();
      const use = !scope.inherited && options.sharedUse ? await acquireHomeUse(env, { program: true }) : null;
      try {
        return await operation(scope);
      } finally {
        use?.release();
      }
    });
  } finally {
    lease.release();
  }
}

async function withInstallInterrupt(operation) {
  let signal;
  let recovering = false;
  const interruption = {
    get signal() { return signal; },
    get recovering() { return recovering; },
    request(name) {
      if (signal) return;
      signal = name;
      if (!recovering) interruption.forward?.();
    },
    check() {
      if (signal && !recovering) {
        throw Object.assign(new Error(`安装已中断（${signal}）`), { code: "install_interrupted" });
      }
    },
    async recover(action) {
      recovering = true;
      try { return await action(); } finally { recovering = false; }
    },
  };
  const interrupt = () => interruption.request("SIGINT");
  const terminate = () => interruption.request("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await operation(interruption);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

function resumeInstallation(scope, reinstall = false) {
  const action = () => recoverInstallation(scope, reinstall);
  return scope.interruption ? scope.interruption.recover(action) : action();
}

export const labelOf = (env = process.env) => readEnv("HIFABU_SERVICE_LABEL", env) || DEFAULT_LABEL;

export function describeInstall() {
  return `后台服务 ${labelOf()}：运行本地控制台、处理已确认的排期并采集发布数据。日志：${paths().log}`;
}

const installError = (message) => Object.assign(new Error(message), { code: "install_failed" });
const privateNode = (prefix) => join(prefix, process.platform === "win32" ? "node/node.exe" : "node/bin/node");
const pendingInstall = (scope) => updates.readInstallRecovery(scope.change.directory, homePathLayouts(homePaths(scope.env).root));

function serviceSnapshot(meta, running) {
  if (!meta) return null;
  const { manager, label, port, offline, installed_at } = meta;
  return { manager, label, port, offline: Boolean(offline), installed_at, running };
}

function installServiceDefinition(meta) {
  if (!meta) return null;
  return meta.manager === "schtasks" ? taskLauncher(meta.label) : definitionPath(meta);
}

const savedServiceDefinition = (record) => join(record.stage, "service-definition");

function backUpServiceDefinition(record) {
  const previous = record.previous;
  const file = installServiceDefinition(previous);
  if (!file || !existsSync(file)) return;
  guardChange();
  const copy = savedServiceDefinition(record);
  writeFileSync(copy, readFileSync(file), { mode: 0o600, flag: "wx", flush: true });
  previous.definition = updates.installFileIdentity(copy);
  if (previous.manager === "systemd") previous.enabled = run("systemctl", ["--user", "is-enabled", unitName(previous.label)]).status === 0;
}

async function waitForInstallerFile(file, check) {
  while (!existsSync(file)) {
    check();
    await sleep(50);
  }
  check();
}

function serviceChildEnv(scope, prefix, meta) {
  const home = homePaths(scope.env).root;
  const { label, manager, offline } = meta ?? {};
  const offlineFlag = offline ? "1" : "";
  return {
    ...scope.env,
    PATH: join(prefix, "bin") + delimiter + (scope.env.PATH ?? scope.env.Path ?? ""),
    HIFABU_HOME: home, VK_HOME: home,
    HIFABU_PREFIX: prefix, VERSEKIT_PREFIX: prefix,
    HIFABU_SERVICE_LABEL: label, VERSEKIT_SERVICE_LABEL: label,
    HIFABU_SERVICE_MANAGER: manager, VERSEKIT_SERVICE_MANAGER: manager,
    HIFABU_OFFLINE: offlineFlag, VERSEKIT_OFFLINE: offlineFlag,
  };
}

function runScopedChild(command, args, env) {
  guardChange();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", lost;
    child.stdout.setEncoding("utf8").on("data", (line) => { stdout += line; });
    child.stderr.setEncoding("utf8").on("data", (line) => { stderr += line; });
    const monitor = setInterval(() => {
      if (lost) return;
      try {
        guardChange();
      } catch (err) {
        lost = err;
        child.kill("SIGKILL");
      }
    }, 100);
    child.once("error", (err) => {
      clearInterval(monitor);
      reject(err);
    });
    child.once("close", (code) => {
      clearInterval(monitor);
      if (lost) reject(lost);
      else resolve({ code, stdout, stderr });
    });
  });
}

async function invokeInstallCli(scope, prefix, meta, ...args) {
  const entry = cliEntry(join(prefix, "app"));
  const result = await runScopedChild(privateNode(prefix), ["--no-warnings", entry, ...args], serviceChildEnv(scope, prefix, meta));
  guardChange();
  if (result.code !== 0) {
    let cliMessage;
    try { cliMessage = JSON.parse(result.stdout).error?.message; } catch { /* --human returns text */ }
    const detail = /出错：([^\r\n]*)/.exec(result.stderr)?.[1] ?? cliMessage ??
      (result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`);
    throw installError(`hifabu ${args[0]} 失败：${detail}`);
  }
  return result.stdout;
}

async function removeInstallRegistration(meta) {
  if (!meta) return;
  guardChange();
  if (meta.manager === "schtasks" && !existsSync(taskLauncher(meta.label))) return;
  if (meta.manager === "systemd" && !existsSync(unitPath(meta.label))) return;
  await removeRegistration(meta);
  if (!(await waitDown(meta.port))) throw installError(`服务 ${meta.label} 停机后端口 ${meta.port} 仍在响应`);
}

function clearRecovery(scope, record) {
  guardChange();
  const { directory } = scope.change;
  updates.trackInstallStage(directory, record);
  updates.clearInstallRecovery(directory, record);
  tryRemoveInstallStage(scope, record);
}

function tryRemoveInstallStage(scope, stage) {
  guardChange();
  try {
    updates.removeInstallStage(scope.change.directory, stage);
  } catch (err) {
    scope.log(`暂存目录稍后清理：${stage.stage}（${err.message}）`);
  }
}

function sweepInstallStages(scope) {
  const { directory } = scope.change;
  const active = pendingInstall(scope)?.id;
  let stages;
  try {
    stages = updates.pendingInstallStages(directory, active);
  } catch (err) {
    scope.log(`安装清理记录无法读取：${err.message}`);
    return;
  }
  for (const stage of stages) tryRemoveInstallStage(scope, stage);
}

function movePrepared(from, to) {
  guardChange();
  try {
    updates.installMove(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    // Copy to the destination volume before publishing the whole entry.
    const staged = to + ".incoming";
    cpSync(from, staged, { recursive: true, verbatimSymlinks: true });
    guardChange();
    updates.installMove(staged, to);
  }
}

function portAvailable(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function selectInstallPort(want) {
  for (let port = want; port <= Math.min(want + 30, 65535); port++) {
    if (await portAvailable(port)) return port;
  }
  throw installError(`端口 ${want} 被占用，附近也没有空闲端口`);
}

function requireInstallerParent(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !pidAlive(pid)) {
    throw Object.assign(new Error("安装脚本或更新进程已退出，现场已保留"), { code: "install_lock_lost" });
  }
}

/** The verified package supplies the helper. The script itself only prepares its inputs. */
export function installPrepared(input) {
  return withInstallInterrupt((interruption) => installPreparedWithSignal(input, interruption));
}

async function installPreparedWithSignal({ shellPid, app, node, bin, result, cancelFile }, interruption) {
  let env = process.env;
  const handoff = env.HIFABU_INSTALL_HANDOFF;
  const checkParent = () => {
    if (cancelFile && existsSync(cancelFile)) interruption.request("SIGINT");
    if (handoff) {
      requireInstallerParent(Number(env.HIFABU_INSTALL_UPDATE_PID));
      if (existsSync(join(handoff, "cancelled"))) throw installError("更新进程未能取得安装资格");
      if (existsSync(join(handoff, "interrupted"))) interruption.request("SIGTERM");
    }
    // A signalled shell can leave while its helper is still rolling back. A
    // missing shell without a handled signal always leaves the scene intact.
    if (!(interruption.signal && interruption.recovering)) requireInstallerParent(Number(shellPid));
  };
  checkParent();
  if (handoff) {
    writeFileSync(join(handoff, "ready"), "");
    const granted = join(handoff, "granted.json");
    await waitForInstallerFile(granted, () => { checkParent(); interruption.check(); });
    const { id, options } = JSON.parse(readFileSync(granted, "utf8"));
    env = homeChangeEnv({ id }, { ...env, ...options });
  }
  const log = (message) => console.error(message);
  return withChange(env, async (scope) => {
    const prefix = programPaths(scope.env, { runningApp: null }).prefix;
    const old = updates.buildInfo({ root: join(prefix, "app") });
    const before = readMeta();
    const oldRelease = buildRelease(prefix);
    const upgrading = readEnv("HIFABU_UPDATE", scope.env) === "1";
    const legacyPrevious = upgrading && !scope.inherited;
    const want = Number(readEnv("HIFABU_PORT", scope.env) ?? before?.port ?? DEFAULT_PORT);
    if (!Number.isInteger(want) || want < 1 || want > 65535) throw installError("HIFABU_PORT 必须是 1 到 65535 的整数");
    const offline = (readEnv("HIFABU_OFFLINE", scope.env) ?? (before?.offline ? "1" : "")) === "1";
    let label = readEnv("HIFABU_SERVICE_LABEL", scope.env) || before?.label || DEFAULT_LABEL;
    if (label === LEGACY_LABEL && before?.label === LEGACY_LABEL) label = DEFAULT_LABEL;
    const manager = detectManager({ ...scope.env, HIFABU_SERVICE_MANAGER: readEnv("HIFABU_SERVICE_MANAGER", scope.env) || before?.manager });
    const previous = serviceSnapshot(before, before && (await inspectService(before)).running);
    const previousProgram = existsSync(privateNode(prefix)) && existsSync(cliEntry(join(prefix, "app")));
    if (before && !previousProgram) {
      if (!scope.replacingDamagedInstall) throw installError(`数据目录已登记后台服务，但 ${prefix} 中找不到原程序`);
    }
    const id = scope.change.id;
    const stage = updates.installStage(prefix, id);
    const marker = join(paths().state, "install.in-progress");
    const record = {
      version: 2, id, prefix, stage, marker, legacyPrevious, phase: "changing", servicePhase: null,
      previous, previousProgram, next: null, prefixCreated: !existsSync(prefix), binCreated: !existsSync(join(prefix, "bin")),
      entries: [],
    };
    const sources = { "app.prev": null, app, ...bin };
    if (node && !(process.platform === "win32" && existsSync(privateNode(prefix)) &&
        fileDigest(privateNode(prefix)) === fileDigest(join(node, "node.exe")))) sources.node = node;
    for (const name of Object.keys(sources)) {
      const original = join(prefix, name);
      record.entries.push({ name, original, backup: join(stage, "backup", name), before: updates.installFileIdentity(original) });
    }
    let recorded = false;
    try {
      guardChange();
      updates.trackInstallStage(scope.change.directory, record);
      mkdirSync(stage, { recursive: true, mode: 0o700 });
      // Assemble durable, same-volume incoming entries before changing the installation.
      for (const [name, source] of Object.entries(sources)) {
        if (!source) continue;
        const dest = join(stage, "incoming", name);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        movePrepared(source, dest);
      }
      backUpServiceDefinition(record);
      for (const item of record.entries) mkdirSync(dirname(item.backup), { recursive: true, mode: 0o700 });
      updates.syncInstallTree(stage);
      updates.syncInstallDirectory(dirname(stage));
      guardChange();
      updates.saveInstallRecovery(scope.change.directory, record);
      recorded = true;
      if (previous) {
        record.servicePhase = "stopping";
        updates.saveInstallRecovery(scope.change.directory, record);
        if (!previousProgram) await stopInternal(previous);
        else {
          const status = JSON.parse(await invokeInstallCli(scope, prefix, previous, "service", "stop"));
          if (!status.ok || status.loaded || status.running || status.reachable) {
            throw installError(`旧服务仍在运行或状态无法确认：${previous.label}`);
          }
        }
      }
      await withExclusiveUse(scope, () => {
        guardChange();
        mkdirSync(join(prefix, "bin"), { recursive: true });
        for (const item of record.entries) {
          guardChange();
          if (item.before !== null) {
            updates.installMove(item.original, item.backup);
          }
          if (sources[item.name]) movePrepared(join(stage, "incoming", item.name), item.original);
        }
      });
      const settings = { offline, manager, label };
      console.log(process.platform === "win32" ? "› 正在初始化数据库（hifabu init）" : "▸ 初始化数据库（hifabu init）……");
      await invokeInstallCli(scope, prefix, settings, "init", "--human");
      const port = await selectInstallPort(want);
      if (port !== want) {
        console.log(process.platform === "win32" ? `› 端口 ${want} 被占用，改用 ${port}`
          : `▸ 端口 ${want} 被别的程序占用，改用 ${port}`);
      }
      guardChange();
      record.next = { ...settings, port };
      record.servicePhase = "registering";
      updates.saveInstallRecovery(scope.change.directory, record);
      mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
      writeFileSync(marker, String(shellPid) + "\n", { mode: 0o600 });
      console.log(`后台服务 ${label}：运行本地控制台、处理已确认的排期并采集发布数据。日志：${paths().log}`);
      console.log(`▸ 注册后台服务并启动（端口 ${port}）`);
      const output = await invokeInstallCli(scope, prefix, record.next, "service", "install", "--port", String(port), "--human");
      console.log(output.trimEnd());
      console.log(process.platform === "win32" ? "› 正在等待控制台（最多 30 秒）" : "▸ 等控制台起来……");
      if (handoff) {
        if (!(await waitUp(port, 30000))) throw installError(`控制台 http://127.0.0.1:${port}/today 没有返回 200`);
      } else if (!(await waitHealthy(port, Math.min(30000, healthTimeoutMs(scope.env))))) {
        throw installError(`后台服务没通过自检（${HEALTH_PATH} 或 /today）`);
      }
      guardChange();
      if (!handoff) commitInstallation(scope, record);
      if (old.fromInstall && !oldRelease && node) {
        try { recordReleaseTransition(); } catch (err) { log(`记录正式版本切换失败：${err.message}`); }
      }
      writeFileSync(result, JSON.stringify({ prefix, port, old, oldRelease }));
    } catch (err) {
      try {
        await interruption.recover(async () => {
          guardChange();
          if (!recorded && pendingInstall(scope)?.id !== id) tryRemoveInstallStage(scope, record);
          else if (!scope.inherited) await recoverInstallation(scope);
          if (!scope.inherited && old.fromInstall && !upgrading) emitInstallFailure(err.message);
        });
      } catch (recovery) {
        console.error(`未能恢复升级前的后台服务：${recovery.message}；现场保留在 ${stage}`);
      }
      throw err;
    }
  }, { checkParent, handoff, reinstall: true, log, interruption,
    logRestored: process.platform === "win32" ? (message) => console.log(`› ${message}`) : log });
}

function fileDigest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function buildRelease(prefix) {
  for (const file of buildPaths(join(prefix, "app"))) {
    try {
      const release = JSON.parse(readFileSync(file, "utf8")).release;
      if (release) return release;
    } catch (err) {
      if (!(err instanceof SyntaxError) && !["ENOENT", "ENOTDIR"].includes(err.code)) throw err;
    }
  }
  return null;
}

function emitInstallFailure(reason) {
  guardChange();
  emit({ type: "update.failed", severity: "warn", payload: {
    error_code: "install_update_failed", reason, message: "安装升级失败：" + reason,
  } });
}

function commitInstallation(scope, record) {
  guardChange();
  record.phase = "committed";
  updates.saveInstallRecovery(scope.change.directory, record);
  try {
    finishCommittedInstallation(scope, record);
  } catch (err) {
    scope.log(`安装已提交，暂存目录稍后清理：${record.stage}（${err.message}）`);
  }
}

function finishCommittedInstallation(scope, record) {
  guardChange();
  if (record.legacyPrevious) {
    const app = record.entries.find(({ name }) => name === "app");
    if (app?.before && updates.matchesInstallIdentity(app.backup, app.before)) {
      updates.installMove(app.backup, join(record.prefix, "app.prev"));
    }
  }
  clearRecovery(scope, record);
}

async function recoverInstallation(scope, reinstall = false) {
  const record = pendingInstall(scope);
  if (!record) return false;
  if (record.phase === "committed") {
    finishCommittedInstallation(scope, record);
    return true;
  }
  let plan;
  try {
    plan = updates.installRestorePlan(record);
    if (record.previous?.definition && !updates.matchesInstallIdentity(savedServiceDefinition(record), record.previous.definition)) {
      throw Object.assign(installError(`安装备份对不上，已保留现场：${savedServiceDefinition(record)}`),
        { missingInstallBackup: true });
    }
  } catch (err) {
    if (!reinstall || !err.missingInstallBackup) throw err;
    // Keep the unmatched files and record available for diagnosis. The fresh
    // transaction owns only the installation currently present on disk.
    guardChange();
    updates.forgetInstallStage(scope.change.directory, record.id);
    updates.archiveInstallRecovery(scope.change.directory, record);
    scope.replacingDamagedInstall = true;
    scope.log(err.message);
    return false;
  }
  const { previous, next, prefix } = record;
  const registrationTouched = record.servicePhase === "registering" || record.servicePhase === "restoring";
  const movesNeeded = plan.some(({ remove, restore }) => remove || restore);
  if (record.servicePhase === "registering") {
    await removeInstallRegistration(next);
    if (previous && (previous.label !== next?.label || previous.manager !== next?.manager) &&
        (await inspectService(previous)).running) await stopInternal(previous);
    if (next?.manager === "schtasks" && previous?.manager !== "schtasks") updateWindowsPath(join(prefix, "bin"), true);
    guardChange();
    rmSync(metaFile(), { force: true });
  }
  if (movesNeeded) {
    await withExclusiveUse(scope, () => {
      for (const { item, remove, restore } of [...plan].reverse()) {
        guardChange();
        if (remove) updates.installRemove(item.original, true);
        guardChange();
        if (restore) updates.installMove(item.backup, item.original);
      }
    });
  }
  if (previous && record.servicePhase) {
    if (registrationTouched) {
      guardChange();
      record.servicePhase = "restoring";
      updates.saveInstallRecovery(scope.change.directory, record);
      if (previous.definition) {
        const file = installServiceDefinition(previous);
        mkdirSync(dirname(file), { recursive: true });
        atomicWriteSync(file, readFileSync(savedServiceDefinition(record)), { flush: true });
        if (previous.manager === "systemd") {
          systemctl("daemon-reload");
          if (previous.enabled) systemctl("enable", unitName(previous.label));
        } else if (previous.manager === "schtasks") {
          registerWindowsTask(previous.label, file);
        }
        const { running, enabled, definition, ...meta } = previous;
        writeMeta(meta);
        if (running && record.previousProgram !== false) await invokeInstallCli(scope, prefix, previous, "service", "start");
      } else if (record.previousProgram !== false) {
        await invokeInstallCli(scope, prefix, previous, "service", "install", "--port", String(previous.port));
        if (!previous.running) await invokeInstallCli(scope, prefix, previous, "service", "stop");
      }
    } else if (previous.running) {
      if (record.previousProgram !== false) await invokeInstallCli(scope, prefix, previous, "service", "start");
    }
    if (previous.running && record.previousProgram !== false && !await waitHealthy(previous.port, healthTimeoutMs(scope.env))) {
      throw installError(`旧服务 ${previous.label} 未能恢复，备份保留在 ${record.stage}`);
    }
    scope.logRestored("已恢复升级前的后台服务");
  }
  clearRecovery(scope, record);
  return true;
}

export function recordReleaseTransition() {
  const message = "已改为从 hifabu.com 获取正式版本";
  appendFileSync(paths().log, `[${new Date().toISOString()}] [release.transition] ${message}\n`, { mode: 0o600 });
  return message;
}

/**
 * 安装前缀：`<prefix>/app` 是程序，`<prefix>/node` 私有 Node，`<prefix>/bin` 放 hifabu、vk 别名与 biliup。
 * 在源码仓库里直接跑 hifabu（目录名不是 app）时没有「安装」可言，`installed` 为 false，
 * 卸载就绝不会去删仓库。
 */
export function installLayout(env = process.env) {
  const layout = programPaths(env, { runningApp: APP_ROOT });
  if (layout.installed || basename(APP_ROOT) !== "app") return layout;
  const marker = migrationState(migrationDirectory(homePaths(env).root)).marker;
  if (marker && resolve(APP_ROOT) === join(marker.location[2], "app")) return { ...layout, installed: true };
  return layout;
}

export function detectManager(env = process.env) {
  const forced = readEnv("HIFABU_SERVICE_MANAGER", env);
  if (forced) {
    if (!["launchd", "systemd", "detach", "schtasks"].includes(forced)) throw new Error(`不认识的 HIFABU_SERVICE_MANAGER=${forced}（可选 launchd / systemd / schtasks / detach）`);
    return forced;
  }
  if (process.platform === "darwin") return "launchd";
  if (process.platform === "win32") return "schtasks";
  if (process.platform === "linux") {
    const r = run("systemctl", ["--user", "show-environment"]);
    if (!r.error && r.status === 0) return "systemd";
  }
  return "detach";
}

const metaFile = () => homePaths().serviceMeta;
const pidFile = () => join(paths().state, "service.pid");

function readMeta() {
  try {
    return JSON.parse(readStateFileSync(metaFile()));
  } catch (err) {
    if (isWindowsFileBusy(err)) throw err;
    return null;
  }
}

function writeMeta(meta) {
  guardChange();
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(paths().state, ".service-"));
  try {
    const staged = join(dir, "service.json");
    atomicWriteSync(metaFile(), JSON.stringify(meta, null, 2) + "\n", { staged });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plistPath = (label) => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const unitName = (label) => `${label}.service`;
const unitPath = (label) => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", unitName(label));
const guiTarget = (label) => `gui/${process.getuid()}/${label}`;
const definitionPath = ({ manager, label }) => manager === "launchd" ? plistPath(label) : manager === "systemd" ? unitPath(label) : null;

function systemctl(...args) {
  const r = run("systemctl", ["--user", ...args]);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`systemctl ${args.join(" ")} 失败：${(r.stderr || r.stdout).trim() || `退出码 ${r.status}`}`);
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 服务进程的环境：PATH 含 <prefix>/bin 与私有 Node，所以 hifabu doctor 能找到 biliup。 */
export function serviceEnvVars(env = process.env) {
  const layout = installLayout(env);
  const nodeDir = dirname(serviceRuntime(env).node);
  const systemPath = process.platform === "win32"
    ? (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)
    : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const pathParts = [layout.bin, nodeDir, ...systemPath];
  const vars = { PATH: [...new Set(pathParts)].join(delimiter), HOME: homedir() };
  for (const name of ["HIFABU_HOME", "HIFABU_PREFIX"]) {
    const value = readEnv(name, env);
    if (value) vars[name] = value;
  }
  return vars;
}

function serviceRuntime(env = process.env) {
  const marker = migrationState(migrationDirectory(homePaths(env).root)).marker;
  if (marker) {
    const app = join(marker.location[5], "app");
    const node = privateNode(marker.location[5]);
    const entry = cliEntry(app);
    if (existsSync(node) && existsSync(entry)) {
      return { node, entry, module: pathToFileURL(join(app, "packages", "cli", "src", "service.mjs")).href };
    }
  }
  return { node: process.execPath, entry: cliEntry(), module: import.meta.url };
}

export function serveArgs({ port, offline }, env = process.env) {
  return [serviceRuntime(env).entry, "serve", "--port", String(port), ...(offline ? ["--offline"] : [])];
}

export function renderPlist({ label, port, offline, env = process.env }) {
  const vars = serviceEnvVars(env);
  const log = paths().log;
  const args = [serviceRuntime(env).node, ...serveArgs({ port, offline }, env)];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(vars).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

export function renderUnit({ port, offline, env = process.env }) {
  const vars = serviceEnvVars(env);
  const log = paths().log;
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  return `[Unit]
Description=Hifabu 控制台与后台守护进程

[Service]
ExecStart=${[serviceRuntime(env).node, ...serveArgs({ port, offline }, env)].map(q).join(" ")}
${Object.entries(vars).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=5
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

/** GET http://127.0.0.1:<port>/today → 状态码；连不上返回 null。 */
export function probe(port, path = "/today", timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function waitUp(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    guardChange();
    if ((await probe(port)) === 200) return true;
    await sleep(300);
  }
  return false;
}

async function waitDown(port, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    guardChange();
    if ((await probe(port, "/today", 500)) === null) return true;
    await sleep(200);
  }
  return false;
}

// ---------------------------------------------------------------- launchd

function launchdLoaded(label) {
  const r = run("launchctl", ["print", guiTarget(label)]);
  if (r.error) throw r.error;
  if (r.status !== 0) return { loaded: false, running: false, pid: null };
  const pid = /\bpid = (\d+)/.exec(r.stdout)?.[1];
  return { loaded: true, running: /state = running/.test(r.stdout), pid: pid ? Number(pid) : null };
}

/** bootout 是异步的：命令返回时服务可能还在卸载中，必须等到 launchctl print 查不到才算拆干净。 */
async function launchdBootout(label, timeoutMs = 15000) {
  if (!launchdLoaded(label).loaded) return;
  const r = run("launchctl", ["bootout", guiTarget(label)]);
  if (r.error) throw r.error;
  if (r.status !== 0 && launchdLoaded(label).loaded) {
    throw new Error(`launchctl bootout ${label} 失败：${(r.stderr || r.stdout).trim() || `退出码 ${r.status}`}`);
  }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!launchdLoaded(label).loaded) return;
    await sleep(150);
  }
  throw new Error(`launchctl bootout ${label} 超时`);
}

async function launchdBootstrap(label) {
  // 刚 bootout 完立刻 bootstrap 偶尔会 EIO（5）/ 已加载（37），短暂重试。
  let r;
  for (let i = 0; i < 20; i++) {
    r = run("launchctl", ["bootstrap", `gui/${process.getuid()}`, plistPath(label)]);
    if (r.status === 0 || launchdLoaded(label).loaded) return;
    await sleep(300);
  }
  if (r.status !== 0) {
    throw new Error(`launchctl bootstrap 失败：${(r.stderr || r.stdout).trim() || `退出码 ${r.status}`}（需要在登录后的图形会话里运行；SSH 登录请先在本机桌面登录一次）`);
  }
}

// ---------------------------------------------------------------- Windows Task Scheduler

const powershell = () => join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const wscript = () => join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
const encodedPowerShell = (script) => Buffer.from(script, "utf16le").toString("base64");
const taskDir = () => join(paths().state, "tasks");
const taskLauncher = (label) => join(taskDir(), createHash("sha256").update(label.toLowerCase()).digest("hex").slice(0, 24) + ".js");
const taskReceipt = (label) => `${taskLauncher(label)}.pid.json`;
const WINDOWS_CONTROL_TIMEOUT_MS = 120_000;

function windowsControl(code, vars, operation) {
  const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
${code}
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`;
  const r = run(powershell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedPowerShell(script)], {
    env: { ...process.env, ...vars },
    timeout: WINDOWS_CONTROL_TIMEOUT_MS,
  });
  if (r.error?.code === "ETIMEDOUT") {
    throw Object.assign(new Error(`${operation}：等待 PowerShell 超时（${WINDOWS_CONTROL_TIMEOUT_MS / 1000} 秒），请重新运行安装命令`,
      { cause: r.error }), { code: "windows_service_failed" });
  }
  if (r.error || r.status !== 0) {
    throw Object.assign(new Error(`${operation}失败：${r.error?.message || r.stderr.trim() || r.stdout.trim() || `退出码 ${r.status}`}`), { code: "windows_service_failed" });
  }
  return r.stdout.trim();
}

function startWindowsLauncher(launcher, operation) {
  // WMI starts the GUI host outside the caller's job so it survives
  // Task Scheduler or the calling CLI exiting.
  return Number(windowsControl(`
$result = ([wmiclass]'Win32_Process').Create($env:HIFABU_TASK_COMMAND)
if ($result.ReturnValue -ne 0) { throw "Win32_Process.Create: $($result.ReturnValue)" }
$result.ProcessId
`, { HIFABU_TASK_COMMAND: [wscript(), "//B", "//NoLogo", "//E:JScript", launcher].map(windowsArg).join(" ") }, operation));
}

function taskControl(label, action, code, vars = {}) {
  if (!label || /[\\/:*?"<>|]/.test(label)) throw new Error(`Windows 计划任务名称无效：${label}`);
  return windowsControl(`
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\\')
$task = $null
$tasks = $folder.GetTasks(1)
for ($i = 1; $i -le $tasks.Count; $i++) {
  $entry = $tasks.Item($i)
  if ($entry.Name -ieq $env:HIFABU_TASK_NAME) { $task = $entry; break }
}
if ($null -ne $task -and $task.Definition.Actions.Item(1).Arguments -cne $env:HIFABU_TASK_ARGUMENTS) {
  throw '同名任务属于另一个安装目录，请换一个 HIFABU_SERVICE_LABEL'
}
${code}`, { ...vars, HIFABU_TASK_NAME: label, HIFABU_TASK_ARGUMENTS: taskArguments(taskLauncher(label)) }, `${action}计划任务 ${label}`);
}

const taskArguments = (launcher) => `//B //NoLogo //E:JScript "${launcher}"`;

export function renderWindowsTask({ user, host, launcher }) {
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals>
    <Principal id="CurrentUser">
      <UserId>${xml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>255</Count></RestartOnFailure>
  </Settings>
  <Actions Context="CurrentUser">
    <Exec>
      <Command>${xml(host)}</Command>
      <Arguments>${xml(taskArguments(launcher))}</Arguments>
    </Exec>
  </Actions>
</Task>`;
}

// WScript is a GUI host. Run(..., 0, true) hides the console and returns the
// daemon's exit code to Task Scheduler so RestartOnFailure can take effect.
const windowsArg = (arg) => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
function renderHiddenWindowsCommand(args, vars, cleanup = "") {
  const command = args.map(windowsArg).join(" ");
  const literal = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `var shell = new ActiveXObject("WScript.Shell");
var env = shell.Environment("Process");
${Object.entries(vars).map(([key, value]) => `env(${literal(key)}) = ${literal(value)};`).join("\n")}
env("HIFABU_WINDOWS_COMMAND") = ${literal(command)};
var code = shell.Run("%HIFABU_WINDOWS_COMMAND%", 0, true);
${cleanup}
WScript.Quit(code);
`;
}

function renderWindowsLauncher({ args, vars, receipt = null, log = paths().log, temporary = false, runtime = serviceRuntime() }) {
  const code = `import(${JSON.stringify(runtime.module)}).then(m => m.runWindowsTask())`;
  return renderHiddenWindowsCommand([runtime.node, "--input-type=module", "--eval", code], {
    HIFABU_WINDOWS_LAUNCH: JSON.stringify({ args, vars, receipt, log }),
  }, temporary ? 'new ActiveXObject("Scripting.FileSystemObject").DeleteFile(WScript.ScriptFullName);' : "");
}

export async function runWindowsTask() {
  const { args, vars, receipt, log } = JSON.parse(process.env.HIFABU_WINDOWS_LAUNCH);
  delete process.env.HIFABU_WINDOWS_LAUNCH;
  delete process.env.HIFABU_WINDOWS_COMMAND;
  const env = withoutHomeChange({ ...process.env, ...vars });
  const fd = openSync(log, "a");
  const stopFile = receipt ? `${receipt}.${randomUUID()}.stop` : null;
  if (stopFile) env.HIFABU_WINDOWS_STOP_FILE = stopFile;
  try {
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ["ignore", fd, fd] });
    const exited = new Promise((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    if (receipt && child.pid) {
      writeFileSync(receipt, JSON.stringify({ pid: child.pid, stopFile }), { mode: 0o600 });
    }
    process.exitCode = (await exited) ?? 1;
  } catch (err) {
    appendFileSync(fd, `[service] windows_service_failed ${err.message}\n`);
    process.exitCode = 1;
  } finally {
    closeSync(fd);
    if (stopFile) {
      rmSync(stopFile, { force: true });
      rmSync(receipt, { force: true });
    }
  }
}

/** The random stop filename is shared only through the ACL-protected task directory. */
export function watchWindowsStop(stop) {
  const file = process.env.HIFABU_WINDOWS_STOP_FILE;
  if (process.platform !== "win32" || !file) return () => {};
  const timer = setInterval(() => {
    if (!existsSync(file)) return;
    clearInterval(timer);
    void stop("Windows service stop");
  }, 200);
  timer.unref();
  return () => clearInterval(timer);
}

function ensureTaskDir() {
  mkdirSync(taskDir(), { recursive: true });
  windowsControl(`
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
[IO.Directory]::SetAccessControl($env:HIFABU_TASK_DIR, $acl)
`, { HIFABU_TASK_DIR: taskDir() }, "保护计划任务的本机文件");
}

function registerWindowsTask(label, launcher) {
  const user = windowsControl("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value", {}, "读取当前 Windows 用户");
  taskControl(label, "注册", `$null = $folder.RegisterTask($env:HIFABU_TASK_NAME, $env:HIFABU_TASK_XML, 6, $env:HIFABU_TASK_USER, $null, 3, $null)`, {
    HIFABU_TASK_USER: user,
    HIFABU_TASK_XML: renderWindowsTask({ user, host: wscript(), launcher }),
  });
}

function startWindowsTask(label) {
  taskControl(label, "启动", `
if ($null -eq $task) { throw '找不到后台任务，重新运行安装命令' }
if ($task.State -ne 4) { $null = $task.Run($null) }`);
}

function readTaskReceipt(label) {
  try {
    const file = taskReceipt(label);
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    const suffix = receipt.stopFile?.slice(file.length);
    if (receipt.stopFile?.startsWith(file) && /^\.[0-9a-f-]{36}\.stop$/.test(suffix) &&
        Number.isInteger(receipt.pid) && receipt.pid > 0 && pidAlive(receipt.pid)) return receipt;
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  return null;
}

function windowsTaskState(label) {
  return Number(taskControl(label, "查询", "if ($null -ne $task) { [int]$task.State } else { 0 }"));
}

async function stopWindowsTask(label) {
  const active = () => [2, 4].includes(windowsTaskState(label));
  if (!active()) return;
  const startupDeadline = Date.now() + 8000;
  let receipt = readTaskReceipt(label);
  while (!receipt && Date.now() < startupDeadline && active()) {
    await sleep(250);
    receipt = readTaskReceipt(label);
  }
  if (receipt) {
    writeFileSync(receipt.stopFile, "", { mode: 0o600 });
    const shutdownDeadline = Date.now() + 35000;
    while (Date.now() < shutdownDeadline && pidAlive(receipt.pid)) await sleep(200);
  }
  const exitDeadline = Date.now() + 5000;
  while (Date.now() < exitDeadline) {
    if (!active()) return;
    await sleep(200);
  }
  throw Object.assign(new Error(`后台任务 ${label} 未能正常停止，请查看 ${paths().log}`), { code: "windows_service_stop_failed" });
}

function removeWindowsTask(label) {
  taskControl(label, "删除", "if ($null -ne $task) { $folder.DeleteTask($env:HIFABU_TASK_NAME, 0) }");
  rmSync(taskLauncher(label), { force: true });
}

const readWindowsPath = `
$raw = if ($null -ne $key) { $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { '' }
$parts = @()
if ($raw) { $parts = $raw.Split(';') }
function MatchesBin($part) {
  [Environment]::ExpandEnvironmentVariables($part.Trim().Trim('"')).TrimEnd('\\', '/') -ieq $env:HIFABU_TASK_BIN.TrimEnd('\\', '/')
}
$kept = @($parts | Where-Object { -not (MatchesBin $_) })
`;

function updateWindowsPath(bin, remove = false) {
  const vars = { HIFABU_TASK_BIN: bin, HIFABU_TASK_REMOVE_PATH: remove ? "1" : "0" };
  try {
    windowsControl(`
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
${readWindowsPath}
if ($env:HIFABU_TASK_REMOVE_PATH -eq '1') {
  $next = $kept -join ';'
} elseif ($kept.Count -eq @($parts).Count) {
  $next = (@($kept) + $env:HIFABU_TASK_BIN) -join ';'
} else { $next = $raw }
if ($next -cne $raw) {
  $kind = if ($null -ne $key.GetValue('Path')) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
  $key.SetValue('Path', $next, $kind)
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HifabuEnvironment {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, UIntPtr param, string value, uint flags, uint timeout, out UIntPtr result);
}
'@
  $result = [UIntPtr]::Zero
  $null = [HifabuEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 250, [ref]$result)
}
$key.Close()
`, vars, "更新当前用户 PATH");
  } catch (err) {
    if (err.cause?.code !== "ETIMEDOUT") throw err;
    // The registry write precedes the environment-change notification and may already be committed.
    let present;
    try {
      present = windowsControl(`
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
${readWindowsPath}
if ($null -ne $key) { $key.Close() }
if ($kept.Count -lt @($parts).Count) { 'present' } else { 'absent' }
`, vars, "核对当前用户 PATH");
    } catch (checkError) {
      err.message += `；${checkError.message}`;
      throw err;
    }
    if (present !== (remove ? "absent" : "present")) throw err;
  }
}

function removeWindowsHelperAfterExit(directory) {
  const script = `
$ErrorActionPreference = 'Stop'
Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue
[IO.Directory]::Delete($env:HIFABU_UNINSTALL_TEMP, $true)
`;
  const child = spawn(powershell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedPowerShell(script)], {
    env: { ...withoutHomeChange(), HIFABU_UNINSTALL_TEMP: directory },
    detached: true, windowsHide: true, stdio: "ignore",
  });
  child.once("error", (err) => console.error(`清理卸载助手失败：${err.message}`));
  child.unref();
}

function windowsUninstallHelper(options) {
  const directory = mkdtempSync(join(tmpdir(), "hifabu-uninstall-"));
  const node = join(directory, "node.exe");
  const entry = join(directory, "uninstall.mjs");
  try {
    cpSync(process.execPath, node);
    writeFileSync(entry, `
      import { runWindowsUninstall } from ${JSON.stringify(import.meta.url)};
      await runWindowsUninstall(${JSON.stringify({ purge: options.purge, caller: process.pid, directory })});
    `);
  } catch (err) {
    rmSync(directory, { recursive: true, force: true });
    throw err;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(node, ["--no-warnings", entry], {
      detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: withoutHomeChange(options.env ?? process.env),
    });
    let delivered = false;
    child.on("message", ({ line, data, error }) => {
      if (line) options.log?.(line);
      if (data || error) {
        delivered = true;
        child.disconnect();
        child.unref();
        if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
        else resolve(data);
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!delivered) reject(new Error(`Windows 卸载助手退出（${code}）`));
    });
  });
}

export async function runWindowsUninstall({ purge, caller, directory }) {
  let delivered = false;
  const send = (message) => { if (process.connected) process.send(message); };
  const layout = installLayout();
  const logFile = purge ? join(layout.prefix, "uninstall.log") : paths().log;
  try {
    await withChange(process.env, (scope) => uninstallService(scope, {
      purge,
      log: (line) => send({ line }),
    }, async (data) => {
      send({ data });
      delivered = true;
      // The original CLI still has the installed node.exe mapped. The helper
      // owns both leases until the caller exits and the physical cleanup ends.
      while (pidAlive(caller)) await sleep(50);
    }), { log: (line) => send({ line }) });
  } catch (err) {
    if (!delivered) send({ error: { code: err.code, message: err.message } });
    else appendFileSync(logFile, `[service] windows_uninstall_failed ${err.message}\n`);
  } finally {
    removeWindowsHelperAfterExit(directory);
  }
}

// ---------------------------------------------------------------- detach

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid() {
  try {
    const n = Number(readFileSync(pidFile(), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function detachStart({ port, offline }) {
  guardChange();
  const existing = readPid();
  if (existing && pidAlive(existing)) return existing;
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const fd = openSync(paths().log, "a", 0o600);
  const child = spawn(serviceRuntime().node, serveArgs({ port, offline }), {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
    env: withoutHomeChange({ ...process.env, ...serviceEnvVars() }),
  });
  child.unref();
  closeSync(fd);
  guardChange();
  writeFileSync(pidFile(), String(child.pid));
  return child.pid;
}

async function detachStop() {
  guardChange();
  const pid = readPid();
  if (pid && pidAlive(pid)) {
    if (process.platform === "win32") {
      const result = run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 8000 });
      if (result.status !== 0 && pidAlive(pid)) throw new Error(`停止后台进程 ${pid} 失败：${result.error?.message ?? result.stderr.trim()}`);
    } else {
      process.kill(pid, "SIGTERM");
    }
    // Allow the publisher's 10-second inbox drain before forcing termination.
    const end = Date.now() + 12_000;
    while (Date.now() < end && pidAlive(pid)) await sleep(150);
    guardChange();
    if (pidAlive(pid)) process.kill(pid, "SIGKILL");
  }
  guardChange();
  rmSync(pidFile(), { force: true });
}

// ---------------------------------------------------------------- 对外操作

function requireInstalled() {
  const meta = readMeta();
  if (!meta) throw new Error("后台服务还没有安装：先运行安装命令，或 hifabu service install");
  return meta;
}

async function inspectService(meta) {
  const label = meta?.label ?? labelOf();
  const manager = meta?.manager ?? null;
  const data = { ok: true, installed: Boolean(meta), manager, label, port: meta?.port ?? null, offline: Boolean(meta?.offline), running: false, pid: null, reachable: false, url: null, log: paths().log };
  if (!meta) return data;
  if (manager === "launchd") Object.assign(data, launchdLoaded(label));
  else if (manager === "systemd") {
    const r = run("systemctl", ["--user", "show", unitName(label), "--property=ActiveState,MainPID"]);
    const active = /ActiveState=(\w+)/.exec(r.stdout)?.[1];
    const pid = Number(/MainPID=(\d+)/.exec(r.stdout)?.[1] ?? 0);
    data.running = active === "active";
    data.pid = pid || null;
  } else if (manager === "schtasks") {
    const state = windowsTaskState(label);
    data.installed = state !== 0;
    data.running = state === 4;
    data.pid = data.running ? readTaskReceipt(label)?.pid ?? null : null;
  } else {
    const pid = readPid();
    data.running = Boolean(pid && pidAlive(pid));
    data.pid = data.running ? pid : null;
  }
  data.url = `http://127.0.0.1:${meta.port}`;
  data.reachable = (await probe(meta.port)) === 200;
  return data;
}

export const status = () => inspectService(readMeta());

async function registerService(meta, env) {
  guardChange();
  const { label, manager } = meta;
  const file = definitionPath(meta);
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    const opts = { ...meta, env };
    writeFileSync(file, manager === "launchd" ? renderPlist(opts) : renderUnit(opts));
  }
  if (manager === "launchd") {
    await launchdBootout(label);
    await launchdBootstrap(label);
  } else if (manager === "systemd") {
    systemctl("daemon-reload");
    systemctl("enable", "--now", unitName(label));
  } else if (manager === "schtasks") {
    ensureTaskDir();
    const launcher = taskLauncher(label);
    const vars = { ...serviceEnvVars(env), HIFABU_HOME: paths().root };
    for (const name of ["HIFABU_UPDATE_API", "HIFABU_UPDATE_HEALTH_TIMEOUT_MS", "HIFABU_UPDATE_START_DELAY_MS"]) {
      const value = readEnv(name, env);
      if (value) vars[name] = value;
    }
    writeFileSync(launcher, renderWindowsLauncher({ args: serveArgs(meta, env), vars, receipt: taskReceipt(label), runtime: serviceRuntime(env) }));
    registerWindowsTask(label, launcher);
    startWindowsTask(label);
  } else detachStart(meta);
}

/**
 * 同名服务原地重写定义。注册失败时放回原定义：service.json 此时没变，安装器回滚后
 * 会直接启动旧服务，而旧程序目录里没有新定义指向的入口。
 */
async function registerInPlace(meta, env) {
  const file = definitionPath(meta);
  const previous = file && existsSync(file) ? readFileSync(file) : null;
  try {
    await registerService(meta, env);
  } catch (err) {
    if (previous) {
      try {
        guardChange();
        writeFileSync(file, previous);
        if (meta.manager === "systemd") systemctl("daemon-reload");
      } catch (restoreError) {
        err.message += `；恢复原服务定义时：${restoreError.message}`;
      }
    }
    throw err;
  }
}

async function removeRegistration(meta) {
  guardChange();
  if (meta.manager === "launchd") await launchdBootout(meta.label);
  else if (meta.manager === "systemd") systemctl("disable", "--now", unitName(meta.label));
  else if (meta.manager === "schtasks") {
    await stopWindowsTask(meta.label);
    removeWindowsTask(meta.label);
  } else await detachStop();

  const file = definitionPath(meta);
  guardChange();
  if (file) rmSync(file, { force: true });
  if (meta.manager === "systemd") systemctl("daemon-reload");
}

async function migrateLabel(prev, next, env) {
  const oldFile = definitionPath(prev);
  const newFile = definitionPath(next);
  if (newFile && existsSync(newFile)) throw new Error(`新服务定义已存在：${newFile}；请先核对该服务归属`);
  const oldDefinition = oldFile ? readFileSync(oldFile) : null;
  const oldLauncher = prev.manager === "schtasks" ? taskLauncher(prev.label) : null;
  const oldScript = oldLauncher ? readFileSync(oldLauncher) : null;
  const oldEnabled = prev.manager === "systemd" && run("systemctl", ["--user", "is-enabled", unitName(prev.label)]).status === 0;
  const wasRunning = (await inspectService(prev)).running;
  let registering = false;
  let removingOld = false;
  try {
    // 同一数据目录只有一个守护进程。保留旧定义，直到新进程过了两个自检接口。
    await stopInternal(prev);
    registering = true;
    await registerService(next, env);
    if (!(await waitHealthy(next.port, healthTimeoutMs(env)))) {
      throw new Error(`新服务 ${next.label} 没通过自检（${HEALTH_PATH} 或 /today）`);
    }
    const result = await inspectService(next);
    if (!result.running || !result.reachable) throw new Error(`新服务 ${next.label} 已停止或不可达`);
    removingOld = true;
    // detach 没有系统服务定义，PID 文件这时属于新进程。
    if (oldFile || prev.manager === "schtasks") await removeRegistration(prev);
    writeMeta(next);
    return { ...result, up: true };
  } catch (err) {
    const failures = [];
    if (registering) await removeRegistration(next).catch((e) => failures.push(e.message));
    if (removingOld && oldFile) {
      try {
        guardChange();
        if (!existsSync(oldFile)) writeFileSync(oldFile, oldDefinition);
        if (prev.manager === "systemd") {
          systemctl("daemon-reload");
          if (oldEnabled) systemctl("enable", unitName(prev.label));
        }
      } catch (e) {
        failures.push(e.message);
      }
    }
    if (removingOld && oldLauncher) {
      try {
        guardChange();
        writeFileSync(oldLauncher, oldScript);
        registerWindowsTask(prev.label, oldLauncher);
      } catch (e) {
        failures.push(e.message);
      }
    }
    if (wasRunning) {
      try {
        const restored = await start();
        if (!restored.running || !restored.reachable) failures.push(`旧服务 ${prev.label} 未能恢复`);
      } catch (e) {
        failures.push(e.message);
      }
    }
    const recovery = failures.length ? `；恢复服务时：${failures.join("；")}` : "";
    throw Object.assign(new Error(err.message + recovery, { cause: err }), { code: "service_migration_failed" });
  }
}

/** 注册并启动。已存在则先停再重写（升级走这里）。 */
export const install = (options = {}) => withChange(options.env ?? process.env, () => installService(options), { sharedUse: true });

async function installService({ port = DEFAULT_PORT, offline = false, waitMs = 30000, env = process.env } = {}) {
  const label = labelOf(env);
  const manager = detectManager(env);
  const prev = readMeta();
  const next = { manager, label, port, offline, installed_at: new Date().toISOString() };
  let result;
  if ((prev?.label === LEGACY_LABEL && label === DEFAULT_LABEL) ||
      (prev?.manager === "schtasks" && prev.label.toLowerCase() !== label.toLowerCase())) {
    result = await migrateLabel(prev, next, env);
  } else {
    if (prev) await stopInternal(prev);
    guardChange();
    mkdirSync(paths().state, { recursive: true, mode: 0o700 });
    await registerInPlace(next, env);
    writeMeta(next);
    const up = await waitUp(port, waitMs);
    result = { ...(await status()), up };
  }
  if (manager === "detach") result.note = "没有 systemd，已退回后台进程：重启电脑后要再运行一次安装命令";
  if (manager === "schtasks" && result.up) updateWindowsPath(installLayout(env).bin);
  return result;
}

async function stopInternal(meta) {
  guardChange();
  if (meta.manager === "launchd") await launchdBootout(meta.label);
  else if (meta.manager === "systemd") systemctl("stop", unitName(meta.label));
  else if (meta.manager === "schtasks") await stopWindowsTask(meta.label);
  else await detachStop();
  if (meta.port && !(await waitDown(meta.port))) throw new Error(`后台服务停机后端口 ${meta.port} 仍在响应`);
}

export const stop = () => withChange(process.env, stopService, { sharedUse: true });

async function stopService() {
  const meta = requireInstalled();
  await stopInternal(meta);
  return status();
}

export const start = () => withChange(process.env, startService, { sharedUse: true });

async function startService() {
  const meta = requireInstalled();
  if (meta.manager === "launchd") {
    if (!launchdLoaded(meta.label).loaded) {
      if (!existsSync(plistPath(meta.label))) throw new Error(`找不到 ${plistPath(meta.label)}：重新运行安装命令`);
      await launchdBootstrap(meta.label);
    }
  } else if (meta.manager === "systemd") {
    const r = run("systemctl", ["--user", "start", unitName(meta.label)]);
    if (r.status !== 0) throw new Error(`systemctl start 失败：${(r.stderr || r.stdout).trim()}`);
  } else if (meta.manager === "schtasks") startWindowsTask(meta.label);
  else detachStart(meta);
  await waitUp(meta.port, 30000);
  return status();
}

export const restart = () => withChange(process.env, restartService, { sharedUse: true });

async function restartService() {
  const meta = requireInstalled();
  await stopInternal(meta);
  return startService();
}

/** 从 rc 文件里摘掉带标记的那一段；只动我们自己写的块。 */
export function stripRcBlock(text) {
  for (const [start, finish] of RC_MARKERS) {
    const begin = text.indexOf(start);
    const end = text.indexOf(finish, begin + start.length);
    if (begin === -1 || end === -1) continue;
    const after = text.slice(end + finish.length).replace(/^\n/, "");
    text = (text.slice(0, begin).replace(/\n+$/, "\n") + after).replace(/^\n+$/, "");
  }
  return text;
}

function cleanRc(home) {
  const files = [".zshrc", ".bashrc", ".bash_profile", ".profile"].map((f) => join(home, f));
  files.push(...FISH_FILES.map((file) => join(home, ".config", "fish", "conf.d", file)));
  const touched = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    const text = readFileSync(f, "utf8");
    if (FISH_FILES.includes(basename(f))) {
      rmSync(f, { force: true });
      touched.push(f);
    } else {
      const cleaned = stripRcBlock(text);
      if (cleaned === text) continue;
      writeFileSync(f, cleaned);
      touched.push(f);
    }
  }
  return touched;
}

export function dataDirs() {
  const p = paths();
  return [p.config, p.state];
}

function linkedPublisherData({ state, db, socket, log, browserProfile, serviceMeta, daemonReady }) {
  // A user-created link can share its target with other software. Only remove Hifabu's entries there.
  const sqliteFiles = (file) => [file, `${file}-journal`, `${file}-shm`, `${file}-wal`];
  return [
    ...sqliteFiles(db), ...sqliteFiles(`${socket}.lock`), `${socket}.pid`, socket, log, browserProfile, serviceMeta, daemonReady,
    ...["assets", "evidence", "geo", "inbox-files", "inbox-relay", "inbox-publisher.json", "inbox.json",
      "install.in-progress", "relay", "relay-inbox", "route-salt", "service.pid", "tasks", "update.lock"]
      .map((name) => join(state, name)),
  ];
}

function purgePublisherData(log) {
  const paths = homePaths();
  const { config, state, makerState } = paths;
  const entry = lstatSync(state, { throwIfNoEntry: false });
  const dirs = [config];

  if (entry?.isDirectory()) {
    const maker = basename(makerState).toLowerCase();
    dirs.push(...readdirSync(state).filter((name) => name.toLowerCase() !== maker).map((name) => join(state, name)));
  } else if (entry?.isSymbolicLink()) {
    dirs.push(...linkedPublisherData(paths));
  } else if (entry) {
    dirs.push(state);
  }

  log(`--purge：将删除以下发布机数据（库、配置、凭证、浏览器登录）：\n${dirs.map((dir) => `  ${dir}`).join("\n")}`);
  const purged = [];
  for (const dir of dirs) {
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      rmSync(dir, { recursive: dir !== state, force: true });
      purged.push(dir);
    }
  }
  if (entry?.isDirectory()) {
    try {
      // The maker can create its directory during uninstall, so never recursively remove the state root.
      rmdirSync(state);
      return [...purged.filter((dir) => dirname(dir) !== state), state];
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
    }
  }
  return purged;
}

function purgeLegacyInstallation(marker, directory, env) {
  const { legacy, current } = homePathLayouts(homePaths(env).root);
  const files = [legacy.configFile, legacy.credentials, ...linkedPublisherData(legacy)];
  if (marker.location[2] === legacy.program && marker.location[5] !== legacy.program) {
    const bin = join(legacy.program, "bin");
    if (lstatSync(bin, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of ["hifabu", "vk", "biliup", "lark-cli"]) {
        files.push(join(bin, name), join(bin, name + ".cmd"), join(bin, name + ".exe"));
      }
    }
    if (lstatSync(legacy.program, { throwIfNoEntry: false })?.isDirectory()) {
      files.push(join(legacy.program, "app"), join(legacy.program, "app.prev"), join(legacy.program, "node"));
    }
  }
  // Do not descend through a symlink for the old configuration or program tree.
  const configIsLink = lstatSync(legacy.config, { throwIfNoEntry: false })?.isSymbolicLink();
  const purged = [];
  for (const file of files) {
    if (configIsLink && dirname(file) === legacy.config) continue;
    if ([current.config, current.state, current.program].some((root) => file === root)) continue;
    guardChange();
    if (updates.installFileIdentity(file)) {
      updates.installRemove(file, true);
      purged.push(file);
    }
  }
  for (const dir of [legacy.config, legacy.state, join(legacy.program, "bin"), legacy.program]) {
    guardChange();
    try { rmdirSync(dir); } catch (err) {
      if (!["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
    }
  }
  guardChange();
  updates.installRemove(join(directory, "complete.json"));
  return purged;
}

/**
 * 卸载服务和程序，并注销这台设备。库、配置和平台登录默认保留；`purge` 才删数据。
 * `serviceOnly` 给安装脚本回滚用，保留设备登录。
 */
export function uninstall(options = {}) {
  const env = options.env ?? process.env;
  if (process.platform === "win32" && !options.serviceOnly && installLayout(env).installed && !changeScope.getStore()) {
    return windowsUninstallHelper(options);
  }
  return withChange(env, (scope) => uninstallService(scope, options));
}

async function uninstallService(scope, { purge = false, serviceOnly = false, log = () => {}, env = process.env } = {}, beforeRemoveProgram) {
  const meta = readMeta();
  const label = meta?.label ?? labelOf(env);
  const manager = meta?.manager ?? detectManager(env);
  const removed = [];

  if (meta) await stopInternal(meta);
  if (manager === "launchd") {
    await launchdBootout(label);
    if (existsSync(plistPath(label))) {
      rmSync(plistPath(label), { force: true });
      removed.push(plistPath(label));
    }
  } else if (manager === "systemd") {
    run("systemctl", ["--user", "disable", "--now", unitName(label)]);
    if (existsSync(unitPath(label))) {
      rmSync(unitPath(label), { force: true });
      removed.push(unitPath(label));
      run("systemctl", ["--user", "daemon-reload"]);
    }
  } else if (manager === "schtasks") {
    if (meta || existsSync(taskLauncher(label))) {
      if (!meta) await stopWindowsTask(label);
      removeWindowsTask(label);
      removed.push(label);
    }
  } else await detachStop();
  guardChange();
  rmSync(metaFile(), { force: true });

  let warning;
  const layout = installLayout(env);
  const marker = !serviceOnly && purge ? migrationState(scope.change.directory).marker : null;
  let purged = [];
  let kept_locks;
  if (process.platform === "win32" && manager === "schtasks") updateWindowsPath(layout.bin, true);
  if (!serviceOnly) {
    // Stop the daemon before logout so an in-flight token refresh cannot restore the login.
    const cloud = createCloudHandlers({
      offline: meta?.offline || readEnv("HIFABU_OFFLINE", env) === "1",
      credentialsDir: paths().credentials,
      log,
    });
    let logoutCode;
    try {
      logoutCode = (await cloud["cloud.logout"]()).warning?.code;
    } catch (err) {
      logoutCode = err.code ?? "cloud_revoke_failed";
    }
    if (logoutCode) {
      warning = { code: logoutCode, message: "这台电脑还留在「我的 Hifabu」里，有空去移除。" };
    }
    return withExclusiveUse(scope, async () => {
      guardChange();
      if (process.platform !== "win32") cleanRc(homedir());
      if (purge) purged = purgePublisherData(log);
      if (marker) {
        purged.push(...purgeLegacyInstallation(marker, scope.change.directory, scope.env));
        kept_locks = ["migration.lock", "use.lock"].map((file) => join(scope.change.directory, file));
      }
      const programEntries = layout.installed ? [layout.app, layout.node, layout.bin].filter(existsSync) : [];
      removed.push(...programEntries);
      const data = result();
      if (beforeRemoveProgram) await beforeRemoveProgram(data);
      if (layout.installed) {
        for (const dir of [...programEntries, join(layout.prefix, "app.prev")]) {
          guardChange();
          await retryFile(() => { guardChange(); rmSync(dir, { recursive: true, force: true }); });
        }
        try {
          if (readdirSync(layout.prefix).length === 0) rmdirSync(layout.prefix);
        } catch {
          /* 前缀里还有别的东西：留着 */
        }
      }
      return data;
    }, { force: Boolean(marker) });
  }

  return result();

  function result() {
    return { ok: true, manager, label, removed, purged, kept_data: !purge && !serviceOnly ? dataDirs() : [], ...(warning && { warning }),
      ...(kept_locks && { kept_locks }) };
  }
}

// ---------------------------------------------------------------- 后台自动更新（#217）
//
// 流程：查最新发版 → 校验同版的安装脚本 → 非交互安装 → 60 秒内服务重新起来且 /api 通过自检 →
// 否则退回 app.prev 并留事件。程序包和依赖由正式版安装器按锁定清单处理。
// install.sh 自己在「起不来」时会回滚；这里补的是「起来了但不健康」那一类，所以 HIFABU_UPDATE=1 让它
// 把 app.prev 留给我们。

export const HEALTH_PATH = "/api/now";
export const HEALTH_TIMEOUT_MS = 60e3;
/** 开发机上验证「新包起来了但不健康」时可以缩短；默认 60 秒（ACC-update-04）。 */
const healthTimeoutMs = (env) => Number(readEnv("HIFABU_UPDATE_HEALTH_TIMEOUT_MS", env)) || HEALTH_TIMEOUT_MS;

const lockFile = () => join(paths().state, "update.lock");

function takeLock() {
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const file = lockFile();
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) throw new Error("已经有一次更新在进行，等它结束");
  } catch (err) {
    if (err.message.startsWith("已经有")) throw err;
  }
  writeFileSync(file, String(process.pid), { mode: 0o600 });
  return file;
}

function runInstall(script, env, log) {
  const windows = process.platform === "win32";
  // On Windows a descendant can retain the installer's output handles after
  // PowerShell exits. Files let us read the output at exit without waiting for EOF.
  const stdoutFile = script + ".stdout";
  const stderrFile = script + ".stderr";
  const outputs = [];
  let child;
  try {
    for (const file of [stdoutFile, stderrFile]) outputs.push(openSync(file, "wx", 0o600));
    child = spawn(windows ? powershell() : "bash",
      windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script] : [script],
      { env, windowsHide: true, stdio: ["ignore", ...outputs] });
  } finally {
    for (const fd of outputs) closeSync(fd);
  }
  let exited = false;
  const finished = new Promise((resolve) => {
    child.once("error", (err) => {
      exited = true;
      resolve({ code: 1, stdout: "", stderr: err.message });
    });
    child.once("exit", (code) => {
      exited = true;
      let stdout = "", stderr = "";
      try {
        stdout = readFileSync(stdoutFile, "utf8");
        stderr = readFileSync(stderrFile, "utf8");
      } catch (err) {
        stderr += `\n无法读取安装脚本输出：${err.message}`;
      }
      for (const l of `${stdout}${stderr}`.split("\n").filter(Boolean)) log(`  [${basename(script)}] ${l}`);
      resolve({ code, stdout, stderr });
    });
  });
  return { finished, get exited() { return exited; }, interrupt: () => child.kill("SIGTERM") };
}

function preparesBeforeLock(script) {
  if (script.includes("HIFABU_INSTALL_HANDOFF")) return true;
  // The Windows publisher wraps the UTF-8 installer in an ASCII entry point.
  const payload = /\$payload = @'\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n'@/.exec(script)?.[1];
  return Boolean(payload && Buffer.from(payload, "base64").toString("utf8").includes("HIFABU_INSTALL_HANDOFF"));
}

async function installerRequested(install, file) {
  while (!install.exited && !existsSync(file)) await sleep(50);
  return !install.exited;
}

async function finishPreparedUpdate(scope, install, options) {
  guardChange();
  const handoff = scope.env.HIFABU_INSTALL_HANDOFF;
  const file = (name) => join(handoff, name);
  atomicWriteSync(file("granted.json"), JSON.stringify({ id: scope.change.id, options }));
  if (await installerRequested(install, file("use-requested"))) {
    await withExclusiveUse(scope, async () => {
      guardChange();
      writeFileSync(file("use-granted"), "");
      await installerRequested(install, file("use-finished"));
    });
  }
  return install.finished;
}

async function waitHealthy(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    guardChange();
    if ((await probe(port, HEALTH_PATH)) === 200 && (await probe(port, "/today")) === 200) return true;
    await sleep(500);
  }
  return false;
}

/** 新版本起来了却不健康：把旧程序放回去，重新注册并启动服务。 */
async function restorePrev(layout, previous, env) {
  guardChange();
  const prev = join(layout.prefix, "app.prev");
  if (!existsSync(prev)) throw new Error("app.prev 不见了，没法自动退回（重新运行安装命令即可）");
  const meta = readMeta();
  if (meta) {
    await stopInternal(meta);
    await removeRegistration(meta);
  }
  await withExclusiveUse(changeScope.getStore(), async () => {
    guardChange();
    rmSync(metaFile(), { force: true });
    rmSync(layout.app, { recursive: true, force: true });
    await retryFile(() => { guardChange(); renameSync(prev, layout.app); });
  });
  // Let the restored version write the service template it knows how to read.
  const home = paths().root;
  const { label, port, offline, manager } = previous;
  const args = [cliEntry(layout.app), "service", "install", "--port", String(port), ...(offline ? ["--offline"] : [])];
  const result = run(process.execPath, args, {
    env: {
      ...env,
      HIFABU_HOME: home,
      HIFABU_PREFIX: layout.prefix,
      HIFABU_SERVICE_LABEL: label,
      HIFABU_SERVICE_MANAGER: manager,
      HIFABU_OFFLINE: offline ? "1" : "",
      VK_HOME: home,
      VERSEKIT_PREFIX: layout.prefix,
      VERSEKIT_SERVICE_LABEL: label,
      VERSEKIT_SERVICE_MANAGER: manager,
      VERSEKIT_OFFLINE: offline ? "1" : "",
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "旧版后台服务未能恢复");
  return JSON.parse(result.stdout);
}

/**
 * 更新一次。`now` 为 true 时调用方已经决定不看空闲（CLI --now / 守护进程已判过）。
 * 返回 { updated, message, ... }；安装后自检失败时退回旧版本。
 */
export function applyUpdate(options = {}) {
  return withInstallInterrupt((interruption) => applyUpdateWithSignal(options, interruption));
}

async function applyUpdateWithSignal({ log = () => {}, env = process.env, requestId = null }, interruption) {
  env = withoutHomeChange(env);
  const root = homePaths(env).root;
  const directory = migrationDirectory(root);
  if (migrationState(directory).journal || existsSync(join(directory, "install.recovery.json")) || updates.hasPendingInstallStage(directory)) {
    await withChange(env, () => {}, { log, interruption });
  }
  let layout = installLayout(env);
  if (!layout.installed) throw new Error("这份程序不是用安装命令装出来的（在源码目录里直接跑），没法自动更新：用 git pull");
  let current = updates.buildInfo({ root: layout.app });
  const downloadFailed = (reason) => {
    const message = `[update] ${reason}，稍后再试`;
    log(message);
    updates.patchState({ last_check_error: { at: Date.now(), message } });
    return { ok: false, updated: false, rolledBack: false, message, reason };
  };
  let release;
  try {
    release = await updates.inspectRelease({ current, env });
  } catch (err) {
    if (err instanceof updates.ReleaseDownloadError) return downloadFailed(err.message);
    throw err;
  }
  const { check } = release;
  interruption.check();
  const upToDate = () => ({ ok: true, updated: false, message: "已是最新", version: current.version,
    display: updates.displayVersion(current), commit: current.commit });
  if (check.upToDate) return upToDate();

  let work;
  const failed = (reason, extra = {}) => {
    const oldLabel = updates.displayVersion(current);
    const rolledBack = extra.restored !== false && !extra.untouched;
    const outcome = extra.untouched ? `继续运行 ${oldLabel}`
      : rolledBack ? `已回到 ${oldLabel}` : `未能恢复 ${oldLabel} 的后台服务`;
    const message = `自动更新失败，${outcome}：${reason}`;
    const payload = { error_code: "update_failed", from: current.commit, to: check.latest, from_version: current.version, reason, message };
    emit({ type: "update.failed", severity: "warn", payload, dedupeKey: requestId ? `update.failed:${requestId}` : null });
    updates.patchState({ last_failure: { at: Date.now(), from: current.commit, to: check.latest, from_version: current.version, reason, message } });
    log(message);
    return { ok: false, updated: false, rolledBack, message, reason, ...extra };
  };
  // 新进程用更新锁识别自动回滚窗口。保留到新版自检或回滚完成，连准备目录失败也要释放。
  const updateLock = takeLock();
  try {
    work = mkdtempSync(join(tmpdir(), "hifabu-update-"));
    updates.patchState({ in_progress: { since: Date.now(), to: check.latest } });
    log(`${check.message}，开始更新（${current.version} → ${check.latestVersion}）`);
    const installerName = updates.installerName(process.platform);
    const installer = join(work, installerName);
    let installerPayload;
    try {
      installerPayload = await release.downloadInstaller(process.platform);
      interruption.check();
      writeFileSync(installer, installerPayload, { mode: 0o600 });
    } catch (err) {
      if (err instanceof updates.ReleaseDownloadError) return downloadFailed(err.message);
      return failed(err.message, { untouched: true });
    }

    const baseEnv = {
      ...env,
      HIFABU_UPDATE: "1",
      HIFABU_NO_OPEN: "1",
      HIFABU_HOME: root,
    };
    const why = (r) => /原因：(.*)/.exec(r.stderr)?.[1]?.trim() || r.stderr.trim().split("\n").pop() || `${installerName} 退出码 ${r.code}`;
    let prepared;
    if (preparesBeforeLock(installerPayload.toString("utf8"))) {
      baseEnv.HIFABU_INSTALL_HANDOFF = work;
      baseEnv.HIFABU_INSTALL_UPDATE_PID = String(process.pid);
      prepared = runInstall(installer, { ...baseEnv, HIFABU_PREFIX: layout.prefix }, log);
      interruption.forward = () => {
        try { writeFileSync(join(work, "interrupted"), ""); }
        catch (err) { log(`通知安装助手中断失败：${err.message}`); }
      };
      if (!(await installerRequested(prepared, join(work, "ready")))) {
        const reason = why(await prepared.finished);
        return reason.startsWith("下载失败：") ? downloadFailed(reason) : failed(reason, { untouched: true });
      }
    }

    try {
      return await withChange(baseEnv, async (scope) => {
        layout = installLayout(env);
        if (!existsSync(join(layout.app, "package.json"))) throw installError("下载期间原程序已被卸载");
        current = updates.buildInfo({ root: layout.app });
        if (!updates.isReleaseNewer(check.latestVersion, current.version)) return upToDate();
        const meta = readMeta();
        const previous = meta ?? { label: labelOf(env), manager: detectManager(env), port: DEFAULT_PORT, offline: false };
        const { port, offline } = previous;
        const options = {
          HIFABU_PREFIX: layout.prefix,
          HIFABU_PORT: String(port),
          HIFABU_OFFLINE: offline ? "1" : "",
          HIFABU_SERVICE_LABEL: previous.label === LEGACY_LABEL ? DEFAULT_LABEL : previous.label,
          ...(meta?.manager ? { HIFABU_SERVICE_MANAGER: meta.manager } : {}),
        };
        let legacyInstall;
        const originalApp = updates.installFileIdentity(layout.app);
        try {
          if (!prepared) {
            legacyInstall = runInstall(installer, { ...scope.env, ...options }, log);
            interruption.forward = legacyInstall.interrupt;
          }
          const r = prepared ? await finishPreparedUpdate(scope, prepared, options) : await legacyInstall.finished;
          guardChange();
          if (r.code !== 0) {
            const reason = why(r);
            if (reason.startsWith("下载失败：") && !pendingInstall(scope)) return downloadFailed(reason);
            const back = await resumeInstallation(scope).catch((err) => err);
            return failed(reason + (back instanceof Error ? `；${back.message}` : ""),
              back instanceof Error || r.stderr.includes("未能恢复升级前的后台服务") ? { restored: false } : {});
          }

          const record = pendingInstall(scope);
          const newPort = record?.next?.port ?? port;
          if (!(await waitHealthy(newPort, healthTimeoutMs(env)))) {
            const back = await interruption.recover(() => record ? recoverInstallation(scope).then(() => ({ up: true }))
              : restorePrev(layout, previous, scope.env)).catch((err) => ({ up: false, error: err.message }));
            return failed(`新版本起来后 ${Math.round(healthTimeoutMs(env) / 1000)} 秒内没通过自检（${HEALTH_PATH}）${back.up ? "" : `；退回时服务也没起来：${back.error ?? "请运行 hifabu service status 看看"}`}`, { restored: Boolean(back.up) });
          }

          guardChange();
          if (record) commitInstallation(scope, record);
          else rmSync(join(layout.prefix, "app.prev"), { recursive: true, force: true });
        } catch (err) {
          if (err.code !== "install_interrupted") throw err;
          await (prepared ?? legacyInstall)?.finished;
          const back = await interruption.recover(async () => {
            if (pendingInstall(scope)) return { restored: await recoverInstallation(scope) };
            if (legacyInstall && originalApp && updates.matchesInstallIdentity(join(layout.prefix, "app.prev"), originalApp)) {
              return { restored: Boolean((await restorePrev(layout, previous, scope.env)).up) };
            }
            return { untouched: true };
          }).catch((failure) => ({ restored: false, error: failure.message }));
          return failed(err.message + (back.error ? `；${back.error}` : ""), back);
        } finally {
          interruption.forward = undefined;
        }
        const now = updates.buildInfo({ root: layout.app });
        updates.patchState({
          last_update: { at: Date.now(), from: current.commit, from_version: updates.displayVersion(current), to: now.commit ?? check.latest, version: now.version, display: updates.displayVersion(now), commits: check.commits, notes: check.notes },
          last_failure: null,
          last_check_error: null,
        });
        const message = `已更新到 ${updates.displayVersion(now)}（数据、账号、登录都保留）`;
        log(message);
        return { ok: true, updated: true, message, version: now.version, display: updates.displayVersion(now), commit: now.commit, commits: check.commits, notes: check.notes };
      }, { log, interruption });
    } finally {
      if (prepared && !prepared.exited && !existsSync(join(work, "granted.json"))) {
        writeFileSync(join(work, "cancelled"), "");
        await prepared.finished;
      }
    }
  } finally {
    try {
      updates.patchState({ in_progress: null });
      if (work) rmSync(work, { recursive: true, force: true });
    } finally {
      rmSync(updateLock, { force: true });
    }
  }
}

/**
 * 守护进程里要更新时用：另起一个脱离守护进程的 `hifabu update`，因为更新会停掉守护进程本身。
 * systemd 会把整个 cgroup 一起杀掉，所以那种情况用 systemd-run 让它出来单独成一个 unit。
 */
export function startDetachedUpdate({ env = process.env, requestId = null, onFailure = () => {} } = {}) {
  const layout = installLayout(env);
  if (!layout.installed) throw new Error("这份程序不是用安装命令装出来的，没法自动更新");
  mkdirSync(paths().state, { recursive: true, mode: 0o700 });
  const runtime = serviceRuntime(env);
  const args = [runtime.node, runtime.entry, "update", "--now", ...(requestId ? ["--detached-update", requestId] : [])];
  const childEnv = withoutHomeChange({ ...process.env, ...serviceEnvVars(env) });
  const message = "已开始更新：服务会短暂重启，几十秒后回来；结果看系统页「设备」里这台电脑的版本";
  if (process.platform === "win32" && readMeta()?.manager === "schtasks") {
    ensureTaskDir();
    const launcher = join(taskDir(), `update-${randomUUID()}.js`);
    const vars = { ...serviceEnvVars(env), HIFABU_HOME: paths().root };
    for (const name of ["HIFABU_UPDATE_API", "HIFABU_UPDATE_HEALTH_TIMEOUT_MS"]) {
      const value = readEnv(name, env);
      if (value) vars[name] = value;
    }
    writeFileSync(launcher, renderWindowsLauncher({ args: args.slice(1), vars, temporary: true, runtime }));
    try {
      const pid = startWindowsLauncher(launcher, "启动更新进程");
      return { started: true, pid, message };
    } catch (err) {
      rmSync(launcher, { force: true });
      throw err;
    }
  }
  const fd = openSync(paths().log, "a", 0o600);
  let child;
  const viaSystemd = readMeta()?.manager === "systemd" && run("systemd-run", ["--version"]).status === 0;
  try {
    const options = { detached: true, windowsHide: true, stdio: ["ignore", fd, fd], env: childEnv };
    if (viaSystemd) {
      child = spawn("systemd-run", ["--user", "--collect", ...(requestId ? ["--wait"] : []), `--unit=hifabu-update-${Date.now()}`, ...args], options);
    } else {
      child = spawn(args[0], args.slice(1), options);
    }
  } finally {
    closeSync(fd);
  }
  child.once("error", onFailure);
  if (requestId) child.once("exit", (code, signal) => {
    if (code !== 0) onFailure(new Error(signal ? `更新进程收到 ${signal}` : `更新进程退出码 ${code}`));
  });
  child.unref();
  return { started: true, pid: child.pid, message };
}

// A durable commit marker decides recovery direction. The SQLite lock only
// serializes runners and is never used as evidence that a step finished.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, rmdirSync, statSync, statfsSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as sqlite from "node:sqlite";
import { relayAccountId } from "../../cloud/src/relay-control.mjs";
import { retryFileSync } from "./atomic-file.mjs";
import { homePathLayouts, migrationState, ownsMigrationLock, tryExclusiveHomeUse, tryMigrationLock, waitForExclusiveHomeUse } from "./home-paths.mjs";
import { migrateDatabasePaths, migrateJsonPaths } from "./path-migration.mjs";

const { backup, DatabaseSync } = sqlite;
const stateNames = [
  "assets", "evidence", "geo", "inbox-files", "inbox-relay", "inbox-publisher.json",
  "relay", "relay-inbox", "route-salt",
];
const launcher = /^[a-f\d]{24}\.js$|^update-[a-f\d-]{36}\.js$/i;
const taskRuntime = /^(?:[a-f\d]{24}\.js\.pid\.json)(?:\.[a-f\d-]{36}\.stop)?$/i;
const sqliteFiles = (db) => [db, db + "-wal", db + "-shm", db + "-journal"];
const runtimeState = ({ state, db, socket, daemonReady }) => [
  join(state, "inbox.json"), join(state, "service.pid"), join(state, "update.lock"),
  join(state, "install.in-progress"), socket, daemonReady, socket + ".pid",
  ...sqliteFiles(db), ...sqliteFiles(socket + ".lock"),
];
const missing = (file) => lstatSync(file, { throwIfNoEntry: false, bigint: true });
const mode = (info) => Number(info.mode & 0o7777n);
const names = (dir) => readdirSync(dir).sort();
const optionalNames = (dir) => missing(dir) ? names(dir) : [];
// Device numbers can change across a reboot, so a journal must not rely on them. Preparation checks the volume.
const identity = (info) => info ? String(info.ino) : null;
const signature = (info) => info ? [identity(info), info.size, info.mtimeNs, info.mode].join(":") : null;

const messages = {
  check: "没能核对迁移条件",
  recovery: "没能建立自动恢复入口",
  quiesce: "没能确认旧服务、账号浏览器和数据库都已关闭",
  copy: "没能复制程序和配置",
  database: "没能复制或验证旧数据库",
  move: "没能搬完发布机数据",
  rewrite: "没能安全换掉数据里的旧路径",
  profile: "没能确认飞书配置目前用的名称",
  selfCheck: "新服务没有通过自检",
  commit: "没能保存迁移成功标记",
  open: "迁移已经保存，新服务还没有开放",
  cleanup: "新服务已开放，旧文件或自动恢复入口还有待清理",
  stopNew: "还不能确认新服务已退出，旧服务暂未恢复",
  restoreFiles: "没能安全恢复文件，现场已保留",
  restoreSettings: "没能恢复飞书配置或命令路径",
  restoreService: "没能恢复旧服务或清理自动恢复入口",
  interrupted: "上次迁移中断",
  busy: "另一项迁移正在运行",
  inUse: "有程序正在使用，稍后再整理",
  journal: "迁移记录读不出来",
};

class MigrationProblem extends Error {}
const problem = (reason) => { throw new MigrationProblem(reason); };
const reasonFor = (error, step) => error instanceof MigrationProblem ? error.message : messages[step];
const outcome = (status, reason, extra = {}) => ({
  status,
  ...(reason ? { reason, error_code: status === "complete" ? "migration_cleanup_pending" : "migration_" + status } : {}),
  ...extra,
});

function contains(root, file) {
  const tail = relative(root, file);
  return !(tail === ".." || tail.startsWith(".." + sep) || isAbsolute(tail));
}

// Resolve aliases above the named entry (including a relative path supplied by
// the caller). Keep the entry itself visible to lstat, including dangling links.
function physicalName(file) {
  const parent = dirname(file);
  if (parent === file) return realpathSync(file);
  try {
    return join(realpathSync(parent), basename(file));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return join(physicalName(parent), basename(file));
  }
}

function normalize(layout) {
  const roots = ["config", "state", "program"];
  const absolute = Object.fromEntries(Object.entries(layout).map(([key, file]) => [key, resolve(file)]));
  const paths = Object.fromEntries(roots.map((key) => [key, physicalName(absolute[key])]));
  for (const [key, root] of Object.entries({
    configFile: "config", credentials: "config", db: "state", log: "state", browserProfile: "state",
    socket: "state", serviceMeta: "state", daemonReady: "state", build: "program",
  })) {
    const tail = relative(absolute[root], absolute[key]);
    if (!tail || !contains(absolute[root], absolute[key])) problem("迁移路径不在对应的目录内");
    paths[key] = join(paths[root], tail);
  }
  if (["db", "log", "socket", "browserProfile", "serviceMeta", "daemonReady"].some((key) =>
    dirname(paths[key]) !== paths.state || basename(paths[key]).toLowerCase() === "maker")) {
    problem("发布机状态路径与迁移目录不匹配");
  }
  return { paths, absolute };
}

function sync(file, directory = false) {
  let fd;
  try {
    fd = openSync(file, !directory && process.platform === "win32" ? "r+" : "r");
    fsyncSync(fd);
  } catch (error) {
    // Windows cannot open directories this way. Some filesystems open them
    // but do not implement fsync for a directory descriptor.
    if (!directory || !(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF", "ENOSYS"].includes(error.code) ||
      process.platform === "win32" && ["EACCES", "EPERM", "EISDIR"].includes(error.code))) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function rename(from, to) {
  retryFileSync(() => renameSync(from, to));
  sync(dirname(to), true);
  if (dirname(from) !== dirname(to)) sync(dirname(from), true);
}

function remove(file, recursive = false) {
  if (!missing(file)) return;
  retryFileSync(() => rmSync(file, { recursive, force: true }));
  sync(dirname(file), true);
}

function removeEmpty(dir) {
  try {
    rmdirSync(dir);
    sync(dirname(dir), true);
  } catch (error) {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code)) throw error;
  }
}

function makeDirectory(dir, permissions = 0o700) {
  mkdirSync(dir, { mode: permissions });
  sync(dirname(dir), true);
}

function writeRecord(file, value, beforeRename, afterRename) {
  const staged = file + ".next";
  remove(staged);
  writeFileSync(staged, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  if (!beforeRename) return rename(staged, file);
  return Promise.resolve(beforeRename()).then(async () => {
    retryFileSync(() => renameSync(staged, file));
    await afterRename?.();
    sync(dirname(file), true);
  });
}

function prepareLockDirectory(dir) {
  if (!missing(dir)) {
    mkdirSync(dir, { mode: 0o700, recursive: true });
  }
  const info = missing(dir);
  if (!info?.isDirectory() || (process.getuid && info.uid !== BigInt(process.getuid()))) problem(messages.journal);
  chmodSync(dir, 0o700);
  sync(dirname(dir), true);
  if (process.platform === "win32") {
    // Node's POSIX mode flags do not set a Windows DACL. Use the same
    // current-user-only ACL as the service's private task directory.
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = `
      $ErrorActionPreference = 'Stop'
      $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = New-Object Security.AccessControl.DirectorySecurity
      $acl.SetAccessRuleProtection($true, $false)
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.AddAccessRule($rule)
      [IO.Directory]::SetAccessControl($env:HIFABU_MIGRATION_DIRECTORY, $acl)
    `;
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...process.env, HIFABU_MIGRATION_DIRECTORY: dir }, stdio: "ignore", windowsHide: true,
    });
  }
}

function nearest(file) {
  while (!missing(file)) file = dirname(file);
  if (!missing(file).isDirectory()) problem("新位置的上级路径不是目录");
  return file;
}

function treeBytes(file) {
  const info = missing(file);
  if (!info) return 0n;
  if (info.isDirectory()) return names(file).reduce((total, name) => total + treeBytes(join(file, name)), 0n);
  return info.isFile() ? info.size : 0n;
}

function checkSource(legacy, current, filesystem) {
  for (const dir of [legacy.config, legacy.state, legacy.program]) {
    const info = missing(dir);
    if (info?.isSymbolicLink()) return "旧配置、状态或程序目录使用了链接，继续使用旧目录";
    if (info && !info.isDirectory()) return "旧配置、状态或程序位置不是目录，继续使用旧目录";
  }
  if (!missing(legacy.db)?.isFile()) return "找不到可迁移的旧数据库，继续使用旧目录";
  if (missing(current.config) || missing(current.program)) return "新配置或程序位置已有同名内容，继续使用旧目录";
  const target = missing(current.state);
  const destinations = [
    ...stateNames.map((name) => join(current.state, name)),
    current.browserProfile, current.serviceMeta, current.log, ...runtimeState(current),
  ];
  const tasks = join(current.state, "tasks");
  if (target && (!target.isDirectory() || destinations.some((file) => missing(file)) ||
    missing(tasks) && (!missing(tasks).isDirectory() ||
      names(tasks).some((name) => launcher.test(name) || taskRuntime.test(name))))) {
    return "新状态目录已有发布机内容，继续使用旧目录";
  }
  if (filesystem.device(legacy.state) !== filesystem.device(nearest(current.state))) {
    return "新旧状态目录不在同一分区，继续使用旧目录";
  }
  return null;
}

function checkSpace(legacy, current, recoveryDir, filesystem) {
  const database = treeBytes(legacy.db) + treeBytes(legacy.db + "-wal") + treeBytes(legacy.db + "-journal");
  const volumes = new Map();
  for (const [file, bytes] of [
    [current.program, treeBytes(legacy.program)], [current.config, treeBytes(legacy.config)],
    [current.state, database], [recoveryDir, database],
  ]) {
    const dir = nearest(file);
    const dev = filesystem.device(dir);
    const volume = volumes.get(dev) ?? { dir, needed: 0n };
    volume.needed += bytes;
    volumes.set(dev, volume);
  }
  return [...volumes.values()].some(({ dir, needed }) => needed > BigInt(filesystem.available(dir)))
    ? "空间不足，无法保存程序、配置和数据库的副本，继续使用旧目录" : null;
}

function copyFile(from, to, info) {
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  syncFileMode(to, mode(info));
}

function syncFileMode(file, permissions) {
  // FlushFileBuffers on Windows requires a handle opened for writing. These
  // are private staged files, so acquire that handle before restoring mode.
  if (process.platform === "win32") chmodSync(file, permissions | 0o200);
  const fd = openSync(file, process.platform === "win32" ? "r+" : "r");
  try {
    chmodSync(file, permissions);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function copyTree(from, to, destination, translateLink, build, recorded) {
  const info = missing(from);
  if (info.isDirectory()) {
    makeDirectory(to);
    for (const name of names(from)) {
      const child = join(from, name);
      if (build?.skip === child) continue;
      const targetName = build?.from === child ? basename(build.to) : name;
      copyTree(child, join(to, targetName), join(destination, targetName), translateLink, build, recorded);
    }
    chmodSync(to, mode(info));
    sync(to, true);
  } else if (info.isFile()) {
    copyFile(from, to, info);
  } else if (info.isSymbolicLink()) {
    const link = readlinkSync(from);
    const target = translateLink(from, link);
    let type;
    if (process.platform === "win32") {
      try { type = statSync(from).isDirectory() ? "junction" : "file"; } catch (error) {
        if (error.code !== "ENOENT") throw error;
        type = "file";
      }
    }
    const linkValue = type === "junction" || isAbsolute(link) ? target : relative(dirname(destination), target) || ".";
    symlinkSync(linkValue, to, type);
  } else {
    problem("程序或配置里有无法安全复制的文件");
  }
  if (!info.isDirectory()) {
    const stamp = signature(info);
    if (stamp !== signature(missing(from))) problem("复制时旧程序或配置仍在变化，已停止迁移");
    recorded.set(from, stamp);
  }
}

function statePlan(legacy, current) {
  const from = new Map([
    ...stateNames.map((name) => [name, name]),
    ...["log", "serviceMeta", "browserProfile"].map((key) => [basename(legacy[key]), basename(current[key])]),
  ]);
  const ignored = new Set(["maker", ...runtimeState(legacy).map((file) => basename(file))]);
  const moves = [];
  let remaining = 0;
  const add = (oldName, newName) => {
    const info = missing(join(legacy.state, oldName));
    if (!info) problem("清点时发现旧状态文件已被移动");
    moves.push({ from: oldName, to: newName, id: identity(info) });
  };
  for (const name of names(legacy.state)) {
    if (ignored.has(name)) continue;
    if (from.has(name)) add(name, from.get(name));
    else if (name === "tasks" && missing(join(legacy.state, name))?.isDirectory()) {
      for (const item of names(join(legacy.state, name))) {
        const task = join(name, item);
        if (launcher.test(item)) add(task, task);
        else if (!taskRuntime.test(item)) remaining++;
      }
    } else if (!/^\.service-[a-z\d]{6}$/i.test(name)) remaining++;
  }
  return { moves, remaining };
}

function mappedPaths(legacy, current, original, moves) {
  const roots = ["program", "config"].flatMap((key) => [
    { from: legacy[key], to: current[key] },
    { from: original.legacy[key], to: original.current[key] },
  ]);
  const files = ["db", "log", "build", "socket", "state"].flatMap((key) => [
    { from: legacy[key], to: current[key] },
    { from: original.legacy[key], to: original.current[key] },
  ]);
  for (const item of moves) {
    roots.push(
      { from: join(legacy.state, item.from), to: join(current.state, item.to) },
      { from: join(original.legacy.state, item.from), to: join(original.current.state, item.to) },
    );
  }
  return {
    mappings: { platform: process.platform, roots, files },
    translateLink(from, link) {
      const target = resolve(dirname(from), link);
      function translated(path) {
        if (contains(legacy.state, path)) {
          if (path === legacy.db) return current.db;
          const moved = moves.find((item) => contains(join(legacy.state, item.from), path));
          if (!moved) problem("副本里有链接指向仍留在旧状态目录的内容");
          return join(current.state, moved.to, relative(join(legacy.state, moved.from), path));
        }
        if (path === legacy.build) return current.build;
        for (const key of ["config", "program"]) {
          if (contains(legacy[key], path)) return join(current[key], relative(legacy[key], path));
        }
        return null;
      }
      // Also resolve links which spell the old roots through a parent alias.
      // If the chain points at maker or another file still in old state, fail
      // before creating a link that would let the new program write there.
      const lexical = translated(target) ?? translated(physicalName(target));
      let actual;
      try { actual = realpathSync(from); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const resolved = actual && translated(actual);
      if (actual && !resolved && lexical) problem("副本里有无法安全转向新目录的链接");
      for (const root of [join(current.state, "maker"), join(legacy.state, "maker")]) {
        if (contains(root, target) || (actual && contains(root, actual))) problem("副本里有链接指向制作机目录");
      }
      return resolved ?? lexical ?? target;
    },
  };
}

function buildFiles(legacy, current) {
  if (!missing(legacy.build)) return null;
  const replacement = join(legacy.program, relative(current.program, current.build));
  if (replacement === legacy.build) return null;
  if (missing(replacement) && (!missing(legacy.build).isFile() || !missing(replacement).isFile() ||
    !readFileSync(legacy.build).equals(readFileSync(replacement)))) {
    problem("旧程序中两份构建信息不同，没能安全合并");
  }
  return { from: legacy.build, to: current.build, skip: replacement, skippedStamp: signature(missing(replacement)) };
}

function databaseSummary(db) {
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") problem("数据库完整性核对失败");
  const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
  return db.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => [name, String(db.prepare(`SELECT count(*) AS n FROM main.${quote(name)}`).get().n)]);
}

// The caller confirms all connections are closed under the migration lock.
// SQLite is allowed to replay WAL/hot journals and create shared-memory files
// in the private snapshot. Opening the original even read-only can create a
// WAL or shared-memory file there.
async function backupDatabase(legacy, snapshot, target, verifyClosed, halfway) {
  const before = new Map(sqliteFiles(legacy.db).map((file) => [file, signature(missing(file))]));
  const sourceFiles = [...before.keys()].filter((file) => file !== legacy.db + "-shm");
  for (const file of sourceFiles) {
    const info = missing(file);
    if (!info) continue;
    if (!info.isFile()) problem("旧数据库或事务文件使用了链接或特殊文件");
    copyFile(file, snapshot + file.slice(legacy.db.length), info);
  }
  await halfway();
  await verifyClosed();
  if (sourceFiles.some((file) => before.get(file) !== signature(missing(file)))) {
    problem("复制时旧数据库仍在变化，已停止迁移");
  }
  if (!before.get(legacy.db)) problem("旧数据库已不在原位置");
  // The private source may need to replay a hot journal before it is read.
  chmodSync(snapshot, 0o600);
  for (const suffix of ["-wal", "-journal"]) {
    if (missing(snapshot + suffix)) chmodSync(snapshot + suffix, 0o600);
  }
  const source = new DatabaseSync(snapshot);
  let expected;
  try {
    expected = databaseSummary(source);
    if (backup) await backup(source, target);
    else {
      // On older Node 22 versions, checkpoint the private SQLite snapshot
      // before copying its pages. VACUUM INTO could renumber implicit rowids.
      const ckpt = source.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (ckpt.busy || ckpt.log !== ckpt.checkpointed) problem("数据库的未合并事务没能完整保存");
      source.exec("PRAGMA journal_mode = DELETE");
    }
  } finally {
    source.close();
  }
  if (!backup) copyFile(snapshot, target, missing(snapshot));
  const destination = new DatabaseSync(target);
  try {
    destination.exec("PRAGMA journal_mode = DELETE");
    if (JSON.stringify(databaseSummary(destination)) !== JSON.stringify(expected)) {
      problem("新旧数据库的表或记录数不一致");
    }
  } finally {
    destination.close();
  }
  sync(target);
  return before;
}

function safePath(root, tail) {
  const file = resolve(root, tail);
  if (file === root || !contains(root, file)) problem(messages.journal);
  let parent = dirname(file);
  while (parent !== dirname(root)) {
    const info = missing(parent);
    if (info && !info.isDirectory()) problem("目录或文件位置变成了链接，现场已保留");
    parent = dirname(parent);
  }
  return file;
}

function copiedConfigFiles(legacy, db) {
  const files = [legacy.configFile];
  const refs = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'account'").get() &&
    db.prepare("PRAGMA main.table_info(account)").all().some(({ name }) => name === "credential_ref")
    ? db.prepare("SELECT DISTINCT credential_ref FROM account WHERE credential_ref IS NOT NULL").all() : [];
  const candidates = new Set(["hifabu-machine.json", ...["douyin", "shipinhao", "xiaohongshu", "bilibili"]
    .map((platform) => join(platform, "_state.json"))]);
  for (const { credential_ref: ref } of refs) {
    if (typeof ref !== "string") continue;
    const candidate = resolve(legacy.credentials, ref);
    if (candidate !== legacy.credentials && contains(legacy.credentials, candidate)) {
      candidates.add(relative(legacy.credentials, candidate));
    }
  }
  // Logout markers and renewal records can outlive the credential itself.
  for (const platform of ["youtube", "tiktok-api", "bilibili", ""]) {
    const dir = join(legacy.credentials, platform);
    if (!missing(dir)?.isDirectory() || !missing(legacy.credentials)?.isDirectory()) continue;
    for (const name of names(dir)) {
      if (/^(?:bili-)?acc_[a-z\d_-]+\.json(?:\.(?:logout|refresh\.json|lock|save\.lock))?$/i.test(name)) {
        candidates.add(join(platform, name));
      }
    }
  }
  for (const name of candidates) {
    for (const suffix of ["", ".logout", ".refresh.json", ".lock", ".save.lock"]) {
      files.push(join(legacy.credentials, name + suffix));
    }
  }
  return files;
}

function checkedCopySource(root, file) {
  if (!contains(root, file) || file === root) return null;
  for (let parent = dirname(file); contains(root, parent); parent = dirname(parent)) {
    if (!missing(parent)?.isDirectory()) return null;
  }
  const info = missing(file);
  return info && (info.isFile() || info.isSymbolicLink()) ? info : null;
}

function cleanupPlan(root, files, copied) {
  const leaves = new Map();
  const dirs = new Map();
  for (const file of files) {
    const info = checkedCopySource(root, file);
    const stamp = signature(info);
    if (!stamp || stamp !== copied.get(file)) continue;
    leaves.set(relative(root, file), stamp);
    for (let parent = dirname(file); contains(root, parent); parent = dirname(parent)) {
      dirs.set(relative(root, parent), identity(missing(parent)));
    }
  }
  return {
    leaves: [...leaves],
    dirs: [...dirs].sort(([a], [b]) => b.length - a.length),
  };
}

function emptyCleanup(root, plan) {
  for (const [tail, id] of plan.dirs) {
    const dir = tail ? safePath(root, tail) : root;
    if (identity(missing(dir)) === id) removeEmpty(dir);
  }
}

function selectStateJson(state, projection) {
  function directory(tail) {
    const file = safePath(state, tail);
    const info = missing(file);
    if (info && !info.isDirectory()) problem("需要换路径的状态目录使用了链接或特殊文件");
    return info ? names(file) : [];
  }
  function deliveries(tail) {
    for (const name of directory(tail)) {
      if (!name.endsWith(".json")) continue;
      const relativeFile = join(tail, name);
      const file = safePath(state, relativeFile);
      const info = missing(file);
      if (!info?.isFile()) problem("需要换路径的状态文件使用了符号链接或特殊文件");
      const dest = join(projection, relativeFile);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFile(file, dest, info);
    }
  }
  // Match the state records handled by path-migration.mjs. Daemon readiness
  // and task process receipts stay behind and cannot appear in this projection.
  deliveries(join("relay", "deliveries"));
  for (const scope of directory("relay").filter((name) => relayAccountId.test(name))) {
    deliveries(join("relay", scope, "deliveries"));
  }
  for (const scope of directory("inbox-relay")) {
    const info = missing(safePath(state, join("inbox-relay", scope)));
    if (info?.isDirectory() || info?.isSymbolicLink()) deliveries(join("inbox-relay", scope, "deliveries"));
  }
}

function verifyProfile(value) {
  if (!["legacy", "current", "unchanged"].includes(value)) problem(messages.profile);
  return value;
}

async function converge(action, desired, step, { recovering = false, always = false, halfway, context } = {}) {
  let before;
  try { before = await action.read(context); } catch (error) {
    if (!recovering) throw error;
  }
  if (before === desired && !always) {
    await halfway?.();
    return;
  }
  let failed = false;
  try { failed = await action.set(desired, context) === false; } catch { failed = true; }
  await halfway?.();
  // Even a rejected call can have completed the requested transition.
  const after = await action.read(context);
  if (after !== desired || (failed && !recovering)) problem(messages[step]);
}

const defaultFilesystem = {
  device: (file) => statSync(file, { bigint: true }).dev,
  available: (file) => {
    const info = statfsSync(file, { bigint: true });
    return info.bavail * info.bsize;
  },
};

/**
 * The caller supplies both homePathLayouts entries and platform actions. An
 * optional programs pair overrides their installed program prefixes. The
 * verified programFiles list contains individual relative paths from the
 * installer's inventory. Unverified program files and the old bin directory
 * are retained, as are all files in custom old program prefixes.
 *
 * Actions expose read() and idempotent set(state) (database only exposes read).
 * Use "installed"/"absent" for recovery, "running"/"stopped" for legacyService,
 * "stopped" for browsers, "closed" for database, "legacy"/"current"/"unchanged"
 * for profile, "legacy"/"current"/"both"/"absent" for path, "passed" for
 * selfCheck, and "stopped"/"self-check"/"registered"/"business" for currentService.
 * Unknown states must never be reported as a confirmed state. The database
 * probe includes every old connection. Entrypoints must honor the use lock while
 * these probes and the migration are running. The self-check service keeps
 * migrated persistent data read-only. Setting "stopped" also removes any
 * registrations and runtime artifacts created by the new service attempt.
 * "registered" confirms the self-check is gone and the business service is
 * registered without starting it. "business" confirms the service is ready.
 * Profile and PATH actions report a restored setting after persisting it.
 * Actions receive { migrationId }; a recovery caller can supply its change lock.
 *
 * checkpoint({ step, phase }) and filesystem probes are injectable for tests.
 * One invocation either recovers an existing attempt or starts a new one.
 */
export async function migrateHome({
  legacy: legacyLayout, current: currentLayout, programs, programFiles = [],
  actions, checkpoint = () => {}, filesystem = defaultFilesystem, changeLock = null,
}) {
  let change, releaseUse;
  const releaseExclusive = () => {
    releaseUse?.();
    releaseUse = null;
  };
  try {
    return await run();
  } catch (error) {
    return outcome("needs_attention", reasonFor(error, "journal"));
  } finally {
    releaseExclusive();
    if (!changeLock) change?.release();
  }

  async function run() {
    const withProgram = (layout, program) => program
      ? { ...layout, program, build: join(program, relative(layout.program, layout.build)) }
      : layout;
    const old = normalize(withProgram(legacyLayout, programs?.legacy));
    const next = normalize(withProgram(currentLayout, programs?.current));
    const legacy = old.paths;
    const current = next.paths;
    const recoveryDir = join(dirname(current.state), "hifabu-migration");
    const roots = [legacy.config, legacy.state, legacy.program, current.config, current.state, current.program, recoveryDir];
    if (roots.some((root, index) => roots.slice(index + 1).some((other) => contains(root, other) || contains(other, root)))) {
      return outcome("not_applicable", "新旧目录或恢复目录相互重叠，继续使用旧目录");
    }
    const journalFile = join(recoveryDir, "journal.json");
    const markerFile = join(recoveryDir, "complete.json");
    const location = [...roots, legacy.db, current.db, legacy.build, current.build];
    const initialCheck = () => checkSource(legacy, current, filesystem) ?? checkSpace(legacy, current, recoveryDir, filesystem);
    if (!missing(recoveryDir)) {
      const reason = initialCheck();
      if (reason) return outcome("not_applicable", reason);
    }

    if (changeLock) {
      if (!ownsMigrationLock(changeLock) || physicalName(changeLock.directory) !== recoveryDir) problem(messages.journal);
      change = changeLock;
    } else {
      prepareLockDirectory(recoveryDir);
      change = tryMigrationLock(recoveryDir);
    }
    if (!change) return outcome("needs_attention", messages.busy);
    await checkpoint({ step: "migrationLock", phase: "acquired" });

    let { journal, marker } = migrationState(recoveryDir);
    for (const record of [journal, marker].filter(Boolean)) {
      if (record.version !== 1 || JSON.stringify(record.location) !== JSON.stringify(location)) {
        return outcome("needs_attention", "这次提供的目录与已有迁移记录不一致");
      }
    }
    if (marker && !journal) return outcome("complete", null, marker.result);

    const existing = !!journal;
    if (!journal) {
      journal = { version: 1, id: randomUUID(), location, steps: {}, parents: [], copies: {}, originals: [], moves: [] };
    }
    const workspace = join(recoveryDir, "work-" + journal.id);
    const save = () => writeRecord(journalFile, journal);
    const point = (step, phase) => checkpoint({ step, phase });
    let active;
    const started = (step) => Object.hasOwn(journal.steps, step);
    async function step(name, perform, { repeat = false } = {}) {
      if (journal.steps[name] === "done" && !repeat) return;
      active = name;
      journal.steps[name] = "intent";
      save();
      await point(name, "intent");
      await perform(() => point(name, "partial"));
      await point(name, "executed");
      journal.steps[name] = "done";
      save();
      await point(name, "recorded");
    }

    function ensureParents(dir) {
      if (missing(dir)) {
        if (!missing(dir).isDirectory()) problem("新位置的上级路径不是普通目录");
        return;
      }
      ensureParents(dirname(dir));
      if (!journal.parents.includes(dir)) {
        journal.parents.push(dir);
        save();
      }
      try { makeDirectory(dir); } catch (error) {
        // The maker may create the current state root while we set up.
        if (error.code !== "EEXIST" || !missing(dir)?.isDirectory()) throw error;
      }
    }

    function stageFor(key) {
      return join(dirname(current[key]), ".home-migration-" + journal.id + "-" + key);
    }

    function publishCopy(key) {
      const dest = current[key];
      const staged = stageFor(key);
      if (missing(dest)) problem("新位置在迁移期间出现了同名文件");
      journal.copies[key] = identity(missing(staged));
      save();
      rename(staged, dest);
    }

    const context = { migrationId: journal.id };
    const system = (key, state, stepName, options) => converge(actions[key], state, stepName, { ...options, context });
    const checkDatabaseClosed = async () => {
      if (await actions.database.read() !== "closed") problem(messages.quiesce);
    };

    function moveLocation(move, restore) {
      const from = safePath(legacy.state, move.from);
      const to = safePath(current.state, move.to);
      const before = identity(missing(from));
      const after = identity(missing(to));
      if (before === move.id && !after) return { source: from, destination: to, needed: !restore };
      if (!before && after === move.id) return { source: to, destination: from, needed: restore };
      problem("同一项状态文件在新旧两边都存在、都找不到，或已经被替换，现场已保留");
    }

    async function clearJournal() {
      remove(journalFile);
      await point("migrationLock", "journal-removed");
    }

    async function rollback(errorReason, { deferred = false } = {}) {
      try {
        journal.rollbackReason ??= errorReason;
        save();
        if (journal.steps.restoreSettings !== "done" && started("copy")) {
          releaseUse ??= await waitForExclusiveHomeUse(change);
        }
        if (journal.steps.restoreSettings !== "done" && started("selfCheck")) {
          await step("stopNew", async (halfway) => {
            await system("currentService", "stopped", "stopNew", { recovering: true, always: true });
            await halfway();
          }, { repeat: true });
        }
        if (journal.steps.restoreSettings !== "done" && started("copy")) await step("restoreFiles", async (halfway) => {
          // Check the entire move plan before making any restorative changes.
          // A move can have happened without its result reaching the journal.
          const moves = journal.moves.map((move) => moveLocation(move, true));
          for (const key of ["config", "program", "db"]) {
            const actual = identity(missing(current[key]));
            if (journal.copies[key] && actual && actual !== journal.copies[key]) {
              problem("本次建立的新副本已被替换，现场已保留");
            }
          }
          for (const { source, destination, needed } of moves) {
            if (needed) rename(source, destination);
            else if (missing(source)) {
              // A crash between rename and the parent sync is also recoverable.
              sync(dirname(source), true);
              if (missing(dirname(destination))) sync(dirname(destination), true);
            }
          }
          await halfway();
          for (const item of journal.originals) {
            const original = safePath(workspace, item.backup);
            const oldFile = safePath(legacy.state, item.oldFile);
            const present = identity(missing(oldFile));
            if (present === item.before) {
              sync(dirname(oldFile), true);
              continue;
            }
            if (present !== item.after || identity(missing(original)) !== item.before) {
              problem("找不到可确认的状态文件原件，现场已保留");
            }
            rename(original, oldFile);
          }
          for (const key of ["db", "config", "program"]) {
            if (journal.copies[key] && identity(missing(current[key])) === journal.copies[key]) {
              if (key === "db") {
                // The unpublished database never needs its sidecars for recovery.
                for (const sidecar of sqliteFiles(current.db).slice(1)) remove(sidecar);
              }
              remove(current[key], key !== "db");
            }
            remove(stageFor(key), true);
            if (key === "db") {
              for (const sidecar of sqliteFiles(stageFor(key)).slice(1)) remove(sidecar);
            }
          }
          for (const dir of [...journal.parents].reverse()) {
            if (!(contains(current.state, dir) || Object.values(current).some((target) => contains(dir, target))) ||
              roots.includes(dir) && dir !== current.state) {
              problem(messages.journal);
            }
            if (missing(dir)?.isDirectory()) removeEmpty(dir);
          }
          remove(workspace, true);
          remove(markerFile + ".next");
        });
        await step("restoreSettings", async (halfway) => {
          if (started("profile") && journal.oldProfile === "legacy") {
            await system("profile", "legacy", "restoreSettings", { recovering: true });
          }
          if (started("selfCheck") && journal.oldPath) {
            await system("path", journal.oldPath, "restoreSettings", { recovering: true });
          }
          await halfway();
        });
        releaseExclusive();
        // A reboot can stop a service that a previous rollback restored.
        await step("restoreService", async (halfway) => {
          if (started("quiesce") && journal.oldService) {
            await system("legacyService", journal.oldService, "restoreService", { recovering: true });
          }
          await halfway();
          if (started("recovery")) await system("recovery", "absent", "restoreService", { recovering: true });
        }, { repeat: true });
        await clearJournal();
        return outcome("rolled_back", journal.rollbackReason, deferred ? { deferred: true } : {});
      } catch (error) {
        return outcome("needs_attention", reasonFor(error, active));
      }
    }

    async function finish(result) {
      try {
        if (journal.steps.usable !== "done") {
          releaseUse ??= await waitForExclusiveHomeUse(change);
          await step("usable", async () => {
            sync(recoveryDir, true);
            await point("usable", "marker-synced");
            const service = await actions.currentService.read(context);
            if (service !== "registered") {
              await system("currentService", "stopped", "stopNew", { recovering: true });
              await point("usable", "self-check-stopped");
              await system("currentService", "registered", "open", { recovering: true });
            }
            await point("usable", "registered");
          });
        }
        releaseExclusive();
        await step("open", async (halfway) => {
          if (await actions.legacyService.read() !== "stopped") problem("旧服务还在运行，新服务暂未开放");
          // After a reboot even a previously opened service may be down.
          await system("currentService", "business", "open", { recovering: true, halfway });
        }, { repeat: true });
      } catch (error) {
        return outcome("needs_attention", reasonFor(error, "open"), result);
      }
      try {
        await step("cleanup", async (halfway) => {
          for (const [key, plan] of Object.entries(journal.cleanup)) {
            const root = legacy[key];
            for (const [tail, stamp] of plan.leaves) {
              const info = checkedCopySource(root, join(root, tail));
              if (stamp === signature(info)) remove(join(root, tail));
            }
            emptyCleanup(root, plan);
          }
          await halfway();
          remove(workspace, true);
          await system("recovery", "absent", "cleanup", { recovering: true });
        });
        await clearJournal();
        return outcome("complete", null, result);
      } catch {
        return outcome("complete", messages.cleanup, { ...result, cleanupPending: true });
      }
    }

    if (marker) return finish(marker.result);
    if (existing) return rollback(messages.interrupted);

    try {
      let inapplicable;
      await step("check", async (halfway) => {
        inapplicable = checkSource(legacy, current, filesystem);
        await halfway();
        inapplicable ??= checkSpace(legacy, current, recoveryDir, filesystem);
      });
      if (inapplicable) {
        await clearJournal();
        return outcome("not_applicable", inapplicable);
      }

      await step("recovery", async (halfway) => {
        await system("recovery", "installed", "recovery", { halfway });
      });
      await step("quiesce", async (halfway) => {
        journal.oldService = await actions.legacyService.read();
        if (!["running", "stopped"].includes(journal.oldService)) {
          delete journal.oldService;
          problem(messages.quiesce);
        }
        save();
        await system("legacyService", "stopped", "quiesce");
        await halfway();
        await system("browsers", "stopped", "quiesce");
      });

      releaseUse = tryExclusiveHomeUse(change);
      if (!releaseUse) return rollback(messages.inUse, { deferred: true });
      active = "quiesce";
      if (await actions.legacyService.read() !== "stopped" || await actions.browsers.read() !== "stopped") {
        problem(messages.quiesce);
      }
      await checkDatabaseClosed();
      Object.assign(journal, statePlan(legacy, current));
      save();

      const { mappings, translateLink } = mappedPaths(legacy, current,
        { legacy: old.absolute, current: next.absolute }, journal.moves);
      const build = buildFiles(legacy, current);
      const copied = { config: new Map(), program: new Map() };
      if (build?.skippedStamp) copied.program.set(build.skip, build.skippedStamp);
      await step("copy", async (halfway) => {
        for (const key of ["program", "config"]) {
          if (missing(legacy[key])) {
            ensureParents(dirname(current[key]));
            copyTree(legacy[key], stageFor(key), current[key], translateLink, key === "program" ? build : null, copied[key]);
            publishCopy(key);
          }
          if (key === "program") await halfway();
        }
      });

      await step("database", async (halfway) => {
        ensureParents(current.state);
        makeDirectory(workspace);
        await checkDatabaseClosed();
        const copiedDatabase = await backupDatabase(legacy, join(workspace, "database-snapshot"),
          stageFor("db"), checkDatabaseClosed, halfway);
        publishCopy("db");
        const db = new DatabaseSync(current.db, { readOnly: true });
        try {
          const standard = homePathLayouts(legacyLayout.root).legacy.program;
          const cleanProgram = physicalName(resolve(standard)) === legacy.program;
          const program = cleanProgram ? [
            legacy.build, build?.skip, join(dirname(legacy.build), "release-manifest.json"),
            ...programFiles.map((file) => resolve(legacy.program, file)),
          ].filter((file) => file && !contains(join(legacy.program, "bin"), file)) : [];
          journal.cleanup = {
            program: cleanupPlan(legacy.program, program, copied.program),
            config: cleanupPlan(legacy.config, copiedConfigFiles(legacy, db), copied.config),
            state: cleanupPlan(legacy.state, sqliteFiles(legacy.db), copiedDatabase),
          };
          // The old state directory is shared with compatibility artifacts.
          journal.cleanup.state.dirs = [];
          save();
        } finally {
          db.close();
        }
        for (const file of sqliteFiles(join(workspace, "database-snapshot"))) remove(file);
      });

      await step("move", async (halfway) => {
        if (journal.moves.length === 0) await halfway();
        for (const [index, item] of journal.moves.entries()) {
          journal.moving = index;
          save();
          const { source, destination, needed } = moveLocation(item, false);
          if (!needed) problem("文件在开始搬迁前已不在旧位置");
          ensureParents(dirname(destination));
          rename(source, destination);
          if (index === 0) await halfway();
          journal.moved = index + 1;
          save();
        }
      });

      await step("rewrite", async (halfway) => {
        // SQLite and JSON replacements have independent durable progress.
        const db = new DatabaseSync(current.db);
        try {
          db.exec("PRAGMA synchronous = FULL");
          if (!migrateDatabasePaths(db, mappings).completed) problem(messages.rewrite);
        } finally {
          db.close();
        }
        syncFileMode(current.db, mode(missing(legacy.db)));
        journal.databaseRewritten = true;
        save();
        await halfway();

        const state = join(workspace, "state");
        const config = join(workspace, "config");
        makeDirectory(state);
        makeDirectory(config);
        const nextConfig = current.configFile;
        const projected = join(config, "config.json");
        let configTarget;
        if (missing(nextConfig)) {
          configTarget = realpathSync(nextConfig);
          if (!contains(current.config, configTarget) || !missing(configTarget)?.isFile()) problem(messages.rewrite);
          copyFile(configTarget, projected, missing(configTarget));
        }
        selectStateJson(current.state, state);
        const changed = [];
        const conversion = migrateJsonPaths({ configDir: config, stateDir: state, replace(staged, destination) {
          syncFileMode(staged, mode(missing(staged)));
          rename(staged, destination);
          changed.push(destination);
        } }, mappings);
        if (!conversion.completed) problem(messages.rewrite);

        for (const file of changed) {
          if (file === projected) {
            const tmp = join(current.config, ".home-migration-" + journal.id);
            copyFile(file, tmp, missing(file));
            rename(tmp, configTarget);
            continue;
          }
          const tail = relative(state, file);
          const item = journal.moves.find((entry) => contains(join(current.state, entry.to), join(current.state, tail)));
          if (!item) problem(messages.rewrite);
          const target = safePath(current.state, tail);
          const original = "original-" + journal.originals.length;
          const saved = join(workspace, original);
          const originalInfo = missing(target);
          if (!originalInfo?.isFile()) problem(messages.rewrite);
          // Keep the original inode, contents, and permissions. Only the new
          // file is ever written and it replaces the name, including if the
          // original shared an inode with something outside the moved tree.
          linkSync(target, saved);
          sync(saved);
          sync(workspace, true);
          journal.originals.push({
            oldFile: join(item.from, relative(join(current.state, item.to), target)),
            backup: original, before: identity(originalInfo), after: identity(missing(file)),
          });
          save();
          await point("rewrite-state", "intent");
          rename(file, target);
          await point("rewrite-state", "executed");
        }
      });

      await step("profile", async (halfway) => {
        journal.oldProfile = verifyProfile(await actions.profile.read());
        save();
        if (journal.oldProfile === "legacy") {
          try { await actions.profile.set("current"); } catch { /* Read the actual state below. */ }
        }
        await halfway();
        journal.profile = verifyProfile(await actions.profile.read());
      });

      await step("selfCheck", async (halfway) => {
        if (await actions.legacyService.read() !== "stopped") problem(messages.quiesce);
        await system("currentService", "self-check", "selfCheck");
        await halfway();
        journal.oldPath = await actions.path.read();
        if (!["legacy", "current", "both", "absent"].includes(journal.oldPath)) {
          delete journal.oldPath;
          problem("没能确认原来的命令路径设置");
        }
        save();
        await system("path", "current", "selfCheck");
        await system("selfCheck", "passed", "selfCheck", { always: true });
      });

      const result = {
        unmovedCount: journal.remaining,
        ...(journal.remaining ? { note: `旧目录有 ${journal.remaining} 项未确认归属的内容，仍保留在原处` } : {}),
        profile: journal.profile,
      };
      await step("commit", async (halfway) => {
        await writeRecord(markerFile, { version: 1, id: journal.id, location, result }, halfway,
          () => point("commit", "visible"));
      });
      return finish(result);
    } catch (error) {
      // This is also the recovery decision after interruption. A visible
      // marker may have been renamed even if syncing its directory failed.
      const { marker: committed } = migrationState(recoveryDir);
      if (committed) return finish(committed.result);
      return rollback(reasonFor(error, active));
    }
  }
}

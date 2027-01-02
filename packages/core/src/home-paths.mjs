// Resolve publisher paths before reading business config or opening SQLite.
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { atomicWriteSync } from "./atomic-file.mjs";
import { readEnv } from "./env.mjs";

export const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const currentName = "hifabu";
const legacyName = "versekit";
const legacyStem = "vk";
const selectedHomes = new Map();
const selectedPrograms = new Map();
const sharedLocks = new Map();
const exclusiveLocks = new Map();
const migrationLocks = new Map();
const retryMs = 50;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const makerDirectory = "maker";
// The POSIX source updater reads these literals to find the installed Node before it can import this module.
const legacyProgram = ".versekit";
const currentProgram = ".hifabu";

function entries(directory, { optional = false } = {}) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT" || (optional && err.code)) return [];
    throw err;
  }
}

/** Known files can stay readable in a directory that cannot be listed, so treat it as existing data. */
function hasLegacyData(layout) {
  try {
    return hasPublisherData(layout);
  } catch (err) {
    if (err.code === "EACCES" || err.code === "EPERM") return true;
    throw err;
  }
}

function dataLayout(root, name, fileStem) {
  const config = join(root, ".config", name);
  const state = join(root, ".local", "state", name);
  return {
    root,
    config,
    state,
    configFile: join(config, "config.json"),
    db: join(state, fileStem + ".db"),
    socket: join(state, fileStem + ".sock"),
    log: join(state, fileStem + ".log"),
    browserProfile: join(state, "browser"),
    credentials: join(config, "credentials"),
    serviceMeta: join(state, "service.json"),
    daemonReady: daemonReadyPath(join(state, fileStem + ".sock")),
  };
}

/** Describe both layouts for a caller-supplied home without selecting or probing either one. */
export function homePathLayouts(root) {
  const describe = (name, stem, directory, index) => {
    const program = join(root, directory);
    return { ...dataLayout(root, name, stem), program, build: buildPaths(join(program, "app"))[index] };
  };
  return {
    current: describe(currentName, currentName, currentProgram, 0),
    legacy: describe(legacyName, legacyStem, legacyProgram, 1),
  };
}

function hasPublisherData(layout, { ignoreMaker = false, optional = false } = {}) {
  return entries(layout.config, { optional }).length > 0 ||
    entries(layout.state, { optional }).some((entry) => !(ignoreMaker && entry.name === makerDirectory && entry.isDirectory()));
}

const homeRoot = (env) => readEnv("HIFABU_HOME", env) ?? homedir();
export const migrationDirectory = (root) => join(resolve(root), ".local", "state", "hifabu-migration");
const migrationError = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
const recordError = (cause) => migrationError("migration_record_unreadable", "迁移记录读不出来", cause);
const migrationId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const changeVariable = "HIFABU_CHANGE_ID";
const changeRecord = (directory) => join(directory, "owner.json");
const changeLost = () => migrationError("install_lock_lost", "安装或服务变更的持锁进程已退出，已停止改动");

export function withoutHomeChange(env = process.env) {
  const clean = { ...env };
  delete clean[changeVariable];
  delete clean.HIFABU_INSTALL_HANDOFF;
  delete clean.HIFABU_INSTALL_UPDATE_PID;
  return clean;
}

export const homeChangeId = (env = process.env) => env[changeVariable];

export function homeChangeEnv(change, env = process.env) {
  return { ...env, [changeVariable]: change.id };
}

function readRecord(file, isJournal) {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw recordError();
    let record;
    try {
      record = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      // Cleanup may remove the journal between lstat and open.
      if (isJournal && err.code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) return null;
      throw err;
    }
    if (record?.version !== 1 || typeof record.id !== "string" || !migrationId.test(record.id) ||
        !Array.isArray(record.location) || record.location.length !== 11 ||
        record.location.some((path) => typeof path !== "string" || !isAbsolute(path)) ||
        (isJournal ? !record.steps || typeof record.steps !== "object" || Array.isArray(record.steps) ||
          Object.values(record.steps).some((value) => value !== "intent" && value !== "done")
          : !record.result || typeof record.result !== "object" || Array.isArray(record.result))) throw recordError();
    return record;
  } catch (err) {
    if (err.code === "migration_record_unreadable") throw err;
    throw recordError(err);
  }
}

export function migrationState(directory = migrationDirectory(homeRoot(process.env))) {
  const journal = readRecord(join(directory, "journal.json"), true);
  const marker = readRecord(join(directory, "complete.json"), false);
  if (marker && journal && (marker.id !== journal.id || JSON.stringify(marker.location) !== JSON.stringify(journal.location))) {
    throw recordError();
  }
  return { directory, marker, journal };
}

function lockKey(directory) {
  let name;
  try {
    name = realpathSync.native(directory);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    const parent = dirname(directory);
    name = join(lockKey(parent), basename(directory));
  }
  return process.platform === "win32" ? name.toLowerCase() : name;
}

function prepareLockDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw recordError();
}

function sqliteLock(directory, filename, mode, { create = true, use = false } = {}) {
  const file = join(directory, filename);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw recordError();
  if (!info && !create) return undefined;
  const db = new DatabaseSync(file);
  try {
    if (create && process.platform !== "win32" && (!info || (info.mode & 0o777) !== 0o600)) chmodSync(file, 0o600);
    db.exec(`BEGIN ${mode}`);
    if (mode === "DEFERRED") db.prepare("SELECT count(*) FROM sqlite_master").get();
    if (use && db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") throw recordError();
    return db;
  } catch (err) {
    db.close();
    if ((err.errcode & 0xff) === 5) return null;
    throw err;
  }
}

/** Change and use locks are distinct. The change lock always comes first. */
export function tryMigrationLock(directory, { create = true, probe = false } = {}) {
  if (create) prepareLockDirectory(directory);
  const key = lockKey(directory);
  if (migrationLocks.has(key)) return null;
  const db = sqliteLock(directory, "migration.lock", "IMMEDIATE", { create });
  if (!db) return db;
  const id = randomUUID();
  try {
    if (!probe) atomicWriteSync(changeRecord(directory), JSON.stringify({ id, pid: process.pid }));
  } catch (err) {
    db.close();
    throw err;
  }
  const lock = {
    id,
    directory,
    release() {
      if (migrationLocks.get(key) !== lock) return;
      try {
        if (!probe) rmSync(changeRecord(directory), { force: true });
      } finally {
        db.close();
        migrationLocks.delete(key);
      }
    },
  };
  migrationLocks.set(key, lock);
  return lock;
}

export function assertHomeChange(env = process.env) {
  const directory = migrationDirectory(homeRoot(env));
  const id = homeChangeId(env);
  if (!id || !migrationId.test(id)) throw changeLost();
  const own = migrationLocks.get(lockKey(directory));
  if (own) {
    if (own.id !== id) throw changeLost();
    return own;
  }
  const checkOwner = () => {
    try {
      const owner = JSON.parse(readFileSync(changeRecord(directory), "utf8"));
      if (owner.id !== id || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw changeLost();
      process.kill(owner.pid, 0);
    } catch {
      throw changeLost();
    }
  };
  checkOwner();
  const available = tryMigrationLock(directory, { create: false, probe: true });
  available?.release();
  if (available !== null) throw changeLost();
  checkOwner();
  return { id, directory };
}

export async function acquireHomeChange(env = process.env, { log = (line) => process.stderr.write(line + "\n"), check = () => {} } = {}) {
  if (homeChangeId(env)) return { change: assertHomeChange(env), inherited: true, release() {} };
  const directory = migrationDirectory(homeRoot(env));
  let change = tryMigrationLock(directory);
  if (!change) {
    log("正在整理数据目录或变更安装，稍等");
    do {
      await wait(retryMs);
      check();
      change = tryMigrationLock(directory);
    } while (!change);
  }
  try {
    check();
    const state = migrationState(directory);
    if (state.journal) {
      const result = await recover(state, change);
      if (result?.reason && result.status !== "rolled_back") throw migrationError("migration_recovery_pending", result.reason);
      if (migrationState(directory).journal) throw migrationError("migration_recovery_pending", defaultRecovery().reason);
    }
    return { change, inherited: false, release: change.release };
  } catch (err) {
    change.release();
    throw err;
  }
}

export function changeNeedsHomeUse(env = process.env) {
  const root = resolve(homeRoot(env));
  const { journal, marker } = migrationState(migrationDirectory(root));
  const { legacy } = homePathLayouts(root);
  return Boolean(journal || (!marker && (hasLegacyData(legacy) || isDirectory(legacy.program))));
}

export function ownsMigrationLock(lock) {
  return typeof lock?.directory === "string" && migrationLocks.get(lockKey(lock.directory)) === lock;
}

export function tryExclusiveHomeUse(change) {
  if (!ownsMigrationLock(change)) throw new Error("必须先取得迁移锁");
  const { directory } = change;
  const key = lockKey(directory);
  if (sharedLocks.has(key) || exclusiveLocks.has(key)) return null;
  const db = sqliteLock(directory, "use.lock", "EXCLUSIVE", { use: true });
  if (!db) return null;
  function release() {
    if (exclusiveLocks.get(key) !== release) return;
    db.close();
    exclusiveLocks.delete(key);
    clearHomePathCache();
  }
  exclusiveLocks.set(key, release);
  return release;
}

export async function waitForExclusiveHomeUse(change) {
  let release;
  while (!(release = tryExclusiveHomeUse(change))) await wait(retryMs);
  return release;
}

/** A self-check only probes for the exclusive lock. It never creates or keeps a lock. */
export function homeUseIsExclusive(directory) {
  const key = lockKey(directory);
  if (exclusiveLocks.has(key)) return true;
  if (sharedLocks.has(key)) return false;
  const db = sqliteLock(directory, "use.lock", "DEFERRED", { create: false, use: true });
  db?.close();
  return db === null;
}

const defaultRecovery = () => ({ reason: "上次整理没有做完，正在等待恢复" });
let recover = defaultRecovery;

/** The callback runs with the change lock and no use lock. It may be called again. */
export function setHomeMigrationRecovery(fn = defaultRecovery) {
  recover = fn;
}

function needsRecovery({ marker, journal, directory }) {
  if (!journal) return false;
  if (marker) return journal.steps.usable !== "done";
  if (journal.steps.restoreSettings === "done" || !journal.steps.quiesce) return false;
  if (journal.steps.copy) return true;
  // A live runner is still quiescing. Never wait for the change lock here.
  const probe = tryMigrationLock(directory, { create: false, probe: true });
  probe?.release();
  return probe !== null;
}

function keepShared(key, entry) {
  entry.refs++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--entry.refs) return;
    entry.db.close();
    sharedLocks.delete(key);
    clearHomePathCache();
  };
}

function* takeHomeUse(env, { program = false } = {}) {
  const root = resolve(homeRoot(env));
  const directory = migrationDirectory(root);
  if (homeChangeId(env)) {
    assertHomeChange(env);
    return { waited: false, marker: migrationState(directory).marker, release() {} };
  }
  let waited = false;
  let announced = false;
  const unlocked = () => ({ waited, marker: null, release() {} });
  function pause() {
    if (!announced) process.stderr.write("正在整理数据目录，稍等\n");
    announced = true;
    waited = true;
  }
  for (;;) {
    const heldKey = sharedLocks.size ? lockKey(directory) : null;
    const held = sharedLocks.get(heldKey);
    if (held) return { waited, marker: held.marker, release: keepShared(heldKey, held) };
    // The records are interpreted under the lock. Only their presence is
    // needed to choose the fast path when no use lock is required.
    const journalFile = join(directory, "journal.json");
    if (!lstatSync(journalFile, { throwIfNoEntry: false })) {
      const marker = readRecord(join(directory, "complete.json"), false);
      if (!lstatSync(journalFile, { throwIfNoEntry: false })) {
        if (marker) return { ...unlocked(), marker };
        const legacy = dataLayout(root, legacyName, legacyStem);
        if (!hasLegacyData(legacy) && !(program && isDirectory(join(root, legacyProgram)))) {
          if (!lstatSync(journalFile, { throwIfNoEntry: false })) {
            return { ...unlocked(), marker: readRecord(join(directory, "complete.json"), false) };
          }
        }
      }
    }
    prepareLockDirectory(directory);
    const key = heldKey ?? lockKey(directory);
    const db = exclusiveLocks.has(key) ? null : sqliteLock(directory, "use.lock", "DEFERRED", { use: true });
    if (!db) {
      pause();
      yield;
      continue;
    }
    const entry = { db, refs: 0, marker: null };
    sharedLocks.set(key, entry);
    const release = keepShared(key, entry);
    try {
      const state = migrationState(directory);
      entry.marker = state.marker;
      if (state.marker && !state.journal) {
        release();
        return { ...unlocked(), marker: state.marker };
      }
      if (!needsRecovery(state)) return { waited, marker: state.marker, release };
    } catch (err) {
      release();
      throw err;
    }
    release();
    const change = tryMigrationLock(directory);
    if (!change) {
      pause();
      yield;
      continue;
    }
    try {
      const state = migrationState(directory);
      // Owning this lock proves nobody else is still in the quiesce step.
      if (state.journal && (state.marker ? state.journal.steps.usable !== "done"
        : state.journal.steps.quiesce && state.journal.steps.restoreSettings !== "done")) {
        const result = yield { state, change };
        if (result?.reason) throw migrationError("migration_recovery_pending", result.reason);
        waited = true;
      }
    } finally {
      change.release();
    }
  }
}

/** Synchronous callers such as config and SQLite can hold the same lease as async callers. */
export function acquireHomeUseSync(env = process.env, options) {
  const steps = takeHomeUse(env, options);
  let settling = false;
  try {
    let next = steps.next();
    while (!next.done) {
      let result;
      if (next.value) {
        result = recover(next.value.state, next.value.change);
        if (typeof result?.then === "function") {
          // Keep serialization until the async recovery settles.
          settling = true;
          const finish = () => steps.return();
          void Promise.resolve(result).then(finish, finish);
          throw migrationError("migration_recovery_pending", defaultRecovery().reason);
        }
      } else {
        if (exclusiveLocks.has(lockKey(migrationDirectory(homeRoot(env))))) {
          throw migrationError("migration_recovery_pending", defaultRecovery().reason);
        }
        Atomics.wait(sleeper, 0, 0, retryMs);
      }
      next = steps.next(result);
    }
    return next.value;
  } finally {
    if (!settling) steps.return();
  }
}

export async function acquireHomeUse(env = process.env, options) {
  const steps = takeHomeUse(env, options);
  try {
    let next = steps.next();
    while (!next.done) {
      const result = next.value ? await recover(next.value.state, next.value.change) : await wait(retryMs);
      next = steps.next(result);
    }
    return next.value;
  } finally {
    steps.return();
  }
}

export function clearHomePathCache() {
  selectedHomes.clear();
  selectedPrograms.clear();
}

/** Path selection is separate from authorization to read or write publisher data. */
export function homePaths(env = process.env) {
  const root = homeRoot(env);
  const resolved = resolve(root);
  const held = sharedLocks.size && sharedLocks.get(lockKey(migrationDirectory(root)));
  if (held && selectedHomes.has(resolved)) return selectedHomes.get(resolved);
  const current = dataLayout(resolved, currentName, currentName);
  const legacy = dataLayout(resolved, legacyName, legacyStem);
  const marker = held ? held.marker : migrationState(migrationDirectory(root)).marker;
  const useLegacy = !marker && hasLegacyData(legacy);
  const paths = Object.freeze({
    ...(useLegacy ? legacy : current),
    root,
    makerState: join(current.state, makerDirectory),
    conflict: useLegacy && hasPublisherData(current, { ignoreMaker: true, optional: true }),
  });
  if (held) selectedHomes.set(resolved, paths);
  return paths;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

function defaultProgramDirectory(home) {
  const held = sharedLocks.size && sharedLocks.has(lockKey(migrationDirectory(home)));
  if (held && selectedPrograms.has(home)) return selectedPrograms.get(home);
  const legacy = join(home, legacyProgram);
  const directory = isDirectory(legacy) ? legacy : join(home, currentProgram);
  if (held) selectedPrograms.set(home, directory);
  return directory;
}

export function programPaths(env = process.env, { runningApp = APP_ROOT } = {}) {
  const installedRoot = runningApp && basename(runningApp) === "app" ? resolve(runningApp) : null;
  const explicit = readEnv("HIFABU_PREFIX", env);
  const directory = migrationDirectory(homeRoot(env));
  const held = sharedLocks.size && sharedLocks.get(lockKey(directory));
  const marker = held ? held.marker : migrationState(directory).marker;
  const prefix = marker ? marker.location[5] : explicit ? resolve(explicit)
    : installedRoot ? dirname(installedRoot) : defaultProgramDirectory(homedir());
  const app = join(prefix, "app");
  let installed = installedRoot === app;
  if (installedRoot && (explicit || marker) && !installed) {
    // Node resolves the CLI entry point. An explicit prefix or a migration
    // marker can still use the original spelling (e.g. /tmp on macOS).
    try {
      installed = realpathSync(app) === realpathSync(installedRoot);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  return { prefix, app, node: join(prefix, "node"), bin: join(prefix, "bin"), installed };
}

export function buildPaths(app = APP_ROOT) {
  return [join(app, "." + currentName + "-build.json"), join(app, "." + legacyName + "-build.json")];
}

/** The installer has to find the old service before downloading its private Node. */
export function installerPathDefaults() {
  const relative = (path) => path.split(sep).join("/");
  const describe = (name, stem) => {
    const { config, state, serviceMeta, log } = dataLayout(".", name, stem);
    return { config: relative(config), state: relative(state), serviceMeta: relative(serviceMeta), log: relative(log) };
  };
  const [build, legacyBuild] = buildPaths(".").map((file) => basename(file));
  return {
    program: currentProgram,
    legacyProgram,
    current: describe(currentName, currentName),
    legacy: describe(legacyName, legacyStem),
    build,
    legacyBuild,
  };
}

export function daemonReadyPaths(root) {
  return [dataLayout(root, currentName, currentName).daemonReady, dataLayout(root, legacyName, legacyStem).daemonReady];
}

export function daemonReadyPath(socket) {
  const directory = dirname(socket);
  const standardNames = [currentName + ".sock", legacyStem + ".sock"];
  return standardNames.includes(basename(socket)) ? join(directory, "daemon.json") : `${socket}.json`;
}

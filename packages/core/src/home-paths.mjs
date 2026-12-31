// Resolve publisher paths before reading business config or opening SQLite.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "./env.mjs";

export const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const currentName = "hifabu";
const legacyName = "versekit";
const legacyStem = "vk";
const selectedHomes = new Map();
const selectedPrograms = new Map();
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

/** Keep every caller on the same layout for a given home throughout the process. */
export function homePaths(env = process.env) {
  const root = readEnv("HIFABU_HOME", env) ?? homedir();
  const resolved = resolve(root);
  if (!selectedHomes.has(resolved)) {
    const current = dataLayout(resolved, currentName, currentName);
    const legacy = dataLayout(resolved, legacyName, legacyStem);
    const useLegacy = hasLegacyData(legacy);
    const paths = useLegacy ? legacy : current;
    selectedHomes.set(resolved, Object.freeze({
      ...paths,
      root,
      makerState: join(current.state, makerDirectory),
      // The unselected layout is only inspected to show a notice. It cannot block the old installation.
      conflict: useLegacy && hasPublisherData(current, { ignoreMaker: true, optional: true }),
    }));
  }
  return selectedHomes.get(resolved);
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
  if (!selectedPrograms.has(home)) {
    const legacy = join(home, legacyProgram);
    selectedPrograms.set(home, isDirectory(legacy) ? legacy : join(home, currentProgram));
  }
  return selectedPrograms.get(home);
}

export function programPaths(env = process.env, { runningApp = APP_ROOT } = {}) {
  const installedRoot = runningApp && basename(runningApp) === "app" ? resolve(runningApp) : null;
  const explicit = readEnv("HIFABU_PREFIX", env);
  const prefix = explicit ? resolve(explicit) : installedRoot ? dirname(installedRoot) : defaultProgramDirectory(homedir());
  const app = join(prefix, "app");
  let installed = installedRoot === app;
  if (installedRoot && explicit && !installed) {
    // Node resolves symlinks in the CLI entry point, while the caller may use the
    // original spelling for the program prefix (e.g. /tmp on macOS).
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

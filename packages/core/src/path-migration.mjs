// The caller supplies the moved files, path mappings and exclusive access to both.
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { atomicWriteSync } from "./atomic-file.mjs";
import { relayAccountId } from "../../cloud/src/relay-control.mjs";
import { isVersionedDelivery } from "../../relay/src/delivery-v1.mjs";

class MigrationProblem extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const stripDrive = (path) => /^[a-z]:[\\/]/i.test(path) ? path.slice(2) : null;

function pathRewriters({ roots, files = [], platform }) {
  const windows = platform === "win32";
  const separator = (char) => char === "/" || (windows && char === "\\");
  const compare = windows ? (path) => path.replaceAll("\\", "/").toLowerCase() : (path) => path;
  const rules = (pairs) => pairs.map(({ from, to }) => ({ from, to, key: compare(from) }))
    .sort((a, b) => b.from.length - a.from.length);
  const exact = rules(files);
  const pathType = windows ? win32 : posix;
  const prefixes = rules(roots.map(({ from, to }) => {
    const trimmed = from.replace(windows ? /[\\/]+$/ : /\/+$/, "");
    const root = pathType.parse(from).root;
    return { from: trimmed.length < root.length ? root : trimmed, to };
  }));
  const tails = (pairs) => rules(pairs.flatMap(({ from, to }) => {
    const start = stripDrive(from);
    const end = stripDrive(to);
    return start && end ? [{ from: start, to: end }] : [];
  }));
  const tailsOfFiles = windows ? tails(exact) : [];
  const tailsOfRoots = windows ? tails(prefixes) : [];

  function rewrite(path, exactRules, prefixRules) {
    if (typeof path !== "string") return path;
    const file = exactRules.find(({ from, key }) => path.length === from.length && compare(path) === key);
    if (file) return file.to;
    for (const { from, to, key } of prefixRules) {
      if (compare(path.slice(0, from.length)) !== key) continue;
      const suffix = path.slice(from.length);
      if (!suffix) return to;
      if (!separator(suffix[0]) && !separator(from.at(-1))) continue;
      if (separator(to.at(-1))) return to + (separator(suffix[0]) ? suffix.slice(1) : suffix);
      return to + (separator(suffix[0]) ? suffix : from.at(-1) + suffix);
    }
    return path;
  }

  return {
    path(value, { allowDriveLess = false } = {}) {
      const next = rewrite(value, exact, prefixes);
      if (!windows || !allowDriveLess || next !== value || typeof value !== "string") return next;
      const { root } = win32.parse(value);
      return root === "/" || root === "\\" ? rewrite(value, tailsOfFiles, tailsOfRoots) : next;
    },
    tail: (value) => rewrite(value, tailsOfFiles, tailsOfRoots),
  };
}

const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value) && !JSON.isRawJSON(value);

function fields(value, rewrite, ...names) {
  if (!isRecord(value)) return;
  for (const name of names) {
    if (Object.hasOwn(value, name)) value[name] = rewrite(value[name]);
  }
}

function covers(value, rewrite) {
  fields(value, rewrite, "cover");
  if (!isRecord(value?.covers)) return;
  for (const [slot, path] of Object.entries(value.covers)) value.covers[slot] = rewrite(path);
}

const coverPlatforms = ["bilibili", "douyin", "shipinhao", "tiktok", "xiaohongshu", "youtube"];

function mediaMeta(value, rewrite) {
  covers(value, rewrite);
  for (const platform of coverPlatforms) fields(value?.[platform], rewrite, "cover");
  fields(value?.shipinhao, rewrite, "cover34", "cover43");
  fields(value?.tiktokApiVideo, rewrite, "asset");
}

function snapshot(value, rewrite) {
  covers(value, rewrite);
  fields(value, rewrite, "asset");
}

function publishOverrides(value, rewrite) {
  mediaMeta(value, rewrite);
  fields(value, rewrite, "tiktokConfirmedAsset");
  snapshot(value?.relayPublishedV1, rewrite);
  snapshot(value?.pendingEdit, rewrite);
  covers(value?.relayEditBaseV1, rewrite);
}

function deliveryRecord(record, rewrite) {
  const manifest = record?.manifest;
  if (!isRecord(manifest) || isVersionedDelivery(manifest)) return;
  // Windows resolves a drive-less legacy source on the receiving drive.
  // Keep it drive-less so it matches the same tail in relay.legacy-root.
  fields(manifest, (source) => rewrite(source, { allowDriveLess: true }), "source");
  // Legacy asset/cover references in the envelope are blob IDs. Version meta is passed through to core.
  for (const cut of Array.isArray(manifest.cuts) ? manifest.cuts : []) {
    for (const version of Array.isArray(cut?.versions) ? cut.versions : []) mediaMeta(version?.meta, rewrite);
  }
}

function pullRetries(state, rewrite) {
  if (!isRecord(state?.retries)) return;
  for (const retry of Object.values(state.retries)) deliveryRecord(retry?.delivery, rewrite);
}

function relayState(value, rewrite) {
  pullRetries(value, rewrite);
  if (isRecord(value?.pull_accounts)) {
    for (const state of Object.values(value.pull_accounts)) pullRetries(state, rewrite);
  }
  for (const job of Array.isArray(value?.push_jobs) ? value.push_jobs : []) {
    for (const file of Array.isArray(job?.files) ? job.files : []) fields(file, rewrite, "path");
    deliveryRecord(job, rewrite);
  }
}

function firstFrameFiles(value, rewrite) {
  if (!isRecord(value)) return;
  const entries = Object.entries(value).map(([path, record]) => [rewrite(path), record]);
  if (new Set(entries.map(([path]) => path)).size !== entries.length) throw new MigrationProblem("json_key_conflict");
  return Object.fromEntries(entries);
}

function parseRecord(text) {
  try {
    // Preserve number literals in unknown fields, including integers beyond JS precision.
    return JSON.parse(text, (_key, value, context) =>
      typeof value === "number" && JSON.stringify(value) !== context.source ? JSON.rawJSON(context.source) : value);
  } catch {
    throw new MigrationProblem("invalid_json");
  }
}

function rewriteJson(text, value, transform, rewrite) {
  let changed = false;
  const replacement = transform(value, (path, options) => {
    const next = rewrite(path, options);
    changed ||= next !== path;
    return next;
  });
  return changed ? JSON.stringify(replacement ?? value) : text;
}

const columns = {
  work: { asset_path: null, source: null, meta_json: mediaMeta },
  cut_version: { asset_path: null, meta_json: mediaMeta },
  publish: { overrides_json: publishOverrides },
  account: { credential_ref: null },
};
const metaRules = [
  ["relay.first_frame_files.", firstFrameFiles],
  ["relay.legacy-root.", (value, rewrite) => rewrite(value)],
  ["relay.publish_edit.", snapshot],
  ["relay.latest_publish_edit.", (value, rewrite) => mediaMeta(value?.latest?.versionMeta, rewrite)],
  ["relay.state", relayState],
];
const guards = { work: "trg_deleted_work_update", cut_version: "trg_deleted_work_version_update" };
const triggers = (db) => db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
const count = (changed, location) => { changed[location] = (changed[location] ?? 0) + 1; };

/**
 * Rewrite persisted paths on the supplied SQLite connection, in one write transaction.
 * Mappings are { platform, roots: [{from, to}], files: [{from, to}] }. File pairs are exact
 * absolute names and take precedence over roots. Use win32 for Windows data, even on a different host.
 * Results contain only committed counts and stable column/category names.
 */
export function migrateDatabasePaths(db, mappings) {
  const { path, tail } = pathRewriters(mappings);
  let began = false;
  let location = "database";
  const changed = {};
  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;
    const before = triggers(db);
    const savedGuards = new Map();
    const hasDeletions = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'work_deletion'").get();

    for (const [table, transforms] of Object.entries(columns)) {
      location = table;
      const available = new Set(db.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => name));
      const names = Object.keys(transforms).filter((name) => available.has(name));
      if (!names.length) continue;
      const workId = table === "cut_version" ? "(SELECT work_id FROM main.cut WHERE id = r.cut_id)" : "r.id";
      const deleted = guards[table] && hasDeletions
        ? `EXISTS(SELECT 1 FROM main.work_deletion WHERE work_id = ${workId})` : "0";
      const rows = db.prepare(`SELECT id, ${names.join(", ")}, ${deleted} AS deleted FROM main.${table} AS r`).all();
      for (const row of rows) {
        const updates = [];
        for (const name of names) {
          const previous = row[name];
          if (previous == null) continue;
          location = `${table}.${name}`;
          const transform = transforms[name];
          const next = transform ? rewriteJson(previous, parseRecord(previous), transform, path) : path(previous);
          if (next !== previous) updates.push([name, next]);
        }
        if (!updates.length) continue;
        location = updates.length === 1 ? `${table}.${updates[0][0]}` : table;
        if (row.deleted && !savedGuards.has(table)) {
          const guard = before.find(({ name }) => name === guards[table]);
          if (!guard) throw new MigrationProblem("trigger_check_failed");
          db.exec(`DROP TRIGGER main.${guard.name}`);
          savedGuards.set(table, guard.sql);
        }
        const statement = db.prepare(`UPDATE main.${table} SET ${updates.map(([name]) => `${name} = ?`).join(", ")} WHERE id = ?`);
        if (statement.run(...updates.map(([, next]) => next), row.id).changes !== 1) throw new MigrationProblem("update_failed");
        for (const [name] of updates) count(changed, `${table}.${name}`);
      }
    }

    for (const [key, transform] of metaRules) {
      location = `meta.value (${key.endsWith(".") ? key + "*" : key})`;
      const rows = db.prepare("SELECT key, value FROM main.meta WHERE key GLOB ?").all(key.endsWith(".") ? key + "*" : key);
      const update = db.prepare("UPDATE main.meta SET value = ? WHERE key = ?");
      for (const row of rows) {
        const next = rewriteJson(row.value, parseRecord(row.value), transform, key === "relay.legacy-root." ? tail : path);
        if (next === row.value) continue;
        if (update.run(next, row.key).changes !== 1) throw new MigrationProblem("update_failed");
        count(changed, location);
      }
    }

    location = "database";
    for (const sql of savedGuards.values()) db.exec(sql);
    if (JSON.stringify(triggers(db)) !== JSON.stringify(before)) throw new MigrationProblem("trigger_check_failed");
    if (db.prepare("PRAGMA main.foreign_key_check").get()) throw new MigrationProblem("foreign_key_check_failed");
    db.exec("COMMIT");
    return { completed: true, changed, issues: [] };
  } catch (error) {
    const code = error instanceof MigrationProblem ? error.code
      : [1555, 2067].includes(error.errcode) ? "unique_conflict" : "database_error";
    if (began && db.isTransaction !== false) {
      try {
        db.exec("ROLLBACK");
      } catch {
        return { completed: false, changed: {}, issues: [{ location, code }, { location: "database", code: "rollback_failed" }] };
      }
    }
    return { completed: false, changed: {}, issues: [{ location, code }] };
  }
}

function configRecord(value, rewrite) {
  fields(value, rewrite, "inboxDir");
  fields(value.relay, rewrite, "data_dir", "machine_public_key_file");
}

const daemonRecord = (value, rewrite) => fields(value, rewrite, "socket");
const taskReceipt = (value, rewrite) => fields(value, rewrite, "stopFile");

function contained(root, target) {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

// Resolve aliases above each declared directory (e.g. /var on macOS), but never
// let a symlink at the directory itself silently authorize an external tree.
function containmentRoot(directory) {
  const absolute = resolve(directory);
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

/**
 * Rewrite known JSON records under the supplied, possibly staged configDir and stateDir.
 * relayDir defaults to the local relay data directory under stateDir. The final target
 * of every file must remain within one of the mapped or staged directories.
 * Issue locations use zero-based, name-sorted indexes in collections, without paths or IDs.
 */
export function migrateJsonPaths({ configDir, stateDir, relayDir = join(stateDir, "relay"), replace = renameSync }, mappings) {
  const { path } = pathRewriters(mappings);
  const directories = [configDir, stateDir, ...mappings.roots.flatMap(({ from, to }) => [from, to])];
  const allowed = directories.filter(isAbsolute).map(containmentRoot);
  const changed = {};
  const issues = [];

  function inspect(file, directory) {
    if (!lstatSync(file, { throwIfNoEntry: false })) return null;
    const target = realpathSync(file);
    if (!allowed.some((root) => contained(root, target))) throw new MigrationProblem("external_file");
    const stat = statSync(target);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new MigrationProblem("unreadable_file");
    return { target, mode: stat.mode & 0o7777 };
  }

  function record(file, location, category, transform) {
    let target;
    let mode;
    let next;
    try {
      const info = inspect(file, false);
      if (!info) return;
      ({ target, mode } = info);
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(target));
      const value = parseRecord(text);
      if (!isRecord(value)) throw new MigrationProblem("invalid_json");
      next = rewriteJson(text, value, transform, path);
      if (next === text) return;
    } catch (error) {
      issues.push({ location, code: error instanceof MigrationProblem ? error.code : "unreadable_file" });
      return;
    }
    try {
      atomicWriteSync(target, next + "\n", {
        flush: true,
        staged: join(dirname(target), `.path-migration-${randomUUID()}.tmp`),
        replace(staged, destination) {
          chmodSync(staged, mode);
          replace(staged, destination);
        },
      });
      count(changed, category);
    } catch {
      issues.push({ location, code: "replace_failed" });
    }
  }

  function list(directory, location, select) {
    try {
      const info = inspect(directory, true);
      return info ? readdirSync(info.target, { withFileTypes: true }).filter(select).map(({ name }) => name).sort() : [];
    } catch (error) {
      issues.push({ location, code: error instanceof MigrationProblem ? error.code : "unreadable_file" });
      return [];
    }
  }

  record(join(configDir, "config.json"), "config.json", "config.json", configRecord);
  record(join(stateDir, "daemon.json"), "daemon.json", "daemon.json", daemonRecord);

  const tasks = join(stateDir, "tasks");
  const receiptCategory = "tasks/*.js.pid.json";
  for (const [i, name] of list(tasks, receiptCategory, ({ name }) => /^[0-9a-f]{24}\.js\.pid\.json$/.test(name)).entries()) {
    record(join(tasks, name), `tasks[${i}]`, receiptCategory, taskReceipt);
  }

  function deliveries(directory, location, category) {
    for (const [i, name] of list(directory, location, ({ name }) => name.endsWith(".json")).entries()) {
      record(join(directory, name), `${location}[${i}]`, category, deliveryRecord);
    }
  }
  function scopedDeliveries(directory, location, category, matchesScope) {
    const scopes = list(directory, location, (entry) =>
      matchesScope(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()));
    for (const [i, scope] of scopes.entries()) {
      deliveries(join(directory, scope, "deliveries"), `${location}[${i}]/deliveries`, category);
    }
  }
  deliveries(join(relayDir, "deliveries"), "relay/deliveries", "relay/deliveries", deliveryRecord);
  scopedDeliveries(relayDir, "relay", "relay/deliveries", (scope) => relayAccountId.test(scope));
  scopedDeliveries(join(stateDir, "inbox-relay"), "inbox-relay", "inbox-relay/deliveries", () => true);

  return { completed: issues.length === 0, changed, issues };
}

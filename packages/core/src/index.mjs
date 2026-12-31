// Core: paths, database, and the two things every other package needs — a handle and an id.
// Everything that writes goes through here; adapters and channels never touch the file directly.

import { acquireHomeUseSync, homePaths } from "./home-paths.mjs";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import { eventForTransition, isKnownEvent } from "./events.mjs";
import { CLICK_LEDGERS, publishClickLedger, publishSubmissionLedger, usesSubmissionLedger } from "./publish-flow.mjs";
import { backfillTimeSource } from "./time-source.mjs";
import { RETIRED_BILIBILI_AI_FOLLOWUP } from "./contract.mjs";
import { assertPublishNotDeleted, frozenDeliveryOverrides, inTransaction, installDeletionRebuildGuard, migrateAccountPosts, migrateDouyinPauses, migratePublishedEditBases, migrateRemovedAccountDrafts, migrateShipinhaoDrafts, recordPublishedPost, publishNotDeleted } from "./store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA = join(HERE, "schema.sql");

export const SCHEMA_VERSION = "1";

/** 旧作品补成片时的语言标记：升级前没有语言这个概念，不替人猜。 */
export const DEFAULT_LANGUAGE = "default";

/** All state lives under one root so a test can point it elsewhere. */
export function paths() {
  const { root, config, state, configFile, db, socket, log, browserProfile, credentials } = homePaths();
  return { root, config, state, configFile, db, socket, log, browserProfile, credentials };
}

export function ensureDirs() {
  const { release } = acquireHomeUseSync();
  try {
    const p = paths();
    for (const dir of [p.config, p.state, p.credentials]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      chmodSync(p.config, 0o700);
      chmodSync(p.credentials, 0o700);
    } catch {
      /* best effort on non-POSIX filesystems */
    }
    return p;
  } finally {
    release();
  }
}

// A cached SQLite connection keeps its lease even when no query is running.
const cache = new Map();

/**
 * Open the database.
 *
 * `readonly: true` must never create a file: `hifabu doctor` runs before `hifabu init` and a doctor run
 * that leaves an empty database behind would make `isInitialised()` lie forever after. So a
 * read-only open checks the file first and otherwise refuses with the sentence the person needs.
 */
export function open({ readonly = false } = {}) {
  const { release } = acquireHomeUseSync();
  let retained = false;
  try {
    const p = paths();
    const entry = cache.get(p.db);
    if (entry?.write) return entry.write;
    if (readonly && entry?.read) return entry.read;
    if (readonly) {
      if (!existsSync(p.db)) throw new Error("还没有初始化：先运行 hifabu init");
    } else {
      mkdirSync(dirname(p.db), { recursive: true, mode: 0o700 });
    }
    const conn = new DatabaseSync(p.db, { readOnly: readonly });
    const next = entry ?? { release };
    next[readonly ? "read" : "write"] = conn;
    if (!entry) {
      cache.set(p.db, next);
      retained = true;
    }
    return conn;
  } finally {
    if (!retained) release();
  }
}

/** Close cached connections (used by tests and by a clean daemon shutdown). */
export function close() {
  for (const entry of cache.values()) {
    for (const key of ["write", "read"]) {
      try {
        entry[key]?.close();
      } catch {
        /* already closed */
      }
    }
    entry.release();
  }
  cache.clear();
}

export function migrate() {
  const { release } = acquireHomeUseSync();
  try {
    return migrateSchema();
  } finally {
    release();
  }
}

function migrateSchema() {
  const p = ensureDirs();
  const conn = open();
  const [schema, accountPostsSchema] = readFileSync(SCHEMA, "utf8").split("-- account posts migration v1");
  try {
    conn.exec(schema);
  } catch (err) {
    // An older database may lack a column that a new index references; the second pass below
    // creates it once the column exists. Anything else is a real schema error.
    if (!/no such column/i.test(err.message)) throw err;
  }
  addMissingColumns(conn);
  conn.exec(schema); // 幂等：补齐第一遍因缺列而没建成的索引
  migratePublishDeletion(conn, schema);
  backfillCuts(conn);
  dropLegacyPublishUnique(conn);
  // An interrupted legacy rebuild must still be readable by publishers whose
  // rebuild code copies every existing column into its own older table shape.
  addMissingColumns(conn, DELIVERY_TIME_COLUMNS);
  backfillApprovedNow(conn);
  backfillTimeSource(conn);
  unsnapshotGenericCopy(conn);
  retireBilibiliFollowups();
  cancelQueuedXiaohongshuCollections();
  migrateDouyinPauses();
  migrateRemovedAccountDrafts();
  migrateShipinhaoDrafts();
  migratePublishedEditBases();
  migrateAccountPosts(conn, accountPostsSchema);
  conn.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(SCHEMA_VERSION);
  conn.prepare("INSERT INTO meta (key, value) VALUES ('installed_at', ?) ON CONFLICT(key) DO NOTHING").run(String(Date.now()));
  try {
    chmodSync(p.db, 0o600);
  } catch {
    /* ignore */
  }
  return p;
}

function migratePublishDeletion(conn, schema) {
  const trigger = schema.match(/CREATE TRIGGER IF NOT EXISTS trg_deleted_publish_state[^;]+; END;/)?.[0];
  if (!trigger) throw new Error("schema.sql 缺少平台稿删除保护");
  inTransaction(() => {
    if (conn.prepare("SELECT sql FROM sqlite_schema WHERE name = 'trg_deleted_publish_state'").get()?.sql !==
        trigger.replace(" IF NOT EXISTS", "").slice(0, -1)) {
      conn.exec("DROP TRIGGER IF EXISTS trg_deleted_publish_state");
      conn.exec(trigger);
    }
    // 旧记录仍有本地效力。旧库没有记录删除时的云端账号，不能用现在登录的账号补填。
    conn.exec("INSERT OR IGNORE INTO publish_deletion_push (publish_id) SELECT publish_id FROM publish_deletion");
    if (conn.prepare("SELECT 1 FROM publish_deletion LIMIT 1").get()) installDeletionRebuildGuard(conn);
    conn.exec(`UPDATE run SET state = 'canceled', lease_until = NULL, last_error = '这条平台稿已经删除'
      WHERE target_type = 'publish' AND NOT ${publishNotDeleted("target_id")}
        AND (kind IN ('publish', 'collect') AND state = 'queued' OR kind = 'publish' AND state = 'running')`);
  }, { immediate: true });
}

/** 已经挂着的 B 站字幕和 AI 声明提醒随升级关闭，保留历史记录。 */
function retireBilibiliFollowups() {
  open().prepare(
    `UPDATE followup SET state = 'waived', done_at = ?
      WHERE kind IN ('upload_captions', ?) AND state = 'open' AND publish_id IN (
        SELECT p.id FROM publish p JOIN account a ON a.id = p.account_id WHERE a.platform = 'bilibili'
      )`,
  ).run(Date.now(), RETIRED_BILIBILI_AI_FOLLOWUP);
}

// 旧 CLI 的 serve 入口仍用这个名字执行启动清理。
export { retireBilibiliFollowups as retireBilibiliCaptionFollowups };

/** 小红书指标采集暂停：升级时取消未领取的采集，保留任务记录。 */
export function cancelQueuedXiaohongshuCollections() {
  open().prepare(
    `UPDATE run SET state = 'canceled'
      WHERE kind = 'collect' AND target_type = 'publish' AND state = 'queued' AND target_id IN (
        SELECT p.id FROM publish p JOIN account a ON a.id = p.account_id WHERE a.platform = 'xiaohongshu'
      )`,
  ).run();
}

/** SQLite has no "ADD COLUMN IF NOT EXISTS"; keep re-runs cheap and idempotent. */
const COLUMNS = {
  run: { lane: "TEXT" },
  publish: {
    published_at: "INTEGER",
    cut_id: "TEXT REFERENCES cut(id)",
    version_id: "TEXT REFERENCES cut_version(id)",
    approved_now: "INTEGER NOT NULL DEFAULT 0 CHECK (approved_now IN (0, 1))",
    acked_at: "INTEGER",
    skipped_individually: "INTEGER NOT NULL DEFAULT 0 CHECK (skipped_individually IN (0, 1))",
    requested_at: "INTEGER",
    time_source: "TEXT",
  },
  work: { source: "TEXT" },
  cut: { rev: "INTEGER NOT NULL DEFAULT 0 CHECK (rev >= 0)" },
  cut_version: { edited_fields: "TEXT CHECK (edited_fields IS NULL OR json_valid(edited_fields))" },
  account: {
    last_checked_at: "INTEGER",
    group_id: "TEXT REFERENCES account_group(id)",
    removed_at: "INTEGER",
    platform_name: "TEXT",
    paused_until: "INTEGER",
    pause_reason: "TEXT",
  },
  command_audit: { idempotency_key: "TEXT" },
};

const DELIVERY_TIME_COLUMNS = {
  publish: {
    delivery_time_source: "TEXT CHECK (length(delivery_time_source) = 32 AND delivery_time_source NOT GLOB '*[^0-9a-f]*')",
    delivery_time_sequence: "INTEGER CHECK (delivery_time_sequence IS NULL OR (typeof(delivery_time_sequence) = 'integer' AND delivery_time_sequence BETWEEN 1 AND 9007199254740991))",
  },
};

function addMissingColumns(conn, columns = COLUMNS) {
  for (const [table, cols] of Object.entries(columns)) {
    const have = new Set(conn.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    // 表还不存在：第一遍 exec 在某个引用新列的索引处中断，后面的表没建出来。
    // 交给第二遍 exec 按 schema.sql 原样建（自带全部列），这里不能 ALTER 一张不存在的表。
    if (!have.size) continue;
    for (const [name, type] of Object.entries(cols)) {
      if (!have.has(name)) conn.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}

/**
 * 旧库升级：每个还没有成片的作品补一支成片 + 一个语言版本（素材取作品原来的那个文件），
 * 并把还没挂成片的平台稿挂上去。只处理「缺」的行，所以重复运行不会重复建成片。
 */
function backfillCuts(conn) {
  const now = Date.now();
  conn.exec("BEGIN");
  try {
    const orphans = conn.prepare("SELECT * FROM work w WHERE NOT EXISTS (SELECT 1 FROM cut c WHERE c.work_id = w.id)").all();
    for (const w of orphans) {
      const cutId = newId("cut");
      conn.prepare("INSERT INTO cut (id, work_id, title, position, created_at) VALUES (?,?,?,0,?)").run(cutId, w.id, w.title, w.created_at ?? now);
      conn
        .prepare("INSERT INTO cut_version (id, cut_id, language, asset_path, asset_sha, meta_json, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(newId("ver"), cutId, DEFAULT_LANGUAGE, w.asset_path, w.asset_sha ?? null, w.meta_json ?? null, w.created_at ?? now);
    }
    conn.exec(`UPDATE publish
                  SET cut_id = (SELECT c.id FROM cut c WHERE c.work_id = publish.work_id ORDER BY c.position, c.created_at LIMIT 1)
                WHERE cut_id IS NULL`);
    conn.exec(`UPDATE publish
                  SET version_id = (SELECT v.id FROM cut_version v WHERE v.cut_id = publish.cut_id ORDER BY v.rowid LIMIT 1)
                WHERE version_id IS NULL AND cut_id IS NOT NULL`);
    conn.exec("COMMIT");
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

// 同 store.COPY_ALIASES（store 依赖本文件，这里不能反向 import）。
const COPY_ALIAS = { "tiktok-api": "tiktok", xhs: "xiaohongshu", bili: "bilibili" };

/**
 * 旧版 plan.apply 把「通用 + 平台」合并后的文案整份抄进平台稿的 overrides.copy，之后改通用文案传不下去。
 * 现在平台稿只存「单独写的」字段（ACC-v3-edit-01）：这里把还没发的平台稿里「和通用文案一样、
 * 且入库时没给这个平台单独写」的字段去掉，让它们重新跟通用。幂等；已发出去的不动。
 */
function unsnapshotGenericCopy(conn) {
  const rows = conn
    .prepare(
      `SELECT p.id, p.overrides_json, a.platform, v.meta_json AS version_meta
         FROM publish p JOIN account a ON a.id = p.account_id JOIN cut_version v ON v.id = p.version_id
        WHERE p.overrides_json LIKE '%"copy"%'
          AND p.state IN ('pending_confirm','skipped','queued','notify_pending','draft_pending')`,
    )
    .all();
  for (const r of rows) {
    try {
      const ov = JSON.parse(r.overrides_json);
      const copy = JSON.parse(r.version_meta ?? "null")?.copy;
      if (!ov?.copy || !copy?.default) continue;
      const own = copy[COPY_ALIAS[r.platform] ?? r.platform] ?? {};
      let changed = false;
      for (const f of ["title", "body", "tags"]) {
        if (own[f] != null || ov.copy[f] == null) continue;
        if (JSON.stringify(ov.copy[f]) === JSON.stringify(copy.default[f])) {
          delete ov.copy[f];
          changed = true;
        }
      }
      if (!changed) continue;
      if (!Object.keys(ov.copy).length) delete ov.copy;
      conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(Object.keys(ov).length ? JSON.stringify(ov) : null, r.id);
    } catch {
      /* 解析不了的行原样保留 */
    }
  }
}

/**
 * 旧库的 publish 表带 UNIQUE(work_id, account_id)，装不下「同一个账号发一支长片和三支短片」。
 * SQLite 不能 DROP CONSTRAINT，只能重建：新表 → 拷数据 → 删旧表 → 改名，一个事务。
 *
 * 要点（SQLite 官方的 12 步法）：
 *  - foreign_keys 必须在事务外关掉，否则 DROP TABLE 会因 snapshot/followup 仍引用而失败；
 *  - 行原样拷贝（id 不变），snapshot / followup / run 引用的 publish id 因此不变；
 *  - 索引随表一起删，必须重建；
 *  - 触发器也随表一起删，必须在同一个事务里装回去：提交后再补，中断一次就没了保护（ACC-delete-07）；
 *  - 提交前 foreign_key_check，有违规就回滚，不留半成品。
 * 已经去掉约束的库直接返回，所以幂等。
 */
function dropLegacyPublishUnique(conn) {
  if (!hasLegacyPublishUnique(conn)) return;
  const create = readFileSync(SCHEMA, "utf8").match(/CREATE TABLE IF NOT EXISTS publish \([\s\S]*?\n\);/)?.[0];
  if (!create) throw new Error("schema.sql 里找不到 publish 表定义，无法迁移");
  const cols = conn.prepare("PRAGMA table_info(publish)").all().map((c) => c.name).join(", ");

  conn.exec("PRAGMA foreign_keys = OFF");
  try {
    conn.exec("BEGIN");
    try {
      // publish_deletion 上的触发器引用了 publish，不先摘下，改名会失败。
      const triggers = conn.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('publish', 'publish_deletion')").all();
      for (const { name } of triggers) conn.exec(`DROP TRIGGER ${name}`);
      conn.exec("DROP TABLE IF EXISTS publish_new");
      conn.exec(create.replace("CREATE TABLE IF NOT EXISTS publish (", "CREATE TABLE publish_new ("));
      conn.exec(`INSERT INTO publish_new (${cols}) SELECT ${cols} FROM publish`);
      conn.exec("DROP TABLE publish");
      conn.exec("ALTER TABLE publish_new RENAME TO publish");
      conn.exec("CREATE INDEX IF NOT EXISTS idx_publish_state ON publish(state, scheduled_at)");
      conn.exec("CREATE INDEX IF NOT EXISTS idx_publish_work_account ON publish(work_id, account_id)");
      conn.exec("CREATE INDEX IF NOT EXISTS idx_publish_effective_at ON publish(COALESCE(published_at, scheduled_at), id)");
      conn.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_cut_account ON publish(cut_id, account_id) WHERE cut_id IS NOT NULL");
      for (const { sql } of triggers) conn.exec(sql);
      const bad = conn.prepare("PRAGMA foreign_key_check").all();
      if (bad.length) throw new Error(`迁移 publish 表后外键检查失败（${bad.length} 处），已回滚`);
      conn.exec("COMMIT");
    } catch (err) {
      conn.exec("ROLLBACK");
      throw err;
    }
  } finally {
    conn.exec("PRAGMA foreign_keys = ON");
  }
}

/** Preserve the old calendar exclusions once, including publishes that have since changed state. */
function backfillApprovedNow(conn) {
  conn.exec("BEGIN IMMEDIATE");
  try {
    const migration = conn.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('backfilled_approved_now', '1')").run();
    if (migration.changes) {
      conn.exec(`UPDATE publish SET approved_now = 1
                  WHERE id IN (
                    SELECT publish_id FROM event
                     WHERE payload_json LIKE '%"reason":"approved_now_by_operator"%'
                  )`);
    }
    conn.exec("COMMIT");
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

function hasLegacyPublishUnique(conn) {
  for (const idx of conn.prepare("PRAGMA index_list(publish)").all()) {
    if (!idx.unique || idx.origin !== "u") continue; // origin 'u' = 表内 UNIQUE 约束；'c' 是我们自己建的索引
    const columns = conn.prepare(`PRAGMA index_info(${JSON.stringify(idx.name)})`).all().map((c) => c.name);
    if (columns.join(",") === "work_id,account_id") return true;
  }
  return false;
}

export function getMeta(key) {
  // A database file can exist without the schema (an interrupted init, a stray empty file). Ask
  // the schema first so this never creates a table, never throws `no such table`, and never turns
  // "not initialised" into "initialised" by accident.
  if (!isInitialised()) return null;
  return open({ readonly: true }).prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
}

/**
 * "Initialised" means the schema is there, not merely that a file exists. The old check let one
 * `hifabu doctor` (which used to open a writable connection) flip this to true on an empty database.
 */
export function isInitialised() {
  const { release } = acquireHomeUseSync();
  try {
    if (!existsSync(paths().db)) return false;
    try {
      const conn = open({ readonly: true });
      // Two service starters can open a WAL database while SQLite is recovering it.
      // Wait for that lock only during this probe, leaving the cached connection's timeout alone.
      const { timeout } = conn.prepare("PRAGMA busy_timeout").get();
      conn.exec(`PRAGMA busy_timeout = ${Math.max(timeout, 5000)}`);
      try {
        return Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get());
      } finally {
        conn.exec(`PRAGMA busy_timeout = ${timeout}`);
      }
    } catch (err) {
      if (err.code === "ERR_SQLITE_ERROR" && (err.errcode & 0xff) === 5) { // SQLITE_BUSY, including recovery
        throw Object.assign(new Error("数据库正忙，暂时无法确认是否已初始化", { cause: err }), { code: err.code });
      }
      return false;
    }
  } finally {
    release();
  }
}

// ------------------------------------------------------------------ ids

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function shortId(n = 10) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

export const newId = (prefix) => `${prefix}_${shortId()}`;

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// ------------------------------------------------------------------ events

/**
 * Every state change must leave an event (docs/ARCHITECTURE.md §4).
 * dedupeKey makes delivery idempotent — the same logical fact is never sent twice.
 */
export function emit({ type, severity = "info", publishId = null, payload = null, dedupeKey = null }) {
  // A typo'd event type used to land in the table and never be deliverable. The catalog is the
  // contract with the channels, so an unregistered type is a bug, not a row.
  if (!isKnownEvent(type)) throw new Error(`未登记的事件类型：${type}（见 core/src/events.mjs）`);
  const conn = open();
  const id = newId("evt");
  try {
    conn
      .prepare("INSERT INTO event (id, type, severity, publish_id, payload_json, dedupe_key, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, type, severity, publishId, payload ? JSON.stringify(payload) : null, dedupeKey, Date.now());
  } catch (err) {
    if (String(err.message).includes("UNIQUE")) return null; // already emitted
    throw err;
  }
  return id;
}

/**
 * Moves a publish row and records the fact. Throws on an unknown transition so a bad
 * code path fails loudly instead of writing a state nobody handles.
 */
export const MISSED_WHILE_LOGGED_OUT = "missed_while_logged_out";
export const WAITING_FOR_QUOTA_RESET = "waiting_for_quota_reset";
export const SHIPINHAO_PUBLIC_RECONFIRM = "shipinhao_public_reconfirm";
export const RESTORED_BY_OPERATOR = "restored_by_operator";
export const TIKTOK_APP_RECONFIRM = "tiktok_app_credentials_changed";
export const EGRESS_PASS_ENDED = "egress_pass_ended";

export const PUBLISH_TRANSITIONS = {
  queued: ["auto_running", "draft_running", "notify_pending", "failed", "canceled", "blocked", "pending_confirm"],
  auto_running: ["published", "published_limited", "draft_running", "notify_pending", "failed", "blocked", "canceled", "queued"],
  draft_running: ["draft_pending", "notify_pending", "failed", "blocked", "canceled"],
  draft_pending: ["published", "notify_pending", "failed", "canceled"],
  notify_pending: ["published", "failed", "canceled", "expired", "queued"],
  published: [],
  published_limited: ["published"],
  failed: ["queued", "notify_pending", "canceled"],
  blocked: ["queued", "canceled"],
  expired: ["queued", "canceled"],
  canceled: ["pending_confirm"],
  // 发布前人确认（#146，ACC-v2-confirm-*）。平台稿生成后先停在 pending_confirm；只有人确认的命令
  // （publish.approve / now / manual）能把它推进去，任何调度或队列代码都不会。
  pending_confirm: ["queued", "notify_pending", "skipped", "canceled"],
  // 「这支先不发」：以后还能再确认（直接确认、我自己发，或回到待确认）。
  skipped: ["pending_confirm", "queued", "notify_pending", "canceled"],
};

export function verifyEgressDeferral(row, lease) {
  const conn = open();
  const deny = () => Object.assign(new Error("当前任务的租约或投稿状态已变化，不能退回队列。"), { code: "egress_deferral_unsafe" });
  if (!conn.isTransaction || !lease?.id || !["queued", "auto_running", "draft_running"].includes(row.state) ||
      row.external_id != null || row.external_url != null || row.published_at != null || row.error_code === "result_unconfirmed") throw deny();
  const owned = conn.prepare(`SELECT 1 FROM run WHERE id=? AND target_id=? AND kind='publish'
     AND state='running' AND attempts=? AND heartbeat_at IS ? AND lease_until IS ?`)
    .get(lease.id, row.id, lease.attempts, lease.heartbeat_at, lease.lease_until);
  if (!owned) throw deny();
  const platform = conn.prepare("SELECT platform FROM account WHERE id=?").get(row.account_id)?.platform;
  if (!platform || (usesSubmissionLedger(platform) && publishSubmissionLedger(platform).hasPublishClick(row.id)) ||
      (Object.hasOwn(CLICK_LEDGERS, platform) && publishClickLedger(platform).hasPublishClick(row.id))) throw deny();
}

export function transitionPublish(publishId, to, { reason = null, patch = {}, input, screenshot, egressLease, checkedAttempt } = {}) {
  const conn = open();
  const row = conn.prepare("SELECT * FROM publish WHERE id = ?").get(publishId);
  if (!row) throw new Error(`没有这条发布：${publishId}`);
  assertPublishNotDeleted(row);
  const transitions = PUBLISH_TRANSITIONS[row.state] ?? [];
  let allowed = transitions;
  if (row.state === "queued") {
    const oldShipinhaoDraft = reason === SHIPINHAO_PUBLIC_RECONFIRM && row.mode === "draft" &&
      conn.prepare("SELECT platform FROM account WHERE id = ?").get(row.account_id)?.platform === "shipinhao";
    const rotatedTikTok = reason === TIKTOK_APP_RECONFIRM &&
      conn.prepare("SELECT platform FROM account WHERE id = ?").get(row.account_id)?.platform === "tiktok-api";
    if (reason !== MISSED_WHILE_LOGGED_OUT && !oldShipinhaoDraft && !rotatedTikTok) {
      allowed = transitions.filter((state) => state !== "pending_confirm");
    }
  }
  if (row.state === "auto_running" && (reason !== WAITING_FOR_QUOTA_RESET || row.error_code !== "quota" || row.external_id != null || row.published_at != null)) {
    allowed = transitions.filter((state) => state !== "queued");
  }
  if (to === "queued" && reason === EGRESS_PASS_ENDED) {
    if (!["auto_running", "draft_running"].includes(row.state)) {
      throw new Error(`非法状态迁移：${row.state} → ${to}（${reason}）`);
    }
    verifyEgressDeferral(row, egressLease);
    allowed = [...allowed, "queued"];
  }
  if (row.state === "canceled" && reason !== RESTORED_BY_OPERATOR) allowed = [];
  if (!allowed.includes(to)) {
    throw new Error(`非法状态迁移：${row.state} → ${to}（允许：${allowed.join(", ") || "无"}）`);
  }
  const fields = { ...patch, state: to, updated_at: Date.now() };
  if (row.state === "queued" && to === "auto_running" && row.error_code === "quota") {
    fields.error_code = null;
    fields.error_message = null;
  }
  if ((to === "published" || to === "published_limited") && row.state !== "published_limited") {
    const overrides = Object.hasOwn(fields, "overrides_json") ? fields.overrides_json : row.overrides_json;
    const frozen = frozenDeliveryOverrides(conn, row, overrides, input);
    if (frozen !== overrides) fields.overrides_json = frozen;
  }
  if (reason === "approved_now_by_operator") fields.approved_now = 1;
  const sets = Object.keys(fields).map((k) => `${k} = ?`).join(", ");
  conn.prepare(`UPDATE publish SET ${sets} WHERE id = ?`).run(...Object.values(fields), publishId);
  const event = eventForTransition(to);
  emit({
    type: event.type,
    severity: event.severity,
    publishId,
    payload: {
      from: row.state, to, reason,
      ...(checkedAttempt !== undefined ? { checkedAttempt } : {}),
      ...(to === "notify_pending" && reason === "result_unconfirmed" ? {
        message: fields.error_message,
        ...(screenshot ? { evidence: { screenshot } } : {}),
      } : {}),
      ...([SHIPINHAO_PUBLIC_RECONFIRM, TIKTOK_APP_RECONFIRM].includes(reason) && to === "pending_confirm" ? { error_code: reason, message: fields.error_message } : {}),
      ...(row.state === "canceled" && row.error_code === "result_unconfirmed" ? { restoredAfterUnconfirmed: true } : {}),
    },
    // 每次实际迁移都是独立事件。同一毫秒内重试并再次开始也必须留下两次记录。
  });
  if (to === "published" || to === "published_limited") recordPublishedPost(conn, publishId);
  return { from: row.state, to };
}

/** Enqueue work. One queued run per (kind, target) keeps retries from piling up. */
export function enqueue({ kind, targetType, targetId, lane = null, priority = 100, runAfter = null }) {
  const conn = open();
  if (targetType === "publish" && ["publish", "collect"].includes(kind)) {
    assertPublishNotDeleted({ id: targetId });
  }
  const existing = conn
    .prepare("SELECT id FROM run WHERE kind=? AND target_type=? AND target_id=? AND state IN ('queued','running')")
    .get(kind, targetType, targetId);
  if (existing) return existing.id;
  const id = newId("run");
  conn
    .prepare("INSERT INTO run (id, kind, target_type, target_id, lane, state, priority, run_after, created_at) VALUES (?,?,?,?,?, 'queued', ?,?,?)")
    .run(id, kind, targetType, targetId, lane, priority, runAfter, Date.now());
  return id;
}

export { randomUUID };
export { isRoute, resolveDomesticRoute } from "./network-route.mjs";
export { createTransport, NetworkTransportError } from "./network-transport.mjs";
export { loadRouteSalt } from "./route-salt.mjs";

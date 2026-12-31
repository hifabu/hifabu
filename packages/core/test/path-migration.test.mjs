import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { test } from "node:test";
import { close, migrate, open } from "../src/index.mjs";
import { homePathLayouts } from "../src/home-paths.mjs";
import { migrateDatabasePaths, migrateJsonPaths } from "../src/path-migration.mjs";
import { assertDeliveryWorkKept, deleteWork, deletedDeliveryWork, resolvePublishCopy, uploadState, upsertWork } from "../src/store.mjs";
import { createRelayUploadQueue } from "../../cli/src/relay-upload.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";

const noChanges = { completed: true, changed: {}, issues: [] };
const text = (file) => readFileSync(file, "utf8");
const json = (file) => JSON.parse(text(file));
const put = (file, data, options) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data, options);
};
const putJson = (file, value, options) => put(file, JSON.stringify(value), options);

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hifabu-path-migration-")));
  const { legacy, current } = homePathLayouts(root);
  assert.deepEqual(readdirSync(root), [], "describing both layouts does not select or create either");
  const previous = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = root;
  t.after(() => {
    close();
    if (previous === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  put(legacy.db, "");
  assert.equal(migrate().db, legacy.db);
  const pairs = (keys) => keys.map((key) => ({ from: legacy[key], to: current[key] }));
  const mappings = { platform: process.platform,
    roots: pairs(["config", "state", "program"]), files: pairs(["db", "log", "socket", "build"]) };
  return { root, legacy, current, db: open(), mappings, configDir: legacy.config, stateDir: legacy.state };
}

function work(source, asset, title = "episode", meta = undefined, relay = {}) {
  return upsertWork({ title, source, meta, cuts: [{ title, versions: [{ language: "zh", asset, meta }] }] }, relay);
}

function addPublish(db, workId, credential, overrides, error, state = "queued") {
  const { cutId, versionId } = db.prepare(`SELECT c.id AS cutId, v.id AS versionId FROM cut c
    JOIN cut_version v ON v.cut_id = c.id WHERE c.work_id = ?`).get(workId);
  db.prepare("INSERT INTO account (id, platform, handle, credential_ref, created_at) VALUES (?, 'tiktok-api', ?, ?, 1)")
    .run("private-account", "private-handle", credential);
  db.prepare(`INSERT INTO publish
    (id, work_id, account_id, cut_id, version_id, state, overrides_json, error_message, scheduled_at, approved_now, acked_at, created_at, updated_at)
    VALUES ('draft', ?, 'private-account', ?, ?, ?, ?, ?, 42, 1, 51, 1, 2)`)
    .run(workId, cutId, versionId, state, JSON.stringify(overrides), error);
  return { cutId, versionId };
}

const guardDefinitions = (db) => db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
const setMeta = (db, key, value) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
const metaOf = (db, key) => JSON.parse(db.prepare("SELECT value FROM meta WHERE key = ?").get(key).value);
const single = (db, table) => db.prepare(`SELECT * FROM ${table}`).get();
const tableRows = (db, tables) => Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));

test("ACC-brand-15 real database rewrites the allowlisted fields and preserves draft content and identity", (t) => {
  const { root, db, legacy, current, mappings } = fixture(t);
  const userAsset = join(root, "user-videos", "owned.mp4");
  const similar = join(legacy.state + "-backup", "cover.png");
  const title = join(legacy.program, "text, not a filename");
  function media(layout) {
    const cover = join(layout.state, "covers", "cover.jpg");
    return {
      title, body: title, tags: [title],
      cover, covers: { "3:4": cover, "4:3": similar },
      ...Object.fromEntries(["bilibili", "douyin", "tiktok", "xiaohongshu", "youtube"].map((name) => [name, { cover, title }])),
      shipinhao: { cover, cover34: cover, cover43: cover, body: title },
      tiktokApiVideo: { asset: join(layout.state, "first-frame.mp4"), firstFrameCover: true, sourceSha256: "content-digest" },
      unknown: { asset: title, cover: title, path: title },
    };
  }
  const original = work(legacy.config, legacy.db, title, media(legacy), { relay: true });
  const pending = (layout) => ({ asset: layout.program, cover: layout.log, covers: { "3:4": layout.socket }, title, deliveryId: "pending", at: 17 });
  function overrides(layout) {
    return { ...media(layout), tiktokConfirmedAsset: layout.socket, tiktokConfirmedFirstFrameCover: true,
      tiktok: { cover: layout.log, coverFrame: { timestampMs: 0, assetSha256: "content-digest" } },
      relayPublishedV1: { asset: layout.build, cover: layout.log, covers: { "3:4": layout.socket }, title, firstFrameCover: true },
      relayEditBaseV1: { cover: layout.log, body: title, covers: { "3:4": layout.socket } }, pendingEdit: pending(layout) };
  }
  const { cutId, versionId } = addPublish(db, original.id, join(legacy.credentials, "private.json"), overrides(legacy), title);
  db.prepare("UPDATE work SET asset_sha = 'asset-digest'").run();
  db.prepare("UPDATE cut_version SET asset_sha = 'asset-digest', edited_fields = '[\"body\"]'").run();
  db.prepare("INSERT INTO run (id, kind, target_type, target_id, last_error, created_at) VALUES ('run', 'publish', 'publish', 'draft', ?, 1)").run(title);
  db.prepare("INSERT INTO event (id, type, severity, payload_json, created_at) VALUES ('evt', 'history', 'warn', ?, 1)").run(JSON.stringify({ cover: legacy.log }));
  db.prepare("INSERT INTO command_audit (id, name, actor, origin, args_json, created_at) VALUES ('cmd', 'work.add', 'test', 'cli', ?, 1)").run(JSON.stringify({ asset: legacy.db }));

  const fileRecord = { scope: "private-scope", deliveryId: "original" };
  const frameKey = `relay.first_frame_files.${original.id}`;
  const pendingKey = "relay.publish_edit.draft.pending";
  const latestKey = "relay.latest_publish_edit.draft";
  setMeta(db, frameKey, { [legacy.db]: fileRecord, [userAsset]: fileRecord });
  setMeta(db, pendingKey, pending(legacy));
  const latest = (layout) => ({ latest: { versionMeta: media(layout), cutTitle: title, workTitle: title }, deliveryId: "later", stableDeliveryId: "pending", at: 81 });
  setMeta(db, latestKey, latest(legacy));
  const versionCopy = { versionMeta: { copy: { default: { title, body: title } }, title, body: title, tags: [title] } };
  setMeta(db, `relay.version_copy.${versionId}`, versionCopy);
  const failed = { id: "failure", title, reason: legacy.db, sent: 13 };
  const delivery = (layout) => ({ manifest: { source: layout.state, title, cuts: [{ versions: [{ asset: "blob:abc", meta: media(layout) }] }] } });
  const relayState = (layout) => ({
    push_jobs: [{ id: "job", files: [{ path: layout.db, sha256: "content-digest", size: 100, name: title }, { path: userAsset }],
      sent: 90, attempts: 3, updatedAt: 11, retryAt: 17, manifest: { schema: "hifabu.delivery/1", work: { title } } }],
    push_failures: [failed],
    retries: { unscoped: { delivery: delivery(layout), source: legacy.log } },
    pull_accounts: { secret: { retries: { scoped: { reported: true, delivery: delivery(layout) } } } },
  });
  setMeta(db, "relay.state", relayState(legacy));
  setMeta(db, "relay.delivery.receipt", { state: "failed", reason: legacy.db });

  const history = ["cut", "run", "event", "command_audit"];
  const historyBefore = tableRows(db, history);
  const copy = () => {
    const { title, body, tags, workTitle, cutTitle } = resolvePublishCopy("draft");
    return { title, body, tags, workTitle, cutTitle };
  };
  const copyBefore = copy();
  const draft = () => {
    const { overrides_json, ...fields } = single(db, "publish");
    return fields;
  };
  const draftBefore = draft();

  assert.deepEqual(migrateDatabasePaths(db, mappings), { completed: true, issues: [], changed: {
    "work.asset_path": 1, "work.source": 1, "work.meta_json": 1, "cut_version.asset_path": 1, "cut_version.meta_json": 1,
    "publish.overrides_json": 1, "account.credential_ref": 1, "meta.value (relay.first_frame_files.*)": 1,
    "meta.value (relay.publish_edit.*)": 1, "meta.value (relay.latest_publish_edit.*)": 1, "meta.value (relay.state)": 1,
  } });
  const saved = single(db, "work");
  assert.equal(saved.id, original.id);
  assert.equal(saved.title, title);
  assert.equal(saved.asset_path, current.db);
  assert.equal(saved.asset_sha, "asset-digest");
  assert.equal(saved.source, current.config);
  assert.deepEqual(JSON.parse(saved.meta_json), media(current));
  const version = single(db, "cut_version");
  assert.equal(version.id, versionId);
  assert.equal(version.cut_id, cutId);
  assert.equal(version.asset_path, current.db);
  assert.equal(version.asset_sha, "asset-digest");
  assert.equal(version.edited_fields, '["body"]');
  const { tiktokApiVideo: _unused, ...legacyVersionMeta } = media(current);
  assert.deepEqual(JSON.parse(version.meta_json), legacyVersionMeta);
  assert.deepEqual(JSON.parse(single(db, "publish").overrides_json), overrides(current));
  assert.equal(single(db, "account").credential_ref, join(current.credentials, "private.json"));
  assert.deepEqual(metaOf(db, frameKey), { [current.db]: fileRecord, [userAsset]: fileRecord });
  assert.deepEqual(metaOf(db, pendingKey), pending(current));
  assert.deepEqual(metaOf(db, latestKey), latest(current));
  assert.deepEqual(metaOf(db, `relay.version_copy.${versionId}`), versionCopy);
  assert.deepEqual(metaOf(db, "relay.state"), relayState(current));
  assert.deepEqual(metaOf(db, "relay.delivery.receipt"), { state: "failed", reason: legacy.db });
  assert.deepEqual(draft(), draftBefore);
  assert.deepEqual(copy(), copyBefore);
  assert.deepEqual(tableRows(db, history), historyBefore);
  assert.deepEqual(migrateDatabasePaths(db, mappings), noChanges);

  const redelivery = work(current.config, current.db, title, media(current), { relay: true });
  assert.equal(redelivery.id, original.id);
  assert.equal(redelivery.updated, true);
  assert.equal(db.prepare("SELECT count(*) AS n FROM work").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cut_version").get().n, 1);
  assert.equal(single(db, "cut_version").id, versionId);
  assert.equal(single(db, "publish").version_id, versionId);
});

test("ACC-brand-15 matches separator boundaries and POSIX case, with exact file renames", (t) => {
  const { db } = fixture(t);
  const from = "/old";
  const to = "/new";
  const paths = ["/old", "/old/", "/old/file", "/old-backup/file", "/OLD/file", "/user/file", "/old/vk.db", "/old/vk.db-extra"];
  for (const [i, asset] of paths.entries()) {
    db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?, 'episode', ?, 1)").run(String(i), asset);
  }
  const mappings = { platform: "linux", roots: [{ from, to }], files: [{ from: "/old/vk.db", to: "/new/hifabu.db" }] };
  assert.deepEqual(migrateDatabasePaths(db, mappings).changed, { "work.asset_path": 5 });
  assert.deepEqual(db.prepare("SELECT asset_path FROM work ORDER BY id").all().map((row) => row.asset_path),
    ["/new", "/new/", "/new/file", "/old-backup/file", "/OLD/file", "/user/file", "/new/hifabu.db", "/new/vk.db-extra"]);
});

test("ACC-brand-15 a versioned re-delivery keeps the work key and the first-frame video path resolves to the moved asset", (t) => {
  const { db, legacy, current, mappings } = fixture(t);
  const relay = { relay: true, deliveryKey: "edition-key", relayScope: "publisher-scope" };
  const video = (layout) => ({ asset: join(layout.state, "variant.mp4"), firstFrameCover: true, sha256: "same-content" });
  const first = work(null, legacy.db, "edition", { tiktokApiVideo: video(legacy) }, relay);
  const key = single(db, "relay_work_key");
  const versionId = single(db, "cut_version").id;

  assert.equal(migrateDatabasePaths(db, mappings).completed, true);
  assert.deepEqual(single(db, "relay_work_key"), key);
  assert.deepEqual(JSON.parse(single(db, "cut_version").meta_json), { tiktokApiVideo: video(current) });
  assert.equal(work(null, current.db, "edition", { tiktokApiVideo: video(current) }, relay).id, first.id);
  assert.equal(single(db, "cut_version").id, versionId);
  assert.equal(db.prepare("SELECT count(*) AS n FROM work").get().n, 1);
});

test("ACC-brand-15 deleted work and its versions are moved while deletion and publish protections remain active", (t) => {
  const { db, legacy, current, mappings } = fixture(t);
  const { id } = work(legacy.state, legacy.db, "deleted episode", { cover: legacy.log }, { relay: true });
  addPublish(db, id, legacy.configFile, { cover: legacy.log }, "historic error", "pending_confirm");
  const quote = deleteWork({ workId: id }).version;
  assert.equal(deleteWork({ workId: id, version: quote }).workRemoved, true);
  const before = guardDefinitions(db);
  const deletionTables = ["publish_deletion", "work_deletion", "relay_deleted_delivery", "relay_work_successor"];
  const deleted = tableRows(db, deletionTables);

  assert.equal(migrateDatabasePaths(db, mappings).completed, true);
  assert.equal(single(db, "work").source, current.state);
  assert.equal(single(db, "work").asset_path, current.db);
  assert.equal(single(db, "cut_version").asset_path, current.db);
  assert.deepEqual(JSON.parse(single(db, "work").meta_json), { cover: current.log });
  assert.deepEqual(JSON.parse(single(db, "cut_version").meta_json), { cover: current.log });
  assert.deepEqual(tableRows(db, deletionTables), deleted);
  assert.deepEqual(guardDefinitions(db), before);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.throws(() => db.exec("UPDATE work SET title = 'undeleted'"), /已经从发布机删除/);
  assert.throws(() => db.exec("UPDATE cut_version SET asset_path = 'replaced'"), /已经从发布机删除/);
  assert.throws(() => db.exec("UPDATE publish SET state = 'queued'"), /这条平台稿已经删除/);
  assert.throws(() => work(current.state, current.db, "deleted episode", undefined, { relay: true }),
    { code: "delivery_work_deleted" });
  assert.equal(db.prepare("SELECT count(*) AS n FROM work").get().n, 1);
  assert.deepEqual(migrateDatabasePaths(db, mappings), noChanges);
});

test("ACC-brand-15 Windows ignores root case and both separators, and a different drive still matches deleted work", (t) => {
  const { db } = fixture(t);
  const from = "C:\\Users\\Person\\Legacy";
  const to = "F:\\Users\\Person\\Current";
  const incomingSource = "c:\\users\\PERSON\\lEgAcY\\inbox\\episode";
  const asset = "c:/users/PERSON/legacy/Mixed\\Tail/clip.mp4";
  const oldTail = incomingSource.slice(2);
  db.prepare("INSERT INTO work (id, title, source, asset_path, created_at) VALUES ('w', 'episode', ?, ?, 1)").run(incomingSource, asset);
  db.prepare("INSERT INTO work_deletion (work_id, list_version, deleted_at) VALUES ('w', 'saved-confirmation', 2)").run();
  setMeta(db, "relay.legacy-root.w", oldTail);
  setMeta(db, "relay.legacy-root.marker", false);
  const mappings = { platform: "win32", roots: [{ from, to }], files: [] };

  assert.deepEqual(migrateDatabasePaths(db, mappings).changed,
    { "work.asset_path": 1, "work.source": 1, "meta.value (relay.legacy-root.*)": 1 });
  const newTail = to.slice(2) + "\\inbox\\episode";
  assert.equal(single(db, "work").source, "F:" + newTail);
  assert.equal(single(db, "work").asset_path, to + "/Mixed\\Tail/clip.mp4");
  assert.equal(metaOf(db, "relay.legacy-root.w"), newTail);
  assert.equal(metaOf(db, "relay.legacy-root.marker"), false);
  for (const drive of ["F:", "G:"]) {
    assert.equal(deletedDeliveryWork({ sourceKey: drive + newTail, title: "episode" }), "w");
  }
  assert.throws(() => db.prepare("INSERT INTO work (id, title, source, asset_path, created_at) VALUES ('dupe', 'episode', ?, ?, 1)")
    .run("G:" + newTail, asset), /已经从发布机删除/);
  assert.deepEqual(migrateDatabasePaths(db, mappings), noChanges);
});

test("ACC-brand-15 Windows legacy retries keep a drive-less source tied to the deleted work after migration", (t) => {
  const { configDir, stateDir, db } = fixture(t);
  const from = "F:\\Users\\Person\\.local\\state\\versekit";
  const to = "F:\\Users\\Person\\.local\\state\\hifabu";
  const mappings = { platform: "win32", roots: [{ from, to }] };
  const source = "/users/PERSON/.local/state/VERSEKIT/episode\\part";
  const inboxSource = "\\users\\PERSON\\.local\\state\\VERSEKIT\\episode/part";
  const original = win32.resolve("F:\\", source);
  const add = db.prepare("INSERT INTO work (id, title, source, asset_path, created_at) VALUES (?, 'episode', ?, 'clip.mp4', 1)");
  add.run("original", original);
  const version = deleteWork({ workId: "original" }).version;
  assert.equal(deleteWork({ workId: "original", version }).workRemoved, true);

  const delivery = (source) => ({ manifest: { source, title: "episode", body: inboxSource } });
  const unrelated = {
    otherDrive: "G:" + original.slice(2),
    relative: source.slice(1),
    networkShare: "/" + source,
    sibling: source.replace("VERSEKIT", "VERSEKIT-backup"),
  };
  const pullState = (source) => ({
    retries: { pending: { delivery: delivery(source) }, ...Object.fromEntries(
      Object.entries(unrelated).map(([key, value]) => [key, { delivery: delivery(value) }]),
    ) },
  });
  const pushJob = { id: "push-pending", sent: 12, ...delivery(source) };
  setMeta(db, "relay.state", {
    ...pullState(source),
    pull_accounts: { scoped: { retries: { pending: { delivery: delivery(inboxSource) } } } },
    push_jobs: [pushJob],
  });
  const files = [
    join(stateDir, "inbox-relay", "scope", "deliveries", "pending.json"),
    join(stateDir, "relay", "deliveries", "pending.json"),
    join(stateDir, "relay", "A".repeat(26), "deliveries", "pending.json"),
  ];
  for (const file of files) putJson(file, delivery(inboxSource));
  const config = { inboxDir: source };
  putJson(join(configDir, "config.json"), config);
  const identity = (drive, path) => ({ title: "episode", sourceKey: win32.resolve(drive + "\\", path) });
  assert.equal(deletedDeliveryWork(identity("G:", source)), "original");
  assert.equal(deletedDeliveryWork(identity("G:", inboxSource)), "original");

  assert.deepEqual(migrateDatabasePaths(db, mappings), { completed: true, issues: [], changed: {
    "work.source": 1, "meta.value (relay.legacy-root.*)": 1, "meta.value (relay.state)": 1,
  } });
  assert.deepEqual(migrateJsonPaths({ configDir, stateDir }, mappings),
    { completed: true, issues: [], changed: { "inbox-relay/deliveries": 1, "relay/deliveries": 2 } });
  const saved = metaOf(db, "relay.state");
  const stored = saved.retries.pending.delivery.manifest.source;
  const scoped = saved.pull_accounts.scoped.retries.pending.delivery.manifest.source;
  const fromFiles = files.map(json);
  assert.equal(stored, to.slice(2) + "/episode\\part");
  assert.equal(scoped, to.slice(2) + "\\episode/part");
  for (const record of fromFiles) assert.deepEqual(record, delivery(scoped));
  assert.deepEqual(saved.push_jobs, [{ ...pushJob, ...delivery(stored) }]);
  assert.deepEqual(saved.retries, pullState(stored).retries);
  assert.deepEqual(json(join(configDir, "config.json")), config);
  assert.equal(single(db, "work").source, win32.resolve(to, "episode/part"));
  const replays = [stored, scoped, saved.push_jobs[0].manifest.source, ...fromFiles.map(({ manifest }) => manifest.source)];
  for (const drive of ["F:", "G:"]) {
    for (const source of replays) {
      const retry = identity(drive, source);
      assert.equal(deletedDeliveryWork(retry), "original");
      assert.throws(() => assertDeliveryWorkKept(retry), { code: "delivery_work_deleted" });
      assert.throws(() => add.run("replay", retry.sourceKey), /已经从发布机删除/);
    }
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM work").get().n, 1);
  assert.deepEqual(migrateDatabasePaths(db, mappings), noChanges);
  assert.deepEqual(migrateJsonPaths({ configDir, stateDir }, mappings), noChanges);
});

test("ACC-brand-15 a legacy source without a drive updates the original live work on the same volume", (t) => {
  const { root, db, legacy, current, mappings } = fixture(t);
  const withoutDrive = (path) => path.replace(/^[a-z]:/i, "");
  const source = withoutDrive(join(legacy.state, "episode"));
  const cwd = process.cwd();
  // Windows resolves a drive-less source on the current drive. Use the state volume.
  process.chdir(root);
  try {
    const first = work(source, join(legacy.state, "clip.mp4"), "episode", undefined, { relay: true });
    const version = single(db, "cut_version");
    assert.equal(single(db, "work").source, join(legacy.state, "episode"));
    setMeta(db, "relay.state", { retries: { pending: { delivery: { manifest: { source, title: "episode" } } } } });

    assert.equal(migrateDatabasePaths(db, mappings).completed, true);
    const { manifest } = metaOf(db, "relay.state").retries.pending.delivery;
    assert.equal(manifest.source, withoutDrive(join(current.state, "episode")));
    const newAsset = join(current.state, "redelivery.mp4");
    const replay = work(manifest.source, newAsset, manifest.title, undefined, { relay: true });
    assert.equal(replay.id, first.id);
    assert.equal(replay.updated, true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM work").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM cut_version").get().n, 1);
    assert.equal(single(db, "cut_version").id, version.id);
    assert.equal(single(db, "cut_version").asset_path, newAsset);
  } finally {
    process.chdir(cwd);
  }
});

test("ACC-brand-15 real unique conflicts, malformed JSON, key collisions and late write failures roll back rows and guards", (t) => {
  const { db, legacy, current, mappings } = fixture(t);
  const { id } = work(legacy.state, legacy.db, "deleted");
  const quote = deleteWork({ workId: id }).version;
  deleteWork({ workId: id, version: quote });
  work(legacy.config, legacy.log, "live");
  const otherId = work(current.config, current.log, "live").id;
  const tables = ["work", "cut", "cut_version", "account", "publish", "meta", "work_deletion"];
  const beforeGuards = guardDefinitions(db);

  function rolledBack(code, location) {
    const before = tableRows(db, tables);
    assert.deepEqual(migrateDatabasePaths(db, mappings), { completed: false, changed: {}, issues: [{ location, code }] });
    assert.deepEqual(tableRows(db, tables), before);
    assert.deepEqual(guardDefinitions(db), beforeGuards);
    assert.throws(() => db.prepare("UPDATE work SET title = 'x' WHERE id = ?").run(id), /已经从发布机删除/);
  }

  rolledBack("unique_conflict", "work");
  db.prepare("UPDATE work SET title = 'different' WHERE id = ?").run(otherId);
  const frames = `relay.first_frame_files.${id}`;
  setMeta(db, frames, { [legacy.db]: { deliveryId: "old" }, [current.db]: { deliveryId: "current" } });
  rolledBack("json_key_conflict", "meta.value (relay.first_frame_files.*)");
  db.prepare("DELETE FROM meta WHERE key = ?").run(frames);
  db.prepare("INSERT INTO meta (key, value) VALUES ('relay.state', '{private-value')").run();
  rolledBack("invalid_json", "meta.value (relay.state)");
  db.exec("DELETE FROM meta WHERE key = 'relay.state'");
  db.prepare("INSERT INTO account (id, platform, handle, credential_ref, created_at) VALUES ('p', 'youtube', 'private-person', ?, 1)").run(legacy.configFile);
  db.exec(`CREATE TEMP TRIGGER fail_write BEFORE UPDATE OF credential_ref ON main.account
    BEGIN SELECT RAISE(ABORT, 'private-person'); END`);
  rolledBack("database_error", "account.credential_ref");
  db.exec("DROP TRIGGER temp.fail_write");
  assert.equal(migrateDatabasePaths(db, mappings).completed, true);
});

test("ACC-brand-15 database and staged JSON conversion can resume independently", (t) => {
  const { db, root, legacy, current, mappings } = fixture(t);
  const configDir = join(root, "staging", "config");
  const stateDir = join(root, "staging", "state");
  const staged = { configDir, stateDir };
  work(legacy.state, legacy.db);
  const configFile = join(configDir, "config.json");
  const config = (layout) => ({ inboxDir: layout.state,
    relay: { data_dir: layout.config, machine_public_key_file: layout.build, url: legacy.db, push_token: legacy.log },
    device: { name: legacy.state }, unrecognized: { inboxDir: legacy.state, cover: legacy.log } });
  put(configFile, JSON.stringify(config(legacy)).replace(/}$/, ',"larger_than_safe":9223372036854775807}'), { mode: 0o640 });
  const mode = statSync(configFile).mode;
  const inboxDelivery = join(stateDir, "inbox-relay", "account-identifier", "deliveries", "record.json");
  const relayDelivery = join(stateDir, "relay", "deliveries", "record.json");
  const scopedRelayDelivery = join(stateDir, "relay", "A".repeat(26), "deliveries", "record.json");
  const delivery = (layout) => ({ id: "record", manifest: { source: layout.state, title: legacy.state,
    cuts: [{ versions: [{ asset: "blob:hash", meta: { cover: layout.log, body: legacy.state } }] }] },
    blobs: [{ name: "source.mp4", sha256: "digest", size: 10 }], state: "downloaded" });
  putJson(inboxDelivery, delivery(legacy));
  putJson(relayDelivery, delivery(legacy));
  putJson(scopedRelayDelivery, delivery(legacy));
  const versioned = { manifest: { schema: "hifabu.delivery/1", work: { title: legacy.state } } };
  const versionedFile = join(dirname(inboxDelivery), "v1.json");
  putJson(versionedFile, versioned);
  const daemonFile = join(stateDir, "daemon.json");
  putJson(daemonFile, { pid: 9, socket: legacy.socket, started_at: 200 });
  const taskFile = join(stateDir, "tasks", "a".repeat(24) + ".js.pid.json");
  const stopFile = (layout) => join(layout.state, "tasks", "stop");
  putJson(taskFile, { pid: 10, stopFile: stopFile(legacy) });
  const inactiveFiles = ["inbox-publisher.json", "inbox.json", "service.json", join("relay-inbox", "payload.json")];
  for (const name of inactiveFiles) put(join(stateDir, name), "{untouched:" + legacy.state);

  const originalConfig = text(configFile);
  assert.equal(migrateDatabasePaths(db, mappings).completed, true);
  // Simulate interruption before the JSON step.
  assert.equal(text(configFile), originalConfig);
  assert.deepEqual(migrateDatabasePaths(db, mappings), noChanges);
  assert.deepEqual(migrateJsonPaths(staged, mappings), { completed: true, issues: [], changed: {
    "config.json": 1, "daemon.json": 1, "tasks/*.js.pid.json": 1, "relay/deliveries": 2, "inbox-relay/deliveries": 1,
  } });
  assert.deepEqual(json(configFile), { ...config(current), larger_than_safe: 9223372036854775807 });
  assert.match(text(configFile), /"larger_than_safe":9223372036854775807/);
  assert.equal(statSync(configFile).mode, mode);
  assert.deepEqual(json(inboxDelivery), delivery(current));
  assert.deepEqual(json(relayDelivery), delivery(current));
  assert.deepEqual(json(scopedRelayDelivery), delivery(current));
  assert.equal(text(versionedFile), JSON.stringify(versioned));
  assert.deepEqual(json(daemonFile), { pid: 9, socket: current.socket, started_at: 200 });
  assert.deepEqual(json(taskFile), { pid: 10, stopFile: stopFile(current) });
  for (const name of inactiveFiles) assert.equal(text(join(stateDir, name)), "{untouched:" + legacy.state);
  assert.deepEqual(migrateJsonPaths(staged, mappings), noChanges);
  assert.deepEqual(migrateDatabasePaths(db, mappings), noChanges);
});

test("ACC-brand-15 JSON damage and failed atomic replacement report incomplete and leave the originals intact", (t) => {
  const { mappings, legacy, current, configDir, stateDir } = fixture(t);
  const delivery = join(stateDir, "inbox-relay", "secret-scope", "deliveries", "broken.json");
  const config = legacy.configFile;
  const original = JSON.stringify({ inboxDir: legacy.state });
  put(config, original);
  put(delivery, '{"secret":');
  const daemon = join(stateDir, "daemon.json");
  putJson(daemon, { socket: legacy.socket });
  const result = migrateJsonPaths({ configDir, stateDir, replace(staged, target) {
    if (target === config) renameSync(staged, join(configDir, "absent", "config.json"));
    else renameSync(staged, target);
  } }, mappings);
  assert.deepEqual(result, { completed: false, changed: { "daemon.json": 1 }, issues: [
    { code: "replace_failed", location: "config.json" },
    { code: "invalid_json", location: "inbox-relay[0]/deliveries[0]" },
  ] });
  assert.equal(text(config), original);
  assert.equal(text(delivery), '{"secret":');
  assert.deepEqual(json(daemon), { socket: current.socket });
  assert.deepEqual(readdirSync(configDir).sort(), ["config.json", "credentials"]);
  putJson(delivery, { manifest: { source: legacy.state } });
  assert.deepEqual(migrateJsonPaths({ configDir, stateDir }, mappings),
    { completed: true, changed: { "config.json": 1, "inbox-relay/deliveries": 1 }, issues: [] });
  assert.deepEqual(json(config), { inboxDir: current.state });
  assert.deepEqual(json(delivery), { manifest: { source: current.state } });
});

test("ACC-brand-15 JSON symlinks preserve internal targets and never touch external targets", (t) => {
  const { root, configDir, stateDir, legacy, current, mappings } = fixture(t);
  const alias = join(stateDir, "inbox-relay", "private-alias");
  const target = join(configDir, "inside");
  const outside = join(root, "external");
  const config = { inboxDir: legacy.state };
  const oldDelivery = { manifest: { source: legacy.state } };
  let externalLink;
  let internalLink;
  if (process.platform === "win32") {
    // Junctions exercise resolution without needing Windows file-symlink privileges.
    putJson(join(target, "deliveries", "d.json"), oldDelivery);
    putJson(join(outside, "deliveries", "d.json"), oldDelivery);
    const escaped = join(stateDir, "inbox-relay", "external-alias");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(target, alias, "junction");
    symlinkSync(outside, escaped, "junction");
    internalLink = { link: alias, file: join(target, "deliveries", "d.json"), expected: { manifest: { source: current.state } } };
    externalLink = { link: escaped, file: join(outside, "deliveries", "d.json"), expected: oldDelivery };
  } else {
    const linked = join(target, "config-data");
    putJson(linked, config, { mode: 0o640 });
    symlinkSync(linked, legacy.configFile);
    const external = join(outside, "delivery-data");
    putJson(external, oldDelivery);
    const escaped = join(alias, "deliveries", "d.json");
    mkdirSync(dirname(escaped), { recursive: true });
    symlinkSync(external, escaped);
    internalLink = { link: legacy.configFile, file: linked, expected: { inboxDir: current.state } };
    externalLink = { link: escaped, file: external, expected: oldDelivery };
  }
  const internalBefore = readlinkSync(internalLink.link);
  const outsideBefore = readlinkSync(externalLink.link);
  const mode = statSync(internalLink.file).mode;
  const result = migrateJsonPaths({ configDir, stateDir }, mappings);
  assert.equal(result.completed, false);
  assert.deepEqual(result.issues, [{ code: "external_file", location: process.platform === "win32"
    ? "inbox-relay[0]/deliveries" : "inbox-relay[0]/deliveries[0]" }]);
  assert.deepEqual(json(internalLink.file), internalLink.expected);
  assert.equal(statSync(internalLink.file).mode, mode);
  assert.deepEqual(json(externalLink.file), externalLink.expected);
  assert.equal(readlinkSync(internalLink.link), internalBefore);
  assert.equal(readlinkSync(externalLink.link), outsideBefore);
  assert.ok(lstatSync(internalLink.link).isSymbolicLink());
  assert.ok(lstatSync(externalLink.link).isSymbolicLink());
});

test("ACC-brand-15 the real upload queue resumes a partial transfer using the migrated file path", async (t) => {
  const { root, db, legacy, current, mappings } = fixture(t);
  const dataDir = join(root, "local-test-relay");
  const server = createRelayServer({ dataDir, pushToken: "push-fixture", pullToken: "pull-fixture", freeBytes: () => 5e9 });
  const port = await server.listen({ port: 0, host: "127.0.0.1" });
  try {
    const url = `http://127.0.0.1:${port}`;
    const bytes = Buffer.from("first half and the rest of the media");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const part = 13;
    const route = `/v1/blobs/${sha256}`;
    const start = await fetch(`${url}${route}?offset=0&total=${bytes.length}`, {
      method: "PUT", body: bytes.subarray(0, part), headers: { authorization: "Bearer push-fixture" },
    });
    assert.equal(start.status, 202);
    assert.equal((await start.json()).received, part);

    const originalFile = join(legacy.state, "uploads", "file.mp4");
    const movedFile = join(current.state, "uploads", "file.mp4");
    put(movedFile, bytes);
    assert.equal(existsSync(originalFile), false);
    const transfers = [];
    const cfg = { url, accountId: "fixture", token({ method, path }) {
      if (method === "PUT") transfers.push(path);
      return "push-fixture";
    } };
    const queue = createRelayUploadQueue({ connection: () => cfg, state: uploadState, foreground: true });
    const id = "dl_0123456789abcdef";
    uploadState.putJob({ id, url, connectionKey: cfg.accountId, group: "test", sent: part, attempts: 2, retryAt: 0,
      manifest: { title: "episode" }, files: [{ name: "file.mp4", sha256, size: bytes.length, path: originalFile }] });
    const before = uploadState.jobs()[0];
    assert.deepEqual(migrateDatabasePaths(db, mappings).changed, { "meta.value (relay.state)": 1 });
    assert.deepEqual(queue.list(cfg), [{ ...before, queued: true, files: [{ ...before.files[0], path: movedFile }] }]);
    const result = await queue.flush(cfg, id);
    assert.equal(result.delivery?.id, id);
    assert.deepEqual(transfers, [`${route}?offset=${part}&total=${bytes.length}`]);
    assert.deepEqual(readFileSync(join(dataDir, "blobs", sha256)), bytes);
    assert.deepEqual(uploadState.jobs(), []);
  } finally {
    await server.close();
  }
});

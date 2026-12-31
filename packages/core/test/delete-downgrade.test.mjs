// 退回上一发布版：删掉的平台稿和作品不能被真实的旧程序恢复、发出或重新入库（ACC-delete-07）。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { extractOldRelease, runOld, useLegacyPublishTable } from "./old-release.mjs";

process.env.HIFABU_OFFLINE = "1";
const ROOT = mkdtempSync(join(tmpdir(), "vk-dd-"));

function legacyHome(name) {
  const home = join(ROOT, name);
  // Each downgrade starts from an existing legacy installation, so both binaries open the same database.
  const state = join(home, ".local", "state", "versekit");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "vk.db"), "", { flag: "a" });
  return home;
}

process.env.HIFABU_HOME = legacyHome("first");
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { createRelayServer, getDeliveryStatus, pushDelivery } = await import("../../relay/src/index.mjs");
const { deliveryFiles } = await import("../../relay/src/delivery-v1.mjs");

const OLD = join(ROOT, "old");
const DELETED = /已经(从发布机)?删除/;
const REFUSED = store.WORK_DELETED_IN_DATABASE;
const PUSH = "push-secret";
const PULL = "pull-secret";
const LEGACY_SOURCE = "/maker/ep1332";
const adapters = ["bilibili", "xiaohongshu", "youtube"].map((platform) => ({ platform, adapter: { ready: () => null } }));
const mk = () => createCoreHandlers({ adapters, log: () => {} });
const old = (home, body, args) => {
  core.close(); // 退回时新程序已经停了
  return runOld(OLD, home, body, args);
};
function useHome(name) {
  core.close();
  const home = legacyHome(name);
  process.env.HIFABU_HOME = home;
  assert.equal(core.paths().db, join(home, ".local", "state", "versekit", "vk.db"));
  core.migrate();
  return home;
}
function usePreDeliveryOrderPublishTable(conn) {
  // Only the historical fixture has this unique constraint. It predates the
  // delivery order columns; the real previous release still rebuilds it.
  conn.exec("ALTER TABLE publish DROP COLUMN delivery_time_source");
  conn.exec("ALTER TABLE publish DROP COLUMN delivery_time_sequence");
  useLegacyPublishTable(conn);
}
const count = (table) => core.open().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const counts = () => Object.fromEntries(["publish", "run", "event"].map((table) => [table, count(table)]));
const remove = (handlers, command, args) => handlers[command]({ ...args, version: handlers[command](args).version });
function video(name, bytes = name) {
  const path = join(ROOT, "src", name);
  mkdirSync(join(ROOT, "src"), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

before(() => extractOldRelease(OLD));
after(() => {
  core.close();
  rmSync(ROOT, { recursive: true, force: true });
});

test("ACC-delete-07 退回旧版后，删掉的平台稿不能恢复、确认、排队、领取；普通「不发了」照常能恢复；再升级记录都在", async () => {
  const home = useHome("first");
  const handlers = mk();
  const groupId = store.addGroup({ name: "退回组" }).id;
  const account = Object.fromEntries(["bilibili", "xiaohongshu", "youtube"].map((platform) =>
    [platform, store.addAccount({ platform, handle: `@${platform}`, groupId }).id]));
  const work = store.upsertWork({ title: "退回测试", source: video("a.mp4"), cuts: [{ title: "长片", versions: [{ language: "zh", asset: video("a.mp4") }] }] });
  const cutId = store.showWork(work.id).cuts[0].id;
  const deliveryOrder = { source: "a".repeat(32), sequence: 4 };
  const draft = (platform) => store.createPublish({
    workId: work.id, cutId, accountId: account[platform], mode: "auto", timeSource: "user",
    scheduledAt: Date.now() - 1000, deliveryOrder,
  }).id;
  const [deleted, canceled, waiting] = [draft("bilibili"), draft("xiaohongshu"), draft("youtube")];
  core.enqueue({ kind: "publish", targetType: "publish", targetId: deleted, lane: account.bilibili });
  core.transitionPublish(canceled, "canceled", { reason: "你选了不发了" });
  remove(handlers, "publish.delete", { publishId: deleted });
  const before = counts();

  const result = await old(home, `
    const { deleted, canceled, cutId } = args;
    const state = (id) => store.getPublish(id).state;
    const out = {};
    out.restore = await attempt(() => handlers["publish.restore"]({ publishId: deleted }));
    out.afterRestore = state(deleted);
    out.plain = await attempt(() => handlers["publish.restore"]({ publishId: canceled }));
    out.afterPlain = state(canceled);
    out.transition = await attempt(() => core.open().prepare("UPDATE publish SET state = 'queued' WHERE id = ?").run(deleted));
    out.enqueue = await attempt(() => core.enqueue({ kind: "publish", targetType: "publish", targetId: deleted, lane: null }));
    out.approve = await attempt(() => handlers["publish.approve"]({ cutId, when: "now" }));
    out.afterApprove = state(deleted);
    const claimed = [];
    const r = runner.createRunner({ handlers: { publish: async (run) => { claimed.push(run.target_id); } }, log: () => {} });
    for (let i = 0; i < 5; i++) await r.tick();
    r.stop();
    out.claimed = claimed;
    return out;
  `, { deleted, canceled, cutId });
  assert.equal(result.afterRestore, "canceled", `旧版恢复：${JSON.stringify(result.restore)}`);
  assert.match(result.restore.error, DELETED);
  assert.equal(result.afterPlain, "pending_confirm", "普通「不发了」在旧版里照常恢复");
  assert.match(result.transition.error, DELETED);
  assert.match(result.enqueue.error, DELETED);
  assert.ok(result.approve.ok, JSON.stringify(result.approve));
  assert.equal(result.afterApprove, "canceled");
  assert.ok(result.claimed.length > 0, "旧版确实领过任务");
  assert.ok(!result.claimed.includes(deleted));

  // 旧版重启一次还是一样，然后重新升级。
  const again = await old(home, `
    return { state: store.getPublish(args.deleted).state, restore: await attempt(() => handlers["publish.restore"]({ publishId: args.deleted })) };
  `, { deleted });
  assert.equal(again.state, "canceled");
  assert.match(again.restore.error, DELETED);
  core.migrate();
  assert.equal(store.isPublishDeleted(deleted), true);
  assert.equal(store.getPublish(deleted).state, "canceled");
  for (const id of [deleted, canceled, waiting]) {
    const { delivery_time_source, delivery_time_sequence } = store.getPublish(id);
    assert.deepEqual([delivery_time_source, delivery_time_sequence], [deliveryOrder.source, deliveryOrder.sequence]);
  }
  assert.notEqual(store.getPublish(waiting).state, "canceled");
  assert.throws(() => mk()["publish.restore"]({ publishId: deleted }), { code: "publish_deleted" });
  for (const [table, n] of Object.entries(before)) assert.ok(count(table) >= n, `${table} 不能变少`);
});

// 重建 publish 表时出事，然后不再打开新版，直接用旧版打开。
const REBUILD_FAILURES = {
  "删掉旧表后进程被杀": { kill: "DROP TABLE publish" },
  "改名后进程被杀": { kill: "ALTER TABLE publish_new" },
  "补建触发器失败": { fail: "CREATE TRIGGER trg_deleted_publish_state" },
  "刚提交完进程被杀": { kill: "COMMIT", committed: true },
};
for (const [i, [name, fault]] of Object.entries(REBUILD_FAILURES).entries()) {
  test(`ACC-delete-07 重建 publish 时${name}，直接用旧版打开，删掉的稿还是不能恢复`, async () => {
    const home = useHome(`rebuild-${i}`);
    const groupId = store.addGroup({ name: "重建组" }).id;
    const work = store.upsertWork({ title: "重建测试", source: video("r.mp4"), cuts: [{ title: "长片", versions: [{ language: "zh", asset: video("r.mp4") }] }] });
    const cutId = store.showWork(work.id).cuts[0].id;
    const [deleted, plain] = ["bilibili", "xiaohongshu"].map((platform) => store.createPublish({ workId: work.id, cutId, mode: "auto", timeSource: "user", scheduledAt: Date.now() + 1e7,
      accountId: store.addAccount({ platform, handle: `@${platform}`, groupId }).id }).id);
    core.transitionPublish(plain, "canceled", { reason: "你选了不发了" });
    remove(mk(), "publish.delete", { publishId: deleted });
    usePreDeliveryOrderPublishTable(core.open());
    core.close();

    const crashed = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      const core = await import(${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)});
      const { kill, fail } = ${JSON.stringify(fault)};
      const conn = core.open();
      const exec = conn.exec.bind(conn);
      let rebuilding = false;
      conn.exec = (sql) => {
        rebuilding ||= sql.includes("CREATE TABLE publish_new");
        if (rebuilding && fail && sql.startsWith(fail)) throw new Error("磁盘满了");
        exec(sql);
        if (rebuilding && kill && sql.startsWith(kill)) process.kill(process.pid, "SIGKILL");
      };
      core.migrate();
    `], { env: { ...process.env, HIFABU_HOME: home } }).then(() => null, (err) => err);
    assert.ok(crashed, "迁移确实中断了");
    if (fault.fail) assert.match(crashed.stderr, /磁盘满了/);

    const restore = `return { deleted: await attempt(() => handlers["publish.restore"]({ publishId: args.deleted })),
      raw: await attempt(() => core.open().prepare("UPDATE publish SET state = 'queued' WHERE id = ?").run(args.deleted)),
      state: store.getPublish(args.deleted).state, plain: await attempt(() => handlers["publish.restore"]({ publishId: args.plain })) };`;
    const check = (result) => {
      assert.match(result.deleted.error, DELETED);
      assert.match(result.raw.error, DELETED);
      assert.equal(result.state, "canceled");
      assert.equal(result.plain.ok?.state, "pending_confirm", JSON.stringify(result.plain));
    };
    if (fault.committed) return check(await old(home, restore, { deleted, plain }));

    // 旧版也会重建这张表。它不认识保护触发器，所以要让它整个退回、打不开，而不是丢掉保护继续跑。
    await assert.rejects(old(home, restore, { deleted, plain }), /trg_deleted_publish_rebuild/);
    const conn = core.open();
    assert.equal(conn.prepare("SELECT state FROM publish WHERE id = ?").get(deleted).state, "canceled");
    assert.throws(() => conn.prepare("UPDATE publish SET state = 'pending_confirm' WHERE id = ?").run(deleted), DELETED);
    // 新版重新打开就能做完迁移，之后退回旧版照常能用。
    core.migrate();
    assert.throws(() => mk()["publish.restore"]({ publishId: deleted }), { code: "publish_deleted" });
    check(await old(home, restore, { deleted, plain }));
  });
}

test("ACC-delete-07 没有删除记录的库，重建中断后照常能退回旧版", async () => {
  const home = useHome("rebuild-plain");
  usePreDeliveryOrderPublishTable(core.open());
  assert.equal(await old(home, "return 'ok';"), "ok");
});

test("ACC-arch-09: reopening after the historical rebuild resumes the delivery-order column migration", async () => {
  const home = useHome("rebuild-then-add-order");
  usePreDeliveryOrderPublishTable(core.open());
  assert.equal(await old(home, "return 'ok';"), "ok");
  const columns = () => core.open().prepare("PRAGMA table_info(publish)").all().map(({ name }) => name);
  assert.equal(columns().includes("delivery_time_source"), false);
  core.close();

  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    const core = await import(${JSON.stringify(new URL("../src/index.mjs", import.meta.url).href)});
    const conn = core.open();
    const exec = conn.exec.bind(conn);
    conn.exec = (sql) => {
      if (sql.startsWith("ALTER TABLE publish ADD COLUMN delivery_time_sequence")) throw new Error("injected interruption");
      exec(sql);
    };
    core.migrate();
  `], { env: { ...process.env, HIFABU_HOME: home } }), /injected interruption/);
  assert.equal(columns().includes("delivery_time_source"), true);
  assert.equal(columns().includes("delivery_time_sequence"), false);

  core.close();
  core.migrate();
  assert.ok(columns().includes("delivery_time_source"));
  assert.ok(columns().includes("delivery_time_sequence"));
});

const cut = (title, name, platforms) => {
  const bytes = `video ${name}`;
  video(name, bytes);
  return { title, language: "zh", ...(platforms ? { platforms } : {}),
    video: { name, sha256: createHash("sha256").update(bytes).digest("hex"), size: Buffer.byteLength(bytes) },
    copy: { default: { title, body: "正文", tags: ["测试"] } } };
};
const manifestV1 = (title, cuts) => ({
  schema: "hifabu.delivery/1", work: { key: "ep/1332", title, language: "zh" }, cuts, target: { group: "退回组" }, from: { client: "offline-fixture" },
});
const legacy = (title, cuts) => ({ manifest: {
  title, source: LEGACY_SOURCE, cuts: cuts.map((c) => ({ title: c.title, copy: { bilibili: { title: c.title, body: "正文", tags: ["测试"] } },
    versions: [{ language: "zh", asset: `blob:${c.video.sha256}` }] })),
}, files: cuts.map((c) => c.video) });

const first = () => [cut("长片", "long.mp4", ["bilibili"])];
const REDELIVERIES = {
  "同名成片更新": () => ["第一期", [cut("长片", "long-2.mp4", ["bilibili"])]],
  "改名重交": () => ["第一期（改名）", first()],
  "新增成片": () => ["第一期", [...first(), cut("短片", "short.mp4", ["bilibili"])]],
  "新增平台": () => ["第一期", [cut("长片", "long.mp4", ["bilibili", "youtube"])]],
  "仅更新素材而没有新平台稿": () => ["第一期", [{ ...cut("长片", "long-3.mp4", ["bilibili"]) }]],
  "原样重交": () => ["第一期", first()],
};

for (const [format, firstOnOld] of [["v1", false], ["旧清单", false], ["旧清单", true]]) {
  const variant = firstOnOld ? "旧清单由旧版首次入库，回退换盘" : format;
  test(`ACC-delete-07/13 整个作品删掉后退回旧版，再收到同一期不入库（${variant}）；重新升级后投递留在等待处理`, async (t) => {
    const home = useHome(firstOnOld ? "legacy-old-first" : format === "v1" ? "v1" : "legacy");
    const relay = createRelayServer({ dataDir: join(home, "cloud"), pushToken: PUSH, pullToken: PULL, freeBytes: () => 50 * 1024 ** 3 });
    const url = `http://127.0.0.1:${await relay.listen({ port: 0 })}`;
    t.after(() => relay.close());
    updateConfig({ relay: { url, pull_token: PULL } });
    const groupId = store.addGroup({ name: "退回组" }).id;
    for (const platform of ["bilibili", "youtube"]) store.addAccount({ platform, handle: `@${platform}`, groupId });
    const send = async (title, cuts) => {
      const { manifest, files } = format === "v1" ? { manifest: manifestV1(title, cuts), files: null } : legacy(title, cuts);
      return (await pushDelivery({ url, token: PUSH, group: "退回组", manifest,
        files: (files ?? deliveryFiles(manifest)).map((file) => ({ ...file, path: join(ROOT, "src", file.name) })) })).id;
    };
    const read = (id) => getDeliveryStatus({ url, token: PULL, id });
    const pullOld = (drive) => old(home, `
      if (args.drive) {
        const { default: path } = await import("node:path");
        const { syncBuiltinESMExports } = await import("node:module");
        const resolve = path.resolve;
        path.resolve = (...parts) => parts.length === 1 && parts[0] === args.source
          ? path.win32.resolve(args.drive + ":/", args.source) : resolve(...parts);
        syncBuiltinESMExports();
      }
      return handlers["relay.pull"]();
    `, { source: LEGACY_SOURCE, drive });

    const handlers = mk();
    const firstId = await send("第一期", first());
    const initial = firstOnOld ? await pullOld("C") : await handlers["relay.pull"]();
    assert.deepEqual(initial.ingested, [firstId]);
    if (firstOnOld) core.migrate();
    const { workId } = store.getRelayDelivery(firstId);
    if (firstOnOld) {
      assert.equal(store.getWork(workId).source, path.win32.resolve("C:/", LEGACY_SOURCE));
      assert.equal(core.open().prepare("SELECT 1 FROM meta WHERE key = ?").get(`relay.legacy-root.${workId}`), undefined);
    }
    const result = remove(handlers, "work.delete", { workId });
    assert.equal(result.workRemoved, true);
    const snapshot = () => ["work", "cut", "cut_version", "publish"].map((table) => core.open().prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = snapshot();

    if (format === "旧清单" && process.platform === "win32") {
      const { source } = before[0].find(({ id }) => id === workId);
      const otherDrive = (source[0].toUpperCase() === "Z" ? "Y" : "Z") + source.slice(1);
      // 两个盘符都不必存在：旧版接收旧清单后按归一化后的来源查库，不读制作机的路径。
      const guarded = await old(home, `
        return await attempt(() => store.upsertWork({
          source: args.source, title: "另一盘符重交",
          cuts: [{ title: "长片", versions: [{ language: "zh", asset: args.asset }] }],
        }, { relay: true }));
      `, { source: otherDrive, asset: video("long.mp4") });
      assert.equal(guarded.error, REFUSED);
    }

    const ids = [];
    for (const make of Object.values(REDELIVERIES)) ids.push(await send(...make()));
    const pulled = await pullOld(firstOnOld ? "D" : undefined);
    assert.deepEqual(pulled.ingested, [], "旧版一期都不能入库");
    core.migrate();
    assert.deepEqual(snapshot(), before, "旧版没有改动作品、成片、版本和平台稿");
    for (const [i, name] of Object.keys(REDELIVERIES).entries()) {
      const record = store.getRelayDelivery(ids[i]);
      assert.equal(record.state, "failed", name);
      assert.equal(record.reason, REFUSED, `${name}：旧版要说清楚原因`);
      const upstream = await read(ids[i]);
      assert.equal(upstream.state, "failed", name);
      assert.ok(upstream.manifest && upstream.blobs.length, `${name}：投递还在上游`);
    }
    await pullOld(firstOnOld ? "D" : undefined); // 旧版再启动一次

    core.migrate();
    if (firstOnOld) {
      // 只模拟清单来源在另一盘解析，素材路径仍访问测试的本地中转目录。
      const resolve = path.resolve;
      const shim = t.mock.method(path, "resolve", (...parts) => parts.length === 1 && parts[0] === LEGACY_SOURCE
        ? path.win32.resolve("D:/", LEGACY_SOURCE) : resolve(...parts));
      syncBuiltinESMExports();
      t.after(() => { shim.mock.restore(); syncBuiltinESMExports(); });
    }
    const upgraded = mk();
    assert.deepEqual((await upgraded["relay.pull"]()).ingested, []);
    const waiting = upgraded["relay.status"]().waiting;
    assert.deepEqual(waiting.map(({ id }) => id), [ids.at(-1)]);
    assert.ok(waiting.every(({ errorCode }) => errorCode === "delivery_work_deleted"));
    for (const id of ids.slice(0, -1)) assert.equal((await read(id)).error_code, "delivery_superseded");
    assert.equal((await read(ids.at(-1))).error_code, "delivery_work_deleted");
    await upgraded["relay.pull"]();
    assert.equal(upgraded["relay.status"]().waiting.length, 1);
    assert.deepEqual(snapshot(), before);
    assert.ok(Object.values(store.getRelayState().retries).every(({ delivery }) => delivery.manifest && delivery.blobs.length), "留在本机的投递内容完整");
    const { delivery } = store.getRelayState().retries[ids.at(-1)];
    assert.ok(delivery.manifest && delivery.blobs.length, "当前询问的投递内容完整留在本机");
  });
}

test("ACC-delete-07/18 旧触发器升级和 publish 重建后，真实旧版也不能改变已删除的发布或领取任务", async () => {
  const home = useHome("published-rebuild");
  const groupId = store.addGroup({ name: "已发布退回组" }).id;
  const work = store.upsertWork({ title: "已发布退回", source: video("published.mp4"),
    cuts: [{ title: "长片", versions: [{ language: "zh", asset: video("published.mp4") }] }] });
  const cutId = store.showWork(work.id).cuts[0].id;
  const accountId = store.addAccount({ platform: "bilibili", handle: "@published", groupId }).id;
  const draft = store.createPublish({ workId: work.id, cutId, accountId, mode: "auto", scheduledAt: Date.now() - 1000 });
  const publishId = draft.id;
  core.transitionPublish(publishId, "queued");
  core.transitionPublish(publishId, "auto_running");
  const publishedAt = Date.now() - 1000;
  const externalId = "BV1234567890";
  core.transitionPublish(publishId, "published_limited", { patch: { published_at: publishedAt, external_id: externalId } });
  const run = core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId, lane: accountId });
  const conn = core.open();

  // Model a database written before this upgrade, with a legacy trigger and a pre-existing record.
  conn.exec(`DROP TRIGGER trg_deleted_publish_state;
    DROP TRIGGER trg_deleted_publish_queue;
    DROP TRIGGER trg_publish_deletion_push;
    DROP TABLE publish_deletion_push;
    CREATE TRIGGER trg_deleted_publish_state BEFORE UPDATE OF state ON publish
    WHEN NEW.state != 'canceled' AND EXISTS (SELECT 1 FROM publish_deletion WHERE publish_id = NEW.id)
    BEGIN SELECT RAISE(ABORT, '这条平台稿已经删除，不能恢复或发布'); END;`);
  conn.prepare("INSERT INTO publish_deletion VALUES (?,?,?,?)").run(publishId, work.id, "historical", publishedAt + 1);
  usePreDeliveryOrderPublishTable(conn);
  core.migrate();
  assert.equal(core.open().prepare("SELECT state FROM run WHERE id=?").get(run).state, "canceled");
  assert.equal(core.open().prepare("SELECT cloud_account FROM publish_deletion_push WHERE publish_id=?").get(publishId).cloud_account, null);
  for (const state of ["canceled", "published", "queued"]) {
    assert.throws(() => core.open().prepare("UPDATE publish SET state=? WHERE id=?").run(state, publishId), DELETED);
  }
  const original = store.upsertWork({ title: "整件删除后退回", source: video("whole.mp4"),
    cuts: [{ title: "长片", versions: [{ language: "zh", asset: video("whole.mp4") }] }] });
  const cut = store.showWork(original.id).cuts[0];
  const sent = store.createPublish({ workId: original.id, cutId: cut.id, accountId, mode: "auto" }).id;
  core.transitionPublish(sent, "queued");
  core.transitionPublish(sent, "auto_running");
  core.transitionPublish(sent, "published_limited", { patch: { published_at: publishedAt, external_id: externalId } });
  assert.equal(remove(mk(), "publish.delete", { publishId: sent }).workRemoved, true);

  const downgrade = `
    const { publishId, accountId } = args;
    const db = core.open();
    const claimed = [];
    const r = runner.createRunner({ handlers: { publish: async (job) => { claimed.push(job.target_id); } }, log: () => {} });
    await r.tick();
    r.stop();
    return {
      claimed,
      restore: await attempt(() => handlers["publish.restore"]({ publishId })),
      retry: await attempt(() => handlers["publish.retry"]({ publishId })),
      release: await attempt(() => handlers["publish.release"]({ publishId })),
      enqueue: await attempt(() => core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId, lane: accountId })),
      cancel: await attempt(() => db.prepare("UPDATE publish SET state='canceled' WHERE id=?").run(publishId)),
      updateWork: await attempt(() => db.prepare("UPDATE work SET title='旧版更新' WHERE id=?").run(args.removedWork)),
      row: db.prepare("SELECT state, published_at, external_id FROM publish WHERE id=?").get(publishId),
    };
  `;
  for (const id of [publishId, sent, publishId, sent]) {
    const result = await old(home, downgrade, { publishId: id, accountId, removedWork: original.id });
    assert.deepEqual(result.claimed, []);
    assert.match(result.restore.error, /已经发出.*不能恢复/);
    assert.match(result.retry.error, /已经发布成功/);
    for (const action of ["release", "enqueue", "cancel"]) assert.match(result[action].error, DELETED, action);
    assert.match(result.updateWork.error, /已经从发布机删除/);
    assert.deepEqual(result.row, { state: "published_limited", published_at: publishedAt, external_id: externalId });
  }
  core.migrate();
  assert.equal(store.isPublishDeleted(publishId), true);
  assert.equal(store.isPublishDeleted(sent), true);
  assert.equal(store.isWorkDeleted(original.id), true);
  assert.deepEqual(store.listCalendarPublishes({ groupId }), []);
  assert.throws(() => mk()["publish.restore"]({ publishId }), { code: "publish_deleted" });
});

// 已删除的作品再收到同一期：发布机保留投递，等待带版本的本机决定。
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

process.env.HIFABU_OFFLINE = "1";
const ROOT = mkdtempSync(join(tmpdir(), "vk-dl-"));
process.env.HIFABU_HOME = join(ROOT, "start");
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { findCommand, MAKER_COMMANDS } = await import("../src/commands.mjs");
const { createPublisherInbox } = await import("../src/publisher-inbox.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { createRelayServer, getDeliveryStatus, pushDelivery, reportState } = await import("../../relay/src/index.mjs");
const { deliveryFiles } = await import("../../relay/src/delivery-v1.mjs");
const { deliveryStatusView } = await import("../../relay/src/status.mjs");

const PUSH = "push-secret";
const PULL = "pull-secret";
const GROUP = "收件组";
const freeBytes = () => 50 * 1024 ** 3;
const adapters = ["bilibili", "youtube"].map((platform) => ({ platform, adapter: { ready: () => null } }));
const mk = () => createCoreHandlers({ adapters, log: () => {} });
const remove = (handlers, name, args) => handlers[name]({ ...args, version: handlers[name](args).version });
const answer = ({ id, action: { workId, version } }) => ({ id, workId, version });
after(() => {
  core.close();
  rmSync(ROOT, { recursive: true, force: true });
});

function manifest(title = "第一期", names = ["long.mp4"]) {
  mkdirSync(join(ROOT, "src"), { recursive: true });
  return {
    schema: "hifabu.delivery/1", work: { key: "ep/1", title, language: "zh" },
    cuts: names.map((name) => {
      const bytes = `video ${name}`;
      writeFileSync(join(ROOT, "src", name), bytes);
      return { title: name, language: "zh", platforms: ["bilibili", "youtube"],
        video: { name, sha256: createHash("sha256").update(bytes).digest("hex"), size: Buffer.byteLength(bytes) },
        copy: { default: { title: name, body: "正文", tags: ["测试"] } } };
    }),
    target: { group: GROUP }, from: { client: "offline-fixture" },
  };
}
async function fixture(t, name) {
  core.close();
  const home = join(ROOT, name);
  process.env.HIFABU_HOME = home;
  core.migrate();
  const dataDir = join(home, "cloud");
  const relay = createRelayServer({ dataDir, pushToken: PUSH, pullToken: PULL, freeBytes });
  const url = `http://127.0.0.1:${await relay.listen({ port: 0 })}`;
  t.after(() => relay.close());
  updateConfig({ relay: { url, pull_token: PULL } });
  const groupId = store.addGroup({ name: GROUP }).id;
  for (const { platform } of adapters) store.addAccount({ platform, handle: `@${platform}`, groupId });
  const send = async (m = manifest(), target = { url, token: PUSH }, files = deliveryFiles(m)) => {
    return (await pushDelivery({ ...target, group: GROUP, manifest: m,
      files: files.map((file) => ({ ...file, path: join(ROOT, "src", file.name) })) })).id;
  };
  const handlers = mk();
  const id = await send();
  assert.deepEqual((await handlers["relay.pull"]()).ingested, [id]);
  return { home, url, dataDir, groupId, send, handlers, initialId: id, workId: store.getRelayDelivery(id).workId,
    read: (id) => getDeliveryStatus({ url, token: PULL, id }) };
}
const snapshot = () => ["work", "cut", "cut_version", "publish"].map((table) => core.open().prepare(`SELECT * FROM ${table} ORDER BY id`).all());

test("ACC-delete-06/11、ACC-iface-02 首次收到的顺序决定询问，收下生成全新编号，后续正常更新", async (t) => {
  const f = await fixture(t, "accept");
  const beforeDelete = await f.send(manifest("删除前已交"));
  const originals = await Promise.all([f.initialId, beforeDelete].map(f.read));
  remove(f.handlers, "work.delete", { workId: f.workId });
  const originalRows = snapshot();
  const afterDelete = await f.send(manifest("删除后新交"));
  const replay = await f.read(afterDelete);
  const fetchNormally = globalThis.fetch;
  let showOlder = false;
  const list = t.mock.method(globalThis, "fetch", async (input, init) => {
    const response = await fetchNormally(input, init);
    if (new URL(input).origin !== f.url || !new URL(input).pathname.endsWith("/deliveries/pull")) return response;
    const body = await response.json();
    const deliveries = body.deliveries.filter(({ id }) => id !== beforeDelete);
    return Response.json({ ...body, deliveries: [...deliveries, originals[0], ...(showOlder ? [originals[1], replay] : [])] });
  });
  await f.handlers["relay.pull"]();
  const [first] = f.handlers["relay.status"]().waiting;
  assert.equal(first.id, afterDelete);
  showOlder = true;
  await f.handlers["relay.pull"]();
  const [current] = f.handlers["relay.status"]().waiting;
  assert.equal(current.id, beforeDelete);
  assert.equal((await f.read(afterDelete)).error_code, "delivery_superseded");
  assert.equal(store.getRelayDelivery(f.initialId).workId, f.workId);
  assert.deepEqual(snapshot(), originalRows);
  await assert.rejects(f.handlers["relay.accept"](answer(first)), { code: "delivery_question_stale" });
  assert.throws(() => f.handlers["relay.decline"]({ ...answer(current), workId: "work_other" }), { code: "delivery_question_stale" });

  const daemon = await startDaemon({ handlers: f.handlers, port: 0, offline: true, runQueue: false });
  const cli = (...args) => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url)), "relay", ...args]);
  let accepted;
  try {
    const { id, workId, version } = answer(current);
    for (const name of ["relay.accept", "relay.decline"]) {
      const def = findCommand(name);
      assert.equal(def.permission, "local");
      assert.equal(def.localOnly, true);
      assert.equal(def.remote, false);
      assert.equal(def.card, null);
      assert.deepEqual(def.roles, ["executor"]);
      assert.ok(!MAKER_COMMANDS.some((command) => command.name === name));
    }
    const { stdout } = await cli("status", "--human");
    assert.ok(stdout.includes(`hifabu relay accept ${id} ${workId} ${version}`));
    assert.ok(stdout.includes(`hifabu relay decline ${id} ${workId} ${version}`));
    const path = findCommand("relay.accept").http.path.replace(":id", id);
    const [response, repeated] = await Promise.all([
      fetch(`http://127.0.0.1:${daemon.port}${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workId, version }),
      }).then((res) => res.json()),
      cli("accept", id, workId, version, "--json").then(({ stdout }) => JSON.parse(stdout)),
    ]);
    assert.deepEqual(response, { ok: true, ...repeated });
    accepted = repeated;
    assert.throws(() => f.handlers["relay.decline"](answer(current)), { code: "delivery_question_answered" });
  } finally {
    await daemon.close();
  }
  assert.notEqual(accepted.workId, f.workId);
  for (const [i, rows] of snapshot().entries()) {
    assert.deepEqual(rows.filter((row) => originalRows[i].some(({ id }) => id === row.id)), originalRows[i]);
    assert.equal(rows.length, originalRows[i].length * 2);
  }
  assert.ok(accepted.summary.drafts.length && accepted.summary.drafts.every(({ publishId }) => store.getPublish(publishId).state === "pending_confirm"));
  await f.handlers["relay.pull"]();
  assert.deepEqual(f.handlers["relay.status"]().waiting, []);
  assert.equal((await f.read(beforeDelete)).summary.workId, accepted.workId);
  list.mock.restore();
  const latest = await f.send(manifest("重新收下之后正常更新"));
  assert.deepEqual((await f.handlers["relay.pull"]()).ingested, [latest]);
  assert.equal((await f.read(latest)).summary.workId, accepted.workId);
  assert.equal(store.getWork(accepted.workId).title, "重新收下之后正常更新");
});

test("ACC-delete-11、ACC-iface-05 旧清单按 source 询问并切换到新作品，保留原来的路径和编号", async (t) => {
  const f = await fixture(t, "legacy-accept");
  const source = join(f.home, "maker", "episode");
  const sendLegacy = (title, name) => {
    const { video } = manifest(title, [name]).cuts[0];
    const legacy = { title, source, cuts: [{ title: "长片", versions: [{ language: "zh", asset: `blob:${video.sha256}` }] }] };
    return f.send(legacy, undefined, [video]);
  };
  const initial = await sendLegacy("旧清单", "old.mp4");
  await f.handlers["relay.pull"]();
  const { workId } = store.getRelayDelivery(initial);
  remove(f.handlers, "work.delete", { workId });
  const before = store.getWork(workId);
  const id = await sendLegacy("改过标题的旧清单", "new.mp4");
  await f.handlers["relay.pull"]();
  const [question] = f.handlers["relay.status"]().waiting;
  assert.deepEqual([question.id, question.action.workId], [id, workId]);
  const accepted = await f.handlers["relay.accept"](answer(question));
  assert.notEqual(accepted.workId, workId);
  assert.deepEqual(store.getWork(workId), before);
  await f.handlers["relay.pull"]();
  const next = await sendLegacy("之后继续更新", "newer.mp4");
  assert.deepEqual((await f.handlers["relay.pull"]()).ingested, [next]);
  assert.equal(store.getRelayDelivery(next).workId, accepted.workId);
});

test("ACC-delete-13 上游明确已收或缺失才结束询问，迟到的旧答复不会盖掉较新的询问", async (t) => {
  const f = await fixture(t, "resolve");
  remove(f.handlers, "work.delete", { workId: f.workId });
  const before = snapshot();
  const id = await f.send();
  await f.handlers["relay.pull"]();
  const [original] = f.handlers["relay.status"]().waiting;
  const fetchNormally = globalThis.fetch;
  let upstream = () => Response.json({ id }, { status: 200 });
  const route = `/v1/deliveries/${id}`;
  const inspect = t.mock.method(globalThis, "fetch", (input, init) =>
    new URL(input).pathname === route ? upstream() : fetchNormally(input, init));
  for (const result of [
    () => { throw new Error("断网"); },
    () => Response.json({ error: "unauthorized" }, { status: 401 }),
    () => Response.json({ state: "ingested" }),
    () => Response.json({ error: "not_found" }, { status: 404 }),
  ]) {
    upstream = result;
    await f.handlers["relay.pull"]();
    assert.deepEqual(f.handlers["relay.status"]().waiting.map(answer), [answer(original)]);
  }
  const newer = await f.send(manifest("新询问"));
  const { promise, resolve } = Promise.withResolvers();
  const { promise: inspecting, resolve: inspected } = Promise.withResolvers();
  upstream = () => {
    upstream = () => Response.json({ id });
    inspected();
    return promise;
  };
  const round = f.handlers["relay.pull"]();
  await inspecting;
  // 另一轮已在同一个发布机看到新投递，旧 HTTP 响应现在才到。
  await mk()["relay.pull"]();
  assert.equal(store.getDeletedDelivery("", newer).state, "waiting");
  resolve(Response.json({ id, state: "ingested" }));
  await round;
  inspect.mock.restore();
  const [current] = f.handlers["relay.status"]().waiting;
  assert.equal(current?.id, newer);
  await reportState({ url: f.url, token: PULL, id: newer, state: "ingested" });
  await f.handlers["relay.pull"]();
  assert.deepEqual(f.handlers["relay.status"]().waiting, []);
  assert.equal(store.getDeletedDelivery("", newer).state, "resolved");
  const missing = await f.send(manifest("缺失"));
  await f.handlers["relay.pull"]();
  const notFound = t.mock.method(globalThis, "fetch", (input, init) => new URL(input).pathname === `/v1/deliveries/${missing}`
    ? Response.json({ error: "not_found", message: "没有这个投递" }, { status: 404 }) : fetchNormally(input, init));
  await f.handlers["relay.pull"]();
  notFound.mock.restore();
  assert.deepEqual(f.handlers["relay.status"]().waiting, []);
  assert.equal(store.getDeletedDelivery("", missing).state, "resolved");
  assert.deepEqual(snapshot(), before);
});

test("ACC-delete-06/11/13 发布机重启后仍询问；普通拒收不能绕过版本；断网选择不要了，下轮补报", async (t) => {
  const f = await fixture(t, "relay");
  remove(f.handlers, "work.delete", { workId: f.workId });
  const before = snapshot();
  const id = await f.send(manifest("第一期（新版）", ["long-2.mp4", "extra.mp4"]));
  const pulled = await f.handlers["relay.pull"]();
  assert.deepEqual(pulled.ingested, []);
  assert.equal(store.getRelayDelivery(id).state, "waiting");
  await f.handlers["relay.pull"]();
  await f.handlers["relay.retry"]({ id });
  core.close();
  core.migrate();
  const restarted = mk();
  await restarted["relay.pull"]();
  const [waiting] = restarted["relay.status"]().waiting;
  assert.deepEqual([waiting.id, waiting.errorCode, waiting.reason], [id, "delivery_work_deleted", "这一期你删过，要重新收下吗"]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(store.getRelayState().retries[id].delivery.manifest.work.key, "ep/1");

  const upstream = await f.read(id);
  assert.equal(upstream.error_code, "delivery_work_deleted");
  const view = deliveryStatusView(upstream);
  assert.equal(view.state, "waiting_for_publisher_setup");
  assert.equal(view.message, "这一期在发布机上删过，等发布机确认要不要重新收下");
  assert.doesNotMatch(view.message, /自动收下/);

  assert.throws(() => restarted["relay.dismiss"]({ id }), { code: "delivery_question_required" });
  assert.throws(() => restarted["relay.decline"]({ ...answer(waiting), version: "stale" }), { code: "delivery_question_stale" });
  const fetchNormally = globalThis.fetch;
  const network = t.mock.method(globalThis, "fetch", (input, init) => {
    if (new URL(input).origin === f.url) throw new Error("断网");
    return fetchNormally(input, init);
  });
  const accepted = restarted["relay.accept"](answer(waiting));
  const declined = restarted["relay.decline"](answer(waiting));
  await assert.rejects(accepted, { code: "delivery_question_answered" });
  assert.deepEqual(restarted["relay.decline"](answer(waiting)), declined);
  assert.deepEqual(restarted["relay.status"]().waiting, []);
  assert.deepEqual(snapshot(), before);
  await restarted["relay.pull"]().catch((err) => assert.equal(err.code, "unreachable"));
  network.mock.restore();
  assert.equal((await f.read(id)).error_code, "delivery_work_deleted");
  core.close();
  core.migrate();
  await mk()["relay.pull"]();
  assert.equal(deliveryStatusView(await f.read(id)).message, "发布机上已删除，需要的话重新交一次");
  assert.deepEqual(snapshot(), before);
});

test("ACC-delete-13 删过的作品先认出来：账号组没了也不提示去补设置", async (t) => {
  const f = await fixture(t, "group");
  remove(f.handlers, "work.delete", { workId: f.workId });
  core.open().prepare("UPDATE account_group SET name = '改名了' WHERE id = ?").run(f.groupId);
  const id = await f.send();
  await f.handlers["relay.pull"]();
  assert.equal(store.getRelayDelivery(id).errorCode, "delivery_work_deleted");
  const [question] = f.handlers["relay.status"]().waiting;
  const before = snapshot();
  await assert.rejects(f.handlers["relay.accept"](answer(question)), { code: "delivery_group_missing" });
  assert.deepEqual(f.handlers["relay.status"]().waiting.map(answer), [answer(question)]);
  assert.deepEqual(snapshot(), before);
  core.open().prepare("UPDATE account_group SET name = ? WHERE id = ?").run(GROUP, f.groupId);
  assert.notEqual((await f.handlers["relay.accept"](answer(question))).workId, f.workId);
});

test("ACC-delete-06/10/11/13/18/19 直连保留原发布状态，重新收下生成待确认的新稿，中转旧回执保持原样", async (t) => {
  const f = await fixture(t, "direct");
  const accountId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const device = { deviceId: "01ARZ3NDEKTSV4RRFFQ69G5FAX", accountId };
  core.open().prepare("UPDATE relay_work_key SET scope = ?").run(accountId);
  let inbox;
  const receiver = createCoreHandlers({ adapters, offline: true, log: () => {}, inbox: () => inbox,
    machineRelay: () => ({ url: f.url, accountId, token: PULL, role: "executor" }) });
  const stateDir = join(f.home, "state");
  inbox = createPublisherInbox({
    stateDir, identity: () => device, interfaces: () => ({}), refresh: async () => true,
    snapshot: receiver.inboxGroupSnapshot, pull: receiver.pullInbox, preventSleep: () => () => {},
    createRelay: (options) => createRelayServer({ ...options, freeBytes }),
  });
  t.after(() => inbox.close());
  await inbox.start();
  await inbox.pendingPull();
  const pointer = JSON.parse(readFileSync(join(stateDir, "inbox.json"), "utf8"));
  const token = async ({ method, path }) => {
    const ts = Date.now();
    const sig = createHmac("sha256", Buffer.from(pointer.inboxKey, "base64url")).update(`${method}\n${path}\n${ts}`).digest("hex");
    return { authorization: `Hifabu-Inbox v=1, device=${pointer.deviceId}, kid=${pointer.kid}, ts=${ts}, sig=${sig}` };
  };
  const directUrl = `http://127.0.0.1:${pointer.port}`;
  const cfg = { url: directUrl, token };
  const originalId = await f.send(manifest(), cfg);
  await inbox.pendingPull();
  const direct = inbox.connection();
  const original = await getDeliveryStatus({ ...cfg, id: originalId });
  assert.equal(original.summary.workId, f.workId);
  const originalPublishes = original.summary.drafts.map(({ publishId }) => publishId);
  assert.ok(originalPublishes.length);
  const readFrozen = () => getDeliveryStatus({ url: directUrl, token: direct.pullToken, id: originalId });
  const [published, pending] = originalPublishes;
  core.transitionPublish(published, "queued");
  core.transitionPublish(published, "auto_running");
  core.transitionPublish(published, "published_limited", { patch: { published_at: Date.now(), external_id: "BV0123456789" } });
  remove(receiver, "publish.delete", { publishId: published });
  const partial = await getDeliveryStatus({ ...cfg, id: originalId });
  assert.deepEqual(partial.summary.drafts.map(({ publishId }) => publishId), [pending]);
  assert.deepEqual(partial.summary.deleted.map(({ publishId, state, reason }) => [publishId, state, reason]),
    [[published, "published_limited", "已发布，发布机上已删除"]]);
  assert.match(deliveryStatusView(partial).message, /已发布，发布机上已删除/);
  assert.equal(remove(receiver, "publish.delete", { publishId: pending }).workRemoved, true);
  const before = snapshot();
  const remoteId = await f.send();
  await receiver["relay.pull"]();
  const [old] = receiver["relay.status"]().waiting;
  assert.equal(old.id, remoteId);
  assert.match(old.reason, /平台上的作品还在.*重新收下/);
  const id = await f.send(manifest(), cfg);
  await inbox.pendingPull();
  const waiting = receiver["relay.status"]().waiting;
  assert.deepEqual(waiting.map((row) => [row.id, row.route, row.errorCode]), [[id, "direct", "delivery_work_deleted"]]);
  assert.match(waiting[0].reason, /平台上的作品还在.*重新收下/);
  assert.deepEqual(snapshot(), before);
  assert.throws(() => receiver["relay.decline"](answer(old)), { code: "delivery_question_stale" });
  const fresh = await receiver["relay.accept"](answer(waiting[0]));
  assert.notEqual(fresh.workId, f.workId);
  await inbox.pendingPull();
  const receipt = await getDeliveryStatus({ url: directUrl, token: direct.pullToken, id });
  assert.equal(receipt.state, "ingested");
  assert.equal(receipt.summary.workId, fresh.workId);
  assert.equal(receipt.summary.drafts.length, originalPublishes.length);
  for (const { publishId } of receipt.summary.drafts) {
    assert.equal(store.getPublish(publishId).state, "pending_confirm");
    assert.ok(!originalPublishes.includes(publishId));
  }
  const reread = await getDeliveryStatus({ ...cfg, id: originalId });
  assert.equal(reread.summary.workDeleted, true);
  assert.equal(reread.summary.workId, f.workId);
  assert.deepEqual(reread.summary.drafts, []);
  assert.deepEqual(reread.summary.deleted.map(({ publishId }) => publishId).sort(), originalPublishes.sort());
  assert.deepEqual(new Map(reread.summary.deleted.map(({ publishId, state, deleted }) => [publishId, [state, deleted]])),
    new Map([[published, ["published_limited", true]], [pending, ["canceled", true]]]));
  assert.equal(deliveryStatusView(reread).label, "已删除");
  assert.match(deliveryStatusView(reread).message, /已发布，发布机上已删除/);
  assert.deepEqual((await f.read(f.initialId)).summary.deleted, undefined);
  assert.equal((await readFrozen()).summary.workDeleted, undefined);
  assert.deepEqual((await readFrozen()).summary, original.summary);
  const { id: _id, group, manifest: frozenManifest, blobs } = original;
  const path = "/v1/deliveries";
  const replay = await fetch(directUrl + path, {
    method: "POST", headers: { ...await token({ method: "POST", path }), "content-type": "application/json" },
    body: JSON.stringify({ id: originalId, group, manifest: frozenManifest, blobs }),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json()).summary, reread.summary);
  assert.equal((await f.read(f.initialId)).summary.workDeleted, undefined);
  await receiver["relay.pull"]();
  assert.equal((await f.read(remoteId)).error_code, "delivery_superseded");
});

test("ACC-delete-07 旧版记成失败的投递，上游已经没有了就只收尾一次，不反复查", async (t) => {
  const f = await fixture(t, "missing");
  remove(f.handlers, "work.delete", { workId: f.workId });
  const id = `dl_${"a".repeat(16)}`;
  store.setRelayDelivery(id, { state: "failed", at: 1, title: "第一期", reason: store.WORK_DELETED_IN_DATABASE, errorCode: "ERR_SQLITE_ERROR" });
  assert.deepEqual(store.refusedRelayDeliveries(""), [id]);
  await f.handlers["relay.pull"]();
  assert.deepEqual(store.refusedRelayDeliveries(""), []);
  assert.equal(store.getRelayDelivery(id).state, "failed");
  assert.deepEqual(f.handlers["relay.status"]().waiting, []);
});

test("ACC-delete-04/07/12、ACC-iface-02 还留着已发布记录的作品照常收更新并回报哪些稿已删除", async (t) => {
  const f = await fixture(t, "partial");
  const drafts = store.showWork(f.workId).cuts[0].publishes;
  const sent = drafts.find((p) => p.platform === "bilibili").id;
  const deleted = drafts.find((p) => p.platform === "youtube").id;
  for (const to of ["queued", "auto_running", "published"]) core.transitionPublish(sent, to, { reason: "test" });
  const publishRow = () => core.open().prepare("SELECT * FROM publish WHERE id = ?").get(sent);
  const published = publishRow();
  const publishedCopy = store.resolvePublishCopy(sent);
  assert.equal(remove(f.handlers, "publish.delete", { publishId: deleted }).workRemoved, undefined);
  const id = await f.send(manifest("第一期", ["long.mp4", "second.mp4"]));
  assert.deepEqual((await f.handlers["relay.pull"]()).ingested, [id]);
  const work = store.showWork(f.workId);
  assert.equal(store.getPublish(deleted).state, "canceled");
  assert.deepEqual(work.cuts.find((c) => c.title === "long.mp4").publishes.map((p) => p.id), [sent]);
  assert.equal(work.cuts.find((c) => c.title === "second.mp4").publishes.length, 2);
  assert.deepEqual(publishRow(), published);
  assert.deepEqual(store.resolvePublishCopy(sent), publishedCopy);
  assert.deepEqual(f.handlers["relay.status"]().waiting, []);
  const receipt = await f.read(id);
  assert.equal(receipt.summary.workId, f.workId);
  assert.deepEqual(receipt.summary.deleted.map(({ publishId }) => publishId), [deleted]);
  assert.match(receipt.summary.message, /已经删除，不会重新生成/);
  assert.equal(receipt.summary.deleted[0].state, "canceled");
  assert.equal(receipt.summary.deleted[0].deleted, true);
  assert.match(deliveryStatusView(receipt).message, /这条平台稿已在发布机删除，重新交付不会恢复/);
});

test("ACC-delete-13 系统页的等待提示：删过的作品不显示补设置按钮，也不说会自动收下", () => {
  const page = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
  const script = page.slice(page.indexOf("  const directTransferOnly ="), page.indexOf("  // ── Hifabu 账号："));
  const ui = { cloud: { loggedIn: true, relayEnabled: true }, relay: { configured: true, waiting: [
    { id: "1", title: "删过的", errorCode: "delivery_work_deleted", reason: "这一期在这台发布机上删过，没有自动收下", action: {} },
  ] } };
  const html = runInNewContext(`${script}\nrelayWaitingRows()`, { ui, esc: String, whenText: String,
    B: (_attrs, label) => `[${label}]`, notice: (_tone, content, actions) => content + actions });
  assert.match(html, /删过，没有自动收下。/);
  assert.match(html, /\[不收了\]/);
  assert.doesNotMatch(html, /undefined|会自动收下|再收一次/);
});

test("ACC-delete-08 系统页把询问版本和作品号绑定到两个决定按钮", () => {
  const page = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
  const script = page.slice(page.indexOf("  const directTransferOnly ="), page.indexOf("  // ── Hifabu 账号："));
  const ui = { relay: { waiting: [
    { id: "dl_1", title: "第 1 期", errorCode: "delivery_work_deleted", reason: "这一期你删过，要重新收下吗",
      action: { workId: "work_1", version: "version_1" } },
  ] } };
  const html = runInNewContext(`${script}\nrelayWaitingRows()`, { ui, esc: String, whenText: String,
    B: (attrs, label) => `<button ${attrs}>${label}</button>`, notice: (_tone, content, actions) => content + actions });
  assert.match(html, /这一期你删过，要重新收下吗？/);
  const args = 'data-delivery-id="dl_1" data-work-id="work_1" data-question-version="version_1"';
  assert.ok(html.includes(`data-relay-decision="accept" ${args}>重新收下`));
  assert.ok(html.includes(`data-relay-decision="decline" ${args}>不要了`));
  assert.doesNotMatch(html, /确认不收|再收一次|会自动收下/);
});

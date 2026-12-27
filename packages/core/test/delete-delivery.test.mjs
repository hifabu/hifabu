// 已删除的作品再收到同一期：不自动入库，投递留在本机（ACC-delete-13 的收件部分）。询问和重新收下在下一单。
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

process.env.HIFABU_OFFLINE = "1";
const ROOT = mkdtempSync(join(tmpdir(), "vk-dl-"));
process.env.HIFABU_HOME = join(ROOT, "start");
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createPublisherInbox } = await import("../src/publisher-inbox.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { createRelayServer, getDeliveryStatus, pushDelivery } = await import("../../relay/src/index.mjs");
const { deliveryFiles } = await import("../../relay/src/delivery-v1.mjs");
const { deliveryStatusView } = await import("../../relay/src/status.mjs");

const PUSH = "push-secret";
const PULL = "pull-secret";
const GROUP = "收件组";
const freeBytes = () => 50 * 1024 ** 3;
const adapters = ["bilibili", "youtube"].map((platform) => ({ platform, adapter: { ready: () => null } }));
const mk = () => createCoreHandlers({ adapters, log: () => {} });
const remove = (handlers, name, args) => handlers[name]({ ...args, version: handlers[name](args).version });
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
  const send = async (m = manifest(), target = { url, token: PUSH }) => (await pushDelivery({ ...target, group: GROUP, manifest: m,
    files: deliveryFiles(m).map((file) => ({ ...file, path: join(ROOT, "src", file.name) })) })).id;
  const handlers = mk();
  const id = await send();
  assert.deepEqual((await handlers["relay.pull"]()).ingested, [id]);
  return { home, url, dataDir, groupId, send, handlers, workId: store.getRelayDelivery(id).workId, read: (id) => getDeliveryStatus({ url, token: PULL, id }) };
}
const snapshot = () => ["work", "cut", "cut_version", "publish"].map((table) => core.open().prepare(`SELECT * FROM ${table} ORDER BY id`).all());

test("ACC-delete-13 已删除的作品收到同一期：不入库、留住投递；定时拉取、手动重试、重启都一样；可以选不收了", async (t) => {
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
  assert.deepEqual([waiting.id, waiting.errorCode, waiting.reason], [id, "delivery_work_deleted", "「第一期」这一期在这台发布机上删过，没有自动收下"]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(store.getRelayState().retries[id].delivery.manifest.work.key, "ep/1");

  const upstream = await f.read(id);
  assert.equal(upstream.error_code, "delivery_work_deleted");
  const view = deliveryStatusView(upstream);
  assert.equal(view.state, "waiting_for_publisher_setup");
  assert.equal(view.message, "这一期在发布机上删过，等发布机确认要不要重新收下");
  assert.doesNotMatch(view.message, /自动收下/);

  restarted["relay.dismiss"]({ id });
  assert.deepEqual(restarted["relay.status"]().waiting, []);
  assert.deepEqual(snapshot(), before);
});

test("ACC-delete-13 删过的作品先认出来：账号组没了也不提示去补设置", async (t) => {
  const f = await fixture(t, "group");
  remove(f.handlers, "work.delete", { workId: f.workId });
  core.open().prepare("UPDATE account_group SET name = '改名了' WHERE id = ?").run(f.groupId);
  const id = await f.send();
  await f.handlers["relay.pull"]();
  assert.equal(store.getRelayDelivery(id).errorCode, "delivery_work_deleted");
});

test("ACC-delete-13 制作机直连送来的同一期也留住", async (t) => {
  const f = await fixture(t, "direct");
  const accountId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const device = { deviceId: "01ARZ3NDEKTSV4RRFFQ69G5FAX", accountId };
  core.open().prepare("UPDATE relay_work_key SET scope = ?").run(accountId);
  let inbox;
  const receiver = createCoreHandlers({ adapters, offline: true, log: () => {}, inbox: () => inbox,
    machineRelay: () => ({ url: f.url, accountId, token: PULL, role: "executor" }) });
  remove(receiver, "work.delete", { workId: f.workId });
  const before = snapshot();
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
  const id = await f.send(manifest(), { url: `http://127.0.0.1:${pointer.port}`, token });
  await inbox.pendingPull();
  const waiting = receiver["relay.status"]().waiting;
  assert.deepEqual(waiting.map((row) => [row.id, row.route, row.errorCode]), [[id, "direct", "delivery_work_deleted"]]);
  assert.deepEqual(snapshot(), before);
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

test("ACC-delete-04/07 还留着已发布记录的作品照常收更新：删掉的平台稿不重新生成，新成片正常入库", async (t) => {
  const f = await fixture(t, "partial");
  const drafts = store.showWork(f.workId).cuts[0].publishes;
  const sent = drafts.find((p) => p.platform === "bilibili").id;
  const deleted = drafts.find((p) => p.platform === "youtube").id;
  for (const to of ["queued", "auto_running", "published"]) core.transitionPublish(sent, to, { reason: "test" });
  assert.equal(remove(f.handlers, "work.delete", { workId: f.workId }).workRemoved, false);
  const id = await f.send(manifest("第一期", ["long.mp4", "second.mp4"]));
  assert.deepEqual((await f.handlers["relay.pull"]()).ingested, [id]);
  const work = store.showWork(f.workId);
  assert.equal(store.getPublish(deleted).state, "canceled");
  assert.deepEqual(work.cuts.find((c) => c.title === "long.mp4").publishes.map((p) => p.id), [sent]);
  assert.equal(work.cuts.find((c) => c.title === "second.mp4").publishes.length, 2);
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

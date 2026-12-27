// 核对与拒收投递、断网重报和与入库并发。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { createHmac } from "node:crypto";
import {
  setupRelay, cleanupRelay,
  ROOT, core, as, store, createCoreHandlers, startDaemon, createPublisherInbox,
  findCommand, updateConfig, createRelayServer, getDeliveryStatus, listDeliveries, pushDelivery, reportState,
  PUSH, PULL, adapters, mk, relaySpace,
  sha, cli, video, goodDoc,
} from "./relay-flow-fixture.mjs";

before(setupRelay);
after(cleanupRelay);

async function dismissalFixture(t) {
  const dataDir = mkdtempSync(join(ROOT, "dismiss-relay-"));
  const transfer = createRelayServer({ dataDir, pushToken: PUSH, pullToken: PULL, freeBytes: () => relaySpace.freeBytes });
  const url = `http://127.0.0.1:${await transfer.listen({ port: 0 })}`;
  t.after(() => transfer.close());
  const makerHome = mkdtempSync(join(ROOT, "dm-"));
  const publisherHome = mkdtempSync(join(ROOT, "dp-"));
  const group = "待处理测试组";
  const bytes = Buffer.from("测试拒收和重交");
  const file = {
    path: video(`${basename(dataDir)}.mp4`, bytes), size: bytes.length, sha256: sha(bytes), name: "test.mp4",
  };
  const manifest = goodDoc(`blob:${file.sha256}`);

  as(makerHome);
  core.migrate();
  updateConfig({ relay: { url, push_token: PUSH } });
  as(publisherHome);
  core.migrate();
  updateConfig({ relay: { url, pull_token: PULL } });

  return {
    url, dataDir, makerHome, publisherHome, group, bytes,
    submit: () => pushDelivery({ url, token: PUSH, group, manifest, files: [file] }),
    read: (id) => getDeliveryStatus({ url, token: PULL, id }),
    ready() {
      const { id: groupId } = store.addGroup({ name: group });
      store.addAccount({ platform: "bilibili", handle: "@dismiss", groupId });
    },
  };
}

test("ACC-relay-dismiss-01 单条核对清理已收和明确缺失，其他答复保留待处理", async (t) => {
  const f = await dismissalFixture(t);
  const receiver = mk();
  const cases = ["ingested", "missing", "absent-from-list", "network", "401", "500", "generic-404", "incomplete"];
  const ids = new Map();
  for (const mode of cases) ids.set(mode, (await f.submit()).id);
  await receiver["relay.pull"]();
  const before = new Map(receiver["relay.status"]().waiting.map((row) => [row.id, row]));
  assert.equal(before.size, cases.length);
  await reportState({ url: f.url, token: PULL, id: ids.get("ingested"), state: "ingested" });
  rmSync(join(f.dataDir, "deliveries", `${ids.get("missing")}.json`));
  const fetchNormally = globalThis.fetch;
  const probes = new Set();
  const byId = new Map([...ids].map(([mode, id]) => [id, mode]));
  globalThis.fetch = (input, init) => {
    const url = new URL(input);
    const id = url.pathname.match(/^\/v1\/deliveries\/(dl_[0-9a-f]+)$/)?.[1];
    if (url.origin !== f.url || !byId.has(id)) return fetchNormally(input, init);
    assert.equal(init.headers.authorization, `Bearer ${PULL}`);
    probes.add(id);
    const mode = byId.get(id);
    if (mode === "network") throw new Error("断网");
    if (mode === "401" || mode === "500") return Response.json({ error: "not_found", message: "没有这个投递" }, { status: Number(mode) });
    if (mode === "generic-404") return Response.json({ error: "not_found" }, { status: 404 });
    if (mode === "incomplete") return Response.json({ state: "ingested" });
    return fetchNormally(input, init);
  };
  try {
    assert.deepEqual((await listDeliveries({ url: f.url, token: PULL })).map(({ id }) => id), []);
    await receiver["relay.pull"]();
    assert.deepEqual(probes, new Set(ids.values()));
    const remaining = cases.slice(2).map((mode) => ids.get(mode));
    assert.deepEqual(new Set(receiver["relay.status"]().waiting.map((row) => row.id)), new Set(remaining));
    for (const row of receiver["relay.status"]().waiting) assert.deepEqual(row, before.get(row.id));
    assert.deepEqual(new Set(Object.keys(store.getRelayState().retries)), new Set(remaining));
    const events = core.open().prepare("SELECT payload_json FROM event WHERE type = 'relay.waiting_resolved'").all()
      .map(({ payload_json }) => JSON.parse(payload_json));
    assert.deepEqual(new Set(events.map(({ id, state }) => `${id}:${state}`)),
      new Set(["ingested", "missing"].map((state) => `${ids.get(state)}:${state}`)));
    await receiver["relay.pull"]();
    assert.equal(core.open().prepare("SELECT COUNT(*) AS count FROM event WHERE type = 'relay.waiting_resolved'").get().count, 2);
  } finally {
    globalThis.fetch = fetchNormally;
  }
});

test("ACC-relay-dismiss-02/03 CLI 与 HTTP 拒收幂等，断网重启补报，制作机可重交", async (t) => {
  const f = await dismissalFixture(t);
  const receiver = mk();
  const { id } = await f.submit();
  assert.throws(() => receiver["relay.dismiss"]({ id }), { code: "delivery_not_waiting" });
  await receiver["relay.pull"]();
  const db = core.open();
  db.exec(`CREATE TEMP TRIGGER reject_dismiss BEFORE UPDATE ON meta WHEN NEW.key = 'relay.state'
    BEGIN SELECT RAISE(ABORT, '不能保存'); END;`);
  try {
    assert.throws(() => receiver["relay.dismiss"]({ id }), /不能保存/);
  } finally {
    db.exec("DROP TRIGGER reject_dismiss");
  }
  assert.deepEqual(receiver["relay.status"]().waiting.map((row) => row.id), [id]);
  assert.equal((await f.read(id)).error_code, "delivery_group_missing");

  const fetchNormally = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (new URL(input).origin === f.url) throw new Error("断网");
    return fetchNormally(input, init);
  };
  const daemon = await startDaemon({ handlers: receiver, port: 0, runQueue: false, offline: true });
  try {
    const declined = JSON.parse(await cli("relay", "dismiss", id, "--json"));
    assert.equal(declined.errorCode, "publisher_declined");
    const path = findCommand("relay.dismiss").http.path.replace(":id", id);
    const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method: "POST" });
    assert.deepEqual(await response.json(), { ok: true, ...declined });
    assert.deepEqual(receiver["relay.status"]().waiting, []);
    await receiver["relay.pull"]().catch((err) => assert.equal(err.code, "unreachable"));
    assert.deepEqual(store.listWorks(), []);
  } finally {
    globalThis.fetch = fetchNormally;
    await daemon.close();
  }

  assert.equal((await f.read(id)).error_code, "delivery_group_missing");
  assert.deepEqual(await listDeliveries({ url: f.url, token: PULL }), []);
  core.close();
  const restarted = mk();
  assert.deepEqual(restarted["relay.status"]().waiting, []);
  f.ready();
  await restarted["relay.pull"]();
  assert.deepEqual(store.listWorks(), []);
  assert.equal((await f.read(id)).error_code, "publisher_declined");

  as(f.makerHome);
  const list = (await mk()["delivery.list"]()).deliveries.find((item) => item.id === id);
  for (const view of [list, await mk()["delivery.show"]({ id })]) {
    assert.equal(view.message, "发布机选了不收这一期");
    assert.equal(view.nextStep, "需要的话重新交一次");
  }
  const next = await f.submit();
  assert.notEqual(next.id, id);
  as(f.publisherHome);
  assert.deepEqual((await restarted["relay.pull"]()).ingested, [next.id]);
  assert.equal(store.listWorks().length, 1);
});

test("ACC-relay-dismiss-02 拒收回报发出时另一台已收下，以已收下为准", async (t) => {
  const f = await dismissalFixture(t);
  const receiver = mk();
  const { id } = await f.submit();
  await receiver["relay.pull"]();
  const fetchNormally = globalThis.fetch;
  let raced = false;
  globalThis.fetch = async (input, init) => {
    if (input === `${f.url}/v1/deliveries/${id}/state` && JSON.parse(init.body).errorCode === "publisher_declined") {
      raced = true;
      await reportState({ url: f.url, token: PULL, id, state: "ingested" });
    }
    return fetchNormally(input, init);
  };
  try {
    receiver["relay.dismiss"]({ id });
    await receiver["relay.pull"]();
  } finally {
    globalThis.fetch = fetchNormally;
  }
  assert.equal(raced, true);
  assert.equal((await f.read(id)).state, "ingested");
  assert.deepEqual(store.getRelayState().declined[id].pending, []);
  assert.deepEqual(receiver["relay.status"]().waiting, []);
  assert.deepEqual(store.listWorks(), []);
});

test("ACC-relay-dismiss-02 直连已等待时拒收，阻止同时下载的中转入库且不向中转回报失败", { timeout: 10_000 }, async (t) => {
  const f = await dismissalFixture(t);
  const device = { deviceId: "01ARZ3NDEKTSV4RRFFQ69G5FAX", accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
  let inbox;
  const receiver = createCoreHandlers({
    adapters, offline: true, inbox: () => inbox,
    machineRelay: () => ({ url: f.url, accountId: device.accountId, token: PULL, role: "executor" }),
  });
  const stateDir = join(f.publisherHome, "state");
  inbox = createPublisherInbox({
    stateDir, identity: () => device, interfaces: () => ({}), refresh: async () => true,
    snapshot: receiver.inboxGroupSnapshot, pull: receiver.pullInbox,
    preventSleep: () => () => {},
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => relaySpace.freeBytes }),
  });
  t.after(() => inbox.close());
  await inbox.start();
  await inbox.pendingPull();

  const row = await f.submit();
  const queued = Promise.withResolvers();
  const continueDownload = Promise.withResolvers();
  const cloudPosts = [];
  let missedDirectReports = 0;
  const fetchNormally = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin === f.url && url.pathname.startsWith("/v1/blobs/") && init.method === "GET") {
      queued.resolve();
      await continueDownload.promise;
    }
    if (url.origin === f.url && url.pathname.endsWith("/state")) cloudPosts.push(JSON.parse(init.body));
    if (url.origin !== f.url && url.pathname.endsWith("/state")
      && JSON.parse(init.body).errorCode === "publisher_declined" && missedDirectReports < 3) {
      missedDirectReports++;
      throw new Error("收件服务暂时连不上");
    }
    return fetchNormally(input, init);
  };
  const pulling = receiver["relay.pull"]();
  try {
    await queued.promise;
    const pointer = JSON.parse(readFileSync(join(stateDir, "inbox.json"), "utf8"));
    const directUrl = `http://127.0.0.1:${pointer.port}`;
    const token = async ({ method, path }) => {
      const timestamp = Date.now();
      const sig = createHmac("sha256", Buffer.from(pointer.inboxKey, "base64url"))
        .update(`${method}\n${path}\n${timestamp}`).digest("hex");
      return { authorization: `Hifabu-Inbox v=1, device=${pointer.deviceId}, kid=${pointer.kid}, ts=${timestamp}, sig=${sig}` };
    };
    const { id, group, manifest, blobs: [blob] } = row;
    const path = video("dismiss-direct-test.mp4", f.bytes);
    await pushDelivery({ url: directUrl, token, id, group, manifest, files: [{ ...blob, path }] });
    await inbox.pendingPull();
    assert.deepEqual(receiver["relay.status"]().waiting.map((entry) => [entry.id, entry.route]), [[id, "direct"]]);

    f.ready();
    receiver["relay.dismiss"]({ id });
    assert.ok(!receiver["relay.status"]().round.items.some((item) => item.id === id));
    await inbox.pendingPull();
    assert.equal((await getDeliveryStatus({ url: directUrl, token, id })).error_code, "delivery_group_missing");
    for (let i = 0; i < 3; i++) {
      await inbox.beat();
      await inbox.pendingPull();
    }
    assert.equal(missedDirectReports, 3);
    assert.equal((await getDeliveryStatus({ url: directUrl, token, id })).error_code, "publisher_declined");
    assert.deepEqual(receiver["relay.status"]().waiting, []);
  } finally {
    continueDownload.resolve();
    await pulling;
    globalThis.fetch = fetchNormally;
  }
  assert.deepEqual(store.listWorks(), []);
  assert.ok(cloudPosts.every(({ state }) => state !== "failed" && state !== "ingested"));
  assert.notEqual((await f.read(row.id)).state, "failed");
  await receiver["relay.pull"]();
  assert.deepEqual(store.listWorks(), []);
  assert.deepEqual(receiver["relay.status"]().waiting, []);
});

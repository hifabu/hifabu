// 发布机收件、等待修复、下载进度和交付协议验证。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  setupRelay, cleanupRelay,
  deliveryV1, ROOT, MAKER, PUBLISHER, CLOUD, core, as, store,
  startDaemon, findCommand, updateConfig, readConfig, getDeliveryStatus, getGroupSnapshot, ping,
  pushBlob, PUSH, PULL, mk, maker, publisher,
  url, sha, sleep, cli, video, manifestFile, works,
  connectRelay, goodDoc,
} from "./relay-flow-fixture.mjs";

before(async () => {
  await setupRelay();
  await connectRelay();
});
after(cleanupRelay);

test("ACC-sysfix-08 缺组、缺账号时等本机修好，重启后用已下载的文件收下并补报制作机", async () => {
  as(MAKER);
  video("g.mp4", Buffer.from("gggg"));
  const group = "不存在的组";
  const { id } = await maker["work.push"]({ manifest: manifestFile("g.json", { ...goodDoc("g.mp4"), title: "没有这个组" }), group });
  const home = join(ROOT, "recover");
  as(home);
  core.migrate();
  const receiver = mk();
  await receiver["relay.connect"]({ url, token: PULL });
  assert.deepEqual((await receiver["relay.pull"]()).waiting.map((w) => w.id), [id]);
  assert.equal(store.listWorks().length, 0);
  const waiting = receiver["relay.status"]();
  assert.deepEqual(waiting.failures, []);
  assert.deepEqual(waiting.waiting[0].action, { group });
  assert.equal(waiting.waiting[0].errorCode, "delivery_group_missing");
  const receipt = () => getDeliveryStatus({ url, token: PUSH, id });
  assert.equal((await receipt()).state, "failed", "旧协议用 failed 带回原因");
  as(MAKER);
  const status = await maker["delivery.show"]({ id });
  assert.equal(status.state, "waiting_for_publisher_setup");
  assert.equal(status.message, "发布机上还差一步：这台发布机上没有账号组「不存在的组」，在发布机处理好后会自动收下");

  as(home);
  await receiver["relay.pull"]();
  assert.equal(receiver["relay.status"]().waiting[0].at, waiting.waiting[0].at);
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM event WHERE type = 'delivery.failed'").get().n, 1);
  const { id: groupId } = store.addGroup({ name: group });
  const restarted = mk();
  const fetchNormally = globalThis.fetch;
  const downloads = [];
  let loseReport = true;
  globalThis.fetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (path.startsWith("/v1/blobs/")) downloads.push(path);
    if (path === `/v1/deliveries/${id}/state` && JSON.parse(init.body).state === "ingested" && loseReport) {
      loseReport = false;
      return new Response("暂时不可用", { status: 503 });
    }
    return fetchNormally(input, init);
  };
  try {
    assert.equal((await restarted["relay.pull"]()).waiting[0].errorCode, "delivery_group_empty");
    assert.deepEqual(restarted["relay.status"]().waiting[0].action, { groupId });
    assert.equal(store.listWorks().length, 0);
    store.addAccount({ platform: "bilibili", handle: "@recovery", groupId });
    assert.deepEqual((await restarted["relay.pull"]()).ingested, [id]);
    assert.equal((await receipt()).state, "failed", "回报失败只留待补报，作品已在本机收下");
    const { workId } = store.getRelayDelivery(id);
    const work = store.showWork(workId);
    assert.deepEqual(work.cuts[0].publishes.map((p) => p.state), ["pending_confirm"]);
    assert.deepEqual(restarted["relay.status"]().waiting, []);
    assert.deepEqual((await mk()["relay.pull"]()).skipped, [id]);
    assert.equal(store.showWork(workId).cuts[0].rev, work.cuts[0].rev);
    assert.deepEqual(downloads, []);
  } finally {
    globalThis.fetch = fetchNormally;
  }
  assert.equal((await receipt()).state, "ingested");
  as(MAKER);
  const arrived = await maker["delivery.show"]({ id });
  assert.equal(arrived.state, "awaiting_confirmation");
  assert.match(arrived.message, /^到了。/);
});

test("ACC-sysfix-08 清单不合法仍然失败并提示重新交付，即使本机没有同名组", async () => {
  as(MAKER);
  const blob = sha(Buffer.from("eeee"));
  await pushBlob({ url, token: PUSH, file: video("e.mp4", Buffer.from("eeee")), sha256: blob, size: 4 });
  // 绕过制作机的校验，直接往中转投一条坏清单。
  const badId = "dl_" + "b".repeat(16);
  const res = await fetch(`${url}/v1/deliveries`, {
    method: "POST",
    headers: { authorization: `Bearer ${PUSH}`, "content-type": "application/json" },
    body: JSON.stringify({ id: badId, group: "不存在的组", manifest: { title: "坏清单", cuts: [{ title: "长片", copy: { 微博: { title: "x" } }, versions: [{ language: "zh", asset: `blob:${blob}` }] }] }, blobs: [{ sha256: blob, size: 4, name: "e.mp4" }] }),
  });
  assert.equal(res.status, 201);
  as(PUBLISHER);
  const out = await publisher["relay.pull"]();
  assert.deepEqual(out.failed.map(({ id }) => id), [badId]);
  assert.ok(!store.listWorks().some(({ title }) => title === "坏清单"));
  const f = publisher["relay.status"]().failures;
  assert.ok(f.some((x) => x.id === badId && /不认识的平台/.test(x.message)));
  as(MAKER);
  const failed = await maker["delivery.show"]({ id: badId });
  assert.equal(failed.state, "failed");
  assert.match(failed.nextStep, /在制作机上重新交一次/);
});

test("ACC-sysfix-08 方案缺行，整期等在本机；CLI 和 HTTP 都能再收同一投递", async () => {
  as(MAKER);
  const group = "方案组";
  video("plan-retry.mp4", Buffer.from("plan retry"));
  const doc = { ...goodDoc("plan-retry.mp4"), title: "等补一个方案行" };
  doc.cuts.push({ title: "English", versions: [{ language: "en", asset: "plan-retry.mp4" }] });
  const { id } = await maker["work.push"]({ manifest: manifestFile("plan-retry.json", doc), group });
  as(join(ROOT, "plan-retry"));
  core.migrate();
  const receiver = mk();
  await receiver["relay.connect"]({ url, token: PULL });
  const { id: groupId } = store.addGroup({ name: group });
  store.addAccount({ platform: "bilibili", handle: "@plan-retry", groupId });
  const row = { group: groupId, kind: "video", platforms: ["bilibili"] };
  receiver["plan.set"]({ ...row, language: "zh" });
  receiver["plan.set"]({ group: groupId, remove: true });
  await receiver["relay.pull"]();
  const [waiting] = receiver["relay.status"]().waiting;
  assert.equal(waiting.errorCode, "delivery_plan_row_missing");
  assert.deepEqual(waiting.action, { groupId, kind: "video", language: "en" });
  assert.deepEqual(store.listWorks(), []);
  const daemon = await startDaemon({ handlers: receiver, port: 0, runQueue: false, offline: true });
  try {
    const cliResult = JSON.parse(await cli("relay", "retry", id, "--json"));
    assert.equal(cliResult.state, "waiting");
    assert.equal(cliResult.reason, waiting.reason);
    receiver["plan.set"]({ ...row, language: "en" });
    const request = await fetch(`http://127.0.0.1:${daemon.port}${findCommand("relay.retry").http.path.replace(":id", id)}`, { method: "POST" });
    assert.equal(request.status, 200);
    assert.deepEqual(await request.json(), { ok: true, id, state: "ingested" });
    const work = store.showWork(store.getRelayDelivery(id).workId);
    assert.deepEqual(work.cuts.map((cut) => cut.publishes.map((p) => p.state)), [["pending_confirm"], ["pending_confirm"]]);
    assert.deepEqual(receiver["relay.status"]().waiting, []);
  } finally {
    await daemon.close();
  }
});

/** 一个假中转：列表里的文件内容和声明的 sha256 对不上；或者慢速下载，给进度用。 */
function fakeRelay({ bytes, declared, slowMs = 0, id }) {
  const server = createServer((req, res) => {
    // 旧中转只认识 GET /v1/deliveries。
    if (req.url === "/v1/deliveries/pull") {
      req.resume();
      res.writeHead(404);
      return res.end();
    }
    if (req.url.startsWith("/v1/deliveries/") && req.method === "POST") {
      req.resume();
      res.setHeader("content-type", "application/json");
      return res.end("{}");
    }
    if (req.url.startsWith("/v1/deliveries")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ deliveries: [{ id, group: "主号组", state: "pending", manifest: { title: "假作品", cuts: [{ title: "长片", versions: [{ language: "zh", asset: `blob:${declared}` }] }] }, blobs: [{ sha256: declared, size: bytes.length, name: "x.mp4" }] }] }));
    }
    res.writeHead(200, { "content-length": bytes.length });
    let i = 0;
    const step = Math.ceil(bytes.length / 8);
    const tick = () => {
      if (i >= bytes.length) return res.end();
      res.write(bytes.subarray(i, i + step));
      i += step;
      setTimeout(tick, slowMs);
    };
    tick();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

test("ACC-relay-03 / ACC-words-02 哈希不符：不入库，说明怎么处理", async () => {
  const bytes = Buffer.from("actual-bytes-differ");
  const fake = await fakeRelay({ bytes, declared: sha(Buffer.from("declared-bytes")), id: "dl_" + "c".repeat(16) });
  try {
    as(PUBLISHER);
    updateConfig({ relay: { url: fake.url } });
    const before = store.listWorks().length;
    const out = await publisher["relay.pull"]();
    assert.equal(out.failed.length, 1);
    assert.equal(out.failed[0].reason, "发布机收到的文件「x.mp4」不完整，请在制作机上重新交一次。");
    assert.equal(store.listWorks().length, before);
    assert.match(publisher["relay.status"]().failures[0].message, /文件「x\.mp4」不完整/);
  } finally {
    fake.server.closeAllConnections?.();
    fake.server.close();
    updateConfig({ relay: { url } });
  }
});

test("ACC-relay-04 下载中：系统页/状态里看得见正在下载的投递和进度；下载不阻塞别的请求", async () => {
  const bytes = Buffer.alloc(80_000, 3);
  const fake = await fakeRelay({ bytes, declared: sha(bytes), slowMs: 60, id: "dl_" + "d".repeat(16) });
  try {
    as(PUBLISHER);
    updateConfig({ relay: { url: fake.url } });
    const pulling = publisher["relay.pull"]();
    let seen = null;
    for (let i = 0; i < 100 && !seen; i++) {
      await sleep(20);
      const d = publisher["relay.status"]().downloading[0];
      if (d && d.percent > 0 && d.percent < 100) seen = d;
    }
    assert.ok(seen, "下载过程中能读到进度");
    assert.equal(seen.name, "x.mp4");
    assert.ok(publisher["relay.status"]().pulling);
    assert.ok(typeof publisher["today"]({}) === "object", "后台下载时别的命令照常响应");
    assert.equal(publisher["relay.status"]().round.total, 1, "状态里有这一轮的投递数");
    assert.equal(publisher["relay.status"]().round.items[0].state, "downloading");
    await pulling;
    assert.deepEqual(publisher["relay.status"]().downloading, []);
    const rd = publisher["relay.status"]().round;
    assert.ok(rd.finishedAt);
    assert.ok(["ingested", "failed"].includes(rd.items[0].state), "ACC-relay-06 结束后留着每个投递的结果");
  } finally {
    fake.server.closeAllConnections?.();
    fake.server.close();
    updateConfig({ relay: { url } });
  }
});

test("ACC-relay-03 守护进程后台自动拉取：不用手动 pull，入库自己发生", async () => {
  as(MAKER);
  video("bg.mp4", Buffer.from("background-bytes"));
  const r = await maker["work.push"]({ manifest: manifestFile("bg.json", { ...goodDoc("bg.mp4"), title: "后台拉取作品" }), group: "主号组" });
  as(PUBLISHER);
  process.env.HIFABU_RELAY_START_DELAY_MS = "30";
  const daemon = await startDaemon({ handlers: mk(), port: 0, socketPath: join(ROOT, "d.sock"), runQueue: false, offline: true });
  try {
    // 等状态落定再断言：入库和回报「已入库」不是同一刻发生，不靠固定时长
    const stateOf = () => JSON.parse(readFileSync(join(CLOUD, "deliveries", `${r.id}.json`))).state;
    for (let i = 0; i < 400 && stateOf() !== "ingested"; i++) await sleep(30);
    assert.ok(store.listWorks().some((w) => w.title === "后台拉取作品"), "后台拉取入库了");
    assert.equal(stateOf(), "ingested");
  } finally {
    delete process.env.HIFABU_RELAY_START_DELAY_MS;
    await daemon.close();
  }
});

test("ACC-relay-04 系统页「这台发布机」逐条提示没收下的投递", () => {
  const html = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
  assert.match(html, /\/api\/relay/);
  assert.match(html, /relayRows\(\)/);
  assert.match(html, /上次收到/);
  assert.match(html, /正在下载/);
  assert.match(html, /没收下：/);
  assert.match(html, /ui\.relay\?\.failures/);
  assert.match(html, /\$\{relayFailureRows\(\)\}/);
  assert.match(html, /\$\{relayAction\(\)\}/);
  assert.doesNotMatch(html, /vk relay/, "界面上不写命令（ACC-v3-nocli-01）");
});

test("ACC-iface-03 / ACC-iface-04 中转和发布机拒绝本机路径，制作机 delivery.show 收到 schema_unsupported 和下一步", async () => {
  const violations = [
    { edit: (m) => { m.work.key = "/Users/maker/episode"; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.cuts[0].video.name = "/home/maker/episode.mp4"; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.newField.deep = [{ path: "C:\\Users\\maker\\episode.mp4" }]; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.newField.deep = ["parent/../episode.mp4"]; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.newField.deep = ["~/episode.mp4"]; }, code: "local_path_in_manifest" },
    { edit: (m) => { m.schema = "hifabu.delivery/2"; }, code: "schema_unsupported" },
  ];
  const manifest = deliveryV1(1);
  const blobs = [manifest.cuts[0].video, manifest.cuts[0].cover];
  const before = works(PUBLISHER).length;
  for (const [i, { edit, code }] of violations.entries()) {
    const broken = structuredClone(manifest);
    edit(broken);
    const id = "dl_4590a0b0c0d0e0f" + i;
    const posted = await fetch(url + "/v1/deliveries", {
      method: "POST", headers: { authorization: "Bearer " + PUSH, "content-type": "application/json" },
      body: JSON.stringify({ id, group: "主号组", manifest: broken, blobs }),
    });
    assert.equal(posted.status, 422);
    const rejection = await posted.json();
    assert.equal(rejection.error, code);
    assert.match(rejection.message, code === "schema_unsupported" ? /不支持.*版本/ : /本机路径/);
    const file = join(CLOUD, "deliveries", id + ".json");
    assert.ok(!existsSync(file), "拒收的清单没有落盘");
    // 模拟升级前已进入待取队列的旧中转数据。发布机必须独立检查并回报。
    const row = { id, group: "主号组", manifest: broken, blobs, state: "pending", created_at: Date.now(), updated_at: Date.now() };
    writeFileSync(file, JSON.stringify(row));
    as(PUBLISHER);
    let pulled;
    if (code === "schema_unsupported") {
      const legacyRelay = createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        const body = Buffer.concat(await Array.fromAsync(req));
        if (req.url === "/v1/deliveries/pull") return res.end(JSON.stringify({ deliveries: [row] }));
        const reply = await fetch(url + req.url, { method: "POST", headers: req.headers, body });
        res.statusCode = reply.status;
        res.end(await reply.text());
      });
      await new Promise((resolve) => legacyRelay.listen(0, "127.0.0.1", resolve));
      const original = readConfig().relay;
      try {
        updateConfig({ relay: { ...original, url: `http://127.0.0.1:${legacyRelay.address().port}` } });
        pulled = await publisher["relay.pull"]();
      } finally {
        updateConfig({ relay: original });
        await new Promise((resolve) => legacyRelay.close(resolve));
      }
    } else {
      pulled = await publisher["relay.pull"]();
    }
    assert.deepEqual(pulled.failed.map((failure) => failure.id), [id]);
    assert.equal(store.getRelayDelivery(id).errorCode, code);
    assert.equal(store.listWorks().length, before);
    const event = core.open().prepare("SELECT payload_json FROM event WHERE dedupe_key = ?").get("delivery:" + id + ":failed");
    assert.equal(JSON.parse(event.payload_json).errorCode, code);
    as(MAKER);
    const receipt = await maker["delivery.show"]({ id });
    assert.equal(receipt.state, "failed");
    assert.equal(receipt.title, manifest.work.title);
    assert.equal(receipt.errorCode, code);
    assert.match(receipt.reason, code === "schema_unsupported" ? /不支持.*版本/ : /本机路径/);
    assert.match(receipt.nextStep, code === "schema_unsupported" ? /更新发布机.*重新交付/ : /重新交一次/);
  }
});

test("ACC-iface-06 发布机账号组快照字段白名单，账号 ID、Cookie 字段和凭据路径留在本机", async () => {
  as(PUBLISHER);
  const group = store.findGroup("主号组");
  const [account] = store.listAccounts({ groupId: group.id });
  const conn = core.open();
  conn.prepare("UPDATE account SET display_name = ?, credential_ref = ? WHERE id = ?")
    .run("测试显示名", "/Users/test/credentials.json", account.id);
  conn.exec("ALTER TABLE account ADD COLUMN cookie TEXT");
  conn.prepare("UPDATE account SET cookie = ? WHERE id = ?").run("fake_cookie_from_local_db", account.id);
  updateConfig({ device: { name: "测试发布机" }, relay: { default_group: "主号组" } });
  const clock = Date.now();
  await publisher["relay.pull"]();
  const first = await getGroupSnapshot({ url, token: PUSH });
  assert.ok(first.reportedAt >= clock);
  assert.match(first.device.id, /^device_[a-z0-9]+$/);
  assert.deepEqual(first, {
    device: { id: first.device.id, name: "测试发布机" },
    reportedAt: first.reportedAt,
    features: ["cut-targets", "cut-covers", "copy-overlimit", "publish-times", "tiktok-api-video", "redelivery-publish-times"],
    groups: [
      { name: "主号组", default: true, accounts: [{ platform: "bilibili", name: "测试显示名", state: "ok" }, { platform: "xiaohongshu", name: "小红书", state: "ok" }] },
      { name: "空组", accounts: [] },
    ],
  });
  for (const secret of [account.id, "fake_cookie_from_local_db", "/Users/test/credentials.json", account.handle]) {
    assert.ok(!JSON.stringify(first).includes(secret));
  }
  conn.prepare("UPDATE account SET display_name = ?, state = 'expired' WHERE id = ?").run("新的显示名", account.id);
  await publisher["relay.pull"]();
  const latest = await getGroupSnapshot({ url, token: PUSH });
  assert.deepEqual(latest.device, first.device);
  assert.ok(latest.reportedAt >= first.reportedAt);
  assert.equal(latest.groups[0].accounts[0].name, "新的显示名");
  assert.equal(latest.groups[0].accounts[0].state, "needs_login");
  assert.ok(!Object.hasOwn(await ping({ url, token: PUSH, details: true }), "groupSnapshot"));
  conn.prepare("UPDATE account SET state = 'ok' WHERE id = ?").run(account.id);
  await publisher["relay.pull"]();
});

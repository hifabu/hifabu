// 制作机到发布机的首次交付、入库回报和重放。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  setupRelay, cleanupRelay,
  ROOT, MAKER, PUBLISHER, CLOUD, core, as, store,
  createCoreHandlers, findCommand, updateConfig, readConfig, deliverPending, NEW_WORK_DELAY_MS, PUSH,
  PULL, logs, mk, maker, publisher, relay, url,
  startDaemon, cli, relaySpace, sha, video, manifestFile, goodDoc, cloudBlobs, cloudDeliveries,
} from "./relay-flow-fixture.mjs";

before(setupRelay);
after(cleanupRelay);

test("ACC-relay-02 / ACC-deliver-02 work.push / relay.* / delivery.* 都在命令表里", () => {
  for (const name of ["work.push", "relay.status", "relay.connect", "relay.pull", "relay.retry", "relay.dismiss", "delivery.list", "delivery.show"]) assert.ok(findCommand(name), name);
  assert.equal(findCommand("work.push").http.method, "POST");
});

test("ACC-relay-02 / ACC-words-02 未接入 Hifabu 时说明怎么接入；connect 校验 token 种类，写配置权限 600，token 不进日志", async () => {
  as(MAKER);
  const m = manifestFile("m0.json", goodDoc());
  video("a.mp4", Buffer.from("aaaa"));
  await assert.rejects(maker["work.push"]({ manifest: m, group: "主号组" }), /这台电脑还没接入 Hifabu。请在系统页的「设备」里接入，或在 Hifabu 插件里登录。/);

  // 拉取 token 当推送 token 用：拒绝
  await assert.rejects(maker["relay.connect"]({ url, token: PULL, push: true }), /拉取令牌/);
  await assert.rejects(maker["relay.connect"]({ url, token: "wrong", push: true }), /Hifabu 无法验证这台电脑的登录/);
  assert.equal(readConfig().relay, undefined, "没连成功就不写配置");

  const r = await maker["relay.connect"]({ url: `${url}/`, token: PUSH, push: true });
  assert.equal(r.connected, true);
  assert.ok(!JSON.stringify(r).includes(PUSH));
  assert.equal(readConfig().relay.url, url, "地址去掉结尾斜杠");
  if (process.platform !== "win32") assert.equal(statSync(core.paths().configFile).mode & 0o777, 0o600);
  assert.ok(!logs.some((l) => l.includes(PUSH) || l.includes(PULL)), "token 不进日志");
});

test("ACC-relay-02 清单不合格当场报错、不上传（云端一个字节都没有）", async () => {
  as(MAKER);
  const before = [cloudBlobs().length, cloudDeliveries().length];
  const cases = [
    [manifestFile("bad1.json", goodDoc("不存在.mp4")), /找不到成片/],
    [manifestFile("bad2.json", { ...goodDoc(), cuts: [{ title: "长片", copy: { 微博: { title: "x" } }, versions: [{ language: "zh", asset: "a.mp4" }] }] }), /不认识的平台/],
    [manifestFile("bad3.json", { ...goodDoc(), cuts: [{ title: "长片", copy: { xiaohongshu: { title: "这个标题肯定超过了小红书的二十个字的限制所以要被拒绝" } }, versions: [{ language: "zh", asset: "a.mp4" }] }] }), /小红书/],
    [manifestFile("bad4.json", { title: "没有成片", cuts: [] }), /至少要有一支成片/],
    [manifestFile("bad-source.json", { ...goodDoc(), source: " " }), /来源\s*不能为空/],
    [join(ROOT, "src", "nope.json"), /找不到清单/],
  ];
  for (const [manifest, re] of cases) await assert.rejects(maker["work.push"]({ manifest, group: "主号组" }), re);
  await assert.rejects(maker["work.push"]({ manifest: manifestFile("ok.json", goodDoc()), group: " " }), /账号组/);
  assert.deepEqual([cloudBlobs().length, cloudDeliveries().length], before);
});

let deliveryId;
test("ACC-relay-02 / ACC-words-02 交付成功：显示投递号和「等发布机来取」，制作机本地不建作品", async () => {
  as(MAKER);
  const r = await maker["work.push"]({ manifest: manifestFile("good.json", goodDoc()), group: "主号组" });
  deliveryId = r.id;
  assert.match(r.id, /^dl_[0-9a-f]+$/);
  assert.equal(r.message, `已交到 Hifabu，等发布机来取。投递 ${r.id}。发布机收下后会等你确认。`);
  assert.deepEqual(r.files, [{ name: "a.mp4", size: 4, upload: true }]);
  assert.equal(store.listWorks().length, 0, "制作机本地不建作品");
  assert.ok(cloudBlobs().includes(sha(Buffer.from("aaaa"))));
  const d = JSON.parse(readFileSync(join(CLOUD, "deliveries", `${deliveryId}.json`)));
  assert.equal(d.state, "pending");
  assert.equal(d.group, "主号组");
});

test("ACC-relay-03 发布机 connect 后 pull：下载、核对、入库，平台稿全部待确认，回报「已入库」", async () => {
  as(PUBLISHER);
  assert.equal(publisher["relay.status"]().connection, "not_configured");
  await assert.rejects(publisher["relay.pull"](), /还没有连中转/);
  await assert.rejects(publisher["relay.connect"]({ url, token: PUSH }), /推送令牌/);
  await publisher["relay.connect"]({ url, token: PULL });

  const r = await publisher["relay.pull"]();
  assert.deepEqual(r.ingested, [deliveryId]);
  const list = store.listWorks();
  assert.equal(list.length, 1);
  const w = store.showWork(list[0].id);
  assert.equal(w.title, "中转测试作品");
  assert.equal(w.source, join(core.paths().state, "relay-inbox", deliveryId), "旧清单按投递号入库");
  const pubs = w.cuts.flatMap((c) => c.publishes);
  assert.deepEqual(pubs.map((p) => p.platform).sort(), ["bilibili", "xiaohongshu"]);
  assert.ok(pubs.every((p) => p.state === "pending_confirm"), "一律待确认");
  assert.equal(pubs.find((p) => p.platform === "bilibili").title, "B站标题", "文案跟着清单走");
  // 文件落在发布机本地、哈希一致
  const asset = w.cuts[0].versions[0].asset;
  assert.ok(asset.startsWith(join(PUBLISHER, ".local", "state", "versekit", "relay-inbox")));
  assert.equal(sha(readFileSync(asset)), sha(Buffer.from("aaaa")));
  // 回报了「已入库」
  assert.equal(JSON.parse(readFileSync(join(CLOUD, "deliveries", `${deliveryId}.json`))).state, "ingested");
  // 没有任何发布任务被排进队列：没确认的到时间也不会发
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM run WHERE kind='publish'").get().n, 0);
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM publish WHERE state != 'pending_confirm'").get().n, 0);
});

test("ACC-relay-04 新作品出现在「今天」等确认；vk relay status 给出连接状态与上次拉取时间", async () => {
  as(PUBLISHER);
  const today = publisher["today"]({});
  assert.ok(JSON.stringify(today).includes("中转测试作品"));
  const s = publisher["relay.status"]();
  assert.equal(s.connection, "ok");
  assert.equal(s.configured, true);
  assert.ok(s.lastPullAt > Date.now() - 60e3);
  assert.equal(s.intervalMinutes, 5);
  assert.deepEqual(s.downloading, []);
  assert.equal(s.recent[0].state, "ingested");
  assert.ok(!JSON.stringify(s).includes(PULL), "状态里没有 token");
});

test("ACC-outdated-04 发布机显示被挡期数，同一批只通知一次，更新后清零", async () => {
  let reply = { deliveries: [], waitingForPublisherUpdateCount: 2, waitingForPublisherUpdateBatch: sha("first batch") };
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    as(join(ROOT, "waiting-publisher"));
    core.migrate();
    updateConfig({ relay: { url: `http://127.0.0.1:${server.address().port}`, pull_token: PULL } });
    const publisher = createCoreHandlers({ offline: true });
    const count = (machine = publisher) => machine["relay.status"]().waitingForPublisherUpdateCount;
    const cards = [];
    const notification = {
      channel: { channel: "feishu", async send({ card }) { cards.push(card); return { messageId: "om_local" }; } },
      binding: { external_user_id: "fake-owner" },
    };
    assert.equal(count(), 0);
    await publisher["relay.pull"]();
    assert.equal(count(), 2);
    assert.equal((await deliverPending(notification)).sent, 1);

    const restarted = createCoreHandlers({ offline: true });
    assert.equal(count(restarted), 2);
    await restarted["relay.pull"]();
    assert.equal((await deliverPending(notification)).sent, 0);

    reply.waitingForPublisherUpdateBatch = sha("different IDs, same count");
    await restarted["relay.pull"]();
    assert.equal(count(restarted), 2);
    assert.equal((await deliverPending(notification)).sent, 1);
    assert.deepEqual(cards.map((card) => card.elements[0].text.content), Array(2).fill(
      "有 2 期新内容要更新后才能收\n在发布机的「系统」页点「现在更新」，更新后会自动收下。",
    ));

    reply = { deliveries: [], waitingForPublisherUpdateCount: 0 };
    await restarted["relay.pull"]();
    assert.equal(count(restarted), 0);
    assert.equal((await deliverPending(notification)).sent, 0);
    reply = { deliveries: [] }; // A relay that predates the extra fields.
    await restarted["relay.pull"]();
    assert.equal(count(restarted), 0);
    assert.equal((await deliverPending(notification)).sent, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    as(PUBLISHER);
  }
});

test("ACC-deliver-04 制作机读到入库摘要与来取时间，同一待确认事件供今天和飞书复用", async () => {
  as(PUBLISHER);
  const work = store.listWorks()[0];
  const expected = `新到 1 期：${work.title}，2 条等你确认`;
  assert.deepEqual(publisher.today({}).arrivals, [{ workId: work.id, count: 2, message: expected }]);
  const cards = [];
  const channel = { channel: "feishu", async send({ card }) {
    cards.push(card);
    return { messageId: "om_local" };
  } };
  const notification = { channel, binding: { external_user_id: "fake-owner" }, now: Date.now() + NEW_WORK_DELAY_MS + 1 };
  assert.equal((await deliverPending(notification)).sent, 1);
  assert.equal((await deliverPending(notification)).sent, 0);
  assert.deepEqual(cards.map((card) => card.header.title.content), [`主号组 · 新到 ${work.title}，2 条等待确认`]);
  assert.ok(cards[0].body.elements.some((element) => element.content?.includes(expected)), "飞书仍展示中转到达摘要");

  as(MAKER);
  const row = await maker["delivery.show"]({ id: deliveryId });
  assert.equal(row.state, "awaiting_confirmation");
  assert.ok(row.lastPullAt > Date.now() - 60e3);
  assert.equal(row.summary.workId, work.id);
  assert.deepEqual(row.summary.drafts.map((d) => [d.platform, d.account]).sort(), [["bilibili", "@b"], ["xiaohongshu", "@x"]]);
  assert.ok(row.summary.drafts.every((draft) => draft.suggestedAt === null && draft.timeSource === "system"), "系统排的建议时间不回报给制作机（ACC-user-time-01）");
  assert.deepEqual(row.summary.rejected, []);
  assert.deepEqual((await maker["delivery.list"]()).deliveries.find((d) => d.id === deliveryId), row);
  assert.ok(!JSON.stringify(row).includes(ROOT), "查投递不会带上源文件路径");
});

test("ACC-relay-03 同一投递 id 只入库一次：重复拉取、中转状态丢了、服务重启都不重复", async () => {
  as(PUBLISHER);
  await publisher["relay.pull"]();
  assert.equal(store.listWorks().length, 1, "重复拉取");

  // 模拟「回报没送到」：中转还把它当待拉取
  const f = join(CLOUD, "deliveries", `${deliveryId}.json`);
  const d = JSON.parse(readFileSync(f));
  writeFileSync(f, JSON.stringify({ ...d, state: "pending", ingested_at: undefined, summary: undefined }));
  const restarted = mk(); // 服务重启 = 新的 handlers，记录在库里
  const r = await restarted["relay.pull"]();
  assert.deepEqual(r.skipped, [deliveryId]);
  assert.equal(store.listWorks().length, 1, "没有重复作品");
  assert.equal(core.open().prepare("SELECT COUNT(*) n FROM publish").get().n, 2, "没有重复平台稿");
  assert.equal(JSON.parse(readFileSync(f)).state, "ingested", "补报了「已入库」");
  assert.deepEqual(JSON.parse(readFileSync(f)).summary, d.summary, "补报也带原有摘要");
});

test("ACC-deliver-02 CLI 与 HTTP 走相同预览，只读校验、估到达时间、提示空间和文案超限", async () => {
  as(MAKER);
  video("preview.mp4", Buffer.alloc(1_300_000, 7));
  video("preview.png", Buffer.from("preview-cover"));
  const doc = { ...goodDoc("preview.mp4"), title: "预览作品" };
  doc.cuts[0].cover = "preview.png";
  doc.cuts[0].copy = { title: "长".repeat(24), bilibili: { title: "短标题" } };
  const manifest = manifestFile("preview.json", doc);
  const explicit = structuredClone(doc);
  explicit.cuts[0].copy.xiaohongshu = { title: "长".repeat(25) };
  const explicitManifest = manifestFile("preview-explicit.json", explicit);
  const wireCalls = [];
  const capture = (req) => wireCalls.push([req.method, req.url]);
  relay.server.prependListener("request", capture);
  const daemon = await startDaemon({ handlers: maker, port: 0, runQueue: false, offline: true });
  try {
    const connect = JSON.parse(await cli("relay", "connect", url, "--token", PUSH, "--push", "--group", "主号组"));
    assert.equal(connect.defaultGroup, "主号组");
    assert.equal(readConfig().relay.default_group, "主号组");
    if (process.platform !== "win32") assert.equal(statSync(core.paths().configFile).mode & 0o777, 0o600);
    wireCalls.length = 0;
    relaySpace.freeBytes = 1.5 * 1024 ** 3;
    const before = { blobs: cloudBlobs(), deliveries: cloudDeliveries(), config: readConfig() };
    const preview = JSON.parse(await cli("work", "push", manifest, "--dry-run"));
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/works/push`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest, dryRun: true }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), preview);
    assert.equal(preview.group, "主号组");
    assert.deepEqual(preview.files, [{ name: "preview.mp4", size: 1_300_000, upload: true }, { name: "preview.png", size: 13, upload: true }]);
    assert.equal(preview.totalBytes, preview.bytes);
    assert.equal(preview.etaSeconds, preview.transfer.uploadSeconds + preview.transfer.downloadSeconds);
    assert.equal(preview.transfer.downloadSeconds, Math.ceil(preview.bytes / preview.transfer.downloadBytesPerSecond));
    assert.equal(preview.freeBytes, relaySpace.freeBytes);
    assert.equal(preview.warnings[0].message, "Hifabu 传片空间不足，剩余 1.5GB，交付后需保留 2.0GB。已送到发布机的旧投递满 7 天会自动清理。");
    assert.deepEqual(preview.rejected, []);
    const defaultOverlimit = preview.problems.find((r) => r.code === "copy_too_long" && r.platform === "xiaohongshu");
    assert.match(defaultOverlimit.reason, /标题 24 字，小红书最多 20 字/);
    const named = await maker["work.push"]({ manifest: explicitManifest, group: "临时组", dryRun: true });
    assert.equal(named.group, "临时组");
    assert.deepEqual(named.rejected, []);
    const explicitOverlimit = named.problems.find((r) => r.code === "copy_too_long" && r.platform === "xiaohongshu");
    assert.match(explicitOverlimit.reason, /标题 25 字，小红书最多 20 字/);
    assert.deepEqual({ blobs: cloudBlobs(), deliveries: cloudDeliveries(), config: readConfig() }, before);
    assert.ok(wireCalls.every(([method]) => method === "GET"));
    assert.deepEqual(wireCalls.map(([, path]) => path).sort(), [
      "/v1/ping?details=1", "/v1/group-snapshot", `/v1/blobs/${sha(Buffer.alloc(1_300_000, 7))}/status`, `/v1/blobs/${sha("preview-cover")}/status`,
    ].flatMap((path) => Array(3).fill(path)).sort());
    assert.equal(store.listWorks().length, 0);
    const listing = JSON.parse(await cli("delivery", "list"));
    const status = JSON.parse(await cli("delivery", "show", deliveryId));
    const apiStatus = await fetch(`http://127.0.0.1:${daemon.port}/api/deliveries/${deliveryId}`).then((res) => res.json());
    assert.deepEqual(status, apiStatus);
    assert.deepEqual(listing.deliveries.find((row) => row.id === deliveryId), Object.fromEntries(Object.entries(status).filter(([key]) => key !== "ok")));
  } finally {
    relaySpace.freeBytes = 50 * 1024 ** 3;
    relay.server.off("request", capture);
    await daemon.close();
  }
});

test("ACC-deliver-04 制作机上传中可查看进度，默认组用于正式交付，发布机回报部分拒绝", async () => {
  as(MAKER);
  const asset = "partial-drafts.mp4";
  const contents = Buffer.alloc(300_000, 8);
  video(asset, contents);
  const doc = { ...goodDoc(asset), title: "部分平台拒绝" };
  doc.cuts[0].copy = { title: "长".repeat(24), bilibili: { title: "B站短标题" } };
  const manifest = manifestFile("partial-drafts.json", doc);
  const realFetch = globalThis.fetch;
  const { promise: blocked, resolve: started } = Promise.withResolvers();
  const { promise: proceed, resolve: resume } = Promise.withResolvers();
  let statusRequests = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input) === `${url}/v1/blobs/${sha(contents)}/status` && ++statusRequests === 2) {
      started();
      await proceed;
    }
    return realFetch(input, init);
  };
  const pushing = maker["work.push"]({ manifest });
  let sent;
  try {
    await Promise.race([blocked, pushing]);
    const active = (await maker["delivery.list"]()).deliveries.find((row) => row.state === "uploading");
    assert.equal(active.group, "主号组");
    assert.deepEqual(active.progress, { bytes: 0, totalBytes: contents.length, percent: 0, etaSeconds: 1, bytesPerSecond: 1.1e6 });
    assert.equal((await maker["delivery.show"]({ id: active.id })).label, "正在传");
  } finally {
    resume();
    globalThis.fetch = realFetch;
    sent = await pushing;
  }
  const waiting = await maker["delivery.show"]({ id: sent.id });
  assert.equal(waiting.state, "waiting");
  assert.match(waiting.message, /^已交到 Hifabu，等发布机来取。/);
  as(PUBLISHER);
  await publisher["relay.pull"]();
  as(MAKER);
  const received = await maker["delivery.show"]({ id: sent.id });
  assert.equal(received.state, "awaiting_confirmation");
  // ACC-confirm-fb-01/13：文案超限不再拒绝，小红书稿照常生成，带 blockers，回报里按「账号 + 原因」合并成一项。
  assert.deepEqual(received.summary.drafts.map((d) => d.platform).sort(), ["bilibili", "xiaohongshu"]);
  assert.deepEqual(received.summary.rejected, []);
  assert.equal(received.summary.problems.length, 1);
  assert.equal(received.summary.problems[0].platform, "xiaohongshu");
  assert.equal(received.summary.problems[0].reason, "标题 24 字，小红书最多 20 字");
  assert.equal(received.summary.problems[0].cuts, 1);
  assert.match(received.message, /1 条等你确认；小红书的文案要先改短，共 1 条/);
});

test("ACC-deliver-04 / ACC-words-02 上传没到 Hifabu 也有失败原因和下一步，重启后可查", async () => {
  as(MAKER);
  const asset = "upload-failure.mp4";
  video(asset, "low-disk-upload");
  const manifest = manifestFile("upload-failure.json", { ...goodDoc(asset), title: "上传失败" });
  relaySpace.freeBytes = 1024 ** 3;
  try {
    await assert.rejects(maker["work.push"]({ manifest }), { code: "disk_low" });
    const restarted = mk();
    const failure = (await restarted["delivery.list"]()).deliveries.find((row) => row.title === "上传失败");
    assert.equal(failure.errorCode, "disk_low");
    assert.match(failure.reason, /^Hifabu 传片空间不足.*已送到发布机的文件满 7 天会自动清理。$/);
    assert.equal(failure.nextStep, "等 Hifabu 有足够的传片空间后再试。");
    assert.equal((await restarted["delivery.show"]({ id: failure.id })).state, "failed");
  } finally {
    relaySpace.freeBytes = 50 * 1024 ** 3;
  }
});

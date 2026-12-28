// 封面兼容、文案限制、登录提醒和更新。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import {
  setupRelay, cleanupRelay,
  ROOT, MAKER, PUBLISHER, CLOUD, core, as, store,
  shownArgs, createCoreHandlers, formatDelivery, startDaemon, updateConfig, getDeliveryStatus,
  getGroupSnapshot, listDeliveries, ping, publishInputFor, resolvePublishAsset, resolvePublishCopy, PUSH,
  PULL, maker, publisher, relay, url,
  sha, video, manifestFile, cloudBlobs,
  multiCutDelivery, deliver,
  connectRelay,
} from "./relay-flow-fixture.mjs";

before(async () => {
  await setupRelay();
  await connectRelay();
});
after(cleanupRelay);

test("ACC-covers-03/04/05/06、ACC-outdated-01/02/03: 多封面原样交，发布机更新后收下", async () => {
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "多比例封面组" });
  for (const platform of ["bilibili", "xiaohongshu", "youtube", "tiktok-api"]) {
    store.addAccount({ platform, handle: `@covers-${platform}`, groupId: group.id });
  }
  await publisher["relay.pull"]();
  const makerConn = { url, token: PUSH };
  const publisherConn = { url, token: PULL, accepts: ["hifabu.delivery/1"], features: ["cut-targets"] };
  const snapshot = await getGroupSnapshot(makerConn);
  assert.ok((await ping(makerConn)).features.includes("cut-covers"));
  assert.ok(snapshot.features.includes("cut-covers"));
  assert.deepEqual(snapshot.groups.find((g) => g.name === group.name).accounts.find((a) => a.platform === "tiktok").backend, "tiktok-api");

  const png = (name, width, height, bytes = 33) => {
    const data = Buffer.alloc(bytes);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(data);
    data.writeUInt32BE(width, 16);
    data.writeUInt32BE(height, 20);
    video(name, data);
    return { name, size: data.length, sha256: sha(data) };
  };
  const portrait = png("portrait.png", 1080, 1440);
  const landscape = png("landscape.png", 1280, 720);
  const generic = png("generic.png", 1200, 900);
  const oversized = png("oversized.png", 1920, 1080, 3 * 1024 ** 2);
  const undersized = png("undersized.png", 320, 180);
  const vertical = png("vertical.png", 1080, 1920);
  const doc = multiCutDelivery("test/covers", group.name, ["带通用", "无通用", "封面太大", "封面太小", "官方接口"]);
  Object.assign(doc.cuts[0], { platforms: ["bilibili", "xiaohongshu", "youtube"], cover: generic, covers: { "3:4": portrait, "16:9": landscape } });
  Object.assign(doc.cuts[1], { platforms: ["bilibili"], covers: { "16:9": landscape } });
  Object.assign(doc.cuts[2], { platforms: ["youtube"], cover: landscape, covers: { "16:9": oversized } });
  Object.assign(doc.cuts[3], { platforms: ["youtube"], covers: { "16:9": undersized } });
  Object.assign(doc.cuts[4], { platforms: ["tiktok"], covers: { "9:16": vertical } });
  const manifest = manifestFile("cut-covers.json", doc);
  await listDeliveries({ ...publisherConn, groupSnapshot: { ...snapshot, reportedAt: Date.now() + 1 } });
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  const before = cloudBlobs().sort();
  const preview = await maker["work.push"]({ manifest, dryRun: true });
  assert.deepEqual(cloudBlobs().sort(), before);
  const updateMessage = "发布机上的 Hifabu 版本旧，暂时收不了这一期：在那台电脑的「系统」页点「现在更新」，更新后会自动收下，不用重新交。";
  assert.deepEqual(preview.warnings.filter(({ code }) => code === "publisher_outdated"), [{ code: "publisher_outdated", message: updateMessage }]);
  const delivery = await maker["work.push"]({ manifest });
  assert.equal(delivery.state, "pending");
  assert.deepEqual(delivery.warnings.filter(({ code }) => code === "publisher_outdated"), [{
    code: "publisher_outdated", message: "已经交到 Hifabu。" + updateMessage,
  }]);
  assert.ok(cloudBlobs().length > before.length);
  const cloudStatus = await getDeliveryStatus({ ...makerConn, id: delivery.id });
  assert.equal(cloudStatus.state, "pending");
  assert.equal(cloudStatus.waitingForPublisherUpdate, true);
  assert.deepEqual(cloudStatus.manifest, doc);
  assert.equal(JSON.parse(readFileSync(join(CLOUD, "deliveries", delivery.id + ".json"), "utf8")).waitingForPublisherUpdate, undefined);
  const waiting = await maker["delivery.show"]({ id: delivery.id });
  assert.equal(waiting.state, "waiting_for_publisher_update");
  assert.equal(waiting.message, "还在 Hifabu 上，等发布机更新后收下。");
  assert.deepEqual((await maker["delivery.list"]()).deliveries.find(({ id }) => id === delivery.id), waiting);
  const oldRelayRequests = [];
  const oldRelay = createServer((req, res) => {
    oldRelayRequests.push(req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ accepts: ["hifabu.delivery/1"], relay: { features: ["cut-targets"] }, features: ["cut-targets", "cut-covers"] }));
  });
  await new Promise((resolve) => oldRelay.listen(0, "127.0.0.1", resolve));
  try {
    updateConfig({ relay: { url: `http://127.0.0.1:${oldRelay.address().port}`, push_token: PUSH } });
    await assert.rejects(maker["work.push"]({ manifest }), { code: "service_outdated" });
    assert.deepEqual(oldRelayRequests, ["/v1/ping?details=1"]);
  } finally {
    updateConfig({ relay: { url, push_token: PUSH } });
    await new Promise((resolve) => oldRelay.close(resolve));
  }
  const legacy = multiCutDelivery("test/legacy-with-covers-feature", group.name, ["旧清单"]);
  const legacyPush = await maker["work.push"]({ manifest: manifestFile("cut-covers-legacy.json", legacy) });
  const oldPull = await listDeliveries(publisherConn);
  assert.ok(oldPull.some(({ id }) => id === legacyPush.id));
  assert.ok(!oldPull.some(({ id }) => id === delivery.id));
  const pullReply = (cfg) => listDeliveries(cfg, { includeMetadata: true });
  const oldReply = await pullReply(publisherConn);
  assert.deepEqual(oldReply.deliveries, oldPull);
  assert.equal(oldReply.waitingForPublisherUpdateCount, 1);
  assert.match(oldReply.waitingForPublisherUpdateBatch, /^[0-9a-f]{64}$/);
  assert.equal((await pullReply(publisherConn)).waitingForPublisherUpdateBatch, oldReply.waitingForPublisherUpdateBatch);
  assert.equal((await maker["delivery.show"]({ id: legacyPush.id })).state, "waiting");
  const features = ["cut-targets", "cut-covers"];
  const wrongVersion = await pullReply({ ...publisherConn, accepts: ["hifabu.delivery/2"], features });
  assert.ok(!wrongVersion.deliveries.some(({ id }) => id === delivery.id));
  assert.equal(wrongVersion.waitingForPublisherUpdateCount, 2);
  assert.equal((await maker["delivery.show"]({ id: delivery.id })).state, "waiting_for_publisher_update");
  const upgradedPull = await pullReply({ ...publisherConn, features });
  assert.equal(upgradedPull.waitingForPublisherUpdateCount, 0);
  assert.equal(upgradedPull.waitingForPublisherUpdateBatch, undefined);
  assert.deepEqual(upgradedPull.deliveries.find(({ id }) => id === delivery.id).manifest, doc);
  assert.equal((await maker["delivery.show"]({ id: delivery.id })).state, "waiting");

  const expected = [
    ["带通用", "bilibili", "4:3", "cover_missing_ratio", /通用封面/],
    ["带通用", "bilibili", "16:9", "cover_unsupported", /^B站用 4:3 那张，16:9 那张暂时用不上$/],
    ["无通用", "bilibili", "4:3", "cover_missing_ratio", /B站默认封面/],
    ["封面太大", "youtube", "16:9", "cover_too_large", /3145728.*2097152.*通用封面/],
    ["封面太小", "youtube", "16:9", "cover_too_small", /320px.*640px.*默认封面/],
    ["官方接口", "tiktok-api", "9:16", "cover_unsupported", /从视频里选一帧/],
  ];
  const checkProblems = (result) => {
    assert.equal(result.confirmBlocked, 0);
    for (const [cut, platform, slot, code, reason] of expected) {
      const problem = result.problems.find((p) => p.cut === cut && p.platform === platform && p.slot === slot && p.code === code);
      assert.ok(problem, [cut, platform, slot, code].join(" "));
      assert.equal(problem.blocksConfirm, false);
      assert.match(problem.reason, reason);
    }
  };
  checkProblems(preview);
  checkProblems(delivery);
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested.sort(), [delivery.id, legacyPush.id].sort());
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id: delivery.id });
  assert.equal(receipt.state, "awaiting_confirmation");
  checkProblems(receipt.summary);
  assert.ok(receipt.summary.problems.every((p) => p.accountId && p.account && p.handle));
  as(PUBLISHER);
  const { work } = await createCoreHandlers({ offline: true })["work.show"]({ workId: receipt.summary.workId });
  const draft = (cut, platform) => work.cuts.find(({ title }) => title === cut).publishes.find((p) => p.platform === platform);
  const selection = (cut, platform) => publishInputFor(draft(cut, platform).id, { dryRun: true });
  assert.match(selection("带通用", "xiaohongshu").covers["3:4"], /portrait\.png$/);
  assert.match(selection("带通用", "youtube").covers["16:9"], /landscape\.png$/);
  assert.match(selection("封面太大", "youtube").covers["16:9"], /landscape\.png$/);
  assert.match(draft("带通用", "youtube").covers[0].url, /\/cover\?slot=16%3A9$/);
  assert.deepEqual(readFileSync(store.publishCoverFile(draft("带通用", "youtube").id, "16:9")), readFileSync(join(ROOT, "src", landscape.name)));
  assert.deepEqual(selection("封面太小", "youtube").covers, {});
  assert.match(selection("封面太大", "youtube").coverNotes[0], /^封面没设上/);
  assert.equal(draft("官方接口", "tiktok-api").covers[0].source, "platform_default");
  const { default: bili } = await import("../../adapter-bilibili/src/index.mjs");
  const biliDryRun = () => bili.publish(selection("带通用", "bilibili"));
  const args = (await biliDryRun()).args;
  assert.match(args[args.indexOf("--cover") + 1], /generic\.png$/);
  assert.equal((await bili.publish(selection("无通用", "bilibili"))).args.includes("--cover"), false);
  core.open().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?")
    .run(JSON.stringify({ cover: join(ROOT, "src", portrait.name) }), draft("带通用", "bilibili").id);
  const overridden = (await biliDryRun()).args;
  assert.match(overridden[overridden.indexOf("--cover") + 1], /portrait\.png$/);

  const youtubeId = draft("带通用", "youtube").id;
  core.transitionPublish(youtubeId, "queued");
  core.transitionPublish(youtubeId, "auto_running");
  core.transitionPublish(youtubeId, "published", { patch: { external_id: "covers-offline" } });
  as(MAKER);
  const puts = [];
  const capture = (req) => { if (req.method === "PUT") puts.push(req.url); };
  relay.server.on("request", capture);
  try {
    assert.equal((await maker["work.push"]({ manifest })).bytes, 0);
    assert.deepEqual(puts, []);
  } finally {
    relay.server.off("request", capture);
  }
  as(PUBLISHER);
  await publisher["relay.pull"]();

  doc.cuts[0].covers["16:9"] = png("updated-landscape.png", 1600, 900);
  as(MAKER);
  const revised = manifestFile("cut-covers-revised.json", doc);
  const revisedPreview = await maker["work.push"]({ manifest: revised, dryRun: true });
  assert.deepEqual(revisedPreview.publishedChangedPreview.map(({ platform, fields }) => ({ platform, fields })), [{ platform: "youtube", fields: ["cover"] }]);
  const revisedDelivery = await maker["work.push"]({ manifest: revised });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [revisedDelivery.id]);
  assert.equal(basename(publishInputFor(youtubeId).covers["16:9"]), "landscape.png");
  assert.deepEqual(store.markPublishEdited({ publishId: youtubeId }).fields, ["cover"]);
  assert.equal(basename(publishInputFor(youtubeId).covers["16:9"]), "updated-landscape.png");
});

test("ACC-covers-04: doctor reports all unverified specs and adapters expose their upload slots", async () => {
  const { COVER_SPECS } = await import("../src/plan-rules.mjs");
  const { loadAdapters } = await import("../src/adapters.mjs");
  const { doctorReport } = await import("../src/doctor.mjs");
  const { adapters: loaded } = await loadAdapters();
  assert.deepEqual(Object.fromEntries(loaded.map(({ platform, cover }) => [platform, cover === false ? false : cover.slots])), {
    bilibili: ["4:3"], douyin: ["9:16"], shipinhao: ["3:4", "4:3"], tiktok: ["9:16"],
    "tiktok-api": false, xiaohongshu: ["3:4"], youtube: ["16:9"],
  });
  assert.deepEqual(COVER_SPECS.bilibili.slots, ["4:3", "16:9"]);
  assert.deepEqual(COVER_SPECS.youtube.details["16:9"], { width: 1280, height: 720, maxBytes: 2 * 1024 ** 2, minWidth: 640, formats: ["jpeg", "png", "gif"] });
  assert.ok(Object.values(COVER_SPECS).every(({ verified }) => verified === false));
  const report = doctorReport().checks.find(({ id }) => id === "cover_specs");
  assert.equal(report.ok, false);
  for (const label of ["B站", "抖音", "小红书", "视频号", "YouTube", "TikTok", "TikTok 官方接口"]) {
    assert.ok(report.detail.includes(label));
  }
});

test("ACC-partial-02 发布机接收完整的超长专属标题，报告超量，改短即可确认", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "专属超限组" });
  store.addAccount({ platform: "xiaohongshu", handle: "离线小红书", groupId: group.id });
  await publisher["relay.pull"]();
  assert.ok((await ping({ url, token: PUSH })).features.includes("copy-overlimit"));
  const doc = multiCutDelivery("test/copy-overlimit", group.name, ["专属超限成片"]);
  const original = "长".repeat(25);
  doc.cuts[0].copy.xiaohongshu = { title: original };

  const receipt = await deliver(doc);
  assert.equal(receipt.state, "awaiting_confirmation");
  assert.deepEqual(receipt.summary.rejected, []);
  const [{ publishId }] = receipt.summary.drafts;
  const [problem] = receipt.summary.problems;
  assert.equal(problem.code, "copy_too_long");
  assert.equal(problem.blocksConfirm, true);
  assert.deepEqual(problem.overage, { platform: "xiaohongshu", label: "标题", actual: 25, limit: 20, unit: "字" });
  assert.match(problem.reason, /标题 25 字，小红书最多 20 字/);
  const output = formatDelivery(receipt, { showCuts: true }).join("\n");
  assert.match(output, /小红书标题超了 5 字，已经交过去，确认前在发布机上改短/);
  assert.doesNotMatch(output, /入库/);

  as(PUBLISHER);
  try {
    assert.equal(resolvePublishCopy(publishId).title, original);
    assert.throws(() => publisher["publish.approve"]({ publishId }), (e) => e.code === "publish_blocked");
    publisher["publish.edit"]({ publishId, title: "改短的专属标题" });
    assert.deepEqual(store.publishBlockers([publishId])[publishId], []);
    assert.equal(publisher["publish.approve"](shownArgs({ publishId })).approved[0].state, "queued");
  } finally {
    as(MAKER);
  }
});

test("ACC-edit-04/12 / ACC-nolink-01 发布机回报字数超限和文案回退，修正后清零", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "文案检查组" });
  for (const platform of ["xiaohongshu", "youtube"]) store.addAccount({ platform, handle: `@${platform}-copy`, groupId: group.id });
  await publisher["relay.pull"]();
  as(MAKER);
  const doc = multiCutDelivery("p_copy/1", group.name, ["小红书版", "YouTube版", "超限版"]);
  const body = "正文原文链接 assurelane.ai，接着写完这段用来测试通用正文回退的内容。";
  Object.assign(doc.cuts[0], { platforms: ["xiaohongshu"], copy: { default: { body, tags: ["中转"] }, xiaohongshu: { title: "版一" } } });
  Object.assign(doc.cuts[1], { platforms: ["youtube"], copy: { default: { body } } });
  Object.assign(doc.cuts[2], { platforms: ["xiaohongshu"], copy: { default: { title: "长".repeat(25) } } });
  const first = await deliver(doc);
  assert.equal(first.summary.created.length, 3);
  assert.deepEqual(first.summary.rejected, []);
  assert.deepEqual(first.summary.problems.map(({ code, platform, field, blocksConfirm }) => ({ code, platform, field, blocksConfirm })), [
    { code: "copy_too_long", platform: "xiaohongshu", field: "title", blocksConfirm: true },
  ]);
  assert.equal(first.confirmBlocked, 1);
  assert.equal(first.summary.confirmBlocked, 1);
  assert.match(first.message, /^能交，但有 1 条到了发布机也确认不了，先改再交更省事。/);
  const warnings = first.summary.warnings;
  assert.deepEqual(warnings.map(({ code, cut, platform, fields, bodyPreview }) => ({ code, cut, platform, fields, bodyPreview })), [{
    code: "copy_fallback", cut: "小红书版", platform: "xiaohongshu", fields: ["body", "tags"], bodyPreview: [...body].slice(0, 30).join(""),
  }]);
  assert.equal(warnings[0].blocksConfirm, false);

  Object.assign(doc.cuts[0].copy.xiaohongshu, { body: "小红书专属正文", tags: ["专属"] });
  doc.cuts[2].copy.default.title = "短标题";
  const second = await deliver(doc);
  assert.equal(second.confirmBlocked, 0);
  assert.deepEqual(second.summary.problems, []);
  assert.deepEqual(second.summary.warnings ?? [], []);
});

test("ACC-edit-15 / ACC-nolink-01 B 站排队稿错过排期后，网页改正文使用新素材", async (t) => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "错过排期改稿组" });
  const account = store.addAccount({ platform: "bilibili", handle: "@b-reconfirm-edit", groupId: group.id });
  await publisher["relay.pull"]();
  const manifest = (revision) => {
    const doc = multiCutDelivery("test/reconfirm-edit", group.name, ["B站成片"], revision);
    doc.cuts[0].platforms = ["bilibili"];
    return doc;
  };
  const receipt = await deliver(manifest());
  as(PUBLISHER);
  const workId = store.getRelayDelivery(receipt.id).workId;
  const [cut] = store.showWork(workId).cuts;
  const [{ id: publishId }] = cut.publishes;
  const originalAsset = resolvePublishAsset(publishId).asset;
  const { runId, scheduledAt } = publisher["publish.approve"](shownArgs({ publishId })).approved[0];
  assert.ok(scheduledAt > Date.now());
  const linked = "旧文案的链接 assurelane.ai";
  const edit = (body) => ({ platforms: { [publishId]: { body } } });
  publisher["cut.edit"]({ cutId: cut.id, rev: store.showWork(workId).cuts[0].rev, ...edit(linked) });
  assert.equal(resolvePublishCopy(publishId).body, linked);

  const redelivery = manifest("v2");
  redelivery.cuts[0].copy.default.title = "再交的标题";
  await deliver(redelivery);
  as(PUBLISHER);
  const snapshot = JSON.parse(store.getPublish(publishId).overrides_json).relayPublishedV1;
  assert.equal(snapshot.body, linked);
  assert.equal(resolvePublishCopy(publishId).title, snapshot.title);
  assert.equal(resolvePublishAsset(publishId).asset, originalAsset);
  const currentAsset = store.showWork(workId).cuts[0].versions[0].asset;
  assert.notEqual(currentAsset, originalAsset);

  store.setAccountState(account.id, "expired");
  t.mock.method(Date, "now", () => scheduledAt + 25 * 3600e3);
  store.setAccountState(account.id, "ok");
  const returned = store.getPublish(publishId);
  assert.equal(returned.state, "pending_confirm");
  assert.equal(returned.error_code, "missed_while_logged_out");
  assert.ok(!Object.hasOwn(JSON.parse(returned.overrides_json), "relayPublishedV1"));
  assert.equal(core.open().prepare("SELECT state FROM run WHERE id = ?").get(runId).state, "canceled");
  assert.equal(resolvePublishAsset(publishId).asset, currentAsset);

  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  try {
    const base = `http://127.0.0.1:${daemon.port}`;
    const workView = async () => (await (await fetch(`${base}/api/works/${workId}?group=${group.id}`)).json()).work.cuts[0];
    const before = await workView();
    assert.equal(before.publishes[0].title, "再交的标题");
    assert.equal(before.publishes[0].body, linked);
    assert.deepEqual(before.publishes[0].blockers, []);
    const body = "发布机改好的正文";
    const response = await fetch(`${base}/api/cuts/${cut.id}/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rev: before.rev, ...edit(body) }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.publishes[0].body, body);
    const [row] = (await workView()).publishes;
    assert.equal(row.body, body);
    assert.deepEqual(row.blockers, []);

    const approved = publisher["publish.approve"](shownArgs({ publishId })).approved[0];
    assert.notEqual(approved.runId, runId);
    const input = publishInputFor(publishId);
    assert.equal(input.copy.body, body);
    assert.equal(input.copy.title, "再交的标题");
    assert.equal(input.asset, currentAsset);
  } finally {
    await daemon.close();
    as(MAKER);
  }
});

test("ACC-relogin-04 投递回报：3 个登录过期账号合并成 3 个提醒，12 条平台稿都可确认", async () => {
  as(PUBLISHER);
  const g = store.addGroup({ name: "三号组" });
  const ids = ["xiaohongshu", "tiktok", "youtube"].map((platform) => store.addAccount({ platform, handle: `@${platform}-3`, groupId: g.id }).id);
  for (const id of ids) {
    core.open().prepare("UPDATE account SET last_ok_at = ? WHERE id = ?").run(Date.now() - 864e5, id);
    store.setAccountState(id, "expired");
  }
  as(MAKER);
  const row = await deliver(multiCutDelivery("p_fb13/1", "三号组", ["一", "二", "三", "四"]));
  const { summary } = row;
  assert.equal(summary.problems.length, 3, "同一个账号的同一个原因只出现一次");
  assert.equal(summary.confirmBlocked, 0);
  assert.ok(summary.problems.every(({ code, blocksConfirm }) => code === "account_expired" && blocksConfirm === false));
  assert.deepEqual(summary.problems.map((x) => x.cuts), [4, 4, 4], "带上涉及的成片数");
  assert.equal(summary.drafts.length, 12, "带问题的稿也在 drafts 里");
  assert.ok(summary.drafts.every((d) => d.blockers.length === 1));
  assert.deepEqual(summary.rejected, []);
  assert.match(row.message, /^到了。.*12 条等你确认。$/);
  assert.match(formatDelivery(row).join("\n"), /小红书要在发布机重新登录；可以先确认，登录后再发/);

  // 用户可以先在发布机确认，再登录，无需重新交付。
  as(PUBLISHER);
  const work = store.showWork(store.getRelayDelivery(row.id).workId);
  const approved = publisher["publish.approve"](shownArgs({ cutId: work.cuts[0].id }));
  assert.ok(approved.approved.length + approved.perItem.length === 3);
  assert.ok(approved.approved.every((p) => p.waitingForLogin));
  for (const id of ids) store.setAccountState(id, "ok");
  assert.ok(store.showWork(work.id).cuts.every((c) => c.publishes.every((p) => p.blockers.length === 0 && !p.waitingForLogin)));
  as(MAKER);
});

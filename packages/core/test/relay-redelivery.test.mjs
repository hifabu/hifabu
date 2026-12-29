// 旧清单与新版重交、已发稿文案修改和素材复用。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  setupRelay, cleanupRelay,
  deliveryV1, ROOT, MAKER, PUBLISHER, CLOUD, core, as, store,
  shownArgs, createCoreHandlers, formatDelivery, startDaemon, updateConfig, getGroupSnapshot, listDeliveries,
  ping, pushDelivery, deliveryFiles, applyPublishResult, publishInputFor, resolvePublishAsset, resolvePublishCopy,
  PUSH, PULL, logs, adapters, mk, maker, publisher,
  relay, url, sha, cli, video, manifestFile, works,
  multiCutDelivery, deliver,
  connectRelay, goodDoc,
} from "./relay-flow-fixture.mjs";

before(async () => {
  await setupRelay();
  await connectRelay();
});
after(cleanupRelay);

test("ACC-deliver-01 / ACC-iface-05 0.1.0 旧清单仍按 source 更新成片、封面和待确认稿，已发稿跳过", async () => {
  const source = join(ROOT, "src", "episode-395");
  const send = async (version, body) => {
    as(MAKER);
    const asset = `episode-395-v${version}.mp4`;
    const cover = `episode-395-v${version}.png`;
    video(asset, `video v${version}`);
    video(cover, `cover v${version}`);
    const doc = { ...goodDoc(asset), title: `同一期标题第${version}版`, source: "episode-395" };
    doc.cuts[0].title = `片名第${version}版`;
    doc.cuts[0].cover = cover;
    doc.cuts[0].copy.default = { body };
    doc.cuts[0].copy.bilibili = { title: `B站第${version}版` };
    if (version === 1) doc.cuts[0].copy.bilibili.body = "旧B站专用正文";
    doc.cuts[0].copy.xiaohongshu.title = `小红书第${version}版`;
    return maker["work.push"]({ manifest: manifestFile("episode-395.json", doc), group: "主号组" });
  };

  const first = await send(1, "第一版通用正文");
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [first.id]);
  const total = store.listWorks().length;
  const { workId } = store.getRelayDelivery(first.id);
  const original = store.showWork(workId);
  assert.equal(original.source, source);
  const [cut] = original.cuts;
  const draft = cut.publishes.find((p) => p.platform === "bilibili");
  const sent = cut.publishes.find((p) => p.platform === "xiaohongshu");
  core.transitionPublish(sent.id, "notify_pending");
  core.transitionPublish(sent.id, "published", { patch: { external_id: "local-fake", published_at: Date.now() } });
  const publishedRow = () => core.open().prepare("SELECT * FROM publish WHERE id = ?").get(sent.id);
  const before = publishedRow();

  const second = await send(2, "第二版通用正文");
  assert.notEqual(second.id, first.id);
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [second.id]);
  assert.equal(store.listWorks().length, total);
  assert.equal(store.getRelayDelivery(second.id).workId, workId);
  const updated = store.showWork(workId);
  assert.equal(updated.title, "同一期标题第2版");
  assert.equal(updated.cuts.length, 1);
  assert.equal(updated.cuts[0].id, cut.id);
  assert.equal(updated.cuts[0].title, "片名第2版");
  const [version] = updated.cuts[0].versions;
  assert.equal(readFileSync(version.asset, "utf8"), "video v2");
  assert.equal(version.generic.body, "第二版通用正文");
  const { meta_json: versionMeta } = core.open().prepare("SELECT meta_json FROM cut_version WHERE id = ?").get(version.id);
  assert.equal(readFileSync(JSON.parse(versionMeta).cover, "utf8"), "cover v2");

  assert.equal(updated.cuts[0].publishes.length, 2);
  const refreshed = updated.cuts[0].publishes.find((p) => p.id === draft.id);
  assert.equal(refreshed.state, "pending_confirm");
  assert.equal(refreshed.title, "B站第2版");
  assert.equal(refreshed.body, "第二版通用正文");
  const { overrides_json: oldOverrides, ...oldRow } = before;
  const { overrides_json: newOverrides, ...newRow } = publishedRow();
  const { pendingEdit, relayPublishedV1, ...unchangedOverrides } = JSON.parse(newOverrides);
  assert.deepEqual(newRow, oldRow);
  assert.deepEqual(unchangedOverrides, JSON.parse(oldOverrides));
  assert.equal(relayPublishedV1.title, "小红书第1版");
  assert.equal(pendingEdit.title, "小红书第2版");
  assert.equal(updated.cuts[0].publishes.find((p) => p.id === sent.id).title, "小红书第1版");
  const readReceipt = async () => {
    const response = await fetch(`${url}/v1/deliveries/${second.id}`, { headers: { authorization: `Bearer ${PUSH}` } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const report = await readReceipt();
  assert.equal(report.state, "ingested");
  assert.match(report.reason, /已发布.*小红书 @x/);

  // 中转没收到回报时，重启后使用本地记录补报，并且不重新入库。
  const deliveryFile = join(CLOUD, "deliveries", `${second.id}.json`);
  const delivery = JSON.parse(readFileSync(deliveryFile, "utf8"));
  delete delivery.reason;
  writeFileSync(deliveryFile, JSON.stringify({ ...delivery, state: "downloaded" }));
  assert.deepEqual((await mk()["relay.pull"]()).skipped, [second.id]);
  assert.equal((await readReceipt()).reason, report.reason);
  assert.equal(store.showWork(workId).cuts[0].rev, updated.cuts[0].rev);
});

test("ACC-iface-02 / ACC-iface-04 同一个 work.key 连交两次只有一个作品，未发稿更新、已发稿原样保留", async () => {
  const send = async (manifest) => {
    // Simulate a newer writer whose extensions are unknown to this publisher.
    const files = deliveryFiles(manifest).map((file) => ({ ...file, path: join(ROOT, "src", file.name) }));
    const pushed = await pushDelivery({ url, token: PUSH, group: manifest.target.group, manifest, files });
    const stored = JSON.parse(readFileSync(join(CLOUD, "deliveries", pushed.id + ".json"), "utf8"));
    assert.deepEqual(stored.manifest, manifest, "中转原样保存未知字段");
    as(PUBLISHER);
    assert.deepEqual((await publisher["relay.pull"]()).ingested, [pushed.id]);
    return { id: pushed.id, workId: store.getRelayDelivery(pushed.id).workId };
  };

  const total = works(PUBLISHER).length;
  await publisher["relay.pull"]();
  assert.deepEqual((await ping({ url, token: PUSH })).accepts, ["hifabu.delivery/1"]);
  const first = await send(deliveryV1(1));
  const original = store.showWork(first.workId);
  assert.equal(original.ai_generated, true, "ACC-aigc-01：清单缺省时按是");
  const [cut] = original.cuts;
  const draft = cut.publishes.find((p) => p.platform === "bilibili");
  const sent = cut.publishes.find((p) => p.platform === "xiaohongshu");
  core.transitionPublish(sent.id, "notify_pending");
  core.transitionPublish(sent.id, "published", { patch: { external_id: "local-v1", published_at: Date.now() } });
  const published = () => {
    const { overrides_json, ...row } = core.open().prepare("SELECT * FROM publish WHERE id = ?").get(sent.id);
    const { overridesJson, ...copy } = resolvePublishCopy(sent.id);
    return {
      row: { ...row, overrides: originalOverrides(overrides_json) },
      media: resolvePublishAsset(sent.id),
      copy: { ...copy, overrides: originalOverrides(overridesJson) },
    };
  };
  function originalOverrides(json) {
    const { pendingEdit, ...saved } = JSON.parse(json);
    return saved;
  }
  const before = published();
  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/works/${first.workId}/ai-generated`, {
      method: "POST", headers: { "content-type": "application/json", "x-vk-origin": "web" },
      body: JSON.stringify({ ai_generated: false }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ai_generated, false);
  } finally {
    await daemon.close();
  }
  assert.equal(draft.state, "pending_confirm");
  core.transitionPublish(draft.id, "queued");
  core.transitionPublish(draft.id, "auto_running");
  const originalDraft = publishInputFor(draft.id);

  const second = await send(deliveryV1(2));
  assert.notEqual(first.id, second.id);
  assert.equal(second.workId, first.workId);
  assert.equal(store.listWorks().length, total + 1);
  assert.equal(store.showWork(second.workId).title, "交付接口第2版");
  assert.equal(store.showWork(second.workId).ai_generated, false, "省略标记的重交保留作品页的选择");
  assert.deepEqual(published(), before, "已发稿的文案、文件、语言和状态都原样保留");
  const afterDraft = resolvePublishCopy(draft.id);
  assert.equal(afterDraft.body, "第2版正文");
  assert.equal(afterDraft.title, "B站第2版");
  assert.equal(afterDraft.language, "zh");
  assert.equal(JSON.parse(afterDraft.metaJson).ai_generated, false);
  assert.equal(readFileSync(resolvePublishAsset(draft.id).asset, "utf8"), "video v2");
  assert.equal(readFileSync(JSON.parse(afterDraft.metaJson).cover, "utf8"), "cover v2");
  const finalCut = store.showWork(second.workId).cuts[0];
  assert.equal(finalCut.id, cut.id);
  assert.deepEqual(finalCut.publishes.map(({ state, title, body, tags }) => ({ state, title, body, tags })),
    finalCut.publishes.map((p) => p.id === sent.id
      ? { state: "published", title: before.copy.title, body: before.copy.body, tags: before.copy.tags }
      : { state: "auto_running", title: afterDraft.title, body: afterDraft.body, tags: afterDraft.tags }));
  as(MAKER);
  assert.match((await maker["delivery.show"]({ id: second.id })).reason, /已发布.*小红书 @x/);

  // 如果平台在收新版期间才回报成功，仍以真正提交给适配器的文件和文案为准。
  as(PUBLISHER);
  applyPublishResult(draft.id, { state: "published", id: "local-deferred", url: "https://example.invalid/local", visibility: "public" }, originalDraft);
  assert.equal(resolvePublishAsset(draft.id).asset, originalDraft.asset);
  assert.equal(resolvePublishCopy(draft.id).body, originalDraft.copy.body);

  const explicit = deliveryV1(2);
  explicit.work.ai_generated = true;
  await send(explicit);
  assert.equal(store.showWork(first.workId).ai_generated, true, "明确为是的重交更新作品");
  assert.equal(JSON.parse(resolvePublishCopy(draft.id).metaJson).ai_generated, false, "已发稿保留发布时的值");
  explicit.work = { ...explicit.work, key: "p_7Q3M9X2K/459-no-ai", ai_generated: false };
  const withoutAi = await send(explicit);
  assert.equal(store.showWork(withoutAi.workId).ai_generated, false, "首次交付明确为否");
});

test("ACC-aigc-01/02 按平台重交后待发稿跟作品更新标记，已发稿保留本次请求的值", async (t) => {
  const { buildRequest } = await import("../../adapter-youtube/src/index.mjs");
  const { postSettings } = await import("../../adapter-tiktok-api/src/index.mjs");
  const priorHome = process.env.HIFABU_HOME;
  as(join(ROOT, "aigc"));
  t.after(() => {
    core.close();
    as(priorHome);
  });
  core.migrate();
  const group = store.addGroup({ name: "AI 声明回归组" });
  const { id: accountId } = store.addAccount({ platform: "youtube", handle: "@aigc", groupId: group.id });
  const oldAsset = video("aigc-first.mp4", "original video");
  const makePlan = (asset) => ({
    title: "平台稿 AI 声明",
    cuts: ["排队稿", "失败待重试稿", "已发稿"].map((title) => ({
      title, versions: [{ language: "zh", asset, meta: { deliveryPlatforms: ["youtube"] } }],
    })),
  });
  const relay = { relay: true, deliveryKey: "test/aigc-retry", relayScope: "test", relayTargetIds: () => new Set([accountId]) };
  const work = store.upsertWork({ ...makePlan(oldAsset), ai_generated: true }, relay);
  const [queued, failed, published] = work.cutIds.map((cutId) => store.createPublish({ workId: work.id, accountId, cutId }).id);
  core.transitionPublish(queued, "queued");
  core.transitionPublish(failed, "queued");
  core.transitionPublish(failed, "failed");
  core.transitionPublish(published, "notify_pending");
  core.transitionPublish(published, "published");

  store.upsertWork(makePlan(video("aigc-repeat.mp4", "replacement video")), relay);
  const queuedOverrides = JSON.parse(store.getPublish(queued).overrides_json);
  assert.equal(queuedOverrides.relayPublishedV1.asset, oldAsset, "重交仍保留已确认的素材");
  assert.ok(!Object.hasOwn(queuedOverrides.relayPublishedV1, "ai_generated"), "待发稿的快照不冻结 AI 标记");
  const stale = JSON.parse(store.getPublish(failed).overrides_json);
  stale.relayPublishedV1.ai_generated = true;
  core.open().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(stale), failed);

  const check = (id, state, expected) => {
    assert.equal(store.getPublish(id).state, state);
    const copy = resolvePublishCopy(id);
    const meta = JSON.parse(copy.metaJson);
    assert.equal(meta.ai_generated, expected, state);
    assert.equal(buildRequest({ copy, meta }).resource.status.containsSyntheticMedia, expected, state);
    assert.equal(postSettings({ work_meta: copy.metaJson, overrides_json: copy.overridesJson }).aigc, expected, state);
  };
  for (const aiGenerated of [false, true, false]) {
    store.setWorkAiGenerated(work.id, aiGenerated);
    check(queued, "queued", aiGenerated);
    check(failed, "failed", aiGenerated);
    check(published, "published", true);
  }
  core.transitionPublish(failed, "queued");
  core.transitionPublish(failed, "auto_running");
  const input = publishInputFor(failed);
  store.setWorkAiGenerated(work.id, true);
  applyPublishResult(failed, { id: "aigc-retry", url: "https://example.invalid/aigc-retry", state: "published", visibility: "public" }, input, { collect: false });
  check(queued, "queued", true);
  check(failed, "published", false);
});

test("ACC-edit-05/07/08 已发稿再交按字段和封面内容比较，CLI 与 HTTP 确认或放弃修改", async () => {
  const group = "主号组";
  const file = (name, data) => ({ name, path: video(name, data), sha256: sha(data), size: Buffer.byteLength(data) });
  const asset = file("edit-600.mp4", "edit-600 video");
  const originalCover = file("edit-600-original.png", "edit-600 cover");
  const renamedCover = file("edit-600-renamed.png", "edit-600 cover");
  const newCover = file("edit-600-changed.png", "edit-600 changed cover");
  const describe = ({ path, ...wire }) => wire;
  const makeCut = (title, cover, body = "原正文") => ({
    title, video: describe(asset), ...(cover ? { cover: describe(cover) } : {}),
    platforms: ["xiaohongshu"], copy: { default: { title: "原标题", body, tags: ["原话题"] } },
  });
  const submit = async (cuts, covers) => {
    const manifest = { schema: "hifabu.delivery/1", work: { key: "edit/600", title: "已发稿复交" }, cuts, target: { group }, from: { client: "offline-fixture" } };
    const { id } = await pushDelivery({ url, token: PUSH, group, manifest, files: [asset, ...covers] });
    as(PUBLISHER);
    const result = await publisher["relay.pull"]();
    assert.deepEqual(result.ingested, [id], JSON.stringify(result.failed));
    return { id, workId: store.getRelayDelivery(id).workId };
  };
  const titles = ["只改正文", "只换封面", "封面改名但内容一样"];
  const initial = await submit(titles.map((title) => makeCut(title, originalCover)), [originalCover]);
  const rows = () => store.showWork(initial.workId).cuts.map((cut) => cut.publishes[0]);
  const ids = rows().map((p) => p.id);
  const originalUrls = ids.map((id) => `https://example.invalid/${id}`);
  const publishedAt = Date.now();
  for (const [i, id] of ids.entries()) {
    core.transitionPublish(id, "queued");
    core.transitionPublish(id, "auto_running");
    core.transitionPublish(id, i === 1 ? "published_limited" : "published", { patch: { external_url: originalUrls[i], published_at: publishedAt } });
  }
  const before = rows();
  const latestCuts = [makeCut(titles[0], renamedCover, "更新后的正文"), makeCut(titles[1], newCover), makeCut(titles[2], renamedCover)];
  const second = await submit(latestCuts, [renamedCover, newCover]);
  const [body, cover, unchanged] = rows();
  assert.deepEqual(body.pendingEdit, { body: "更新后的正文", at: body.pendingEdit.at, deliveryId: second.id });
  assert.ok(body.pendingEdit.at >= publishedAt);
  assert.deepEqual(cover.pendingEdit, { cover: cover.pendingEdit.cover, at: cover.pendingEdit.at, deliveryId: second.id });
  assert.equal(readFileSync(cover.pendingEdit.cover, "utf8"), "edit-600 changed cover");
  assert.equal(readFileSync(cover.publishedCover, "utf8"), "edit-600 cover");
  assert.equal(unchanged.pendingEdit, undefined);
  const publishedFacts = (p) => [p.state, p.title, p.body, p.tags, p.url, p.publishedAt];
  assert.deepEqual(rows().map(publishedFacts), before.map(publishedFacts));

  const problems = () => publisher["today"]({ group }).problems.filter((p) => ids.includes(p.publishId));
  assert.deepEqual(problems().map(({ publishId }) => publishId).sort(), ids.slice(0, 2).sort());
  assert.deepEqual(problems().find((p) => p.publishId === body.id).actions.map(({ label }) => label), ["打开这条", "我已在平台上改好", "不改了"]);
  as(MAKER);
  const expected = [body, cover].map((p, i) => ({ publishId: p.id, cut: titles[i], platform: "xiaohongshu", account: p.accountName, url: p.url, fields: [i ? "cover" : "body"], how: "manual" }));
  const receipt = await maker["delivery.show"]({ id: second.id });
  assert.deepEqual(receipt.summary.publishedChanged.map(({ cutId, ...item }) => item), expected);
  assert.match(receipt.message, /\n小红书「只改正文」已经发出，这次改的正文不会自动改到平台上，请在小红书里编辑。/);
  const makerDaemon = await startDaemon({ handlers: maker, port: 0, runQueue: false, offline: true });
  try {
    assert.deepEqual(JSON.parse(await cli("delivery", "show", second.id)).summary.publishedChanged, receipt.summary.publishedChanged);
    assert.match(await cli("delivery", "show", second.id, "--human"), /只改正文 · 小红书 .* · 正文 · 手动编辑 · https:\/\/example\.invalid\//);
  } finally {
    await makerDaemon.close();
  }

  as(PUBLISHER);
  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  const post = async (id, action) => {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/publishes/${id}/${action}`, { method: "POST" });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const result = JSON.parse(await cli("publish", "mark-edited", body.id));
    assert.deepEqual(result.fields, ["body"]);
    assert.deepEqual((await post(cover.id, "mark-edited")).fields, ["cover"]);
    assert.equal(resolvePublishCopy(body.id).body, "更新后的正文");
    assert.equal(JSON.parse(resolvePublishCopy(cover.id).metaJson).cover, cover.pendingEdit.cover);
    assert.deepEqual(rows().map((p) => [p.state, p.url, p.publishedAt]), before.map((p) => [p.state, p.url, p.publishedAt]));
    assert.deepEqual(problems(), []);
    assert.equal((await post(cover.id, "mark-edited")).already, true);

    await submit([makeCut(titles[0], null)], []);
    assert.deepEqual(problems().map((p) => [p.publishId, p.pendingEdit.cover]), [[body.id, null]]);
    assert.match(await cli("publish", "discard-edit", body.id, "--human"), /不改了/);
    assert.deepEqual(problems(), []);
    assert.equal(resolvePublishCopy(body.id).body, "更新后的正文");
    const events = store.listEvents().filter(({ publish_id }) => [body.id, cover.id].includes(publish_id));
    assert.equal(events.filter(({ type }) => type === "publish.edited").length, 2);
    assert.equal(events.filter(({ type }) => type === "publish.edit_discarded").length, 1);

    await submit([makeCut(titles[0], originalCover, "旧链接 assurelane.ai")], [originalCover]);
    assert.deepEqual((await post(body.id, "mark-edited")).fields, ["body"]);
    await submit([makeCut(titles[0], newCover, "旧链接 assurelane.ai")], [newCover]);
    assert.deepEqual(problems().map(({ publishId, error }) => [publishId, error.code]), [[body.id, "published_copy_changed"]]);
    assert.deepEqual((await post(body.id, "mark-edited")).fields, ["cover"]);
    assert.deepEqual(problems(), []);
    assert.equal(core.open().prepare("SELECT COUNT(*) AS n FROM run WHERE target_id IN (?, ?, ?)").get(...ids).n, 0);
  } finally {
    await daemon.close();
  }
});

test("ACC-edit-base-01 本机改过的字段以发布时制作机文案为基准", async (t) => {
  const group = "主号组";
  const submit = async (revision, tags, body = "制作机正文") => {
    const name = `edit-base-${revision}.mp4`;
    const data = `edit base video ${revision}`;
    const asset = { name, sha256: sha(data), size: Buffer.byteLength(data) };
    const manifest = {
      schema: "hifabu.delivery/1", work: { key: "edit/base-01", title: "复交基准" },
      cuts: [{ video: asset, platforms: ["xiaohongshu"], copy: { default: { tags, body } } }],
      target: { group }, from: { client: "offline-fixture" },
    };
    const { id } = await pushDelivery({ url, token: PUSH, group, manifest, files: [{ ...asset, path: video(name, data) }] });
    as(PUBLISHER);
    const result = await publisher["relay.pull"]();
    assert.deepEqual(result.ingested, [id], JSON.stringify(result.failed));
    return { id, ...store.getRelayDelivery(id) };
  };

  const original = ["制作机甲", "制作机乙"];
  const first = await submit(0, original);
  const daemon = await startDaemon({ handlers: publisher, port: 0, runQueue: false, offline: true });
  t.after(() => daemon.close());
  const cut = () => store.showWork(first.workId).cuts[0];
  const publish = () => cut().publishes[0];
  const { id: publishId } = publish();
  store.editCut({ cutId: cut().id, rev: cut().rev, generic: { tags: ["本机修改"] } });
  core.transitionPublish(publishId, "notify_pending");
  const publishedAt = Date.now();
  core.transitionPublish(publishId, "published", { patch: { published_at: publishedAt, external_url: "https://example.invalid/edit-base" } });
  const facts = () => [publish().state, publish().url, publish().publishedAt];
  const publishedFacts = facts();
  for (const [i, tags] of [original, [...original].reverse(), original].entries()) {
    const receipt = await submit(i + 1, tags);
    assert.equal(receipt.summary.publishedChanged, undefined);
    assert.equal(publish().pendingEdit, undefined);
    assert.deepEqual(publish().tags, ["本机修改"]);
  }

  const fourth = await submit(4, ["新话题"]);
  assert.deepEqual(fourth.summary.publishedChanged[0].fields, ["tags"]);
  assert.deepEqual(publish().pendingEdit.tags, ["新话题"]);
  await submit(5, original);
  assert.equal(publish().pendingEdit, undefined);

  // 人已经在平台改成旧卡片展示的话题，只是点确认前制作机交回了原话题。
  const reverted = await submit("5-repeat", original);
  assert.equal(reverted.summary.publishedChanged, undefined);
  assert.equal(publish().pendingEdit, undefined);
  assert.equal(JSON.parse(await cli("publish", "mark-edited", publishId)).already, true);
  const confirmOld = () => cli("publish", "mark-edited", publishId, "--delivery-id", fourth.id).then(JSON.parse);
  const confirmed = await confirmOld();
  assert.deepEqual(confirmed.fields, ["tags"]);
  assert.match(confirmed.message, /制作机又交了新内容/);
  assert.deepEqual(publish().tags, ["新话题"]);
  assert.deepEqual(JSON.parse(store.getPublish(publishId).overrides_json).relayEditBaseV1.tags, ["新话题"]);
  assert.deepEqual(publish().pendingEdit.tags, original);
  assert.equal(publish().pendingEdit.deliveryId, reverted.id);
  assert.deepEqual(facts(), publishedFacts);
  const actionEvents = () => store.listEvents().filter((event) => event.publish_id === publishId
    && ["publish.edited", "publish.edit_discarded"].includes(event.type));
  assert.match((await confirmOld()).message, /制作机又交了新内容/);
  assert.equal(actionEvents().length, 1);

  const shown = await submit(6, ["待确认"]);
  const latest = await submit(7, ["后来交片"], "后来改正文");
  const problem = publisher.today({ group }).problems.find((entry) => entry.publishId === publishId);
  assert.deepEqual(problem.publishedEditBefore, { body: "制作机正文", tags: ["新话题"] });
  assert.deepEqual(problem.actions[1].args, { publishId, deliveryId: latest.id });
  assert.match(await cli("publish", "mark-edited", publishId, "--human"), /请刷新页面或升级/);
  assert.match(await cli("publish", "discard-edit", publishId, "--human"), /请刷新页面或升级/);
  assert.match(store.discardPublishEdit({ publishId, deliveryId: shown.id }).message, /制作机又交了新内容/);
  const marked = JSON.parse(await cli("publish", "mark-edited", publishId, "--delivery-id", shown.id));
  assert.deepEqual(marked.fields, ["tags"]);
  assert.match(marked.message, /制作机又交了新内容/);
  assert.deepEqual(publish().tags, ["待确认"]);
  assert.equal(publish().title, "复交基准");
  assert.equal(publish().body, "制作机正文");
  assert.deepEqual(publish().pendingEdit.tags, ["后来交片"]);
  assert.equal(publish().pendingEdit.body, "后来改正文");
  assert.equal(publish().pendingEdit.deliveryId, latest.id);
  assert.deepEqual(facts(), publishedFacts);
  const repeated = await fetch(`http://127.0.0.1:${daemon.port}/api/publishes/${publishId}/mark-edited`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deliveryId: shown.id }),
  });
  assert.equal(repeated.status, 200);
  assert.match((await repeated.json()).message, /制作机又交了新内容/);
  assert.equal(actionEvents().length, 2);

  await submit(8, ["待确认"], "制作机正文");
  assert.equal(publish().pendingEdit, undefined);
  const discard = await submit(9, ["又改话题"]);
  await submit(10, ["又改话题"], "再改正文");
  const discarded = JSON.parse(await cli("publish", "discard-edit", publishId, "--delivery-id", discard.id));
  assert.match(discarded.message, /你选了不改了。制作机又交了新内容/);
  assert.equal(publish().pendingEdit.tags, undefined);
  assert.equal(publish().pendingEdit.body, "再改正文");
  assert.deepEqual(publish().tags, ["待确认"]);
  store.discardPublishEdit({ publishId, deliveryId: discard.id });
  assert.equal(actionEvents().length, 3);
  const cliCalls = core.open().prepare(`
    SELECT name, args_json FROM command_audit WHERE origin = 'cli' AND json_extract(args_json, '$.publishId') = ?
  `).all(publishId).map(({ name, args_json }) => ({ name, args: JSON.parse(args_json) }));
  for (const [name, deliveryId] of [["publish.markEdited", shown.id], ["publish.discardEdit", discard.id]]) {
    const args = cliCalls.filter((call) => call.name === name).map((call) => call.args);
    assert.ok(args.some((a) => !Object.hasOwn(a, "deliveryId")), name);
    assert.ok(args.some((a) => a.deliveryId === deliveryId), name);
  }
});

test("ACC-edit-base-02 只用能对应发布素材的历史交片记录清理旧提示", (t) => {
  const previousHome = process.env.HIFABU_HOME;
  as(join(ROOT, "edit-base-upgrade"));
  t.after(() => as(previousHome));
  core.migrate();
  const scope = "A".repeat(26);
  const group = store.addGroup({ name: "升级测试" });
  const { id: accountId } = store.addAccount({ platform: "xiaohongshu", handle: "升级测试", groupId: group.id });
  const fixture = (n, pending, keepManifest) => {
    const deliveryId = "dl_" + String(n).repeat(16);
    const name = `legacy-${n}.mp4`;
    const hash = sha(name);
    const title = `旧稿 ${n}`;
    const scopeDir = join(core.paths().state, "inbox-relay", scope, "deliveries");
    const asset = join(core.paths().state, "inbox-files", scope, deliveryId, hash, name);
    const ingest = (source, tags, id) => store.upsertWork({
      title, cuts: [{ title, copy: { tags }, versions: [{ language: "zh", asset: source }] }],
    }, { relay: true, deliveryKey: title, relayScope: scope, relayDelivery: { id }, relayTargetIds: () => new Set([accountId]) });
    const work = ingest(asset, ["制作机 A"], deliveryId);
    store.setRelayDelivery(`${scope}.${deliveryId}`, { state: "ingested", workId: work.id, at: 10 });
    if (keepManifest) {
      mkdirSync(scopeDir, { recursive: true });
      writeFileSync(join(scopeDir, `${deliveryId}.json`), JSON.stringify({ id: deliveryId, manifest: {
        schema: "hifabu.delivery/1", work: { key: title, title }, cuts: [{ title, language: "zh",
          video: { name, sha256: hash, size: name.length }, copy: { default: { tags: ["制作机 A"] } } }],
      } }));
    }
    const { id } = store.createPublish({ workId: work.id, accountId });
    store.editPublish({ publishId: id, tags: ["本机 B"] });
    core.transitionPublish(id, "notify_pending");
    core.transitionPublish(id, "published", { patch: { published_at: 20, external_url: `https://example.invalid/${n}` } });
    // Recreate what the old release wrote after a re-delivery, including an unrelated field change.
    const conn = core.open();
    const reingest = (tags) => ingest(video(name, name), tags, `replay-${n}`);
    reingest(pending.tags);
    const overrides = JSON.parse(store.getPublish(id).overrides_json);
    delete overrides.relayEditBaseV1;
    overrides.pendingEdit = { ...pending, at: 30, deliveryId: `old-replay-${n}` };
    conn.prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(JSON.stringify(overrides), id);
    return { id, reingest, read: () => store.showWork(work.id).cuts[0].publishes[0] };
  };

  const unchanged = fixture(1, { tags: ["制作机 A"] }, true);
  const changed = fixture(2, { tags: ["制作机 C"] }, true);
  const partial = fixture(3, { tags: ["制作机 A"], body: "正文变了" }, true);
  const unknown = fixture(4, { tags: ["制作机 A"] }, false);
  const records = [unchanged, changed, partial, unknown];
  const facts = () => records.map(({ read }) => {
    const { state, tags, url, publishedAt } = read();
    return { state, tags, url, publishedAt };
  });
  const publishedFacts = facts();
  core.migrate();
  assert.equal(unchanged.read().pendingEdit, undefined);
  assert.deepEqual(changed.read().pendingEdit.tags, ["制作机 C"]);
  assert.equal(partial.read().pendingEdit.tags, undefined);
  assert.equal(partial.read().pendingEdit.body, "正文变了");
  assert.deepEqual(unknown.read().pendingEdit.tags, ["制作机 A"]);
  assert.deepEqual(facts(), publishedFacts);
  const cleared = () => store.listEvents().filter(({ type, payload_json }) =>
    type === "publish.edit_discarded" && JSON.parse(payload_json).via === "edit_base_migration");
  assert.deepEqual(new Set(cleared().map(({ publish_id }) => publish_id)), new Set([unchanged.id, partial.id]));
  const persisted = records.map(({ id }) => store.getPublish(id).overrides_json);
  core.migrate();
  assert.deepEqual(records.map(({ id }) => store.getPublish(id).overrides_json), persisted);
  assert.equal(cleared().length, 2);

  unknown.reingest(["制作机 A"]);
  unknown.reingest(["本机 B"]);
  assert.deepEqual(unknown.read().pendingEdit.tags, ["制作机 A"], "没有证据的提示必须保留到用户处理");
  assert.match(store.discardPublishEdit({ publishId: unknown.id }).message, /请刷新页面或升级/);
  assert.match(store.discardPublishEdit({ publishId: unknown.id, deliveryId: unknown.read().pendingEdit.deliveryId }).message, /不改了/);
  assert.equal(unknown.read().pendingEdit, undefined);
});

test("ACC-nolink-01 已发出的小红书稿带链接时无需在今天处理", (t) => {
  as(join(ROOT, "old-links"));
  t.after(() => { core.close(); as(PUBLISHER); });
  core.migrate();
  const group = store.addGroup({ name: "已发外链" });
  const body = "去 https://ec.europa.eu/example 看全文";
  const work = store.createWork({ title: "旧稿", assetPath: video("edit-links.mp4", "old video"), meta: { body } });
  const account = store.addAccount({ platform: "xiaohongshu", handle: "旧稿账号", groupId: group.id });
  const { id: publishId } = store.createPublish({ workId: work.id, accountId: account.id });
  core.transitionPublish(publishId, "notify_pending");
  core.transitionPublish(publishId, "published", { patch: { external_url: "https://example.invalid/old", published_at: Date.now() } });
  assert.equal(resolvePublishCopy(publishId).body, body);
  assert.deepEqual(publisher["today"]({ group: group.name }).problems, []);
  assert.equal(publisher["publish.markEdited"]({ publishId }).already, true);
});

test("ACC-plugin-fb-14/16 重交复用收件目录和当前素材，哈希不符才下载", async () => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  await publisher["relay.pull"]();

  // One playable 16×16 MPEG-4 frame. Comparing bytes also checks the ingested asset path.
  const clip = Buffer.from(`
AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAGm1kYXQAAAGzABAHAAABthBgUYI9t+8AAAM/bW9vdgAA
AGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAACgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA
AABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmp0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAA
ACgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAA
ABxlbHN0AAAAAAAAAAEAAAAoAAAAAAABAAAAAAHibWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAAAgBVxAAAAAAALWhk
bHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABjW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRk
aW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAU1zdGJsAAAA6XN0c2QAAAAAAAAAAQAAANltcDR2AAAAAAAAAAEA
AAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABEkxhdmM2My4xLjEwMiBtcGVnNAAAAAAAAAAAAAAAAAAAGP//AAAA
X2VzZHMAAAAAA4CAgE4AAQAEgICAQCARAAAAAAMNQAAADhAFgICALgAAAbABAAABtYkTAAABAAAAASAAxI2IAM0AhAIUYwAA
AbJMYXZjNjMuMS4xMDIGgICAAQIAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAMNQAAADhAAAAAYc3R0cwAAAAAAAAAB
AAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAAAEgAAAAEAAAAUc3RjbwAAAAAAAAAB
AAAALAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRv
bwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDI=`, "base64");
  const cover = Buffer.from("重交封面");
  const file = (name, bytes) => ({ name, sha256: sha(bytes), size: bytes.length });
  const clipFile = file("reused.mp4", clip);
  const coverFile = file("reused.png", cover);
  const files = [{ ...clipFile, path: video(clipFile.name, clip) }, { ...coverFile, path: video(coverFile.name, cover) }];
  const manifest = {
    schema: "hifabu.delivery/1", work: { key: "relay/reused-media", title: "重交测试" },
    cuts: [{ video: clipFile, cover: coverFile, copy: { xiaohongshu: { title: "初次投递" } } }],
    target: { group: "主号组" }, from: { client: "relay-test" },
  };
  const send = (title) => {
    manifest.cuts[0].copy.xiaohongshu.title = title;
    return pushDelivery({ url, token: PUSH, group: manifest.target.group, manifest, files });
  };
  const ingest = async (id) => {
    as(PUBLISHER);
    assert.deepEqual((await publisher["relay.pull"]()).ingested, [id]);
    return store.showWork(store.getRelayDelivery(id).workId);
  };
  const downloads = [];
  const capture = (req) => {
    if (req.method === "GET" && /^\/v1\/blobs\/[0-9a-f]{64}$/.test(req.url)) downloads.push(req.url);
  };
  relay.server.prependListener("request", capture);
  try {
    const first = await ingest((await send("初次投递")).id);
    const firstAsset = first.cuts[0].versions[0].asset;
    assert.deepEqual(downloads, files.map(({ sha256 }) => `/v1/blobs/${sha256}`));
    downloads.length = 0;

    const repeat = await send("只改小红书标题");
    // Move the current version away from the inbox path to exercise the inbox fallback.
    const versionId = first.cuts[0].versions[0].id;
    core.open().prepare("UPDATE cut_version SET asset_path = ? WHERE id = ?").run(firstAsset + ".missing", versionId);
    const realFetch = globalThis.fetch;
    const { promise: reporting, resolve: atReport } = Promise.withResolvers();
    const { promise: unblocked, resolve: unblock } = Promise.withResolvers();
    const reports = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) === `${url}/v1/deliveries/${repeat.id}/state`) {
        const { state } = JSON.parse(init.body);
        reports.push(state);
        if (state === "ingested") {
          atReport();
          await unblocked;
        }
      }
      return realFetch(input, init);
    };
    const ingesting = ingest(repeat.id);
    let second;
    try {
      await Promise.race([reporting, ingesting]);
      as(MAKER);
      const receipt = await maker["delivery.show"]({ id: repeat.id });
      assert.equal(receipt.state, "waiting");
      assert.equal(receipt.progress, undefined);
      assert.doesNotMatch(receipt.message, /还要约|下载进度/);
    } finally {
      unblock();
      globalThis.fetch = realFetch;
      as(PUBLISHER);
      second = await ingesting;
    }
    assert.deepEqual(reports, ["ingested"]);
    assert.deepEqual(downloads, []);
    assert.equal(second.id, first.id);
    assert.equal(second.cuts[0].publishes.find((p) => p.platform === "xiaohongshu").title, "只改小红书标题");
    const secondAsset = second.cuts[0].versions[0].asset;
    assert.deepEqual(readFileSync(secondAsset), clip);

    // Neither earlier copy of the video is usable, even though its size is unchanged.
    writeFileSync(firstAsset, Buffer.alloc(clip.length));
    writeFileSync(secondAsset, Buffer.alloc(clip.length));
    const repaired = await ingest((await send("修复损坏素材")).id);
    assert.deepEqual(downloads, [`/v1/blobs/${files[0].sha256}`]);
    const repairedAsset = repaired.cuts[0].versions[0].asset;
    assert.deepEqual(readFileSync(repairedAsset), clip);

    // With no valid inbox copy left, the current work version is still reusable.
    downloads.length = 0;
    const currentAsset = video("publisher-current.mp4", clip);
    core.open().prepare("UPDATE cut_version SET asset_path = ? WHERE id = ?").run(currentAsset, versionId);
    rmSync(repairedAsset);
    const fromWork = await ingest((await send("复用当前素材")).id);
    assert.deepEqual(downloads, []);
    assert.deepEqual(readFileSync(fromWork.cuts[0].versions[0].asset), clip);
  } finally {
    relay.server.off("request", capture);
  }
});

test("ACC-plugin-fb-09/10 四支成片按指定平台入库，复交只增删未确认稿", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "四版组" });
  for (const platform of ["bilibili", "xiaohongshu", "youtube", "douyin"]) {
    const { id } = store.addAccount({ platform, handle: "@fixture", groupId: group.id });
    if (platform === "xiaohongshu") core.open().prepare("UPDATE account SET state = 'expired', last_ok_at = NULL WHERE id = ?").run(id);
  }
  store.setGroupPlan(group.id, [{ kind: "*", language: "en", platforms: ["xiaohongshu"], delayDays: 2 }]);
  const receiver = createCoreHandlers({ adapters: [...adapters, ...["youtube", "douyin"].map((platform) => ({
    platform, adapter: { ready: () => null },
  }))], log: (message) => logs.push(message) });
  await receiver["relay.pull"]();
  const newCut = (title, language, platforms) => {
    const name = title + ".mp4";
    const bytes = Buffer.from(title);
    video(name, bytes);
    return { title, ...(language ? { language } : {}), platforms, video: { name, sha256: sha(bytes), size: bytes.length } };
  };
  const manifest = {
    schema: "hifabu.delivery/1", work: { key: "test/四版", title: "四版测试", language: "zh" },
    cuts: [
      newCut("中文竖屏", undefined, ["bilibili", "xiaohongshu", "youtube"]),
      newCut("英文横屏", "en", ["youtube"]),
      newCut("英文竖屏", "en", ["douyin"]),
      newCut("中文横屏", "zh", ["bilibili"]),
    ],
    target: { group: group.name }, from: { client: "offline-fixture" },
  };
  async function submit(manifest) {
    as(MAKER);
    const result = await maker["work.push"]({ manifest: manifestFile("targets.json", manifest) });
    const downgraded = await listDeliveries({ url, token: PULL, accepts: ["hifabu.delivery/1"] });
    assert.equal(downgraded.some(({ id }) => id === result.id), false);
    as(PUBLISHER);
    const pulled = await receiver["relay.pull"]();
    assert.deepEqual(pulled.ingested, [result.id], JSON.stringify(pulled.failed));
    return { id: result.id, workId: store.getRelayDelivery(result.id).workId };
  }
  const first = await submit(manifest);
  const work = store.showWork(first.workId);
  for (const [index, cut] of work.cuts.entries()) {
    const expected = manifest.cuts[index];
    assert.equal(cut.title, expected.title);
    assert.equal(cut.versions[0].language, expected.language ?? manifest.work.language);
    assert.deepEqual(cut.publishes.map(({ platform }) => platform).sort(), [...expected.platforms].sort());
    assert.ok(cut.publishes.every(({ state }) => state === "pending_confirm"));
  }
  as(MAKER);
  const report = await maker["delivery.show"]({ id: first.id });
  assert.deepEqual(report.summary.cuts.map(({ title, language, platforms }) => ({ title, language, platforms })),
    manifest.cuts.map(({ title, language, platforms }) => ({ title, language: language ?? "zh", platforms })));
  assert.deepEqual(report.summary.problems.map(({ platform, code, cuts }) => ({ platform, code, cuts })),
    [{ platform: "xiaohongshu", code: "account_logged_out", cuts: 1 }]);
  as(PUBLISHER);
  const cut = work.cuts[0];
  const [scheduled, published, skipped] = ["bilibili", "youtube", "xiaohongshu"].map((key) => cut.publishes.find(({ platform }) => platform === key));
  store.approvePublishes(shownArgs({ publishId: scheduled.id }));
  core.transitionPublish(published.id, "notify_pending");
  core.transitionPublish(published.id, "published");
  core.transitionPublish(skipped.id, "skipped");
  const capture = (id) => {
    const { title, body, tags, workTitle, cutTitle, language, metaJson } = resolvePublishCopy(id);
    const { state, scheduled_at } = store.getPublish(id);
    return { title, body, tags, workTitle, cutTitle, language, metaJson, state, scheduled_at, ...resolvePublishAsset(id) };
  };
  const kept = [capture(scheduled.id), capture(published.id)];
  const otherCuts = store.showWork(first.workId).cuts.slice(1);
  const v2 = newCut("复交素材", "en", ["douyin"]);
  const second = await submit({
    ...manifest, work: { ...manifest.work, title: "复交四版" },
    cuts: [{ ...v2, title: cut.title, copy: { default: { title: "只更新等待确认的新稿" } } }],
  });
  assert.equal(second.workId, first.workId);
  assert.deepEqual([capture(scheduled.id), capture(published.id)], kept);
  const updated = store.showWork(second.workId).cuts;
  // 其他成片保持原稿，只有读取时计算的同账号待确认提醒可以随复交变化。
  const withoutNotes = (cuts) => cuts.map((c) => ({ ...c, publishes: c.publishes.map(({ notes, ...publish }) => publish) }));
  assert.deepEqual(withoutNotes(updated.slice(1)), withoutNotes(otherCuts));
  const pending = updated[0].publishes.find(({ platform }) => platform === "douyin");
  assert.equal(pending.state, "pending_confirm");
  assert.equal(pending.title, "只更新等待确认的新稿");
  assert.equal(pending.notes[0].cutTitle, "英文竖屏");
  assert.equal(updated[0].publishes.find(({ id }) => id === skipped.id)?.state, "canceled");
  assert.equal(store.getPublish(skipped.id).state, "canceled", "撤下去向后保留原平台稿");
  as(MAKER);
  const changes = await maker["delivery.show"]({ id: second.id });
  assert.equal(updated[0].publishes.find(({ id }) => id === published.id).pendingEdit, undefined);
  assert.equal(changes.summary.publishedChanged, undefined, "本次去向删掉的平台不计算待改文案");
  assert.match(changes.reason, /已发布.*YouTube.*已确认.*B站/);
  assert.deepEqual(changes.summary.created.map(({ publishId }) => publishId), [pending.id]);
  assert.deepEqual(changes.summary.kept.map(({ publishId }) => publishId).sort(), [scheduled.id, published.id].sort());
  assert.deepEqual(changes.summary.cuts[0].platforms, ["douyin"]);
  assert.deepEqual(changes.summary.cuts[0].pending, ["douyin"]);
  assert.deepEqual(changes.summary.cuts[0].kept.map(({ platform }) => platform).sort(), ["bilibili", "youtube"]);
  assert.deepEqual(changes.summary.cuts[0].removed.map(({ platform }) => platform), ["xiaohongshu"]);

  // Removing explicit targets restores the group's plan and uses the cut language.
  const fallback = { ...v2, title: cut.title };
  delete fallback.platforms;
  const third = await submit({ ...manifest, cuts: [fallback] });
  assert.deepEqual(store.showWork(first.workId).cuts[0].publishes
    .filter(({ state }) => state === "pending_confirm").map(({ platform }) => platform), []);
  assert.equal(store.getPublish(skipped.id).state, "canceled", "重交不能恢复取消稿");
  assert.throws(() => core.transitionPublish(skipped.id, "pending_confirm", { reason: "delivery_target_restored" }), /非法状态迁移/);
  assert.deepEqual([capture(scheduled.id), capture(published.id)], kept);
  as(MAKER);
  const fallbackReport = await maker["delivery.show"]({ id: third.id });
  assert.deepEqual(fallbackReport.summary.cuts[0].platforms, ["xiaohongshu"]);
  assert.deepEqual(fallbackReport.summary.cuts[0].pending, []);
  as(PUBLISHER);
  assert.equal(receiver["publish.restore"]({ publishId: skipped.id }).state, "pending_confirm");
  assert.deepEqual(store.showWork(first.workId).cuts[0].publishes
    .filter(({ state }) => state === "pending_confirm").map(({ id }) => id), [skipped.id]);
});

test("ACC-plugin-fb-19 已确认及已发的成片保留清单去向，CLI 说明无须再确认", async () => {
  as(PUBLISHER);
  const group = store.addGroup({ name: "回报组" });
  for (const platform of ["xiaohongshu", "douyin"]) store.addAccount({ platform, handle: "@回报", groupId: group.id });
  const receiver = createCoreHandlers({ offline: true, adapters: [...adapters, { platform: "douyin", adapter: { ready: () => null } }] });
  await receiver["relay.pull"]();

  const title = "中文竖屏";
  const bytes = Buffer.from("delivery receipt fixture");
  const name = "receipt.mp4";
  video(name, bytes);
  const manifest = manifestFile("receipt.json", {
    schema: "hifabu.delivery/1", work: { key: "test/receipt", title },
    cuts: [{ title, platforms: ["xiaohongshu", "douyin"], video: { name, sha256: sha(bytes), size: bytes.length } }],
    target: { group: group.name }, from: { client: "offline-fixture" },
  });
  const submit = async () => {
    as(MAKER);
    const { id } = await maker["work.push"]({ manifest });
    as(PUBLISHER);
    const { ingested, failed } = await receiver["relay.pull"]();
    assert.deepEqual(ingested, [id], JSON.stringify(failed));
    return id;
  };
  as(MAKER);
  const preview = await maker["work.push"]({ manifest, dryRun: true });
  const first = await submit();
  const { workId } = store.getRelayDelivery(first);
  const drafts = store.showWork(workId).cuts[0].publishes;
  const xhs = drafts.find(({ platform }) => platform === "xiaohongshu");
  const douyin = drafts.find(({ platform }) => platform === "douyin");
  store.publishManual({ publishId: xhs.id });
  core.transitionPublish(xhs.id, "published");
  store.approvePublishes(shownArgs({ publishId: douyin.id }));

  const id = await submit();
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id });
  const [cut] = receipt.summary.cuts;
  assert.deepEqual(cut.platforms, ["xiaohongshu", "douyin"]);
  assert.deepEqual(cut.platforms, preview.cuts[0].platforms);
  assert.deepEqual(cut.pending, []);
  assert.deepEqual(cut.kept.map(({ platform, state }) => [platform, state]).sort(),
    [["douyin", "queued"], ["xiaohongshu", "published"]]);
  assert.deepEqual(receipt.summary.kept.map(({ publishId }) => publishId).sort(), [xhs.id, douyin.id].sort());

  const daemon = await startDaemon({ handlers: maker, port: 0, runQueue: false, offline: true });
  try {
    const waiting = await cli("delivery", "show", first, "--human");
    assert.match(waiting, /中文竖屏 · 去向：小红书、抖音/);
    assert.match(waiting, /等你确认：抖音、小红书/);
    assert.doesNotMatch(waiting, /都已经确认或发出了/);
    const output = await cli("delivery", "show", id, "--human");
    assert.match(output, /· 已送到：/);
    assert.match(output, /中文竖屏 · 去向：小红书、抖音/);
    assert.match(output, /这支要发的平台都已经确认或发出了/);
  } finally {
    await daemon.close();
  }
});

test("ACC-problems-16 再交只撤下清单明确排除的失败和被挡稿", async () => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "横屏再交组" });
  store.addAccount({ platform: "bilibili", handle: "@b-604", groupId: group.id });
  store.addAccount({ platform: "xiaohongshu", handle: "@x-604", groupId: group.id, displayName: "小红书" });
  await publisher["relay.pull"]();
  const problems = () => publisher.today({ group: group.id }).problems.map(({ publishId }) => publishId);
  const problemCount = () => publisher.today({ group: "主号组" }).others.find(({ group: other }) => other.id === group.id).problems;
  const cases = [
    { state: "failed", removed: true },
    { state: "blocked", removed: true },
    { state: "published" },
    { state: "auto_running" },
    { state: "draft_running" },
    { state: "failed", included: true },
    { state: "failed", fallback: true },
  ];
  for (const [index, { state, removed, included, fallback }] of cases.entries()) {
    const make = (tag) => multiCutDelivery(`issue-604/${index}`, group.name, ["中文横屏"], tag);
    const first = make();
    if (fallback) first.cuts[0].platforms = ["bilibili", "xiaohongshu"];
    const original = await deliver(first);
    as(PUBLISHER);
    const { workId } = store.getRelayDelivery(original.id);
    const { id } = store.showWork(workId).cuts[0].publishes.find(({ platform }) => platform === "xiaohongshu");
    const hasProblem = state === "failed" || state === "blocked";
    const priorError = hasProblem ? { error_code: state === "blocked" ? "auth" : "asset_invalid", error_message: "原始失败原因" } : {};
    store.approvePublishes(shownArgs({ publishId: id }));
    core.transitionPublish(id, "auto_running");
    if (state !== "auto_running") core.transitionPublish(id, state, { patch: priorError });
    const run = core.open().prepare("SELECT id, state FROM run WHERE kind = 'publish' AND target_id = ?").get(id);
    const asset = resolvePublishAsset(id);
    const countBefore = problemCount();
    assert.equal(problems().includes(id), hasProblem, state);

    const next = make("again");
    if (fallback) {
      // 已经明确指定过平台的成片会回退到账号组方案，方案本身不能撤掉问题稿。
      store.setGroupPlan(group.id, [{ kind: "video", language: "zh", platforms: ["bilibili"] }]);
    } else {
      next.cuts[0].platforms = included ? ["bilibili", "xiaohongshu"] : ["bilibili"];
    }
    const receipt = await deliver(next);
    as(PUBLISHER);
    assert.equal(store.getRelayDelivery(receipt.id).workId, workId);
    const [cut] = store.showWork(workId).cuts;
    assert.equal(cut.publishes.find((p) => p.id === id)?.state, removed ? "canceled" : state);
    assert.equal(resolvePublishAsset(id).asset, asset.asset);
    assert.equal(problems().includes(id), hasProblem && !removed);
    assert.equal(problemCount(), countBefore - (removed ? 1 : 0));
    assert.deepEqual(receipt.summary.cuts[0].removed, removed
      ? [{ publishId: id, platform: "xiaohongshu", account: "小红书" }]
      : []);
    assert.equal(core.open().prepare("SELECT state FROM run WHERE id = ?").get(run.id).state, removed ? "canceled" : run.state);
    if (removed) {
      const row = store.getPublish(id);
      assert.equal(row.error_code, priorError.error_code);
      assert.equal(row.error_message, priorError.error_message);
      const event = core.open().prepare(`SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.state_changed'
        AND json_extract(payload_json, '$.to') = 'canceled'`).get(id);
      assert.deepEqual(JSON.parse(event.payload_json), { from: state, to: "canceled", reason: "delivery_targets_changed" });
    }
  }
  as(MAKER);
});

test("ACC-plugin-fb-17/18 入库只处理清单里的成片：再交其中 1 支，另外 3 支原样不动，回报只含这 1 支", async () => {
  as(PUBLISHER);
  const g = store.addGroup({ name: "四片组" });
  store.addAccount({ platform: "bilibili", handle: "@b-4", groupId: g.id });
  as(MAKER);
  const key = "p_fb17/1";
  const titles = ["甲", "乙", "丙", "丁"];
  const first = await deliver(multiCutDelivery(key, "四片组", titles));
  assert.equal(first.summary.created.length, 4);
  assert.equal(first.summary.updated.length + first.summary.kept.length, 0);

  as(PUBLISHER);
  const workId = store.getRelayDelivery(first.id).workId;
  const snapshot = () => store.showWork(workId).cuts.map((c) => ({ title: c.title, publishes: c.publishes.map((p) => ({ id: p.id, platform: p.platform, state: p.state, title: p.title, body: p.body })) }));
  const before = snapshot();
  store.addAccount({ platform: "xiaohongshu", handle: "@x-4", groupId: g.id }); // 新可用的账号
  as(MAKER);
  const again = await deliver(multiCutDelivery(key, "四片组", ["甲"], "re"));

  as(PUBLISHER);
  const after = snapshot();
  assert.deepEqual(after.filter((c) => c.title !== "甲"), before.filter((c) => c.title !== "甲"), "另外 3 支成片的平台稿数量、内容和状态都不变");
  const jia = after.find((c) => c.title === "甲");
  assert.equal(jia.publishes.filter((p) => p.platform === "bilibili").length, 1, "已有的平台稿不重复");
  assert.equal(jia.publishes.filter((p) => p.platform === "xiaohongshu").length, 1, "新可用的账号补出一条");

  const { summary } = again;
  assert.deepEqual(summary.created.map((x) => [x.cut, x.platform]), [["甲", "xiaohongshu"]], "created 正好是新补出的那一条");
  assert.deepEqual(summary.kept.map((x) => [x.cut, x.platform]), [["甲", "bilibili"]], "已有的那条保留不动");
  const touched = new Set([...summary.created, ...summary.updated, ...summary.kept].map((x) => x.cut));
  assert.deepEqual([...touched], ["甲"], "没在这次清单里的成片不出现在回报里");
  assert.ok(summary.drafts.every((d) => d.cut === "甲"));
  assert.match(again.message, /新增 1 条/);
  assert.match(again.message, /2 条等你确认/, "这次交的成片一共有几条等确认");
  as(MAKER);
});

test("ACC-acctname-01/02：授权后的账号组快照和交付回报使用人起的名字", async () => {
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "命名回报组" });
  const youtube = store.addAccount({ platform: "youtube", handle: "主号", displayName: "主号", groupId: group.id });
  const xhs = store.addAccount({ platform: "xiaohongshu", handle: "AI", displayName: "AI", groupId: group.id });
  const rejected = store.addAccount({ platform: "shipinhao", handle: "AI", displayName: "AI", groupId: group.id });
  const auth = createCoreHandlers({ offline: true, adapters: [{ platform: "youtube", adapter: {
    connect: async () => ({ credentialRef: "cred/youtube", displayName: "AssureLane" }),
  } }] });
  assert.equal((await auth["account.connect"]({ accountId: youtube.id })).state, "connected");
  assert.equal(store.getAccount(youtube.id).platform_name, "AssureLane");
  await publisher["relay.pull"]();
  const snapshot = await getGroupSnapshot({ url, token: PUSH });
  const accounts = snapshot.groups.find(({ name }) => name === group.name).accounts;
  assert.deepEqual(accounts.find(({ platform }) => platform === "youtube"), { platform: "youtube", name: "主号", state: "ok" });

  store.setAccountState(xhs.id, "expired");
  for (const { id } of [xhs, rejected]) publisher["account.rename"]({ accountId: id, name: "AssureLane" });
  const receipt = await deliver(multiCutDelivery("test/account-name", group.name, ["平台稿"]));
  const { summary } = receipt;
  const identity = ({ account, accountId, handle }) => ({ account, accountId, handle });
  const renamed = { account: "AssureLane", accountId: xhs.id, handle: "AI" };
  assert.deepEqual(summary.drafts.filter((d) => d.platform === "xiaohongshu").map(identity), [renamed]);
  assert.deepEqual(summary.problems.map(identity), [renamed]);
  assert.deepEqual(summary.rejected.map(identity), [{ ...renamed, accountId: rejected.id }]);
  assert.doesNotMatch(summary.message, /\bAI\b/);
});

test("ACC-acctname-06：交付回报为不同组的同名小红书账号各报「主号」", async () => {
  for (const letter of ["A", "B"]) {
    as(PUBLISHER);
    const group = store.addGroup({ name: `同名回报 ${letter} 组` });
    const { id } = publisher["account.add"]({ platform: "xiaohongshu", name: "主号", group: group.id });
    const { handle } = store.getAccount(id);

    const receipt = await deliver(multiCutDelivery(`test/shared-account-${letter}`, group.name, ["平台稿"]));
    assert.deepEqual(receipt.summary.drafts.map(({ account, accountId }) => ({ account, accountId })), [{ account: "主号", accountId: id }]);
    const output = formatDelivery(receipt).join("\n");
    assert.match(output, /小红书 主号/);
    assert.ok(!output.includes(handle));
  }
});

test("ACC-acctrm-01：制作机复交已有作品，只为在用账号处理平台稿", async () => {
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "移除账号后复交" });
  const removed = store.addAccount({ platform: "bilibili", handle: "@removed-990", groupId: group.id });
  const kept = store.addAccount({ platform: "xiaohongshu", handle: "@kept-990", groupId: group.id });
  const key = "test/account-removal-990";
  const first = await deliver(multiCutDelivery(key, group.name, ["首支"]));
  as(PUBLISHER);
  const { workId } = store.getRelayDelivery(first.id);
  const original = store.showWork(workId).cuts[0].publishes.find((p) => p.platform === "bilibili");
  assert.equal(original.state, "pending_confirm");
  assert.equal(store.removeAccount(removed.id).canceledCount, 1);
  const originalRow = () => core.open().prepare("SELECT * FROM publish WHERE id = ?").get(original.id);
  const canceled = originalRow();

  const second = await deliver(multiCutDelivery(key, group.name, ["首支", "新增"], "-v2"));
  as(PUBLISHER);
  assert.equal(store.getRelayDelivery(second.id).workId, workId);
  assert.deepEqual(originalRow(), canceled, "原稿仍是取消时的记录");
  const added = store.showWork(workId).cuts.find((cut) => cut.title === "新增");
  assert.deepEqual(added.publishes.map((p) => [p.platform, p.state]), [["xiaohongshu", "pending_confirm"]]);
  assert.ok(second.summary.drafts.length);
  assert.ok(second.summary.drafts.every((p) => p.accountId === kept.id));
});

test("ACC-publish-at-13: a newer delivery without a time records order only where it creates a draft", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2027-01-08T12:00:00Z"));
  as(PUBLISHER);
  await publisher["relay.pull"]();
  const source = "c".repeat(32);
  const requested = "2027-01-08T20:00:00Z";

  for (const preexisting of [true, false]) {
    const doc = multiCutDelivery(`test/no-time-intent-${preexisting}`, "主号组", ["同一支成片"]);
    doc.cuts[0].platforms = ["bilibili"];
    const draftOf = (receipt) => receipt.summary.drafts[0].publishId;
    let prior;
    if (preexisting) {
      doc.deliveryOrder = { source, sequence: 1 };
      const id = draftOf(await deliver(doc));
      as(PUBLISHER);
      prior = store.getPublish(id);
    }

    // The later-queued B reaches the publisher before A.
    doc.deliveryOrder = { source, sequence: 3 };
    const id = draftOf(await deliver(doc));
    as(PUBLISHER);
    const afterB = store.getPublish(id);
    assert.equal(afterB.delivery_time_sequence, prior?.delivery_time_sequence ?? 3);
    assert.equal(afterB.time_source, "system");
    if (prior) assert.equal(afterB.scheduled_at, prior.scheduled_at);

    doc.deliveryOrder.sequence = 2;
    doc.cuts[0].publish_at = { bilibili: requested };
    const a = await deliver(doc);
    assert.equal(a.summary.created.length, 0);
    assert.equal(draftOf(a), id);
    const [schedule] = a.summary.schedule;
    as(PUBLISHER);
    const afterA = store.getPublish(id);
    if (preexisting) {
      assert.equal(schedule.result, "on_time");
      assert.equal(afterA.scheduled_at, Date.parse(requested));
      assert.equal(afterA.delivery_time_sequence, 2);
    } else {
      assert.equal(schedule.result, "kept");
      assert.match(schedule.reason, /这次交付更早/);
      assert.equal(afterA.scheduled_at, afterB.scheduled_at);
      assert.equal(afterA.delivery_time_sequence, 3);
    }
  }
});

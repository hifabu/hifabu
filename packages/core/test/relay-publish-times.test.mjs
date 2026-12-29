// 交付排期、旧发布机兼容与重交时保留的档期。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  setupRelay, cleanupRelay, connectRelay,
  ROOT, MAKER, PUBLISHER, core, as, store, createDeliveryHandlers, adapters,
  formatDelivery, formatWorkPush, updateConfig, createRelayServer, listDeliveries, pushDelivery, reportState, deliveryFiles,
  PUSH, PULL, maker, publisher, url, relaySpace,
  manifestFile, cloudBlobs, cloudDeliveries, multiCutDelivery, deliver,
} from "./relay-flow-fixture.mjs";

before(setupRelay);
after(cleanupRelay);

test("ACC-publish-at-01/03/05/06/07/09/10 交片按账号排、过期顺延、复交保留原时间", async (t) => {
  const now = Date.parse("2027-01-04T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL }, plan: { rules: { platforms: { tiktok: { min_gap_minutes: 10 } } } } });
  t.after(() => {
    as(PUBLISHER);
    updateConfig({ plan: { rules: { platforms: { tiktok: null } } } });
  });
  const group = store.addGroup({ name: "指定时间组" });
  const b1 = store.addAccount({ platform: "tiktok", handle: "@times-one", groupId: group.id });
  const secondary = store.addGroup({ name: "旧账号组" });
  const b2 = store.addAccount({ platform: "tiktok-api", handle: "@times-two", groupId: secondary.id });
  // Exercise a legacy group with both backends mapped to the same manifest platform.
  core.open().prepare("UPDATE account SET group_id = ? WHERE id = ?").run(group.id, b2.id);
  store.addAccount({ platform: "xiaohongshu", handle: "@times-x", groupId: group.id });
  store.setGroupPlan(group.id, [{ kind: "video", language: "zh", platforms: ["tiktok", "xiaohongshu"], delayDays: 2 }]);
  await publisher["relay.pull"]();
  const occupied = store.createWork({ title: "占位", assetPath: "/tmp/times.mp4" });
  const desired = "2027-01-04T21:00:00+08:00";
  const at = Date.parse(desired);
  store.createPublish({ workId: occupied.id, accountId: b1.id, scheduledAt: at + 5 * 60e3 });
  const missing = "2027-01-04T22:00:00+08:00";
  const doc = multiCutDelivery("test/publish-times", group.name, ["正常和撞车", "过去一分钟", "过去五天"]);
  doc.cuts[0].publish_at = { tiktok: desired, youtube: missing };
  doc.cuts[1].publish_at = { tiktok: new Date(now - 60e3).toISOString() };
  doc.cuts[2].publish_at = { tiktok: new Date(now - 5 * 864e5).toISOString() };
  const manifest = manifestFile("publish-times.json", doc);
  as(MAKER);
  const preview = await maker["work.push"]({ manifest, dryRun: true });
  assert.equal(preview.cuts[0].publish_at.tiktok, desired);
  assert.match(formatWorkPush(preview).join("\n"), /YouTube没有账号，指定时间用不上/);
  assert.ok(!preview.warnings.some(({ code }) => /^publish_times_(unknown|unsupported)$/.test(code)));
  const counts = [cloudBlobs().length, cloudDeliveries().length];
  const invalid = structuredClone(doc);
  invalid.cuts[0].publish_at.tiktok = "2027-02-30T21:00+08:00";
  const wrong = structuredClone(doc);
  wrong.cuts[0].platforms = ["tiktok", "youtube"];
  for (const dryRun of [true, false]) {
    await assert.rejects(maker["work.push"]({ manifest: manifestFile("times-invalid.json", invalid), dryRun }), {
      code: "invalid_publish_at", message: /正常和撞车.*tiktok/,
    });
    await assert.rejects(maker["work.push"]({ manifest: manifestFile("times-explicit.json", wrong), dryRun }), {
      code: "platform_not_in_group",
    });
  }
  assert.deepEqual([cloudBlobs().length, cloudDeliveries().length], counts);

  const sent = await maker["work.push"]({ manifest });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [sent.id]);
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id: sent.id });
  const find = (cut, accountId) => receipt.summary.schedule.find((item) => item.cut === cut && item.accountId === accountId);
  assert.deepEqual([find("正常和撞车", b1.id).result, find("正常和撞车", b1.id).suggestedAt], ["shifted", at + 15 * 60e3]);
  assert.deepEqual([find("正常和撞车", b2.id).result, find("正常和撞车", b2.id).suggestedAt], ["on_time", at]);
  assert.deepEqual([find("正常和撞车", null).result, find("正常和撞车", null).platform, find("正常和撞车", null).requestedAt],
    ["not_created", "youtube", missing]);
  for (const cut of ["过去一分钟", "过去五天"]) assert.equal(find(cut, b1.id).result, "shifted");
  assert.equal(find("过去一分钟", b1.id).suggestedAt, now + 60e3);
  assert.equal(find("过去五天", b1.id).suggestedAt, now + 11 * 60e3);
  const planned = receipt.summary.drafts.find(({ platform }) => platform === "xiaohongshu");
  assert.deepEqual([planned.suggestedAt, planned.timeSource], [null, "system"]);
  const output = formatDelivery(receipt, { showCuts: true }).join("\n");
  assert.match(output, /收到时排在 .*原定 2027-01-04T21:00:00\+08:00/);
  assert.match(output, /之后在发布机上改过的时间这里不会更新/);

  as(PUBLISHER);
  assert.equal(store.getPublish(planned.publishId).scheduled_at, now + 60e3 + 2 * 864e5);
  const { workId } = receipt.summary;
  const show = () => publisher["work.show"]({ workId, group: group.id }).work.cuts.find(({ title }) => title === "正常和撞车");
  const [first, second] = [b1, b2].map(({ id }) => receipt.summary.drafts
    .find(({ cut, accountId }) => cut === "正常和撞车" && accountId === id).publishId);
  assert.equal(show().publishes.find(({ id }) => id === first).originalAt, at);
  const manual = at + 3600e3;
  publisher["publish.edit"]({ publishId: first, at: manual });
  assert.equal(show().publishes.find(({ id }) => id === first).originalAt, undefined);
  assert.equal(store.getPublish(first).requested_at, null);
  assert.equal(store.getPublish(second).requested_at, at);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, []);
  assert.equal(store.getPublish(first).scheduled_at, manual);

  doc.cuts[0].publish_at.tiktok = new Date(manual + 3600e3).toISOString();
  const repeat = await deliver(doc);
  assert.equal(repeat.summary.created.length, 0);
  const sameCut = repeat.summary.schedule.filter(({ cut, platform }) => cut === "正常和撞车" && ["tiktok", "tiktok-api"].includes(platform));
  for (const [account, time] of [[b1, manual], [b2, at]]) {
    const row = sameCut.find(({ accountId }) => accountId === account.id);
    assert.deepEqual([row.result, row.suggestedAt, row.requestedAt], ["kept", time, doc.cuts[0].publish_at.tiktok]);
  }
  assert.match(formatDelivery(repeat, { showCuts: true }).join("\n"), /这次指定的时间未采用/);

  doc.cuts[0].platforms = ["xiaohongshu"];
  delete doc.cuts[0].publish_at;
  await deliver(doc);
  as(PUBLISHER);
  assert.equal(store.getPublish(first).state, "canceled");
  assert.equal(store.getPublish(second).state, "canceled");
  doc.cuts[0].platforms = ["tiktok", "xiaohongshu"];
  doc.cuts[0].publish_at = { tiktok: "2027-01-05T21:00:00+08:00" };
  const added = await deliver(doc);
  assert.deepEqual(added.summary.kept.filter(({ cut, state }) => cut === "正常和撞车" && state === "canceled").map(({ publishId }) => publishId).sort(), [first, second].sort());
  for (const [account, priorTime] of [[b1, manual], [b2, at]]) {
    const slot = added.summary.schedule.find(({ cut, accountId }) => cut === "正常和撞车" && accountId === account.id);
    assert.deepEqual([slot.result, slot.suggestedAt], ["kept", priorTime]);
    assert.match(slot.reason, /取消.*恢复后再确认/);
  }
  as(PUBLISHER);
  assert.equal(store.getPublish(first).scheduled_at, manual);
  assert.equal(store.getPublish(second).scheduled_at, at);
  assert.equal(publisher["publish.restore"]({ publishId: first }).state, "pending_confirm");
  assert.equal(store.getPublish(second).state, "canceled");
});

test("ACC-publish-at-08 旧发布机在线或尚未登记能力时仍可收件，收到后才显示未采用", async () => {
  const old = createRelayServer({
    dataDir: join(ROOT, "old-times-relay"), pushToken: PUSH, pullToken: PULL, freeBytes: () => relaySpace.freeBytes,
  });
  const oldUrl = `http://127.0.0.1:${await old.listen({ port: 0 })}`;
  const oldPublisher = { url: oldUrl, token: PULL, accepts: ["hifabu.delivery/1"],
    features: ["cut-targets", "cut-covers", "copy-overlimit"] };
  const queued = new Map();
  const state = { failures: () => [], notices: () => [] };
  const background = createDeliveryHandlers({
    state, makerConnection: () => ({ url: oldUrl, token: PUSH }), uploadQueue: { background: true,
      register(job) { queued.set(job.id, job); return { ...job, queued: true }; },
      list: () => [...queued.values()],
    },
  });
  const online = createDeliveryHandlers({ state, makerConnection: () => ({ url: oldUrl, token: PUSH }) });
  try {
    for (const seen of [false, true]) {
      if (seen) await listDeliveries(oldPublisher);
      const doc = multiCutDelivery(`test/old-times-${seen}`, "主号组", ["兼容旧发布机"]);
      doc.cuts[0].publish_at = { bilibili: "2027-01-04T21:00:00+08:00" };
      const manifest = manifestFile(`old-times-${seen}.json`, doc);
      const h = seen ? online : background;
      const preview = await h["work.push"]({ manifest, dryRun: true });
      assert.deepEqual(preview.warnings.filter(({ code }) => /^publish_times_(unknown|unsupported)$/.test(code)), [seen
        ? { code: "publish_times_unsupported", message: "发布机版本旧，不会按你定的时间排。到发布机的系统页点「现在更新」" }
        : { code: "publish_times_unknown", message: "暂时无法确认发布机是否支持指定时间" }]);
      const { id } = await h["work.push"]({ manifest });
      assert.equal((await h["delivery.show"]({ id })).publishTimesUnapplied, undefined);
      if (!seen) {
        const job = queued.get(id);
        assert.deepEqual(job.manifest, doc);
        await listDeliveries(oldPublisher);
        await pushDelivery({ url: oldUrl, token: PUSH, id, group: job.group, manifest: job.manifest, files: job.files });
        queued.delete(id);
      }
      const pulled = (await listDeliveries(oldPublisher)).find((row) => row.id === id);
      assert.deepEqual(pulled.manifest, doc);
      assert.equal(pulled.blobs[0].sha256, doc.cuts[0].video.sha256);
      assert.equal((await h["delivery.show"]({ id })).publishTimesUnapplied, undefined);
      await reportState({ ...oldPublisher, id, state: "downloaded" });
      await reportState({ ...oldPublisher, id, state: "ingested", summary: { drafts: [] } });
      const receipt = await h["delivery.show"]({ id });
      assert.match(formatDelivery(receipt, { showCuts: true }).join("\n"), /已经?收到|已收到/);
      assert.match(formatDelivery(receipt, { showCuts: true }).join("\n"), /没有采用这次指定的时间/);
    }
  } finally {
    await old.close();
  }
});

test("ACC-publish-at-09 发布方案未选中的实际账号各有一条排期回报", async () => {
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "只选 B 站排期组" });
  const bili = store.addAccount({ platform: "bilibili", handle: "@time-selected", groupId: group.id });
  const tiktok = store.addAccount({ platform: "tiktok-api", handle: "@time-unselected", displayName: "未选账号", groupId: group.id });
  store.setGroupPlan(group.id, [{ kind: "video", language: "zh", platforms: ["bilibili"] }]);
  await publisher["relay.pull"]();

  const doc = multiCutDelivery("test/publish-times-unselected", group.name, ["方案筛选"]);
  const requestedAt = "2027-01-04T21:00:00+08:00";
  doc.cuts[0].publish_at = { tiktok: requestedAt, youtube: requestedAt };
  as(MAKER);
  const sent = await maker["work.push"]({ manifest: manifestFile("publish-times-unselected.json", doc) });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [sent.id]);
  as(MAKER);
  const receipt = await maker["delivery.show"]({ id: sent.id });
  assert.deepEqual(receipt.summary.drafts.map(({ accountId }) => accountId), [bili.id]);
  assert.deepEqual(receipt.summary.schedule.map(({ cutId, ...row }) => row), [
    { cut: "方案筛选", platform: "tiktok-api", accountId: tiktok.id, account: "未选账号", handle: "@time-unselected",
      requestedAt, suggestedAt: null, result: "not_created", reason: "发布方案没有选中这个平台的账号" },
    { cut: "方案筛选", platform: "youtube", accountId: null, account: null,
      requestedAt, suggestedAt: null, result: "not_created", reason: "账号组里没有这个平台的账号" },
  ]);
  assert.match(formatDelivery(receipt, { showCuts: true }).join("\n"), /TikTok 未选账号 · 没生成平台稿.*发布方案没有选中/);
});

test("ACC-publish-at-07/09 复交排期以实际平台稿为准，逐账号覆盖方案和显式去向组合", async (t) => {
  const now = Date.parse("2027-01-04T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "复交回报组合组" });
  store.addAccount({ platform: "bilibili", handle: "@times-matrix-b", groupId: group.id });
  const account = store.addAccount({ platform: "tiktok-api", handle: "@times-matrix-tk", displayName: "组合测试账号", groupId: group.id });
  await publisher["relay.pull"]();
  const plan = (selected) => store.setGroupPlan(group.id, [{
    kind: "video", language: "zh", platforms: selected ? ["bilibili", "tiktok"] : ["bilibili"],
  }]);
  const submit = async (doc) => {
    as(MAKER);
    const { id } = await maker["work.push"]({ manifest: manifestFile("publish-times-matrix.json", doc) });
    as(PUBLISHER);
    assert.deepEqual((await publisher["relay.pull"]()).ingested, [id]);
    as(MAKER);
    return maker["delivery.show"]({ id });
  };
  const findPublish = (workId, accountId) => core.open().prepare(
    "SELECT id, state, scheduled_at FROM publish WHERE work_id = ? AND account_id = ?",
  ).get(workId, accountId);

  // 写了 platforms 时，显式去向覆盖发布方案，仍然逐账号按实际稿件回报。
  const cases = [
    { priorState: "pending_confirm", selected: false, explicit: false, result: "kept" },
    { priorState: "queued", selected: true, explicit: false, result: "kept" },
    { priorState: "published", selected: false, explicit: true, result: "kept" },
    { priorState: "canceled", selected: true, explicit: true, result: "kept" },
    { priorState: null, selected: false, explicit: false, result: "not_created" },
    { priorState: null, selected: true, explicit: false, result: "on_time" },
    { priorState: null, selected: false, explicit: true, result: "on_time" },
    { priorState: null, selected: true, explicit: true, result: "on_time" },
  ];

  for (const [i, { priorState, selected, explicit, result }] of cases.entries()) {
    await t.test(`${priorState ?? "没有稿"} / ${selected ? "方案选中" : "方案未选"} / ${explicit ? "显式去向" : "按方案"}`, async () => {
      as(PUBLISHER);
      plan(Boolean(priorState));
      const doc = multiCutDelivery(`test/publish-times-matrix-${i}`, group.name, ["复交组合"]);
      const cut = doc.cuts[0];
      const initial = now + i * 864e5 + 3600e3;
      cut.publish_at = { tiktok: new Date(initial).toISOString() };
      const first = await submit(doc);
      as(PUBLISHER);
      const workId = first.summary.workId;
      const prior = findPublish(workId, account.id);
      assert.equal(Boolean(prior), Boolean(priorState));
      if (prior) {
        publisher["publish.edit"]({ publishId: prior.id, at: initial + 3600e3 });
        if (["queued", "published"].includes(priorState)) core.transitionPublish(prior.id, "queued");
        if (priorState === "published") {
          core.transitionPublish(prior.id, "auto_running");
          core.transitionPublish(prior.id, "published", { patch: { external_id: "matrix-history" } });
        }
        if (priorState === "canceled") core.transitionPublish(prior.id, "canceled", { patch: { scheduled_at: null } });
      }
      if (i === 0) store.pauseAccount(account.id, { until: now + 864e5, reason: "测试暂停" });
      const expectedPrior = findPublish(workId, account.id);
      assert.equal(expectedPrior?.state ?? null, priorState);
      plan(selected);
      const requestedAt = new Date(initial + 2 * 3600e3).toISOString();
      cut.publish_at.tiktok = requestedAt;
      if (explicit) cut.platforms = ["bilibili", "tiktok"];
      const receipt = await submit(doc);
      as(PUBLISHER);
      assert.equal(receipt.summary.workId, workId);
      const actual = findPublish(workId, account.id);
      if (prior) assert.deepEqual(actual, expectedPrior);
      else if (result === "on_time") assert.equal(actual.state, "pending_confirm");
      else assert.equal(actual, undefined);

      const item = receipt.summary.schedule.find((row) => row.accountId === account.id);
      assert.deepEqual(
        [item.cut, item.platform, item.account, item.handle, item.requestedAt, item.suggestedAt, item.result],
        ["复交组合", "tiktok-api", "组合测试账号", "@times-matrix-tk", requestedAt, actual?.scheduled_at ?? null, result],
      );
      assert.equal(receipt.summary.schedule.length, 1);
      if (result === "kept") {
        assert.match(item.reason, /这次指定的时间未采用/);
        if (actual.scheduled_at == null) assert.match(item.reason, /没有排期时间/);
      }
      if (result === "not_created") assert.match(item.reason, /发布方案没有选中/);
      if (priorState === "queued") core.transitionPublish(prior.id, "canceled");
    });
  }

  await t.test("同平台两账号分别报告已有稿和无稿", async () => {
    as(PUBLISHER);
    plan(true);
    const doc = multiCutDelivery("test/publish-times-matrix-mixed", group.name, ["同平台两账号"]);
    const requestedAt = new Date(now + 10 * 864e5).toISOString();
    doc.cuts[0].publish_at = { tiktok: requestedAt };
    const first = await submit(doc);
    as(PUBLISHER);
    const workId = first.summary.workId;
    const kept = findPublish(workId, account.id);
    const spare = store.addGroup({ name: "同平台后端临时组" });
    const other = store.addAccount({ platform: "tiktok", handle: "@times-matrix-tk-other", groupId: spare.id });
    // 兼容旧组可同时保留两个 TikTok 后端的账号。
    core.open().prepare("UPDATE account SET group_id = ? WHERE id = ?").run(group.id, other.id);
    plan(false);
    const proposed = new Date(Date.parse(requestedAt) + 3600e3).toISOString();
    doc.cuts[0].publish_at.tiktok = proposed;
    const next = await submit(doc);
    as(PUBLISHER);
    assert.deepEqual(findPublish(workId, account.id), kept);
    assert.equal(findPublish(workId, other.id), undefined);
    const byAccount = new Map(next.summary.schedule.map((row) => [row.accountId, row]));
    assert.equal(next.summary.schedule.length, 2);
    assert.deepEqual([byAccount.get(account.id).result, byAccount.get(account.id).suggestedAt], ["kept", kept.scheduled_at]);
    assert.deepEqual([byAccount.get(other.id).result, byAccount.get(other.id).suggestedAt], ["not_created", null]);
    assert.ok(next.summary.schedule.every((row) => row.requestedAt === proposed));

    store.removeAccount(account.id);
    plan(true);
    const afterRemoval = await submit(doc);
    as(PUBLISHER);
    assert.deepEqual({ ...findPublish(workId, account.id) }, { ...kept, state: "canceled" });
    const current = findPublish(workId, other.id);
    assert.equal(current.state, "pending_confirm");
    const history = afterRemoval.summary.schedule.find((row) => row.accountId === account.id);
    const fresh = afterRemoval.summary.schedule.find((row) => row.accountId === other.id);
    assert.deepEqual([history.account, history.result, history.suggestedAt], ["组合测试账号", "kept", kept.scheduled_at]);
    assert.deepEqual([fresh.result, fresh.suggestedAt], ["on_time", current.scheduled_at]);
    assert.equal(current.scheduled_at, Date.parse(proposed));
    assert.equal(afterRemoval.summary.schedule.length, 2);
  });
});

test("ACC-publish-at-07/12/13: a newer delivery reschedules in place and invalidates the prior confirmation", async (t) => {
  await connectRelay();
  const now = Date.parse("2027-01-08T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(MAKER);
  updateConfig({ relay: { url, push_token: PUSH } });
  as(PUBLISHER);
  updateConfig({ relay: { url, pull_token: PULL } });
  const group = store.addGroup({ name: "复交时间组" });
  const account = store.addAccount({ platform: "bilibili", handle: "@redelivery-time", groupId: group.id });
  const doc = multiCutDelivery("test/reschedule-in-place", group.name, ["有指定时间", "初次没有指定时间"]);
  const source = "a".repeat(32);
  const early = new Date(now + 7200e3).toISOString();
  doc.cuts[0].publish_at = { bilibili: early };
  doc.deliveryOrder = { source, sequence: 1 };
  const first = await deliver(doc);
  as(PUBLISHER);
  const [timed, system] = first.summary.drafts.map(({ publishId }) => publishId);
  assert.equal(store.getPublish(timed).delivery_time_sequence, 1);
  assert.equal(store.getPublish(system).delivery_time_sequence, 1);
  const { seen } = store.confirmChoice({ publishId: timed });
  const priorSystemAt = store.getPublish(system).scheduled_at;

  doc.deliveryOrder.sequence = 3;
  doc.cuts[0].publish_at.bilibili = new Date(now - 864e5).toISOString();
  const next = await deliver(doc);
  as(PUBLISHER);
  assert.equal(next.summary.created.length, 0);
  assert.ok(next.summary.updated.some(({ publishId }) => publishId === timed));
  assert.match(formatDelivery(next, { showCuts: true }).join("\n"), /收到时改排在 .*原定 .*已顺延/);
  assert.deepEqual(next.summary.schedule.map(({ result, suggestedAt, rescheduled }) => [result, suggestedAt, rescheduled]), [
    ["shifted", now + 60e3, true],
  ]);
  const row = store.getPublish(timed);
  assert.deepEqual([row.state, row.time_source, row.scheduled_at, row.requested_at, row.delivery_time_source, row.delivery_time_sequence],
    ["pending_confirm", "delivery", now + 60e3, now - 864e5, source, 3]);
  assert.equal(store.getPublish(system).scheduled_at, priorSystemAt);
  assert.equal(store.getPublish(system).delivery_time_sequence, 1);
  await assert.rejects(async () => publisher["publish.approve"]({ publishId: timed, at: Date.parse(early), seen }), { code: "confirm_stale" });
  assert.deepEqual((await publisher["relay.pull"]()).ingested, []);

  for (const [order, reason] of [
    [{ source, sequence: 2 }, /更早/],
    [{ source, sequence: 3 }, /序号相同/],
    [{ source: "b".repeat(32), sequence: 4 }, /无法判断先后/],
    [undefined, /无法判断先后/],
  ]) {
    if (order) doc.deliveryOrder = order;
    else delete doc.deliveryOrder;
    doc.cuts[0].publish_at.bilibili = early;
    const receipt = await deliver(doc);
    assert.equal(receipt.summary.schedule[0].result, "kept");
    assert.match(receipt.summary.schedule[0].reason, reason);
    as(PUBLISHER);
    assert.equal(store.getPublish(timed).delivery_time_sequence, 3);
    assert.equal(store.getPublish(timed).scheduled_at, row.scheduled_at);
  }

  publisher["publish.edit"]({ publishId: timed, at: Date.parse(early) + 3600e3 });
  doc.deliveryOrder = { source, sequence: 5 };
  const manual = await deliver(doc);
  assert.match(manual.summary.schedule[0].reason, /发布机上有人改过时间/);
  as(PUBLISHER);
  assert.equal(store.getPublish(timed).time_source, "user");
  assert.equal(store.getPublish(timed).account_id, account.id);
});

test("ACC-publish-at-12 / ACC-arch-09: the migration leaves older platform drafts without delivery order", async (t) => {
  const home = join(ROOT, "before-delivery-order");
  as(home);
  t.after(() => as(PUBLISHER));
  core.migrate();
  const group = store.addGroup({ name: "旧库" });
  const account = store.addAccount({ platform: "bilibili", handle: "@old-schedule", groupId: group.id });
  const work = store.createWork({ title: "旧稿", assetPath: "/tmp/legacy-order.mp4" });
  const requestedAt = Date.parse("2027-01-12T20:00:00Z");
  const { id } = store.createPublish({ workId: work.id, accountId: account.id, scheduledAt: requestedAt, requestedAt });
  for (const suffix of ["source", "sequence"]) core.open().exec(`ALTER TABLE publish DROP COLUMN delivery_time_${suffix}`);
  core.close();

  core.migrate();
  const old = store.getPublish(id);
  assert.deepEqual([old.delivery_time_source, old.delivery_time_sequence, old.time_source, old.scheduled_at, old.state],
    [null, null, "delivery", requestedAt, "pending_confirm"]);
});

test("ACC-publish-at-07/12: newer delivery orders cannot replace protected drafts' times", async (t) => {
  await connectRelay();
  const now = Date.parse("2027-01-18T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(PUBLISHER);
  const group = store.addGroup({ name: "保护复交时间组" });
  store.addAccount({ platform: "bilibili", handle: "@keep-times", groupId: group.id });
  const wanted = new Date(now + 7200e3).toISOString();
  const source = "d".repeat(32);
  const doc = multiCutDelivery("test/protected-redelivery-times", group.name, ["已确认", "正在发", "已发布", "已取消", "已删除", "旧插件稿"]);
  for (const cut of doc.cuts) cut.publish_at = { bilibili: wanted };
  const oldCut = doc.cuts.pop();
  doc.deliveryOrder = { source, sequence: 1 };
  const first = await deliver(doc);
  const legacy = { ...doc, cuts: [oldCut] };
  delete legacy.deliveryOrder;
  const old = await deliver(legacy);
  as(PUBLISHER);
  const [queued, running, published, canceled, deleted] = first.summary.drafts.map(({ publishId }) => publishId);
  const historical = old.summary.drafts[0].publishId;
  for (const id of [queued, running, published]) core.transitionPublish(id, "queued");
  for (const id of [running, published]) core.transitionPublish(id, "auto_running");
  core.transitionPublish(published, "published", { patch: { external_id: "redelivery-stays-published" } });
  core.transitionPublish(canceled, "canceled");
  const { version } = publisher["publish.delete"]({ publishId: deleted });
  publisher["publish.delete"]({ publishId: deleted, version });

  const scheduleOf = (id) => {
    const { state, scheduled_at, requested_at, time_source, delivery_time_source, delivery_time_sequence } = store.getPublish(id);
    return [state, scheduled_at, requested_at, time_source, delivery_time_source, delivery_time_sequence];
  };
  const ids = [queued, running, published, canceled, deleted, historical];
  const before = ids.map(scheduleOf);
  doc.cuts.push(oldCut);
  doc.deliveryOrder.sequence = 3;
  for (const cut of doc.cuts) cut.publish_at = { bilibili: new Date(now + 12 * 3600e3).toISOString() };
  const newer = await deliver(doc);
  as(PUBLISHER);
  assert.equal(newer.summary.created.length, 0);
  assert.deepEqual(ids.map(scheduleOf), before);
  const reasons = [/已经确认/, /已经开始发/, /已经发出/, /已经取消/, /已经删除/, /无法判断先后/];
  for (const [i, cut] of doc.cuts.entries()) {
    const slot = newer.summary.schedule.find((item) => item.cut === cut.title);
    assert.equal(slot.result, "kept");
    assert.match(slot.reason, reasons[i]);
  }

  doc.deliveryOrder.sequence = 2;
  const late = await deliver(doc);
  as(PUBLISHER);
  assert.equal(late.summary.created.length, 0);
  assert.deepEqual(ids.map(scheduleOf), before);
});

test("ACC-publish-at-12: a failing receipt write rolls back time, order and revision together", async (t) => {
  await connectRelay();
  const now = Date.parse("2027-02-01T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const doc = multiCutDelivery("test/atomic-schedule-receipt", "主号组", ["原子排期"]);
  doc.cuts[0].platforms = ["bilibili"];
  const source = "e".repeat(32);
  doc.deliveryOrder = { source, sequence: 1 };
  doc.cuts[0].publish_at = { bilibili: new Date(now + 3600e3).toISOString() };
  const first = await deliver(doc);
  const [{ publishId }] = first.summary.drafts;
  as(PUBLISHER);
  const before = store.getPublish(publishId);
  const seen = store.confirmChoice({ publishId }).seen;
  doc.deliveryOrder.sequence = 2;
  doc.cuts[0].publish_at.bilibili = new Date(now + 7200e3).toISOString();
  const files = deliveryFiles(doc).map((file) => ({ ...file, path: join(ROOT, "src", file.name) }));
  const { id } = await pushDelivery({ url, token: PUSH, group: doc.target.group, manifest: doc, files });
  core.open().exec(`
    CREATE TEMP TRIGGER reject_schedule_receipt BEFORE INSERT ON meta
    WHEN NEW.key = 'relay.delivery.${id}' AND json_extract(NEW.value, '$.state') = 'ingested'
    BEGIN SELECT RAISE(ABORT, 'test: receipt write failed'); END
  `);
  try {
    const result = await publisher["relay.pull"]();
    assert.equal(result.ingested.includes(id), false);
    assert.notEqual(store.getRelayDelivery(id)?.state, "ingested");
    assert.deepEqual(store.getPublish(publishId), before);
    assert.deepEqual(store.confirmChoice({ publishId }).seen, seen);
  } finally {
    core.open().exec("DROP TRIGGER reject_schedule_receipt");
  }
});

test("ACC-publish-at-16/17: old relay receipt locates a draft and same-time intent survives redelivery", async (t) => {
  await connectRelay();
  const now = Date.parse("2032-08-01T10:00:00Z");
  t.mock.method(Date, "now", () => now);
  as(PUBLISHER);
  const accountId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const scoped = (await import("../src/handlers.mjs")).createCoreHandlers({
    machineRelay: () => ({ url, role: "executor", token: PULL, accountId }), offline: true, adapters,
  });
  const { describeDeliveryReschedule, rescheduleDeliveryPublishes } = await import("../src/reschedule.mjs");
  const group = store.addGroup({ name: "原投递改期组" });
  store.addAccount({ platform: "bilibili", handle: "@scope-time", displayName: "演示账号", groupId: group.id });
  await scoped["relay.pull"]();
  const target = new Date(now + 3600e3).toISOString();
  const deliverSequence = async (sequence, titles, to) => {
    const doc = multiCutDelivery("test/delivery-schedule", group.name, titles);
    doc.deliveryOrder = { source: "b".repeat(32), sequence };
    for (const cut of doc.cuts) cut.platforms = ["bilibili"];
    doc.cuts[0].publish_at = { bilibili: to };
    const files = deliveryFiles(doc).map((f) => ({ ...f, path: join(ROOT, "src", f.name) }));
    const { id } = await pushDelivery({ url, token: PUSH, group: group.name, manifest: doc, files });
    assert.deepEqual((await scoped["relay.pull"]()).ingested, [id]);
    return id;
  };
  const original = await deliverSequence(2, ["首支"], target);
  const [before] = describeDeliveryReschedule(accountId, original, now);
  assert.ok(before, JSON.stringify(store.getRelayDelivery(`${accountId}.${original}`)));
  assert.equal(before.timeSource, "delivery");
  const { publishId, at, state, rev } = before;
  const body = { requestId: "same-time", items: [{ publishId, at, state, rev, to: target }] };
  const result = rescheduleDeliveryPublishes(accountId, original, body, now);
  assert.deepEqual(result.moved.map(({ from, to, timeSource, rev, state }) => [from, to, timeSource, rev, state]),
    [[at, at, "user", rev + 1, "pending_confirm"]]);
  assert.equal(store.getPublish(publishId).requested_at, null);

  await deliverSequence(1, ["首支"], new Date(at + 3600e3).toISOString());
  const newer = await deliverSequence(3, ["首支", "后来新增"], new Date(at + 7200e3).toISOString());
  assert.equal(store.getPublish(publishId).scheduled_at, at);
  assert.equal(store.getPublish(publishId).time_source, "user");
  assert.deepEqual(rescheduleDeliveryPublishes(accountId, original, body, now), result);
  assert.throws(() => rescheduleDeliveryPublishes(accountId, newer, body, now), { code: "E_REQUEST_REUSED" });
  const [later] = describeDeliveryReschedule(accountId, newer, now).filter((row) => row.cut === "后来新增");
  assert.ok(later);
  assert.deepEqual(describeDeliveryReschedule(accountId, original, now).map((row) => row.publishId), [publishId]);
  assert.throws(() => rescheduleDeliveryPublishes(accountId, original, {
    requestId: "later", items: [{ publishId: later.publishId, at: later.at, state: later.state, rev: later.rev, to: target }],
  }, now), { code: "E_NOT_FOUND" });
});

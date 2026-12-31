import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs, { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import {
  adapters, applyPublishResult, as, cleanupRelay, CLOUD, cloudBlobs, connectRelay, core, createCoreHandlers,
  createPublisherInbox, createRelayServer, deliver, deliveryFiles, getDeliveryStatus, getGroupSnapshot,
  listDeliveries, ping, PUBLISHER, publisher, publishInputFor, pushDelivery, PUSH, PULL, relaySpace,
  resolvePublishAsset, ROOT, setupRelay, sha, store, url, video,
} from "./relay-flow-fixture.mjs";
import { createDispatcher } from "../src/daemon.mjs";
import { directPublisherInfo } from "../src/maker-handlers.mjs";
import { TIKTOK_API_VIDEO, validateDeliveryEnvelope, validateDeliveryV1 } from "../../relay/src/delivery-v1.mjs";

let group;
before(async () => {
  await setupRelay();
  await connectRelay();
  as(PUBLISHER);
  group = store.addGroup({ name: "首帧封面组" });
  for (const [platform, handle] of [["tiktok-api", "@official"], ["bilibili", "@other"]]) {
    store.addAccount({ platform, handle, groupId: group.id });
  }
  await publisher["relay.pull"]();
});
after(cleanupRelay);

function mp4(marker, durationMs = 2000) {
  const bytes = Buffer.alloc(40);
  bytes.writeUInt32BE(40, 0);
  bytes.write("moov", 4);
  bytes.writeUInt32BE(32, 8);
  bytes.write("mvhd", 12);
  bytes.writeUInt32BE(1000, 28);
  bytes.writeUInt32BE(durationMs, 32);
  bytes.writeUInt32BE(marker, 36);
  return bytes;
}

function delivery(key, revision, { withVariant = true, variantMarker = 2, variantDuration = 1600, coverMarker = 0 } = {}) {
  const file = (name, bytes) => {
    video(name, bytes);
    return { name, sha256: sha(bytes), size: bytes.length };
  };
  const base = `${key}-${revision}`;
  const original = file(`${base}.mp4`, mp4(1));
  const image = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(image);
  image.writeUInt32BE(1080, 16);
  image.writeUInt32BE(1920, 20);
  image[32] = coverMarker;
  const cover = file(`${base}.png`, image);
  const cut = { title: "竖屏", platforms: ["tiktok", "bilibili"], video: original, covers: { "9:16": cover } };
  if (withVariant) {
    cut.tiktokApiVideo = {
      file: file(`${base}-first.mp4`, mp4(variantMarker, variantDuration)),
      firstFrameCover: true, sourceSha256: original.sha256, coverSha256: cover.sha256,
    };
  }
  return { schema: "hifabu.delivery/1", work: { key: `first-frame/${key}`, title: key, language: "zh" },
    cuts: [cut], target: { group: group.name }, from: { client: "offline-test" } };
}

const filesFor = (manifest) => deliveryFiles(manifest).map((file) => ({ ...file, path: join(ROOT, "src", file.name) }));
const videoPath = (id) => resolvePublishAsset(id).asset;
const overrides = (id) => JSON.parse(store.getPublish(id).overrides_json ?? "{}");
const frame = (id) => overrides(id).tiktok?.coverFrame;
const approve = (id) => {
  store.editPublish({ publishId: id, privacy: "SELF_ONLY" });
  store.approvePublishes({ publishId: id, when: "now" });
};

test("ACC-firstframe-01 清单核对同一支成片的原片、封面及完整文件登记", () => {
  const manifest = delivery("schema", 1);
  const groupName = manifest.target.group;
  const blobs = deliveryFiles(manifest);
  assert.equal(blobs.length, 3);
  assert.doesNotThrow(() => validateDeliveryEnvelope({ manifest, group: groupName, blobs }));
  for (const [field, value] of [
    ["sourceSha256", "0".repeat(64)], ["coverSha256", "0".repeat(64)], ["firstFrameCover", false], ["file", null],
  ]) {
    const changed = structuredClone(manifest);
    changed.cuts[0].tiktokApiVideo[field] = value;
    assert.throws(() => validateDeliveryV1(changed), { code: "invalid_manifest", message: new RegExp(field) });
  }
  const multiple = structuredClone(manifest);
  const other = delivery("other-cut", 1, { coverMarker: 1 }).cuts[0];
  multiple.cuts.push({ ...other, title: "另一支" });
  multiple.cuts[0].tiktokApiVideo.coverSha256 = other.covers["9:16"].sha256;
  assert.throws(() => validateDeliveryV1(multiple), { code: "invalid_manifest", message: /coverSha256/ });
  assert.throws(() => validateDeliveryEnvelope({ manifest, group: groupName, blobs: blobs.slice(0, 2) }), { code: "invalid_manifest" });
  const withGeneric = structuredClone(manifest);
  withGeneric.cuts[0].cover = withGeneric.cuts[0].covers["9:16"];
  delete withGeneric.cuts[0].covers;
  assert.doesNotThrow(() => validateDeliveryV1(withGeneric));
});

test("ACC-firstframe-03 两端声明支持，旧发布机仅领取旧清单", async () => {
  const connection = { url, token: PUSH };
  const info = await ping(connection);
  assert.ok(info.relay.features.includes(TIKTOK_API_VIDEO));
  assert.ok(info.features.includes(TIKTOK_API_VIDEO));
  assert.ok((await getGroupSnapshot(connection)).features.includes(TIKTOK_API_VIDEO));

  const manifest = delivery("negotiation", 1);
  const send = (publisherInfo) => pushDelivery({
    ...connection, group: group.name, manifest, files: filesFor(manifest), publisherInfo, retries: 0,
  });
  const blobsBefore = cloudBlobs().sort();
  await assert.rejects(send({ ...info, relay: { features: [] } }), { code: "service_outdated" });
  await assert.rejects(send({ ...info, features: [] }), { code: "publisher_outdated" });
  assert.deepEqual(cloudBlobs().sort(), blobsBefore);
  const sent = await send(info);
  assert.deepEqual((await getDeliveryStatus({ ...connection, id: sent.id })).manifest, manifest);
  const old = delivery("old-maker", 1, { withVariant: false });
  const legacy = await pushDelivery({ ...connection, group: group.name, manifest: old, files: filesFor(old) });
  const oldPull = await listDeliveries({ url, token: PULL, accepts: info.accepts,
    features: info.features.filter((feature) => feature !== TIKTOK_API_VIDEO) });
  assert.ok(oldPull.some(({ id }) => id === legacy.id));
  assert.ok(!oldPull.some(({ id }) => id === sent.id));
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested.sort(), [sent.id, legacy.id].sort());
  assert.ok(existsSync(join(CLOUD, "blobs", manifest.cuts[0].tiktokApiVideo.file.sha256)));
});

test("ACC-firstframe-03/09 云中转副本用于预览、指纹及发布，复交与撤回遵循实际视频", async (t) => {
  const initial = delivery("lifecycle", 1);
  const received = await deliver(initial);
  assert.ok(!received.summary.problems.some(({ platform, code }) => platform === "tiktok-api" && code === "cover_unsupported"));
  as(PUBLISHER);
  const { id: workId } = store.listWorks().find(({ title }) => title === initial.work.title);
  const view = async () => (await publisher["work.show"]({ workId })).work;
  const { cuts: [cut] } = await view();
  const byHandle = Object.fromEntries(cut.publishes.map((row) => [row.handle, row.id]));
  const pending = byHandle["@official"];
  const additionalDraft = (name, platform = "tiktok-api") => {
    const groupId = store.addGroup({ name }).id;
    const accountId = store.addAccount({ platform, handle: name, groupId }).id;
    return store.createPublish({ workId, accountId }).id;
  };
  const official = additionalDraft("@queued");
  const published = additionalDraft("@published");
  const choice = async (id) => (await view()).cuts[0].publishes.find((row) => row.id === id).cover;
  const first = videoPath(official);
  const original = cut.versions[0].asset;
  assert.equal(cut.versions.length, 1);
  assert.notEqual(first, original);
  assert.equal(videoPath(additionalDraft("@browser", "tiktok")), original);
  assert.equal(videoPath(byHandle["@other"]), original);
  assert.deepEqual(readFileSync(first), mp4(2, 1600));
  assert.deepEqual(readFileSync(original), mp4(1));
  assert.equal(publishInputFor(official).asset, first);
  assert.equal((await choice(official)).reason, "第一帧就是你的封面");

  const app = createServer(createDispatcher({ handlers: publisher, offline: true }));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => app.close(resolve)));
  const media = () => fetch(`http://127.0.0.1:${app.address().port}/media/publish/${pending}/video`);
  assert.deepEqual(Buffer.from(await (await media()).arrayBuffer()), mp4(2, 1600));
  const select = (publishId, timestampMs, assetSha256) => publisher["publish.coverFrame"]({ publishId, timestampMs, assetSha256 });
  const variantSha = initial.cuts[0].tiktokApiVideo.file.sha256;
  await assert.rejects(select(pending, 1700, variantSha), { code: "cover_frame_out_of_range" });
  await assert.rejects(select(pending, 100, initial.cuts[0].video.sha256), { code: "cover_frame_changed" });
  for (const id of [pending, official, published]) await select(id, 500, variantSha);
  assert.equal((await choice(pending)).timestampMs, 500);
  assert.equal(await store.tiktokCoverTimestampForPost({ publishId: pending, asset: publishInputFor(pending).asset, durationSec: 1.6 }), 500);
  approve(official);
  approve(published);
  core.transitionPublish(published, "auto_running", { reason: "offline_test" });
  applyPublishResult(published, { state: "published", id: "synthetic", url: "https://example.invalid/test", visibility: "private" },
    publishInputFor(published), { collect: false });

  await deliver(delivery("lifecycle", 2, { coverMarker: 1 }));
  as(PUBLISHER);
  assert.equal(frame(pending).timestampMs, 500, "相同的视频字节保留原先选择");
  assert.notEqual(videoPath(pending), first, "复交使用新投递的素材路径");
  assert.equal(videoPath(official), first);
  assert.equal(videoPath(published), first);

  const changed = delivery("lifecycle", 3, { variantMarker: 3 });
  await deliver(changed);
  as(PUBLISHER);
  assert.equal(frame(pending), undefined);
  assert.match((await choice(pending)).reason, /视频换过了/);
  assert.equal((await choice(pending)).firstFrameCover, true);
  assert.deepEqual(Buffer.from(await (await media()).arrayBuffer()), mp4(3, 1600));
  await select(pending, 600, changed.cuts[0].tiktokApiVideo.file.sha256);

  const legacy = await deliver(delivery("lifecycle", 4, { withVariant: false }));
  as(PUBLISHER);
  assert.equal(frame(pending), undefined);
  assert.deepEqual(readFileSync(videoPath(pending)), mp4(1));
  assert.ok(legacy.summary.problems.some(({ platform, code }) => platform === "tiktok-api" && code === "cover_unsupported"));
  assert.equal((await choice(pending)).firstFrameCover, undefined);
  assert.equal(videoPath(official), first);
  assert.equal(videoPath(published), first);
  assert.equal((await choice(official)).timestampMs, 500);
  assert.equal((await choice(published)).timestampMs, 500);
  store.dropPublish({ publishId: official });
  store.restorePublish({ publishId: official });
  assert.equal(videoPath(official), videoPath(pending));
  assert.match((await choice(official)).reason, /视频换过了/);
});

test("ACC-firstframe-03/09 直传验签收件后入库并返回首帧封面稿", async (t) => {
  as(PUBLISHER);
  const device = { deviceId: "01ARZ3NDEKTSV4RRFFQ69G5FAX", accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
  let inbox;
  let snapshot;
  const receiver = createCoreHandlers({ adapters, offline: true, inbox: () => inbox });
  const stateDir = core.paths().state;
  inbox = createPublisherInbox({
    stateDir, identity: () => device, interfaces: () => ({}),
    refresh: async (registration) => { snapshot = registration.groupSnapshot; return true; },
    snapshot: receiver.inboxGroupSnapshot, pull: receiver.pullInbox, preventSleep: () => () => {},
    createRelay: (options) => createRelayServer({ ...options, freeBytes: () => relaySpace.freeBytes }),
  });
  t.after(() => inbox.close());
  await inbox.start();
  assert.ok(snapshot.features.includes(TIKTOK_API_VIDEO));
  const pointer = JSON.parse(readFileSync(join(stateDir, "inbox.json"), "utf8"));
  const directUrl = `http://127.0.0.1:${pointer.port}`;
  const token = async ({ method, path }) => {
    const ts = Date.now();
    const sig = createHmac("sha256", Buffer.from(pointer.inboxKey, "base64url")).update(`${method}\n${path}\n${ts}`).digest("hex");
    return { authorization: `Hifabu-Inbox v=1, device=${pointer.deviceId}, kid=${pointer.kid}, ts=${ts}, sig=${sig}` };
  };
  const connection = { url: directUrl, token };
  const manifest = delivery("direct", 1);
  const response = await pushDelivery({ ...connection, group: group.name, manifest, files: filesFor(manifest),
    publisherInfo: directPublisherInfo(await ping(connection)) });
  await inbox.pendingPull();
  const receipt = await getDeliveryStatus({ ...connection, id: response.id });
  assert.equal(receipt.state, "ingested");
  assert.ok(!receipt.summary.problems.some(({ platform, code }) => platform === "tiktok-api" && code === "cover_unsupported"));
  const work = store.listWorks().find(({ title }) => title === manifest.work.title);
  const { cuts: [cut] } = store.showWork(work.id);
  const official = cut.publishes.find(({ platform }) => platform === "tiktok-api");
  assert.deepEqual(readFileSync(videoPath(official.id)), mp4(2, 1600));
  assert.equal(resolvePublishAsset(official.id).firstFrameCover, true);
  const variant = videoPath(official.id);
  const result = deleteWork(receiver, work.id);
  assert.equal(result.workRemoved, true);
  assert.equal(existsSync(variant), false);
  assert.ok(existsSync(cut.versions[0].asset));
});

function deleteWork(handlers, workId) {
  const { version } = handlers["work.delete"]({ workId });
  return handlers["work.delete"]({ workId, version });
}

async function receiveForDelete(key, revision, options) {
  const manifest = delivery(key, revision, options);
  await deliver(manifest);
  as(PUBLISHER);
  const work = store.listWorks().find(({ title }) => title === key);
  const { cuts: [cut] } = store.showWork(work.id);
  const official = cut.publishes.find(({ platform }) => platform === "tiktok-api");
  return { workId: work.id, original: cut.versions[0].asset, variant: videoPath(official.id), official: official.id, manifest };
}

test("ACC-firstframe-03 删单稿保留副本，整部作品删除清掉当前和旧副本，重新收下仍完整", async () => {
  const first = await receiveForDelete("cleanup", 1);
  const next = await receiveForDelete("cleanup", 2, { variantMarker: 3 });
  const { version } = publisher["publish.delete"]({ publishId: next.official });
  publisher["publish.delete"]({ publishId: next.official, version });
  assert.ok(existsSync(first.variant) && existsSync(next.variant));
  assert.equal(deleteWork(publisher, next.workId).workRemoved, true);
  assert.equal(existsSync(first.variant), false);
  assert.equal(existsSync(next.variant), false);
  assert.ok(existsSync(first.original) && existsSync(next.original));

  const manifest = delivery("cleanup", 3, { variantMarker: 3 });
  const connection = { url, token: PUSH };
  const sent = await pushDelivery({ ...connection, group: group.name, manifest, files: filesFor(manifest) });
  await publisher["relay.pull"]();
  const question = publisher["relay.status"]().waiting.find(({ id }) => id === sent.id);
  assert.equal(question.action.workId, next.workId);
  const accepted = await publisher["relay.accept"]({ id: sent.id, ...question.action });
  assert.notEqual(accepted.workId, next.workId);
  const { cuts: [cut] } = store.showWork(accepted.workId);
  assert.deepEqual(readFileSync(cut.versions[0].asset), mp4(1));
  assert.deepEqual(readFileSync(videoPath(cut.publishes.find(({ platform }) => platform === "tiktok-api").id)), mp4(3, 1600));
  await publisher["relay.pull"]();
});

test("ACC-firstframe-03 副本由原片、封面或其他作品引用时保留", async () => {
  const first = await receiveForDelete("shared", 1);
  const cover = await receiveForDelete("shared", 2);
  const other = await receiveForDelete("shared", 3);
  const localWork = (title, asset, meta = {}) => store.upsertWork({
    title, cuts: [{ title, versions: [{ language: "zh", asset, meta }] }],
  });
  localWork("另一个作品用了旧副本作原片", first.variant);
  localWork("另一个作品用了旧副本作封面", first.original, { cover: cover.variant });
  const { id } = localWork("另一个作品的冻结平台稿用了副本", other.variant);
  const groupId = store.addGroup({ name: "另一个作品的账号" }).id;
  const accountId = store.addAccount({ groupId, platform: "tiktok-api", handle: "@shared" }).id;
  const frozen = store.createPublish({ workId: id, accountId }).id;
  approve(frozen);
  store.upsertWork({ title: "另一个作品的冻结平台稿用了副本", source: other.variant,
    cuts: [{ title: "另一个作品的冻结平台稿用了副本", versions: [{ language: "zh", asset: other.original }] }] });
  assert.equal(videoPath(frozen), other.variant);
  assert.equal(deleteWork(publisher, other.workId).workRemoved, true);
  for (const { variant } of [first, cover, other]) assert.ok(existsSync(variant));
});

test("ACC-firstframe-03 / ACC-delete-17 整件删除已发布稿时清理收件副本，保留原片和发布记录", async () => {
  const item = await receiveForDelete("keep-published", 1);
  approve(item.official);
  core.transitionPublish(item.official, "auto_running", { reason: "offline_test" });
  applyPublishResult(item.official, { state: "published", id: "kept", url: "https://example.invalid/kept", visibility: "private" },
    publishInputFor(item.official), { collect: false });
  const published = store.getPublish(item.official);
  const result = deleteWork(publisher, item.workId);
  assert.equal(result.workRemoved, true);
  assert.deepEqual(result.kept, []);
  assert.ok(result.deleted.includes(item.official));
  assert.deepEqual(store.getPublish(item.official), published);
  assert.equal(existsSync(item.variant), false);
  assert.deepEqual(readFileSync(item.original), mp4(1));
});

test("ACC-firstframe-03 不越过收件目录和符号链接，清理错误不影响已提交的删除", async (t) => {
  const first = await receiveForDelete("guarded-cleanup", 1);
  const next = await receiveForDelete("guarded-cleanup", 2);
  const outside = video("unmanaged.mp4", mp4(9));
  const redirected = join(ROOT, "redirected");
  mkdirSync(redirected);
  const subdir = dirname(first.variant);
  const destination = join(redirected, "saved");
  renameSync(subdir, destination);
  symlinkSync(destination, subdir, "junction");
  const deliveryId = next.variant.split(/[\\/]/).at(-3);
  store.recordFirstFrameFiles(next.workId, "", deliveryId, [outside]);

  const failures = [];
  const original = fs.unlinkSync;
  const m = t.mock.method(fs, "unlinkSync", (path) => {
    if (path.endsWith("guarded-cleanup-2-first.mp4")) {
      assert.equal(store.isWorkDeleted(next.workId), true);
      throw Object.assign(new Error("synthetic unlink failure"), { code: "EACCES" });
    }
    return original(path);
  });
  syncBuiltinESMExports();
  try {
    const handlers = createCoreHandlers({ adapters, offline: true, log: (message) => failures.push(message) });
    assert.equal(deleteWork(handlers, next.workId).workRemoved, true);
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(existsSync(first.variant) && existsSync(next.variant) && existsSync(outside));
  assert.deepEqual(readFileSync(outside), mp4(9));
  assert.ok(failures.some((message) => message.includes("first_frame_file_delete_failed")));
  assert.ok(failures.every((message) => !message.includes(ROOT)));
});

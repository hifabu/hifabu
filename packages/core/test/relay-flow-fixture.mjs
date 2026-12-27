// 每个测试文件在自己的 Node 测试进程加载，独占本机中转、临时目录和数据库。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

process.env.HIFABU_OFFLINE = "1";
const ROOT = mkdtempSync(join(tmpdir(), "vk-rf-")); // macOS 的 Unix socket 路径最多 104 字节
const MAKER = join(ROOT, "maker");
const PUBLISHER = join(ROOT, "publisher");
const CLOUD = join(ROOT, "cloud");
process.env.HIFABU_HOME = MAKER;

const core = await import("../src/index.mjs");
function as(home) {
  if (process.env.HIFABU_HOME === home) return;
  core.close();
  process.env.HIFABU_HOME = home;
}
const store = await import("../src/store.mjs");
const { shownArgs } = await import("./approve-shown.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createDeliveryHandlers, formatDelivery, formatWorkPush } = await import("../src/maker-handlers.mjs");
const { setLoginRecording } = await import("../src/adapters.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { createPublisherInbox } = await import("../src/publisher-inbox.mjs");
const { findCommand } = await import("../src/commands.mjs");
const { updateConfig, readConfig } = await import("../src/config.mjs");
const { createRelayServer, getDeliveryStatus, getGroupSnapshot, listDeliveries, ping, pushBlob, pushDelivery, reportState } = await import("../../relay/src/index.mjs");
const { deliveryFiles } = await import("../../relay/src/delivery-v1.mjs");
const { applyPublishResult, publishInputFor, resolvePublishAsset, resolvePublishCopy } = await import("../src/publish-flow.mjs");
const { deliverPending, NEW_WORK_DELAY_MS } = await import("../src/notify.mjs");

const PUSH = "push-secret-xyz";
const PULL = "pull-secret-abc";
const logs = [];
const adapters = [
  { platform: "bilibili", adapter: { ready: () => null } },
  { platform: "xiaohongshu", adapter: { ready: () => null } },
  { platform: "tiktok", adapter: { ready: () => null } },
  { platform: "tiktok-api", adapter: { ready: () => null } },
  { platform: "youtube", adapter: { ready: () => null } },
];
const mk = () => createCoreHandlers({ adapters, log: (l) => logs.push(String(l)) });
let maker, publisher, relay, url;
const relaySpace = { freeBytes: 50 * 1024 ** 3 };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = async (...args) => {
  const vk = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  return (await promisify(execFile)(process.execPath, [vk, ...args], { env: process.env })).stdout;
};

function video(name, bytes) {
  const path = join(ROOT, "src", name);
  writeFileSync(path, bytes);
  return path;
}
function manifestFile(name, doc) {
  const path = join(ROOT, "src", name);
  writeFileSync(path, JSON.stringify(doc));
  return path;
}
const goodDoc = (asset = "a.mp4") => ({
  title: "中转测试作品",
  cuts: [
    {
      title: "长片",
      copy: { bilibili: { title: "B站标题", body: "B站正文", tags: ["中转"] }, xiaohongshu: { title: "小红书标题", body: "小红书正文", tags: ["中转"] } },
      versions: [{ language: "zh", asset }],
    },
  ],
});
const cloudBlobs = () => readdirSync(join(CLOUD, "blobs"));
const cloudDeliveries = () => readdirSync(join(CLOUD, "deliveries"));

async function setupRelay() {
  setLoginRecording(false);
  mkdirSync(join(ROOT, "src"), { recursive: true });
  relay = createRelayServer({ dataDir: CLOUD, pushToken: PUSH, pullToken: PULL, freeBytes: () => relaySpace.freeBytes });
  url = `http://127.0.0.1:${await relay.listen({ port: 0 })}`;

  as(MAKER);
  core.migrate();
  maker = mk();
  as(PUBLISHER);
  core.migrate();
  publisher = mk();
  const g = store.addGroup({ name: "主号组" });
  store.addAccount({ platform: "bilibili", handle: "@b", groupId: g.id });
  store.addAccount({ platform: "xiaohongshu", handle: "@x", groupId: g.id });
  store.addGroup({ name: "空组" });
  as(MAKER);
}
async function cleanupRelay() {
  await relay.close();
  core.close();
  rmSync(ROOT, { recursive: true, force: true });
}

const works = (home) => { as(home); return store.listWorks(); };

/** 多支成片的 v1 投递：titles 里每个标题一支成片（文件内容互不相同）。 */
function multiCutDelivery(key, group, titles, tag = "") {
  const file = (name, data) => ({ name, sha256: sha(data), size: Buffer.byteLength(data) });
  const cuts = titles.map((title, i) => {
    const data = `video ${key} ${title} ${tag}${i}`;
    const name = `${key.replace(/\W/g, "")}-${i}${tag}.mp4`;
    video(name, data);
    return { title, video: file(name, data), copy: { default: { title: `${title}的标题`, body: "正文", tags: ["中转"] } } };
  });
  return { schema: "hifabu.delivery/1", work: { key, title: `多片 ${key}`, language: "zh" }, cuts, target: { group }, from: { client: "hifabu-plugin/0.2.0" } };
}
async function deliver(manifest) {
  const files = deliveryFiles(manifest).map((f) => ({ ...f, path: join(ROOT, "src", f.name) }));
  const pushed = await pushDelivery({ url, token: PUSH, group: manifest.target.group, manifest, files });
  as(PUBLISHER);
  assert.deepEqual((await publisher["relay.pull"]()).ingested, [pushed.id]);
  as(MAKER);
  return maker["delivery.show"]({ id: pushed.id });
}

function deliveryV1(revision) {
  const file = (name, data) => ({ name, sha256: sha(data), size: Buffer.byteLength(data) });
  const body = "第" + revision + "版正文";
  const videoData = "video v" + revision;
  const coverData = "cover v" + revision;
  const manifest = {
    schema: "hifabu.delivery/1",
    work: { key: "p_7Q3M9X2K/459", title: "交付接口第" + revision + "版", language: revision === 1 ? "en" : "zh" },
    cuts: [{
      video: file("episode459-v" + revision + ".mp4", videoData),
      cover: file("episode459-v" + revision + ".png", coverData),
      copy: { default: { body, tags: ["第" + revision + "版"], newCopyField: "忽略" }, bilibili: { title: "B站第" + revision + "版" },
        shipinhao: { title: "视频号" }, newPlatform: { title: "忽略" } },
    }],
    target: { group: "主号组" }, from: { client: "hifabu-plugin/0.2.0" }, newField: { caption: "未知字段仍原样保存" },
  };
  video(manifest.cuts[0].video.name, videoData);
  video(manifest.cuts[0].cover.name, coverData);
  return manifest;
}

// Suites moved out of relay-flow used to inherit these two successful connections.
async function connectRelay() {
  as(MAKER);
  await maker["relay.connect"]({ url, token: PUSH, push: true });
  as(PUBLISHER);
  await publisher["relay.connect"]({ url, token: PULL });
  as(MAKER);
}

export {
  setupRelay, cleanupRelay, connectRelay,
  ROOT, MAKER, PUBLISHER, CLOUD, core, as, store,
  shownArgs, createCoreHandlers, createDeliveryHandlers, formatDelivery, formatWorkPush, startDaemon, createPublisherInbox,
  findCommand, updateConfig, readConfig, createRelayServer, getDeliveryStatus, getGroupSnapshot, listDeliveries,
  ping, pushBlob, pushDelivery, reportState, deliveryFiles, applyPublishResult, publishInputFor,
  resolvePublishAsset, resolvePublishCopy, deliverPending, NEW_WORK_DELAY_MS, PUSH, PULL, logs,
  adapters, mk, maker, publisher, relay, url, relaySpace,
  sha, sleep, cli, video, manifestFile, goodDoc, cloudBlobs,
  cloudDeliveries, works, multiCutDelivery, deliver, deliveryV1,
};

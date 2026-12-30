import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startMock } from "../../adapter-tiktok-api/test/mock-tiktok.mjs";

const root = mkdtempSync(join(tmpdir(), "tiktok-cover-frame-"));
process.env.HIFABU_HOME = root;
process.env.HIFABU_TIKTOK_POLL_MS = "1";
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createDispatcher, startDaemon } = await import("../src/daemon.mjs");
const { findCommand } = await import("../src/commands.mjs");
const { publishInputFor, publishSubmissionLedger } = await import("../src/publish-flow.mjs");
const { buildHandlers } = await import("../src/adapters.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { default: adapter } = await import("../../adapter-tiktok-api/src/index.mjs");
const { writeTokens } = await import("../../adapter-tiktok-api/src/settings.mjs");

const handlers = createCoreHandlers({ adapters: [{ platform: adapter.platform, cover: adapter.capabilities.cover }], offline: true });
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let server, dispatch, base, seq = 0;
before(async () => {
  core.migrate();
  dispatch = createDispatcher({ handlers, offline: true });
  server = createServer(dispatch);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  core.close();
  rmSync(root, { recursive: true, force: true });
});

function video(ms = 2000, marker = 1) {
  const bytes = Buffer.alloc(40);
  bytes.writeUInt32BE(40, 0);
  bytes.write("moov", 4);
  bytes.writeUInt32BE(32, 8);
  bytes.write("mvhd", 12);
  bytes.writeUInt32BE(1000, 28);
  bytes.writeUInt32BE(ms, 32);
  bytes.writeUInt32BE(marker, 36);
  return bytes;
}

function asset(bytes = video()) {
  const path = join(root, `video-${++seq}.mp4`);
  writeFileSync(path, bytes);
  return path;
}

function draft({ file = asset(), platform = "tiktok-api", accountId, language = "zh" } = {}) {
  const title = `成片 ${++seq}`;
  const groupId = store.addGroup({ name: title }).id;
  accountId ??= store.addAccount({ platform, handle: `@test${seq}`, groupId }).id;
  const put = (videoPath, lang = language) => ({ title, source: join(root, title), cuts: [{ title, versions: [{ language: lang, asset: videoPath }] }] });
  const { id: workId } = store.upsertWork(put(file));
  const { id: publishId } = store.createPublish({ workId, accountId });
  return { workId, publishId, file, put, groupId };
}

const select = (publishId, timestampMs, assetSha256) => handlers["publish.coverFrame"]({ publishId, timestampMs, assetSha256 });
const selected = (publishId) => JSON.parse(store.getPublish(publishId).overrides_json)?.tiktok?.coverFrame;
const view = (item) => store.showWork(item.workId).cuts[0].publishes.find((p) => p.id === item.publishId);
const media = (publishId) => `/media/publish/${publishId}/video`;
const edit = (publishId, extra = {}) => store.editPublish({ publishId, privacy: "SELF_ONLY", ...extra });
const approve = (publishId) => {
  edit(publishId);
  return store.approvePublishes({ publishId, when: "now" });
};
const schedule = (publishId) => {
  const at = Date.now() + 3_600_000;
  edit(publishId, { at });
  store.approvePublishes({ publishId });
  return store.getPublish(publishId).scheduled_at;
};

test("ACC-limit-04 已确认可换封面，排期不变，领取后用新封面发", async (t) => {
  const mock = await startMock({ statusSequence: ["PUBLISH_COMPLETE"] });
  t.after(() => mock.close());
  process.env.TIKTOK_API_BASE = mock.base;
  process.env.TIKTOK_AUTH_BASE = mock.base;
  process.env.TIKTOK_CLIENT_KEY = mock.state.clientKey;
  process.env.TIKTOK_CLIENT_SECRET = mock.state.clientSecret;
  const ref = "tiktok-api/scheduled-cover.json";
  writeTokens(ref, { access_token: "test-only", expires_at: Date.now() + 7_200_000 });
  const groupId = store.addGroup({ name: "排期换封面" }).id;
  const accountId = store.addAccount({ platform: "tiktok-api", handle: "@scheduled-cover", credentialRef: ref, groupId }).id;
  const item = draft({ accountId });
  const { publishId } = item;
  await select(publishId, 100);
  const at = schedule(publishId);
  assert.ok(at > Date.now());
  assert.equal(view(item).coverFrameEditable, true);
  await assert.rejects(select(publishId, 700, sha(video(1000))), { code: "cover_frame_changed" });
  await assert.rejects(select(publishId, 2000), { code: "cover_frame_out_of_range" });
  const response = await fetch(`${base}/api/publishes/${publishId}/cover-frame`, {
    method: "POST", headers: { "content-type": "application/json", "x-vk-origin": "web" },
    body: JSON.stringify({ timestampMs: 700, assetSha256: sha(video()) }),
  });
  assert.deepEqual(await response.json(), { ok: true, publishId, timestampMs: 700 });
  assert.equal(store.getPublish(publishId).state, "queued");
  assert.equal(store.getPublish(publishId).scheduled_at, at);
  assert.equal(view(item).covers[0].timestampMs, 700);

  const runner = createRunner({ now: () => at, concurrency: 1,
    handlers: buildHandlers([{ platform: adapter.platform, adapter, cover: adapter.capabilities.cover, draft: true }]),
  });
  assert.equal(await runner.tick(), 1);
  assert.equal(store.getPublish(publishId).state, "published");
  const init = mock.state.requests.find(({ path }) => path.endsWith("/init/"));
  assert.equal(JSON.parse(init.body).post_info.video_cover_timestamp_ms, 700);
});

test("ACC-limit-04 投稿结果待核对的稿撤回并恢复后可以换封面", async () => {
  const item = draft();
  const { publishId } = item;
  await select(publishId, 100);
  approve(publishId);
  core.transitionPublish(publishId, "auto_running");
  const ledger = publishSubmissionLedger("tiktok-api");
  assert.ok(ledger.reserve(publishId));
  core.transitionPublish(publishId, "notify_pending", {
    reason: "result_unconfirmed", patch: { error_code: "result_unconfirmed" },
  });
  await assert.rejects(select(publishId, 200), { code: "cover_frame_locked", message: "已经在发了，封面换不了" });

  store.dropPublish({ publishId });
  store.restorePublish({ publishId });
  assert.equal(view(item).coverFrameEditable, true);
  assert.match(view(item).reconfirmReason, /上次可能已经发出去了/);
  assert.deepEqual(await select(publishId, 200), { publishId, timestampMs: 200 });
  assert.deepEqual(selected(publishId), { timestampMs: 200, assetSha256: sha(video()) });
  assert.equal(store.getPublish(publishId).state, "pending_confirm");
  assert.equal(ledger.hasPublishClick(publishId), true);
});

test("ACC-limit-04 上传开始后统一提示已经在发了，手动发的稿沿用原提示", async () => {
  for (const [running, state] of [
    ["auto_running", "published_limited"],
    ["draft_running", "draft_pending"],
    ["auto_running", "notify_pending"],
  ]) {
    const item = draft();
    const { publishId } = item;
    approve(publishId);
    core.transitionPublish(publishId, running);
    if (state === "notify_pending") assert.ok(publishSubmissionLedger("tiktok-api").reserve(publishId));
    core.transitionPublish(publishId, state);
    assert.equal(view(item).coverFrameEditable, false);
    await assert.rejects(select(publishId, 200), { code: "cover_frame_locked", message: "已经在发了，封面换不了" });
  }

  const { publishId } = draft();
  store.publishManual({ publishId });
  await assert.rejects(select(publishId, 200), { code: "cover_frame_locked", message: "这条稿当前不能换封面" });
});

test("ACC-limit-04 校验视频期间到点、被领取或有提交记录，保存时拒绝", async (t) => {
  for (const block of ["due", "claimed", "submitted"]) {
    const item = draft();
    const { publishId, file } = item;
    await select(publishId, 100);
    const at = schedule(publishId);
    // 让指纹缓存失效，确保第二次选帧会打开视频。
    writeFileSync(file, Buffer.concat([video(), Buffer.alloc(8)]));
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const original = fs.open;
    const open = t.mock.method(fs, "open", async (path, ...args) => {
      const handle = await original(path, ...args);
      if (path === file) {
        entered.resolve();
        await released.promise;
      }
      return handle;
    });
    syncBuiltinESMExports();
    const save = select(publishId, 700);
    try {
      await Promise.race([entered.promise, save.then(() => assert.fail("换帧没有重新校验视频"))]);
      if (block === "due") t.mock.method(Date, "now", () => at);
      if (block === "claimed") {
        // 领取机已到点，写入方的时间仍在预约之前。单独验证 run 的锁定作用。
        const others = core.open().prepare("SELECT id FROM account WHERE id <> ?").all(store.getPublish(publishId).account_id);
        const run = createRunner({ now: () => at, heldLanes: () => others.map(({ id }) => id) }).claim();
        assert.equal(run?.target_id, publishId);
      }
      if (block === "submitted") publishSubmissionLedger("tiktok-api").recordPublishClick(publishId, Date.now());
      assert.equal(store.getPublish(publishId).state, "queued");
      assert.equal(view(item).coverFrameEditable, false);
      released.resolve();
      await assert.rejects(save, { code: "cover_frame_locked", message: "已经在发了，封面换不了" });
      assert.equal(selected(publishId).timestampMs, 100);
      const event = core.open().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_frame_rejected'").get(publishId);
      assert.deepEqual(JSON.parse(event.payload_json), { error_code: "cover_frame_locked", message: "已经在发了，封面换不了" });
    } finally {
      released.resolve();
      await save.catch(() => {});
      open.mock.restore();
      if (block === "due") Date.now.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("ACC-cover-10 CLI 通过发布机保存毫秒值", async (t) => {
  const { publishId } = draft();
  const daemon = await startDaemon({ port: 0, offline: true, handlers });
  t.after(() => daemon.close());
  const cliPath = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cliPath, "publish", "cover-frame", publishId, "--ms", "600"]);
  assert.deepEqual(JSON.parse(stdout), { ok: true, publishId, timestampMs: 600 });
  assert.deepEqual(selected(publishId), { timestampMs: 600, assetSha256: sha(video()) });
});

test("ACC-cover-05/10/13、ACC-covers-07 命令权限、逐稿存储、A/B/A、校验与清零", async () => {
  const spec = findCommand("publish.coverFrame");
  assert.equal(spec.permission, "local");
  assert.equal(spec.localOnly, true);
  assert.equal(spec.remote, false);
  assert.equal(spec.card, null);
  assert.equal(spec.idempotent, undefined);
  assert.equal(adapter.capabilities.cover, false);
  const { publishId, workId } = draft();
  const otherGroup = store.addGroup({ name: "另一个账号组" }).id;
  const otherAccount = store.addAccount({ platform: "tiktok-api", handle: "@other", groupId: otherGroup }).id;
  const other = store.createPublish({ workId, accountId: otherAccount }).id;
  const notTikTok = draft({ platform: "tiktok" }).publishId;
  for (const ms of [100, 200, 100]) {
    const response = await fetch(`${base}/api/publishes/${publishId}/cover-frame`, {
      method: "POST", headers: { "content-type": "application/json", "x-vk-origin": "web" },
      body: JSON.stringify({ timestampMs: ms, assetSha256: sha(video()) }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, publishId, timestampMs: ms });
  }
  assert.deepEqual(selected(publishId), { timestampMs: 100, assetSha256: sha(video()) });
  assert.equal(selected(other), undefined);
  assert.deepEqual(view({ workId, publishId }).covers, [{ source: "video_frame", slot: null, timestampMs: 100 }]);
  assert.deepEqual(view({ workId, publishId }).cover, { source: "video_frame", timestampMs: 100 });
  const missingFingerprint = await fetch(`${base}/api/publishes/${publishId}/cover-frame`, {
    method: "POST", headers: { "content-type": "application/json", "x-vk-origin": "web" },
    body: JSON.stringify({ timestampMs: 200 }),
  });
  assert.equal((await missingFingerprint.json()).error.code, "cover_frame_fingerprint_required");
  for (const ms of [-100, 0.5, 11, 2147483700]) await assert.rejects(select(publishId, ms), { code: "cover_frame_time_invalid" });
  await assert.rejects(select(publishId, 2000), { code: "cover_frame_out_of_range" });
  await assert.rejects(select(notTikTok, 100), { code: "cover_frame_platform" });
  edit(publishId);
  await select(publishId, 0);
  assert.equal(selected(publishId), undefined);
  assert.equal(JSON.parse(store.getPublish(publishId).overrides_json).tiktok.privacy_level, "SELF_ONLY");
  assert.equal(view({ workId, publishId }).covers[0].slot, null);
  assert.equal(view({ workId, publishId }).covers[0].source, "platform_default");
  approve(publishId);
  for (const state of ["auto_running", "published"]) {
    core.transitionPublish(publishId, state);
    await assert.rejects(select(publishId, 100), { code: "cover_frame_locked", message: "已经在发了，封面换不了" });
  }
});

test("ACC-cover-11 内容相同保留选帧，改版、时长失效和预览过期给出原因", async () => {
  const item = draft();
  const { publishId, workId, file, put, groupId } = item;
  await select(publishId, 900);
  const same = asset();
  copyFileSync(file, same);
  await handlers["work.add"](put(same));
  assert.equal(selected(publishId).timestampMs, 900);
  const shorter = asset(video(900));
  await handlers["work.add"](put(shorter));
  assert.equal(selected(publishId), undefined);
  const reason = view(item).covers[0].reason;
  assert.match(reason, /视频换过了/);
  await assert.rejects(select(publishId, 200, sha(video())), { code: "cover_frame_changed" });
  // 旧数据中的指纹相符，但时间刚好等于媒体结尾。
  core.open().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?")
    .run(JSON.stringify({ tiktok: { coverFrame: { timestampMs: 900, assetSha256: sha(video(900)) } } }), publishId);
  const { work } = await handlers["work.show"]({ workId, group: groupId });
  assert.match(work.cuts[0].publishes[0].covers[0].reason, /视频结尾/);
  await select(publishId, 500);
  assert.equal(view(item).covers[0].reason, undefined);
});

test("ACC-cover-09/11 确认后重交仍预览冻结视频，丢失时不回退，撤回恢复当前版本", async () => {
  const item = draft();
  const { publishId, file, put } = item;
  await select(publishId, 100);
  approve(publishId);
  assert.equal(view(item).coverFrameEditable, false);
  await assert.rejects(select(publishId, 200), { code: "cover_frame_locked", message: "已经在发了，封面换不了" });
  const replacement = video(1000, 2);
  await handlers["work.add"](put(asset(replacement)));
  assert.equal(view(item).covers[0].timestampMs, 100);
  const open = () => fetch(base + media(publishId));
  assert.deepEqual(Buffer.from(await (await open()).arrayBuffer()), video());
  rmSync(file);
  const missing = await open();
  assert.equal(missing.status, 404);
  assert.deepEqual((await missing.json()).error, { code: "media_missing", message: "确认时使用的视频已找不到，无法预览" });
  store.dropPublish({ publishId });
  store.restorePublish({ publishId });
  assert.deepEqual(Buffer.from(await (await open()).arrayBuffer()), replacement);
});

test("ACC-cover-09/11 读大视频时 Range、HEAD 和其他请求正常，预览令牌不会配到换过的视频", async (t) => {
  const item = draft();
  const { publishId, file, put } = item;
  truncateSync(file, 64 * 1024 * 1024);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const original = fs.open;
  let hashes = 0, newFile;
  fs.open = async (path, ...args) => {
    const handle = await original(path, ...args);
    if (path !== file && path !== newFile) return handle;
    hashes++;
    const stream = handle.createReadStream.bind(handle);
    handle.createReadStream = (options) => Readable.from((async function* () {
      entered.resolve();
      await finish.promise;
      yield* stream(options);
    })());
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => { finish.resolve(); fs.open = original; syncBuiltinESMExports(); });
  const url = base + media(publishId);
  const head = await fetch(url, { method: "HEAD" });
  await entered.promise;
  const pinned = head.headers.get("x-vk-preview-url");
  assert.equal(head.headers.get("x-vk-asset-sha256"), "pending");
  const responses = await Promise.all([
    fetch(base + pinned, { headers: { range: "bytes=0-39" } }),
    fetch(base + pinned, { headers: { range: "bytes=100-109" } }),
    fetch(base + pinned, { method: "HEAD" }),
    fetch(`${base}/api/works`),
  ]);
  assert.deepEqual(responses.map((res) => res.status), [206, 206, 200, 200]);
  assert.deepEqual(Buffer.from(await responses[0].arrayBuffer()), video());
  assert.equal((await responses[1].arrayBuffer()).byteLength, 10);
  assert.equal(responses[2].headers.get("x-vk-asset-sha256"), "pending");
  assert.equal((await responses[3].json()).ok, true);
  const invalid = await fetch(base + pinned, { headers: { range: "bytes=999999999-" } });
  assert.equal(invalid.status, 416);
  assert.equal(hashes, 1);
  const newer = video(1000, 9);
  newFile = asset(newer);
  store.upsertWork(put(newFile));
  finish.resolve();
  assert.equal((await fetch(base + pinned, { method: "HEAD" })).status, 409);
  assert.equal((await fetch(base + pinned, { headers: { range: "bytes=0-39" } })).status, 409);
  let fresh = await fetch(url, { method: "HEAD" });
  const freshPinned = base + fresh.headers.get("x-vk-preview-url");
  for (let retry = 0; fresh.headers.get("x-vk-asset-sha256") === "pending" && retry < 100; retry++) {
    await sleep(10);
    fresh = await fetch(freshPinned, { method: "HEAD" });
  }
  assert.equal(fresh.headers.get("x-vk-asset-sha256"), sha(newer));
  assert.equal(hashes, 2);
});

test("ACC-cover-09 预览只允许本机读取存在的 TikTok 视频稿", async () => {
  const item = draft();
  const id = item.publishId;
  let status;
  await dispatch({ url: media(id), method: "HEAD", socket: { remoteAddress: "192.0.2.1" } }, {
    writeHead(code) { status = code; }, end() {},
  });
  assert.equal(status, 403);
  const invalid = await fetch(`${base}/media/publish/%2Fetc%2Fpasswd/video`);
  assert.equal(invalid.status, 404);
  const dir = join(root, "images");
  mkdirSync(dir);
  assert.equal((await fetch(base + media(draft({ file: dir }).publishId))).status, 404);
  const image = join(root, "photo.png");
  writeFileSync(image, "image placeholder");
  const imageWork = draft({ file: image });
  assert.equal((await fetch(base + media(imageWork.publishId))).status, 415);
  assert.equal((await fetch(base + media(draft({ platform: "tiktok" }).publishId))).status, 404);
  const preview = store.deletePublish({ publishId: id });
  store.deletePublish({ publishId: id, version: preview.version });
  assert.equal((await fetch(base + media(id))).status, 404);
});

test("ACC-cover-12 Direct Post 传选帧，草稿箱和失效选帧不传，核对发生在提交登记前", async (t) => {
  const mock = await startMock({ statusSequence: ["PUBLISH_COMPLETE"] });
  t.after(() => mock.close());
  process.env.TIKTOK_API_BASE = mock.base;
  process.env.TIKTOK_AUTH_BASE = mock.base;
  process.env.TIKTOK_CLIENT_KEY = mock.state.clientKey;
  process.env.TIKTOK_CLIENT_SECRET = mock.state.clientSecret;
  const ledger = publishSubmissionLedger("tiktok-api");
  for (const kind of ["chosen", "default", "draft", "hash", "duration", "bounds"]) {
    const bytes = kind === "duration" ? Buffer.from("invalid duration") : video();
    const file = asset(bytes);
    const ref = `tiktok-api/${kind}.json`;
    writeTokens(ref, { access_token: "test-only", expires_at: Date.now() + 3_600_000 });
    const groupId = store.addGroup({ name: kind }).id;
    const accountId = store.addAccount({ platform: "tiktok-api", handle: `@${kind}`, credentialRef: ref, groupId }).id;
    const { publishId } = draft({ file, accountId });
    if (["chosen", "draft", "hash"].includes(kind)) await select(publishId, 100);
    if (kind === "hash") writeFileSync(file, video(1500));
    if (["duration", "bounds"].includes(kind)) {
      core.open().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?")
        .run(JSON.stringify({ tiktok: { coverFrame: { timestampMs: 2000, assetSha256: sha(bytes) } } }), publishId);
    }
    edit(publishId, { draft: kind === "draft" });
    const expected = { hash: "cover_frame_changed", duration: "cover_frame_duration_unknown", bounds: "cover_frame_out_of_range" }[kind];
    mock.state.statusSequence = [kind === "draft" ? "SEND_TO_USER_INBOX" : "PUBLISH_COMPLETE"];
    const count = mock.state.requests.length;
    let checked = false;
    await adapter.publish(publishInputFor(publishId, { beforeSubmit: () => {
      if (checked) return;
      checked = true;
      assert.equal(ledger.hasPublishClick(publishId), false);
      const event = core.open().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").get(publishId);
      assert.equal(event && JSON.parse(event.payload_json).error_code, expected);
      if (expected) assert.ok(JSON.parse(event.payload_json).message);
    } }));
    assert.equal(checked, true);
    const inits = mock.state.requests.slice(count).filter(({ path }) => path.endsWith("/init/"));
    assert.equal(inits.length, 1);
    const body = JSON.parse(inits[0].body);
    assert.equal(body.post_info?.video_cover_timestamp_ms, kind === "chosen" ? 100 : undefined);
    if (kind === "draft") {
      assert.deepEqual(Object.keys(body), ["source_info"]);
      assert.equal(selected(publishId).timestampMs, 100);
    }
    if (expected) assert.equal(selected(publishId), undefined);
  }
});

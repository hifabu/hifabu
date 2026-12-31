import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { createCloudHandlers } from "../../cli/src/cloud.mjs";
import { openControlStore } from "../../cloud/src/control-store.mjs";
import { tokenHash } from "../../cloud/src/google.mjs";
import { createCloudServer } from "../../cloud/src/server.mjs";
import { checkBatch } from "../../cloud/src/stats-records.mjs";
import { openStatsStore } from "../../cloud/src/stats-store.mjs";
import { callCloud } from "../../cloud/src/transport.mjs";
import { close as closeServer, fakeGoogle, listen } from "../../cloud/test/fake-google.mjs";
import { close, enqueue, migrate, open, paths } from "../src/index.mjs";
import { createRunner } from "../src/runner.mjs";
import { applyPublishResult } from "../src/publish-flow.mjs";
import { getCollectBudget, collectBudgetDay, pauseForPlatformError, recordListPage, inTransaction, recordPublishDeletion, resetStatsPush, statsPushHashes, statsPushState } from "../src/store.mjs";
import { createStatsPusher, platformAccountKey } from "../src/stats-push.mjs";

const posixKeyFile = process.platform === "win32" && "requires the cloud signing-key loader with POSIX 0600 permissions";

const hour = 3600e3;
const day = 24 * hour;
const expectedKey = createHash("sha256").update("hifabu-account\nbilibili\n123456").digest("hex");
let root;
let time;
const directories = [];
const now = () => time;

function useMachine(name, localId = "a1") {
  close();
  process.env.HIFABU_HOME = join(root, name);
  migrate();
  open().prepare(`INSERT INTO account (id, platform, handle, created_at, last_ok_at)
                   VALUES (?, 'bilibili', 'local-handle', ?, ?)`).run(localId, now(), now());
  open().prepare("INSERT INTO meta (key, value) VALUES (?, '123456')").run(`acct_uid:${localId}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vk-stats-push-"));
  directories.push(root);
  time = 1_790_000_000_000;
  useMachine("main");
});
afterEach(close);
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function savePost({ id = "BV-first", play = 10, title = "作品", accountId = "a1", url } = {}) {
  recordListPage(accountId, [{ externalId: id, publishedAt: now() - 10 * day, title, source: "api", url,
    metrics: { play, coin: 10, watch_minutes: 14 } }], { capturedAt: now() });
}

const reply = (body, collectFor = [expectedKey]) => ({
  collectFor, results: Object.fromEntries(Object.entries(body).map(([kind, records]) => [kind, records.map(() => "accepted")])),
});
const httpError = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...extra });

function fixture(override = {}) {
  const requests = [];
  let credential = "login-one";
  const access = () => {
    if (!credential) return null;
    const identity = credential;
    return {
      identity, account: override.account?.(identity) ?? null, current: () => credential === identity,
      push: async (body) => {
        requests.push(body);
        return override.push ? override.push(body) : reply(body);
      },
      refresh: override.refresh ?? (() => true),
    };
  };
  const create = (options) => createStatsPusher({ access, now, random: () => 0.5, ...options });
  return { requests, pusher: create(), create, signIn: (identity) => { credential = identity; } };
}

test("ACC-data-06a: only changed content is uploaded, scoped to safe fields and independent child records", async () => {
  const { pusher, requests, create } = fixture();
  const publishedAt = now() - 31 * day;
  assert.equal(platformAccountKey("bilibili", "123456", "unused-handle"), expectedKey);
  assert.equal(platformAccountKey("bilibili", null, "alice"), createHash("sha256").update("hifabu-account\nbilibili\nalice").digest("hex"));
  savePost({ title: "字".repeat(220) });
  const db = open();
  db.exec(`CREATE TABLE post_detail (post_id TEXT, captured_at INTEGER, retention_json TEXT, sources_json TEXT, PRIMARY KEY(post_id, captured_at));
           CREATE TABLE post_comment (post_id TEXT, captured_at INTEGER, comments_json TEXT, PRIMARY KEY(post_id, captured_at));`);
  const { id } = db.prepare("SELECT id FROM post").get();
  db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES ('work','作品','/tmp/video',?)").run(publishedAt);
  db.prepare("INSERT INTO relay_work_key VALUES ('project-scope','project/ep1','work')").run();
  db.prepare(`INSERT INTO publish (id, work_id, account_id, state, created_at, updated_at, published_at)
               VALUES ('publish','work','a1','published',?,?,?)`).run(publishedAt, publishedAt, publishedAt);
  db.prepare("UPDATE post SET publish_id = 'publish', published_at = ? WHERE id = ?").run(publishedAt, id);
  for (const days of [1, 3, 7, 30]) {
    db.prepare("INSERT INTO post_snapshot (id, post_id, captured_at, source, status, metrics_json) VALUES (?,?,?,'api','ok',?)")
      .run(`sample-${days}`, id, publishedAt + days * day, JSON.stringify({ play: days, coin: 5 }));
  }
  const detail = db.prepare("INSERT INTO post_detail VALUES (?,?,?,?)");
  const comments = db.prepare("INSERT INTO post_comment VALUES (?,?,?)");
  const retention = JSON.stringify({ s1: 0.8, s2: 0.6, s4: 9 });
  const sources = JSON.stringify([{ source: "首页", impressions: 20, ctr: 0.4, accountName: "private" }]);
  const comment = (text, at) => JSON.stringify([{ text, likes: 3, user: "private", at }]);
  detail.run(id, now(), retention, sources);
  comments.run(id, now(), comment("想看下一期", now()));
  await pusher.pulse({ collected: true });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].accounts[0].accountKey, expectedKey);
  const { posts: [post], details: [postedDetail], comments: [postedComments] } = requests[1];
  assert.equal(post.accountKey, expectedKey);
  assert.equal(post.title.length, 200);
  assert.deepEqual(post.metrics, { play: 10 });
  assert.deepEqual(post.checkpoints, { h24: { play: 1 }, d3: { play: 3 }, d7: { play: 7 }, d30: { play: 30 } });
  assert.equal(post.delivery.workKey, "project/ep1");
  assert.deepEqual(postedDetail.retention, { s1: 0.8, s2: 0.6 });
  assert.deepEqual(postedDetail.sources, [{ source: "首页", impressions: 20, ctr: 0.4 }]);
  assert.deepEqual(postedComments.comments, [{ text: "想看下一期", likes: 3, at: now() }]);
  assert.doesNotMatch(JSON.stringify(requests), /local-handle|private|percentile/);
  for (const body of requests) checkBatch(body, assert.fail);

  time += 1000;
  db.prepare("UPDATE post SET last_checked_at = ? WHERE id = ?").run(now(), id);
  db.prepare("UPDATE account SET last_collected_at = ? WHERE id = 'a1'").run(now());
  db.prepare("UPDATE post_snapshot SET metrics_json = json_set(metrics_json, '$.percentile', 10) WHERE post_id = ?").run(id);
  detail.run(id, now(), retention, sources);
  comments.run(id, now(), comment("想看下一期", now()));
  await create().pulse({ collected: true });
  assert.equal(requests.length, 3, "指标不变的整轮成功只推账号时间");
  assert.equal(requests[2].accounts[0].lastCollectedAt, now());
  assert.equal(requests[2].posts, undefined);
  await pusher.pulse({ collected: true });
  assert.equal(requests.length, 3, "没有新的采集成功就不重复推");

  time += 1000;
  comments.run(id, now(), comment("喜欢这期", now()));
  await pusher.pulse({ collected: true });
  assert.equal(requests.length, 4);
  assert.equal(requests[3].posts, undefined);
  assert.equal(requests[3].details, undefined);
  assert.equal(requests[3].comments[0].comments[0].text, "喜欢这期");
  assert.equal(requests[3].accounts[0].lastCollectedAt, now() - 1000);
});

test("network and 5xx retain pending content across restarts and honor backoff and receipt indexes", async () => {
  let mode = "network";
  const { pusher, requests, create } = fixture({ push(body) {
    if (body.posts && mode === "network") throw Object.assign(new Error(), { code: "cloud_unavailable" });
    if (body.posts && mode === "server") throw httpError(503);
    if (body.posts && mode === "partial") return { ...reply(body), results: { posts: ["stale"] } };
    return reply(body);
  } });
  savePost();
  savePost({ id: "BV-second" });
  await pusher.pulse();
  assert.equal(requests.length, 2);
  assert.equal(statsPushHashes().size, 1);
  assert.equal(statsPushState().retryAt, now() + 30e3);
  mode = "server";
  time += 29_999;
  await create().pulse();
  assert.equal(requests.length, 2);
  time++;
  await create().pulse();
  assert.equal(statsPushState().retryAt, now() + 60e3);
  mode = "partial";
  time += 60e3;
  await pusher.pulse();
  assert.equal(statsPushHashes().size, 2, "收到 stale 的记录可确认，缺回执的记录仍待上传");
  mode = "ok";
  time += 120e3;
  await pusher.pulse();
  assert.equal(statsPushState().retryAt, null);
  assert.deepEqual(requests.at(-1).posts.map(({ externalId }) => externalId), ["BV-second"]);
  assert.equal(statsPushHashes().size, 3);
});

test("400 rejects the indexed record, 413 splits batches and skips the oversized singleton", async () => {
  const { requests, pusher } = fixture({ push(body) {
    if (!body.posts) return reply(body);
    if (body.posts.length > 2) throw httpError(413);
    const index = body.posts.findIndex(({ externalId }) => externalId === "bad-field");
    if (index >= 0) throw httpError(400, { record: { kind: "posts", index }, field: "url" });
    if (body.posts.some(({ externalId }) => externalId === "big")) throw httpError(413);
    return reply(body);
  } });
  for (const id of ["good", "big", "bad-field", "valid"]) savePost({ id });
  await pusher.pulse();
  assert.deepEqual(requests.filter(({ posts }) => posts?.length).map(({ posts }) => posts.map(({ externalId }) => externalId)), [
    ["bad-field", "big", "good", "valid"], ["bad-field", "big"], ["big"], ["good", "valid"],
  ]);
  const errors = open().prepare("SELECT payload_json FROM event WHERE type='component.failed' ORDER BY rowid").all()
    .map(({ payload_json }) => JSON.parse(payload_json));
  assert.deepEqual(errors.map(({ error_code, externalId }) => [error_code, externalId]), [["stats_record_invalid", "bad-field"], ["stats_too_large", "big"]]);
  assert.equal(errors[0].field, "url");
  const count = requests.length;
  await pusher.pulse({ collected: true });
  assert.equal(requests.length, count);
});

test("batch size is bounded by compressed bytes", async () => {
  const { pusher, requests } = fixture();
  const count = 520;
  for (let i = 0; i < count; i++) savePost({ id: `post-${i}`, url: `https://example.test/${randomBytes(1100).toString("base64url")}` });
  await pusher.pulse();
  const batches = requests.filter(({ posts }) => posts);
  assert.ok(batches.length > 1);
  assert.equal(batches.reduce((sum, { posts }) => sum + posts.length, 0), count);
  for (const batch of batches) assert.ok(gzipSync(JSON.stringify(batch)).length <= 512 * 1024);
});

test("401 attempts one refresh, 429 waits as directed, 409 stops, and logout or account changes clear receipts", async () => {
  let mode = "renew";
  let refreshed = 0;
  const { pusher, requests, signIn } = fixture({
    refresh: () => { refreshed++; return mode === "renew"; },
    push(body) {
      if (!body.posts) return reply(body);
      if (mode === "renew" && !refreshed || mode === "revoked") throw httpError(401, { code: "device_inactive" });
      if (mode === "limited") throw httpError(429, { retryAfter: 90 });
      if (mode === "deleting") throw httpError(409, { code: "account_delete_in_progress" });
      return reply(body);
    },
  });
  savePost();
  await pusher.pulse();
  assert.equal(refreshed, 1);
  assert.equal(requests.length, 3);
  mode = "limited";
  time += 1000;
  savePost({ play: 20 });
  await pusher.pulse({ collected: true });
  assert.equal(statsPushState().retryAt, now() + 90e3);
  time += 89_999;
  await pusher.pulse();
  assert.equal(requests.length, 5);
  assert.equal(requests[3].accounts[0].lastCollectedAt, now() - 89_999);
  mode = "deleting";
  time++;
  await pusher.pulse();
  assert.equal(statsPushState().blocked, true);
  time += hour;
  await pusher.pulse();
  assert.equal(requests.length, 6);
  mode = "revoked";
  signIn("login-two");
  await pusher.pulse();
  assert.equal(refreshed, 2);
  assert.equal(statsPushState().blocked, true);
  assert.equal(requests.length, 8);
  signIn(null);
  await pusher.pulse();
  assert.equal(statsPushHashes().size, 0);
  assert.equal(statsPushState(), null);
  mode = "ok";
  signIn("login-three");
  await pusher.pulse();
  assert.equal(requests.length, 10);
  assert.equal(requests.at(-1).posts[0].metrics.play, 20);
});

test("a late receipt cannot restore hashes after logout", async () => {
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const { pusher, signIn } = fixture({ async push(body) {
    if (body.posts) {
      started.resolve();
      await complete.promise;
    }
    return reply(body);
  } });
  savePost();
  const upload = pusher.pulse();
  await started.promise;
  signIn(null);
  resetStatsPush(null);
  complete.resolve();
  await upload;
  assert.equal(statsPushHashes().size, 0);
  assert.equal(statsPushState(), null);
});

for (const batch of ["account roster", "posts"]) {
  test(`ACC-data-06a: a revoked device records one failed event for ${batch} after refresh clears credentials`, { skip: posixKeyFile }, async (t) => {
    const google = await fakeGoogle();
    t.after(() => closeServer(google.server));
    const listener = createServer();
    const origin = await listen(listener);
    t.after(() => closeServer(listener));
    const signingKeyFile = join(root, "key.pem");
    writeFileSync(signingKeyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const service = createCloudServer({ origin, dataDir: root, google: google.config, signingKeyFile });
    t.after(() => service.emit("close"));
    const requests = [];
    listener.on("request", (req, res) => {
      requests.push(req.url);
      service.emit("request", req, res);
    });
    const controls = openControlStore(join(root, "control.db"));
    t.after(() => controls.close());
    const { user } = controls.signIn({ provider: "google", subject: "publisher", email: "publisher@example.test" });
    const refreshToken = randomBytes(32).toString("base64url");
    controls.addMachine(user.id, { name: "publisher", role: "executor", refreshTokenHash: tokenHash(refreshToken) });
    const authorization = { Authorization: `Bearer ${refreshToken}` };
    const credentials = await callCloud(origin, "device.refresh", {}, authorization);
    const credentialsDir = paths().credentials;
    writeFileSync(join(credentialsDir, "hifabu-machine.json"), JSON.stringify({ ...credentials, origin, refreshToken }), { mode: 0o600 });
    const cloud = createCloudHandlers({ credentialsDir, offline: true, log() {}, publisherInbox: true, onSignOut: () => resetStatsPush(null) });
    const access = cloud.publisherStatsAccess();
    assert.equal(access.account, createHash("sha256").update(`${origin}\n${user.id}`).digest("hex"));
    assert.equal(access.identity, createHash("sha256").update(`${origin}\n${refreshToken}`).digest("hex"));
    const pusher = createStatsPusher({ access: cloud.publisherStatsAccess, now });
    savePost();
    await pusher.pulse({ collected: true });
    assert.equal(statsPushHashes().size, 2);

    await callCloud(origin, "device.revoke.self", {}, authorization);
    requests.length = 0;
    time++;
    if (batch === "account roster") pauseForPlatformError("a1", "bilibili", httpError(429), "list", now());
    else savePost({ play: 20 });
    await pusher.pulse({ collected: true });
    await pusher.pulse();

    assert.deepEqual(requests, ["/api/stats/push", "/api/devices/refresh"]);
    assert.equal(cloud.publisherStatsAccess(), null);
    assert.equal(statsPushHashes().size, 0);
    assert.equal(statsPushState(), null);
    const failures = open().prepare("SELECT payload_json FROM event WHERE type = 'component.failed'").all()
      .map(({ payload_json }) => JSON.parse(payload_json));
    assert.deepEqual(failures, [{ component: "stats.push", error_code: "device_inactive", message: "Hifabu 登录已失效，请重新登录后再上传作品数据。" }]);
  });
}

test("ACC-data-06a: a TikTok risk pause retains the current publisher's assignment and reports the pause", async (t) => {
  open().prepare("UPDATE account SET platform = 'tiktok' WHERE id = 'a1'").run();
  const key = platformAccountKey("tiktok", "123456");
  const cloud = openStatsStore(join(root, "service.db"), { clock: now });
  t.after(() => cloud.close());
  const devices = [{ id: "main", createdAt: now() - 10, lastSeenAt: now() }, { id: "second", createdAt: now(), lastSeenAt: now() }];
  const pushAs = (deviceId, body) => cloud.push({ userId: "owner", deviceId }, checkBatch(JSON.parse(JSON.stringify(body)), assert.fail), devices);
  const account = { platform: "tiktok", accountKey: key, state: "ok" };
  const { pusher, requests } = fixture({ push: (body) => pushAs("main", body) });
  await pusher.pulse();
  assert.deepEqual(statsPushState().collectFor, [key]);
  assert.deepEqual(pushAs("second", { accounts: [account] }).collectFor, []);

  const pause = pauseForPlatformError("a1", "tiktok", httpError(429), "list", now());
  assert.equal(pause.until, Number.MAX_SAFE_INTEGER);
  assert.equal(open().prepare("SELECT is_manual FROM account WHERE id = 'a1'").get().is_manual, 1);
  await pusher.pulse({ collected: true });

  assert.deepEqual(requests.at(-1).accounts, [{ ...account, groupName: null, lastCollectedAt: null, state: "paused", pausedUntil: pause.until }]);
  assert.deepEqual(statsPushState().collectFor, [key]);
  assert.deepEqual(pushAs("second", { accounts: [account] }).collectFor, []);
  const { accounts: [stored] } = cloud.query("owner", { days: 90, include: [] });
  assert.equal(stored.state, "paused");
  assert.equal(stored.pausedUntil, pause.until);
});

test("assignment falls back to the last reply on outages and delays empty polls for an hour", async () => {
  let unavailable = true;
  const { pusher, requests, create } = fixture({ push(body) {
    if (unavailable) throw httpError(503);
    return reply(body, []);
  } });
  await pusher.pulse();
  assert.deepEqual(pusher.heldLanes(), [], "从未拿到分配时仍可在本机采集");
  time += 30e3;
  unavailable = false;
  await pusher.pulse();
  assert.deepEqual(pusher.heldLanes(), ["a1"]);
  enqueue({ kind: "list_head", targetType: "collect_manual", targetId: "due", lane: "a1" });
  unavailable = true;
  time += hour;
  const restarted = create();
  await restarted.pulse();
  assert.deepEqual(requests.at(-1), {});
  assert.deepEqual(restarted.heldLanes(), ["a1"]);
  time += hour - 1;
  await restarted.pulse();
  assert.equal(requests.length, 3);
  time++;
  await restarted.pulse();
  assert.equal(requests.length, 4);
});

test("two publishers negotiate with the real stats store, and the worker waits before charging quota", async (t) => {
  const cloud = openStatsStore(join(root, "service.db"), { clock: now });
  t.after(() => cloud.close());
  let devices = [{ id: "main", createdAt: now() - 10, lastSeenAt: now() }, { id: "second", createdAt: now(), lastSeenAt: now() }];
  const pushAs = (deviceId) => (body) => cloud.push({ userId: "owner", deviceId }, checkBatch(JSON.parse(JSON.stringify(body)), assert.fail), devices);
  const first = fixture({ push: pushAs("main") });
  savePost();
  await first.pusher.pulse();
  assert.equal(first.requests[1].posts[0].accountKey, expectedKey);

  useMachine("second", "different-local-id");
  const second = fixture({ push: pushAs("second") });
  savePost({ accountId: "different-local-id", play: 22 });
  await second.pusher.pulse();
  assert.equal(second.requests.length, 1);
  assert.deepEqual(second.pusher.heldLanes(), ["different-local-id"]);
  time += hour;
  await second.pusher.pulse();
  assert.equal(second.requests.length, 1, "空闲不发空包");

  const runId = enqueue({ kind: "list_head", targetType: "collect_manual", targetId: "manual", lane: "different-local-id" });
  let ended;
  const runner = createRunner({ now, heldLanes: () => [], heldCollectionLanes: second.pusher.heldLanes,
    handlers: { list_head: async () => { savePost({ accountId: "different-local-id", play: 33 }); } },
    onCollectionFinished() {
      assert.equal(open().prepare("SELECT state FROM run WHERE id = ?").get(runId).state, "done");
      ended = second.pusher.pulse({ collected: true });
    },
  });
  assert.equal(await runner.tick(), 0);
  assert.equal(getCollectBudget("different-local-id", collectBudgetDay("bilibili", now())).sessions, 0);
  devices = devices.slice(1);
  await second.pusher.pulse();
  assert.deepEqual(second.requests[1], {});
  assert.deepEqual(second.pusher.heldLanes(), []);
  time += 1;
  assert.equal(await runner.tick(), 1);
  assert.ok(ended);
  await ended;
  assert.equal(JSON.parse(open().prepare("SELECT metrics_json FROM post_snapshot ORDER BY captured_at DESC LIMIT 1").get().metrics_json).play, 33);
  assert.equal(statsPushState().retryAt ?? null, null, JSON.stringify(open().prepare("SELECT payload_json FROM event").all()));
  assert.equal(second.requests.at(-1).posts[0].metrics.play, 33);
});

test("stats transport exposes structured 400 errors and keeps a proxy's 413 status", async (t) => {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(gunzipSync(Buffer.concat(chunks)));
    if (body.posts.length > 1) {
      res.writeHead(413, { "Content-Type": "text/html" });
      res.end("<h1>Too large</h1>");
    } else {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error_code: "stats_record_invalid", record: { kind: "posts", index: 0 }, field: "url" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(callCloud(origin, "stats.push", { posts: [{}] }), { status: 400, record: { kind: "posts", index: 0 }, field: "url" });
  await assert.rejects(callCloud(origin, "stats.push", { posts: [{}, {}] }), { status: 413 });
});


test("ACC-collect-robust-04: an old cloud rejecting collectIssue still receives the complete roster", async () => {
  const { requests, pusher, create } = fixture({ push(body) {
    const index = body.accounts?.findIndex((account) => Object.hasOwn(account, "collectIssue"));
    if (index >= 0) throw httpError(400, { record: { kind: "accounts", index }, field: "collectIssue" });
    return reply(body);
  } });
  savePost();
  time += 25 * hour;
  open().prepare("INSERT INTO account (id, platform, handle, created_at, last_ok_at) VALUES (?, ?, ?, ?, ?)")
    .run("other", "douyin", "demo", now(), now());
  await pusher.pulse({ collected: true });
  assert.equal(requests[0].accounts.length, 2);
  assert.equal(requests[0].accounts[0].collectIssue, "no_recent_data");
  assert.equal(requests[1].accounts.length, 2);
  assert.equal(requests[1].accounts[0].lastCollectedAt, now() - 25 * hour);
  for (const account of requests[1].accounts) assert.equal(Object.hasOwn(account, "collectIssue"), false);
  assert.equal(requests[2].posts[0].metrics.play, 10);
  await create().pulse();
  assert.equal(requests.length, 3, "重启后扫描也不重复发送账号名单");
});

function deletedPublication(id, cloudAccount, externalId = null, beforeCommit = () => {}) {
  const publishedAt = now() - 500 * day;
  const db = open();
  inTransaction(() => {
    db.prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?,?,'video',?)").run(id, id, publishedAt);
    db.prepare(`INSERT INTO publish (id, work_id, account_id, state, published_at, external_id, created_at, updated_at)
      VALUES (?,?,'a1','published',?,?,?,?)`).run(id, id, publishedAt, externalId, publishedAt, publishedAt);
    recordPublishDeletion(db, { publishId: id, workId: id, version: "fixture", now: now() - 410 * day, cloudAccount });
    beforeCommit();
  }, { immediate: true });
}

const deletionState = (id) => open().prepare("SELECT cloud_account, accepted_at, external_id FROM publish_deletion_push WHERE publish_id=?").get(id);

test("ACC-delete-18: offline deletions survive restart, sign-out and a different account, and resume with a new credential for the original account", async () => {
  let offline = false;
  const { create, requests, signIn } = fixture({
    account: (identity) => identity === "login-other" ? "account-other" : identity === "unknown" ? null : "account-one",
    push(body) {
      if (offline) throw new Error("offline");
      return reply(body, []);
    },
  });
  const id = "old-deleted";
  const externalId = "BV1234567890";
  const pusher = create({ canReadPosts: () => false });
  await pusher.pulse();
  deletedPublication(id, "account-one", externalId);
  deletedPublication("owner-unknown", null, "BV1234567891");
  offline = true;
  await pusher.pulse();
  assert.equal(requests.at(-1).deletions[0].externalId, externalId);
  assert.equal(deletionState(id).accepted_at, null);
  requests.length = 0;
  pusher.stop();
  close();
  migrate();
  assert.equal(deletionState(id).cloud_account, "account-one");

  offline = false;
  time += 5 * 60e3;
  const restarted = create({ canReadPosts: () => false });
  for (const identity of [null, "login-other", "unknown"]) {
    signIn(identity);
    await restarted.pulse();
    assert.equal(deletionState(id).accepted_at, null);
    assert.ok(!requests.some((body) => body.deletions));
  }
  signIn("login-one-reconnected");
  await restarted.pulse();
  const pushes = requests.filter((body) => body.deletions);
  assert.deepEqual(pushes, [{ deletions: [{ platform: "bilibili", externalId, deletedAt: now() - 5 * 60e3 - 410 * day }] }]);
  assert.equal(deletionState(id).accepted_at, now());
  assert.equal(deletionState("owner-unknown").accepted_at, null);
  await restarted.pulse();
  assert.equal(requests.filter((body) => body.deletions).length, 1);
  assert.ok(!requests.some((body) => body.posts));
});

for (const mode of ["reject", "ignore"]) {
  test(`ACC-delete-18: a legacy server can ${mode} deletions without dropping them or blocking regular stats`, async () => {
    let legacy = true;
    const { pusher, requests } = fixture({
      account: () => "account-one",
      push(body) {
        if (legacy && body.deletions) {
          if (mode === "reject") throw httpError(400, { code: "stats_request_invalid", field: "deletions" });
          return reply({});
        }
        return reply(body);
      },
    });
    const id = "legacy-deleted";
    deletedPublication(id, "account-one", "BV1234567890");
    savePost();
    await pusher.pulse({ collected: true });
    assert.equal(deletionState(id).accepted_at, null);
    assert.equal(requests.find((body) => body.posts).posts[0].externalId, "BV-first");
    legacy = false;
    time += hour;
    await pusher.pulse();
    assert.equal(deletionState(id).accepted_at, now());
  });
}

test("ACC-delete-18: only a reliable late ID with an accepted receipt completes a deletion", async () => {
  let status = "stale";
  const { pusher, requests } = fixture({
    account: () => "account-one",
    push(body) {
      return { ...reply(body, []), ...(body.deletions && { results: { deletions: [status] } }) };
    },
  });
  const id = "late-id";
  deletedPublication(id, "account-one", "title, not a platform ID");
  await pusher.pulse();
  assert.ok(!requests.some((body) => body.deletions));
  assert.equal(applyPublishResult(id, {
    state: "published", id: "BV1234567890", url: "https://www.bilibili.com/video/BV1234567890", visibility: "public",
  }).skipped, true);
  assert.equal(open().prepare("SELECT external_id FROM publish WHERE id=?").get(id).external_id, "title, not a platform ID");
  await pusher.pulse();
  assert.equal(requests.at(-1).deletions[0].externalId, "BV1234567890");
  assert.equal(deletionState(id).accepted_at, null);
  status = "accepted";
  time += hour;
  await pusher.pulse();
  assert.equal(deletionState(id).accepted_at, now());
});

test("ACC-delete-18: a deletion and its account-bound pending record roll back together", () => {
  const db = open();
  assert.throws(() => deletedPublication("rolled-back", "account-one", "BV1234567890", () => {
    throw new Error("模拟写入失败");
  }), /模拟写入失败/);
  assert.equal(db.prepare("SELECT 1 FROM publish_deletion WHERE publish_id='rolled-back'").get(), undefined);
  assert.equal(deletionState("rolled-back"), undefined);
});

test("ACC-delete-18: the real account service accepts deletions from a publisher that does not own collection", async (t) => {
  const cloud = openStatsStore(join(root, "deletion-service.db"), { clock: now });
  t.after(() => cloud.close());
  const devices = [{ id: "collector", createdAt: now() - 1, lastSeenAt: now() }, { id: "publisher", createdAt: now(), lastSeenAt: now() }];
  const pushAs = (deviceId, body) => cloud.push({ userId: "owner", deviceId }, checkBatch(body, assert.fail), devices);
  const externalId = "BV1234567890";
  assert.deepEqual(pushAs("collector", {
    accounts: [{ platform: "bilibili", accountKey: expectedKey, state: "ok" }],
  }).collectFor, [expectedKey]);
  assert.deepEqual(pushAs("collector", {
    posts: [{ platform: "bilibili", accountKey: expectedKey, externalId, title: "作品", publishedAt: now(), at: now() }],
  }).results.posts, ["accepted"]);
  assert.equal(cloud.query("owner", { days: 90, include: [] }).posts.length, 1);

  deletedPublication("cloud-delete", "account-one", externalId);
  const { pusher } = fixture({ account: () => "account-one", push: (body) => pushAs("publisher", body) });
  await pusher.pulse();
  assert.deepEqual(statsPushState().collectFor, []);
  assert.equal(deletionState("cloud-delete").accepted_at, now());
  assert.deepEqual(cloud.query("owner", { days: 90, include: [] }).posts, []);
});

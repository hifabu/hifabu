import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "vk-login-alert-"));
process.env.HIFABU_HOME = home;

const { close, enqueue, migrate, open } = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { buildHandlers, checkAccount, setLoginRecording } = await import("../src/adapters.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { dueAccounts, queueLoginChecks, sweepAccountLists } = await import("../src/scheduler.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { buildEventCard } = await import("../src/cards.mjs");
const { updateConfig } = await import("../src/config.mjs");

migrate();
setLoginRecording(false);
after(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});

const AT = Date.UTC(2026, 11, 27, 12);
const DAY = 86400e3;
const account = (name, platform = "shipinhao", credentialRef = null) => store.addAccount({
  platform, handle: `@${name}`, displayName: name, groupId: store.addGroup({ name }).id, credentialRef,
}).id;
const probe = (platform, check) => ({ platform, adapter: { check } });
const alerts = (id) => open().prepare(
  "SELECT id, payload_json FROM event WHERE type='account.expired' AND json_extract(payload_json,'$.accountId')=? ORDER BY rowid",
).all(id).map(({ id: eventId, payload_json }) => ({ id: eventId, type: "account.expired", payload: JSON.parse(payload_json) }));
const authFailure = () => { throw new AdapterError("auth", "TOKEN-SHOULD-NOT-LEAK /private/example.cookie"); };

function publish(accountId, name, state, publishedAt = null) {
  open().prepare("INSERT INTO work(id,title,asset_path,created_at) VALUES (?,?,?,?)").run(name, name, "/tmp/example.mp4", AT);
  open().prepare(
    "INSERT INTO publish(id,work_id,account_id,state,published_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
  ).run(name, name, accountId, state, publishedAt, AT, AT);
  return name;
}

test("ACC-login-alert-01 scheduled checks and lists use login evidence; manual verification can establish it", async () => {
  const unconnected = account("unconnected", "youtube");
  const unconnectedBrowser = account("unconnected-browser");
  const referenced = account("referenced", "youtube", "youtube/already-connected.json");
  const identified = account("identified", "youtube");
  const checked = account("checked", "youtube");
  const collected = account("collected", "youtube");
  const published = account("published", "youtube");
  const loggedOut = account("logged-out", "youtube");
  const revived = account("revived", "youtube");
  const groupId = store.getAccount(revived).group_id;

  store.recordPlatformUid(identified, "channel-id");
  store.recordAccountHealth(checked, { last_ok_at: AT - DAY });
  store.recordAccountHealth(collected, { last_collected_at: AT - DAY });
  store.recordAccountHealth(unconnected, { last_checked_at: AT - DAY });
  publish(published, "published-receipt", "published", AT - DAY);
  publish(revived, "previous-receipt", "published", AT - DAY);
  publish(loggedOut, "old-receipt", "published", AT - DAY);
  store.recordPlatformUid(revived, "old-identity");
  store.markAccountLoggedOut(loggedOut);
  store.removeAccount(revived);
  assert.equal(store.addAccount({ platform: "youtube", handle: "@revived", groupId }).id, revived);

  const eligible = [referenced, identified, checked, collected, published];
  assert.deepEqual(new Set(dueAccounts({ now: AT }).map(({ id }) => id)), new Set(eligible));
  assert.deepEqual(queueLoginChecks({ now: AT, trigger: "startup", accountIds: [unconnectedBrowser] }), []);
  sweepAccountLists({ now: AT, listPlatforms: { youtube: "api" }, random: () => 0 });
  const queued = open().prepare("SELECT lane FROM run WHERE kind='list'").all().map(({ lane }) => lane);
  assert.deepEqual(new Set(queued), new Set(eligible));
  open().prepare("DELETE FROM run WHERE kind='list'").run();

  const neverProbe = probe("youtube", () => assert.fail("scheduled check contacted an account that never logged in"));
  assert.equal((await checkAccount([neverProbe], unconnected, { queued: true })).skipped, true);
  await assert.rejects(checkAccount([probe("youtube", authFailure)], unconnected), { code: "auth" });
  assert.equal(store.getAccount(unconnected).state, "ok");
  assert.deepEqual(alerts(unconnected), []);
  const noProbe = probe("shipinhao", () => { throw new AdapterError("network_unreachable"); });
  await assert.rejects(checkAccount([noProbe], unconnectedBrowser), { code: "network_unreachable" });
  assert.equal(store.getAccount(unconnectedBrowser).last_checked_at, null, "系统页仍显示首次登录");

  await checkAccount([probe("youtube", () => ({ state: "ok" }))], unconnected, { now: () => AT });
  assert.equal(store.getAccount(unconnected).last_ok_at, AT);
});

test("ACC-login-alert-04 concurrent check, publish, collect and list share one expiry transition", { timeout: 3000 }, async () => {
  const id = account("concurrent", "shipinhao", "fake/secret-reference");
  const assetPath = join(home, "asset.mp4");
  writeFileSync(assetPath, "test asset");
  const work = store.createWork({ title: "concurrent-publish", assetPath });
  const { id: publishId } = store.createPublish({ workId: work.id, accountId: id });
  store.approvePublishes({ publishId, when: "now" });
  open().prepare("DELETE FROM run WHERE kind='publish' AND target_id=?").run(publishId);
  const collectedId = publish(id, "concurrent-collect", "published", AT - DAY);
  const release = Promise.withResolvers();
  let entered = 0;
  const failTogether = async () => {
    entered++;
    await release.promise;
    authFailure();
  };
  const adapter = {
    ...probe("shipinhao", failTogether), publish: "web", collect: "web", list: "none",
  };
  Object.assign(adapter.adapter, { publish: failTogether, collect: failTogether });
  const handlers = buildHandlers([adapter]);
  const runner = createRunner({ handlers: { list: failTogether }, now: () => AT, heldLanes: () => [] });
  const listId = enqueue({ kind: "list", targetType: "account", targetId: id, lane: id });

  const tasks = Promise.allSettled([
    checkAccount([adapter], id, { now: () => AT }),
    handlers.publish({ target_id: publishId }),
    handlers.collect({ target_id: collectedId }),
    runner.tick(),
  ]);
  await new Promise(setImmediate);
  release.resolve();
  const [check, publication, collection, list] = await tasks;
  assert.equal(entered, 4, JSON.stringify([check, publication, collection, list]));
  assert.equal(check.reason.code, "auth");
  assert.equal(publication.value.error, "auth");
  assert.equal(collection.reason.code, "auth");
  assert.equal(list.value, 1);
  assert.equal(store.getPublish(publishId).state, "blocked");
  assert.equal(open().prepare("SELECT state FROM run WHERE id=?").get(listId).state, "failed");

  assert.equal(store.getAccount(id).state, "expired");
  const [first] = alerts(id);
  assert.equal(alerts(id).length, 1);
  assert.equal(first.payload.error_code, "auth");
  assert.ok(["check", "publish", "collect", "list"].includes(first.payload.source));
  await assert.rejects(checkAccount([probe("shipinhao", authFailure)], id, { now: () => AT + DAY }), { code: "auth" });
  assert.equal(alerts(id).length, 1, "跨天持续过期");
  await checkAccount([probe("shipinhao", () => ({ skipped: true, detail: "配额暂停" }))], id);
  assert.equal(store.getAccount(id).state, "expired");
  await checkAccount([probe("shipinhao", () => ({ state: "ok" }))], id, { now: () => AT + DAY + 1 });
  await assert.rejects(checkAccount([probe("shipinhao", authFailure)], id, { now: () => AT + DAY + 2 }), { code: "auth" });
  assert.equal(alerts(id).length, 2, "同一天真实恢复后再次失效");
});

test("ACC-login-alert-06 alert records sanitized source, time and publisher device", async () => {
  updateConfig({ device: { name: "剪辑室发布机" } });
  const id = account("读者能认出的账号", "youtube", "fake/secret-reference");
  await assert.rejects(checkAccount([probe("youtube", authFailure)], id, { now: () => AT }), { code: "auth" });
  const [event] = alerts(id);
  assert.equal(event.payload.deviceName, "剪辑室发布机");
  assert.equal(event.payload.source, "check");
  assert.equal(event.payload.at, AT);
  assert.equal(event.payload.error_code, "auth");
  const card = JSON.stringify(buildEventCard(event, { account: store.getAccount(id) }));
  for (const text of ["剪辑室发布机", "发现时间", "登录检查", "读者能认出的账号", "重新登录"]) assert.ok(card.includes(text), text);
  assert.doesNotMatch(card + JSON.stringify(event), /TOKEN-SHOULD-NOT-LEAK|example\.cookie|secret-reference/);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import * as core from "../src/index.mjs";
import * as store from "../src/store.mjs";
import * as egress from "../src/egress.mjs";
import { buildHandlers } from "../src/adapters.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";
import { createRunner, queuePublish } from "../src/runner.mjs";
import { publishClickLedger } from "../src/publish-flow.mjs";
import { ADAPTER_SAMPLE_REQUESTS } from "../../driver-browser/test/fixtures/sample-requests.mjs";

let home, db, group, domestic, overseas, now;
const result = (key, countryCode, fields = {}) => ({
  key, countryCode, country: { CN: "中国", US: "美国", JP: "日本" }[countryCode],
  ...fields,
});
const cn = result("cn", "CN");
const us = result("intl", "US");
const jp = result("cn", "JP", { ip: "13.0.0.1" });
const unknown = (key, fields = {}) => result(key, null, { error: "查不到", code: "egress_no_country", ...fields });
const probe = (local, abroad = unknown("intl"), sequence = store.nextEgressProbeSequence()) =>
  egress.recordProbe({ at: ++now, lines: [local, abroad] }, { sequence });
const view = () => egress.view({ groupId: group });
const notice = (line = "cn") => view().notices.find((item) => item.line === line);
const change = (action = "grant", line = "cn", confirmationCode = notice(line)?.publishPass?.code) =>
  egress.changePublishPass({ groupId: group, line, action, confirmationCode });
const events = (type) => db.prepare("SELECT payload_json FROM event WHERE type=? ORDER BY rowid").all(type)
  .map(({ payload_json }) => JSON.parse(payload_json));
const add = (platform) => store.addAccount({ platform, groupId: group }).id;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vk-egress-pass-"));
  process.env.HIFABU_HOME = home;
  core.migrate();
  db = core.open();
  group = store.addGroup({ name: "演示组" }).id;
  domestic = add("douyin");
  overseas = add("youtube");
  now = Date.now();
  probe(cn, us);
  probe(jp, result("intl", "JP"));
  probe(unknown("cn"));
});

afterEach(() => {
  egress.resetEgressPasses();
  core.close();
  rmSync(home, { recursive: true, force: true });
});

test("ACC-egress-pass-01/03 按类别一次放行，预览不写入，代码不能互换或重放，撤销不影响另一类", () => {
  const initial = egress.view({ groupId: group });
  const before = store.getEgressSnapshot();
  const handlers = createCoreHandlers({ adapters: [] });
  const preview = handlers["egress.pass"]({ group, line: "cn", preview: true }).confirmation;
  assert.deepEqual(preview.accounts.map((row) => row.accountId), [domestic]);
  assert.match(preview.effect, /已确认且到时间的稿件可能立即发出/);
  assert.deepEqual(initial.notices, handlers.today({ group }).egress.notices);
  assert.deepEqual(store.getEgressSnapshot(), before);
  assert.throws(() => change("grant", "intl", preview.code), { code: "egress_pass_stale" });
  assert.throws(() => egress.acceptNewPlace({ groupId: group, line: "cn", confirm: true, confirmationCode: preview.code }),
    { code: "egress_accept_location_unknown" });
  assert.throws(() => handlers["egress.pass"]({ group, line: "cn" }), { code: "egress_pass_stale" });
  assert.deepEqual(change("grant", "cn", preview.code), { granted: [domestic] });
  change("grant", "intl");
  assert.deepEqual(egress.pausedAccountIds().sort(), [domestic, overseas].sort());
  assert.deepEqual(store.getEgressSnapshot(), before);
  assert.match(notice().title, /位置仍查不到，发布已临时放行/);
  assert.equal(notice().reason, null);
  assert.equal(notice().publishPass.label, "撤销放行");
  assert.doesNotMatch(notice().publishPass.detail, /继续暂停/);
  assert.throws(() => change("grant", "cn", preview.code), { code: "egress_pass_stale" });
  const revoke = notice().publishPass.code;
  assert.deepEqual(change("revoke", "cn", revoke), { revoked: [domestic] });
  assert.throws(() => change("revoke", "cn", revoke), { code: "egress_pass_stale" });
  assert.throws(() => change("grant", "cn", preview.code), { code: "egress_pass_stale" });
  assert.equal(egress.publishPassIds().has(overseas), true);
  assert.equal(events("egress.pass_granted").length, 2);
  assert.equal(events("egress.pass_revoked").length, 1);
  assert.equal(events("egress.restored").length, 0);
});

test("ACC-egress-pass-01/ACC-egress-auto-02 连续查不到时保留，已开始的旧探测晚到不会解除；下一次有效结果照常判断", () => {
  const code = notice().publishPass.code;
  probe(unknown("cn", { code: "egress_no_geo" }));
  assert.equal(notice().publishPass.code, code);
  const older = store.nextEgressProbeSequence();
  change();
  const id = egress.publishPassIds().get(domestic);
  probe(cn, us, older);
  assert.equal(egress.publishPassIds().get(domestic), id);
  assert.equal(egress.pausedAccountIds().includes(domestic), true);
  assert.equal(egress.pausedAccountIds().includes(overseas), false, "旧探测只忽略已经放行的线路");
  probe(unknown("cn"), us);
  assert.equal(egress.publishPassIds().get(domestic), id);
  probe(jp, us);
  assert.equal(egress.publishPassIds().size, 0);
  assert.equal(egress.pausedAccountIds().includes(domestic), true);
  assert.equal(notice().publishPass, undefined);
  assert.equal(events("egress.restored").filter((data) => data.accountId === domestic).length, 0);
  probe(unknown("cn"), us);
  change();
  probe(cn, us);
  assert.deepEqual(view().notices, []);
  assert.equal(events("egress.restored").filter((data) => data.accountId === domestic).length, 1);
  assert.equal(events("egress.pass_expired").length, 2);
});

test("ACC-egress-pass-01/ACC-egress-hold-02 新增、移除、重新登录、线路变化和服务重启均不能沿用旧放行", async () => {
  const other = add("bilibili");
  // 该号有另外一次暂停记录，重做探测后跟随同类一起处理。
  store.setEgressBaselines({ ...store.getEgressBaselines(), [other]: { country: "CN" } });
  probe(jp);
  probe(unknown("cn"));
  assert.deepEqual(change().granted.sort(), [domestic, other].sort());
  const added = add("xiaohongshu");
  assert.equal(egress.publishPassIds().has(added), false);
  const baseline = store.getEgressBaselines()[domestic];
  await egress.recordLogin(domestic, { geo: {}, now: now + 1, log: () => {} });
  assert.deepEqual(store.getEgressBaselines()[domestic], baseline);
  assert.equal(egress.publishPassIds().has(domestic), false);
  assert.equal(egress.publishPassIds().has(other), true);
  store.removeAccount(other);
  assert.equal(egress.publishPassIds().has(other), false);
  assert.equal(egress.pausedAccountIds().includes(other), false);
  change();
  probe(unknown("cn", { ip: "14.0.0.1" }));
  assert.equal(egress.publishPassIds().has(domestic), false);
  change();
  const revoke = notice().publishPass.code;
  egress.resetEgressPasses();
  core.close();
  core.migrate();
  db = core.open();
  assert.equal(egress.publishPassIds().size, 0);
  assert.equal(egress.pausedAccountIds().includes(domestic), true);
  assert.throws(() => change("revoke", "cn", revoke), { code: "egress_pass_stale" });
  change();
  probe(unknown("cn", { code: "route_conflict" }));
  assert.equal(egress.publishPassIds().size, 0);
  assert.throws(() => change(), { code: "egress_pass_stale" });
  assert.deepEqual(events("egress.pass_expired").map((event) => event.reason),
    ["login", "hold_removed", "route_changed", "service_stopped", "route_changed"]);
  assert.equal(events("egress.restored").length, 0);
});

function queued(accountId, { state = "queued", at = now, error = null, mode = "auto" } = {}) {
  const id = core.newId("pub");
  const assetPath = join(home, `${id}.mp4`);
  writeFileSync(assetPath, "离线测试");
  const work = store.createWork({ title: id, assetPath });
  const version = db.prepare("SELECT v.id, c.id AS cut FROM cut c JOIN cut_version v ON v.cut_id=c.id WHERE c.work_id=?").get(work.id);
  db.prepare("INSERT INTO publish (id,work_id,account_id,cut_id,version_id,mode,state,scheduled_at,error_code,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, work.id, accountId, version.cut, version.id, mode, state, at, error, now, now);
  return { id, runId: queuePublish({ id, accountId }, { runAfter: at }) };
}

test("ACC-egress-pass-02 真实队列只领取已确认且到时间的发布，并在提交时拒绝旧的放行", async () => {
  const accepted = queued(domestic);
  const future = queued(domestic, { at: now + 60_000 });
  const unconfirmed = queued(domestic, { state: "notify_pending", error: "result_unconfirmed" });
  const needsApproval = queued(domestic, { state: "pending_confirm" });
  for (const kind of ["collect", "list", "check"]) {
    core.enqueue({ kind, targetType: "account", targetId: domestic, lane: domestic });
  }
  probe(unknown("cn"), us);
  const other = queued(overseas);
  let submitted = 0;
  const attempted = [];
  const runner = createRunner({ now: () => now, handlers: {
    publish: async (run, budget, execution) => {
      attempted.push(run.target_id);
      if (run.lane === domestic) {
        change("revoke");
        change(); // A fresh grant does not authorize an attempt claimed under the revoked grant.
        assert.throws(execution.beforeSubmit, { egressPassEnded: true });
        execution.beforeSubmit();
      }
      submitted++;
    },
  } });
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(attempted, [other.id]);
  assert.equal(submitted, 1);
  change();
  const account = store.getAccount(domestic);
  for (const patch of [{ state: "expired" }, { state: "banned" }, { is_manual: 1 }, { paused_until: now + 60_000 }]) {
    const [key] = Object.keys(patch);
    db.prepare(`UPDATE account SET ${key}=? WHERE id=?`).run(patch[key], domestic);
    assert.equal(await runner.tick(), 0, key);
    db.prepare(`UPDATE account SET ${key}=? WHERE id=?`).run(account[key], domestic);
  }
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(attempted, [other.id, accepted.id]);
  assert.equal(submitted, 1);
  const runFor = (target) => db.prepare("SELECT state, attempts FROM run WHERE target_id=? AND kind='publish'").get(target.id);
  for (const publish of [accepted, future, unconfirmed, needsApproval]) {
    assert.deepEqual({ ...runFor(publish) }, { state: "queued", attempts: 0 });
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM run WHERE lane=? AND kind!='publish' AND state='queued'").get(domestic).n, 3);
  assert.equal(events("publish.attempt_failed").at(-1).error_code, core.EGRESS_PASS_ENDED);
  assert.equal(store.getPublish(accepted.id).state, "queued");
});

test("ACC-egress-pass-02 放行后的采样入口仍拒绝暂停账号", async () => {
  const account = add("bilibili");
  store.setEgressBaselines({ ...store.getEgressBaselines(), [account]: { country: "CN" } });
  probe(jp);
  probe(unknown("cn"));
  change();
  assert.ok(egress.publishPassIds().has(account));
  const handlers = createCoreHandlers({
    adapters: [{ platform: "bilibili", adapter: { sample: () => assert.fail("放行后仍不能取样") } }],
    samples: { requests: ADAPTER_SAMPLE_REQUESTS, done: [] },
    collectClock: { now: () => now },
  });
  await assert.rejects(handlers["samples.capture"]({ account }), { code: "samples_egress_changed" });
});

for (const mode of ["auto", "draft"]) {
  test(`ACC-egress-pass-02 core 传递实际提交钩子，撤销后保留${mode}稿和原任务，无立即重领`, async () => {
    const accountId = add("tiktok");
    store.setEgressBaselines({ ...store.getEgressBaselines(), [accountId]: { country: "US" } });
    probe(unknown("cn"), result("intl", "JP"));
    probe(unknown("cn"));
    const publish = queued(accountId, { mode });
    change("grant", "intl");
    let submit = 0;
    let revoke = true;
    const handlers = buildHandlers([{ platform: "tiktok", publish: "web", draft: true, collect: "none",
      adapter: { publish: async ({ beforeSubmit }) => {
        if (revoke) change("revoke", "intl");
        beforeSubmit();
        submit++;
        return { id: "one", state: mode === "draft" ? "draft_pending" : "published", visibility: "private", url: "https://example.test/one" };
      } },
    }]);
    const runner = createRunner({ handlers, now: () => now });
    assert.equal(await runner.tick(), 1);
    assert.equal(await runner.tick(), 0);
    assert.equal(submit, 0);
    const kept = store.getPublish(publish.id);
    assert.equal(kept.state, "queued", kept.error_message);
    assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id=?").get(publish.runId) }, { state: "queued", attempts: 0 });
    revoke = false;
    change("grant", "intl");
    assert.equal(await runner.tick(), 1);
    assert.equal(submit, 1);
    assert.equal(store.getPublish(publish.id).state, mode === "draft" ? "draft_pending" : "published");
  });
}

test("ACC-egress-auto-01 临时放行保留每分钟复查，恢复后回到十分钟", async () => {
  let elapsed = 0;
  let next;
  const startedAt = now;
  let calls = 0;
  change();
  const stop = egress.startEgressWatcher({
    now: () => startedAt + elapsed,
    setTimer: (callback, delay) => { next = { callback, delay }; return next; },
    clearTimer: () => { next = null; },
    refresh: async () => {},
    probe: async () => {
      calls++;
      return probe(calls < 3 ? unknown("cn") : cn, us);
    },
  });
  const fire = async () => {
    const { callback, delay } = next;
    elapsed += delay;
    await callback();
  };
  await fire();
  assert.equal(next.delay, 60_000);
  assert.ok(egress.publishPassIds().has(domestic));
  await fire();
  assert.equal(next.delay, 60_000);
  await fire();
  assert.equal(next.delay, 10 * 60_000);
  assert.equal(egress.publishPassIds().size, 0);
  stop();
  assert.equal(next, null);
});

test("ACC-egress-pass-01 两组同类账号均暂停，甲组一次放行和撤销不影响乙组", async () => {
  const secondGroup = store.addGroup({ name: "另一个组" }).id;
  const otherAccount = store.addAccount({ platform: "douyin", groupId: secondGroup }).id;
  store.setEgressBaselines({ ...store.getEgressBaselines(), [otherAccount]: { country: "CN" } });
  probe(jp);
  probe(unknown("cn"));
  const code = notice().publishPass.code;
  const handlers = createCoreHandlers({ adapters: [] });
  assert.throws(() => handlers["egress.pass"]({ group: secondGroup, line: "cn", confirmationCode: code }),
    { code: "egress_pass_stale" });
  assert.deepEqual(change().granted, [domestic]);
  assert.deepEqual(egress.view({ groupId: secondGroup }).paused.map((a) => [a.accountId, a.publishPass]), [[otherAccount, undefined]]);
  const otherPublish = queued(otherAccount);
  const ownPublish = queued(domestic);
  const runner = createRunner({ now: () => now });
  assert.equal(runner.claim().target_id, ownPublish.id);
  assert.equal(runner.claim(), undefined);
  assert.equal(db.prepare("SELECT state FROM run WHERE id=?").get(otherPublish.runId).state, "queued");
  const revoke = notice().publishPass.code;
  assert.throws(() => handlers["egress.revoke"]({ group: secondGroup, line: "cn", confirmationCode: revoke }),
    { code: "egress_pass_stale" });
  assert.deepEqual(change("revoke").revoked, [domestic]);
});

for (const running of ["auto_running", "draft_running"]) {
  test(`ACC-egress-pass-02 ${running} 仅凭原租约且未提交才能退回原队列`, () => {
    const publish = queued(domestic);
    change();
    const lease = createRunner({ now: () => now }).claim();
    core.transitionPublish(publish.id, running);
    const transition = (egressLease = lease, reason = core.EGRESS_PASS_ENDED) => store.withEgressWrite(() =>
      core.transitionPublish(publish.id, "queued", { reason, egressLease }));
    assert.throws(() => transition(lease, "unexpected_reason"), /非法状态迁移/);
    assert.throws(() => transition({ ...lease, heartbeat_at: lease.heartbeat_at + 1 }), { code: "egress_deferral_unsafe" });
    const ledger = publishClickLedger("douyin", "抖音");
    ledger.recordPublishClick(publish.id, now);
    assert.throws(() => transition(), { code: "egress_deferral_unsafe" });
    ledger.clearPublishClick(publish.id);
    db.prepare("UPDATE publish SET external_url='https://example.test/submitted' WHERE id=?").run(publish.id);
    assert.throws(() => transition(), { code: "egress_deferral_unsafe" });
    db.prepare("UPDATE publish SET external_url=NULL WHERE id=?").run(publish.id);
    assert.equal(store.getPublish(publish.id).state, running);
    transition();
    const row = store.getPublish(publish.id);
    assert.equal(row.state, "queued");
    assert.equal(row.scheduled_at, now);
  });
}

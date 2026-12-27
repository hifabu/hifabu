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
import { publishClickLedger, publishSubmissionLedger } from "../src/publish-flow.mjs";
import { legacyApiProxyFor, publishRouteFingerprints, resolveRoute } from "../src/network-route.mjs";
import { readSystemProxy, readSystemProxySync } from "../src/system-proxy.mjs";
import { proxyFor as youtubeProxyFor } from "../../adapter-youtube/src/proxy.mjs";
import { proxyFor as tikTokProxyFor } from "../../adapter-tiktok-api/src/proxy.mjs";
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
  assert.deepEqual(change().granted, [domestic], "线路无法确定时仍可以主动放行");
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

function fakeProxySettings(t) {
  // The system proxy is the only source for the fake TikTok browser and the
  // injected auto selector. Keep the developer machine's proxy out of the test.
  store.removeAccount(overseas);
  const keys = [
    ...["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((key) => [key, key.toLowerCase()]),
    "HIFABU_DOMESTIC_PROXY", "TIKTOK_API_BASE", "YOUTUBE_API_BASE", "GOOGLE_TOKEN_BASE",
  ];
  // Model distinct case variants even on Windows, where process.env aliases them.
  const previous = process.env;
  process.env = { ...previous };
  for (const key of keys) delete process.env[key];
  t.after(() => { process.env = previous; });
  let port = 54321;
  let systemSettings;
  let reads = 0;
  const run = (command, args, options) => {
    assert.equal(command, "/usr/sbin/scutil");
    assert.deepEqual(args, ["--proxy"]);
    assert.equal(db.isTransaction, false, "不得在投稿账本写事务内执行系统命令");
    if (options.timeout != null) assert.ok(options.timeout > 0 && options.timeout <= 2000);
    reads++;
    if (port === null) throw Object.assign(new Error("read failed"), { code: "ETIMEDOUT" });
    return `<dictionary> {\n${systemSettings ?? httpsSystemProxy(port)}\n}\n`;
  };
  const readSystem = () => readSystemProxySync({ platform: "darwin", run });
  return {
    switchTo: (value) => { port = value; }, readSystem, reads: () => reads,
    setSystem: (settings) => { systemSettings = settings; },
    asyncRead: () => readSystemProxy({ platform: "darwin", run: async (...args) => run(...args) }),
    select: ({ salt }) => resolveRoute({ env: {}, system: readSystem(), hosts: ["www.tiktok.com"], salt }),
  };
}

const httpsSystemProxy = (port) => `HTTPSEnable : 1\nHTTPSPort : ${port}\nHTTPSProxy : 127.0.0.1`;

const grantIntl = (readSystem) => egress.changePublishPass({
  groupId: group, line: "intl", action: "grant", confirmationCode: notice("intl").publishPass.code, readSystem,
});
const probeIntl = (country, readSystem) => egress.probeNow({
  now: ++now, readSystem, lines: [egress.LINES[1]], getText: async () => "8.8.8.8",
  geo: { city: { lookup: () => country ? { country: { iso_code: country } } : null } },
  log: () => {},
});

test("ACC-egress-pass-01 真实 probeNow 同一回显 IP 下识别不同代理端口，关闭原放行", async (t) => {
  const proxy = fakeProxySettings(t);
  const accountId = add("tiktok");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  const before = (await probeIntl(null, proxy.readSystem)).result.lines[0];
  const id = egress.publishPassIds().get(accountId);
  assert.ok(id && before.routeFingerprint);
  proxy.switchTo(54322);
  const after = (await probeIntl(null, proxy.readSystem)).result.lines[0];
  assert.equal(before.ip, "8.8.8.8");
  assert.equal(after.ip, before.ip);
  assert.notEqual(after.routeFingerprint, before.routeFingerprint);
  assert.equal(egress.publishPassIds().has(accountId), false);
  assert.ok(egress.pausedAccountIds().includes(accountId));
  assert.equal(notice("intl").publishPass.label, "仍然接着发");
  assert.equal(events("egress.pass_expired").length, 1);
  assert.equal(events("egress.pass_expired")[0].reason, "route_changed");
  assert.doesNotMatch(JSON.stringify(view()), /54321|54322|routeFingerprint/);
});

test("ACC-egress-pass-01 探测期间换路后，旧线路的已知国家不能解除暂停", async (t) => {
  const proxy = fakeProxySettings(t);
  const accountId = add("tiktok");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  const response = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pending = egress.probeNow({
    now: ++now, readSystem: proxy.readSystem, lines: [egress.LINES[1]],
    getText: () => { started.resolve(); return response.promise; },
    geo: { city: { lookup: () => ({ country: { iso_code: "US" } }) } }, log: () => {},
  });
  await started.promise;
  proxy.switchTo(54322);
  response.resolve("8.8.8.8");
  assert.deepEqual((await pending).resumed, []);
  assert.equal(egress.publishPassIds().has(accountId), false);
  assert.ok(egress.pausedAccountIds().includes(accountId));
  assert.equal(events("egress.pass_expired").length, 1);
  assert.deepEqual((await probeIntl("US", proxy.readSystem)).resumed, [accountId]);
});

test("ACC-egress-pass-02 无新探测时核对适配器所选线路，旧放行不能领取浏览器平台稿", async (t) => {
  const proxy = fakeProxySettings(t);
  const accountId = add("tiktok");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  const row = queued(accountId);
  let submissions = 0;
  const handler = buildHandlers([{ platform: "tiktok", publish: "web", collect: "none", adapter: {
    publish({ beforeSubmit }) { beforeSubmit(); submissions++; },
  } }], { resolveSubmissionRoute: proxy.select });
  const runner = createRunner({ handlers: handler, readPassSystem: proxy.readSystem, now: () => now });
  proxy.switchTo(54322);
  assert.equal(await runner.tick(), 0);
  assert.equal(submissions, 0);
  assert.equal(egress.publishPassIds().has(accountId), false);
  assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id=?").get(row.runId) }, { state: "queued", attempts: 0 });
  assert.equal(events("egress.pass_expired").length, 1);
});

test("ACC-egress-pass-02 实际选路与授权不符时，即使系统代理未变也不能领取", async (t) => {
  const proxy = fakeProxySettings(t);
  const accountId = add("tiktok");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  queued(accountId);
  const alternate = readSystemProxySync({ platform: "darwin", run: () =>
    "<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 54322\n  HTTPSProxy : 127.0.0.1\n}\n",
  });
  const handlers = buildHandlers([{ platform: "tiktok", publish: "web", collect: "none", adapter: {
    publish() { assert.fail("选线不符时不能进适配器"); },
  } }], {
    resolveSubmissionRoute: ({ salt }) => resolveRoute({ env: {}, system: alternate, hosts: ["www.tiktok.com"], salt }),
  });
  assert.equal(await createRunner({ handlers, readPassSystem: proxy.readSystem, now: () => now }).tick(), 0);
  assert.equal(events("egress.pass_expired").length, 1);
});

test("ACC-egress-pass-02 接口平台领取后、写账本前切换代理，提交为零且保留原队列", async (t) => {
  const proxy = fakeProxySettings(t);
  const accountId = add("tiktok-api");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  const row = queued(accountId);
  const ledger = publishSubmissionLedger("tiktok-api");
  let submissions = 0;
  let switched = false;
  const handlers = buildHandlers([{ platform: "tiktok-api", publish: "api", collect: "none", adapter: {
    publish({ route, beforeSubmit }) {
      if (!switched) {
        switched = true;
        proxy.switchTo(54322);
      }
      beforeSubmit();
      const reads = proxy.reads();
      assert.ok(ledger.reserve(row.id, beforeSubmit, route));
      assert.equal(proxy.reads(), reads, "事务内只比对最近一次读到的指纹");
      submissions++;
      return { id: "one", state: "published", visibility: "public", url: "https://example.test/one" };
    },
  } }], { resolveSubmissionRoute: proxy.select });
  const runner = createRunner({ handlers, readPassSystem: proxy.readSystem, now: () => now });
  assert.equal(await runner.tick(), 1);
  assert.equal(submissions, 0);
  assert.equal(ledger.read(row.id), null);
  assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id=?").get(row.runId) }, { state: "queued", attempts: 0 });
  assert.equal(await runner.tick(), 0);
  assert.equal(events("egress.pass_expired").length, 1);
  grantIntl(proxy.readSystem);
  assert.equal(await runner.tick(), 1);
  assert.equal(submissions, 1);
  assert.equal(store.getPublish(row.id).state, "published");
});

test("ACC-egress-pass-01/02 读不出线路会终止已知放行，未知可重授权，仍未知不失效", async (t) => {
  const proxy = fakeProxySettings(t);
  const accountId = add("tiktok");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  const row = queued(accountId);
  proxy.switchTo(null);
  const runner = createRunner({ readPassSystem: proxy.readSystem, now: () => now, handlers: {
    publish() { assert.fail("旧放行失效后不能提交"); },
  } });
  assert.equal(await runner.tick(), 0);
  assert.equal(egress.publishPassIds().has(accountId), false);
  grantIntl(proxy.readSystem);
  const id = egress.publishPassIds().get(accountId);
  await probeIntl(null, proxy.readSystem);
  assert.equal(egress.publishPassIds().get(accountId), id);
  proxy.switchTo(54322);
  assert.equal(await runner.tick(), 0);
  assert.equal(egress.publishPassIds().has(accountId), false);
  assert.equal(events("egress.pass_expired").length, 2);
  assert.equal(store.getPublish(row.id).state, "queued");
});

test("ACC-egress-pass-02 同一配置异步与同步指纹一致，普通队列不读放行线路", async (t) => {
  const proxy = fakeProxySettings(t);
  const lookup = { salt: "release-machine-test-salt", env: {}, hosts: ["www.tiktok.com"] };
  const original = resolveRoute({ ...lookup, system: await proxy.asyncRead() }).fingerprint;
  assert.ok(original);
  assert.equal(resolveRoute({ ...lookup, system: proxy.readSystem() }).fingerprint, original);
  probe(unknown("cn"), us);
  change();
  queued(add("youtube"));
  const reads = proxy.reads();
  const runner = createRunner({ handlers: { publish() {} }, readPassSystem: proxy.readSystem, now: () => now });
  assert.equal(await runner.tick(), 1);
  assert.equal(proxy.reads(), reads);
});

test("ACC-egress-pass-01/02 同组海外网页和接口共用一次放行，任一路线改变都一次失效", async (t) => {
  const proxy = fakeProxySettings(t);
  const browser = add("tiktok");
  const api = add("youtube");
  const otherGroup = store.addGroup({ name: "另一个演示组" }).id;
  const otherApi = store.addAccount({ platform: "youtube", groupId: otherGroup }).id;
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  assert.deepEqual(grantIntl(proxy.readSystem).granted.sort(), [browser, api].sort());
  egress.changePublishPass({
    groupId: otherGroup, line: "intl", action: "grant", readSystem: proxy.readSystem,
    confirmationCode: egress.view({ groupId: otherGroup }).notices[0].publishPass.code,
  });
  change();
  const apiRow = queued(api);
  queued(domestic);
  queued(otherApi);
  const submitted = [];
  const runner = createRunner({ readPassSystem: proxy.readSystem, now: () => now, handlers: {
    publish(run, _budget, { beforeSubmit }) {
      beforeSubmit();
      submitted.push(run.lane);
    },
  } });
  proxy.switchTo(54322);
  assert.equal(await runner.tick(), 2);
  assert.deepEqual(submitted.sort(), [domestic, otherApi].sort());
  const browserRow = queued(browser);
  assert.equal(await runner.tick(), 0);
  for (const { runId } of [apiRow, browserRow]) {
    assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id=?").get(runId) }, { state: "queued", attempts: 0 });
  }
  const expired = events("egress.pass_expired");
  assert.equal(expired.length, 1);
  assert.equal(expired[0].accountCount, 2);
  assert.deepEqual(expired[0].accountIds.sort(), [browser, api].sort());
  assert.equal(notice("intl").publishPass.label, "仍然接着发");
  assert.equal(notice("cn").publishPass.label, "撤销放行");
  grantIntl(proxy.readSystem);
  assert.equal(await runner.tick(), 2);
  assert.deepEqual(submitted.slice(2).sort(), [browser, api].sort());
});

test("ACC-egress-pass-01 同类一个账号登录后可再放行，另一个保留原放行", async (t) => {
  const proxy = fakeProxySettings(t);
  const browser = add("tiktok");
  const api = add("youtube");
  await probeIntl("US", proxy.readSystem);
  await probeIntl("JP", proxy.readSystem);
  await probeIntl(null, proxy.readSystem);
  grantIntl(proxy.readSystem);
  const id = egress.publishPassIds().get(api);
  await egress.recordLogin(browser, { geo: {}, now: ++now, readSystem: proxy.readSystem, log: () => {} });
  assert.equal(egress.publishPassIds().get(api), id);
  assert.equal(egress.publishPassIds().has(browser), false);
  assert.equal(notice("intl").publishPass.label, "仍然接着发");
  assert.match(notice("intl").publishPass.detail, /涉及 1 个账号/);
  assert.deepEqual(grantIntl(proxy.readSystem).granted, [browser]);
  assert.equal(egress.publishPassIds().get(api), id);
  assert.equal(notice("intl").publishPass.label, "撤销放行");
});

const apiTargets = {
  youtube: ["https://www.googleapis.com", "https://oauth2.googleapis.com"],
  "tiktok-api": ["https://open.tiktokapis.com"],
};
const adapterProxyFor = { youtube: youtubeProxyFor, "tiktok-api": tikTokProxyFor };
const localProxy = "http://127.0.0.1:54321";
const newLocalProxy = "http://127.0.0.1:54322";
const credentialProxy = "http://private-operator:private-first@127.0.0.1:54321";

test("ACC-egress-pass-01 两个旧接口适配器的 proxyFor 与放行计算一致", () => {
  const targets = [
    ...Object.values(apiTargets).flat(), "https://uploads.example.test:444", "http://uploads.example.test",
    "https://[::1]", "https://uploads.example.test.",
  ];
  const cases = [
    {},
    { HTTPS_PROXY: localProxy, https_proxy: newLocalProxy, no_proxy: "*" },
    { HTTPS_PROXY: localProxy, https_proxy: newLocalProxy, NO_PROXY: "oauth2.googleapis.com", no_proxy: "*" },
    { https_proxy: credentialProxy, no_proxy: "*.example.test:444, [::1]" },
    { ALL_PROXY: "fallback.test:8080", HTTP_PROXY: "http-proxy.test:80" },
    { HTTPS_PROXY: "http://[broken-first", HTTP_PROXY: newLocalProxy },
    { HTTPS_PROXY: localProxy, NO_PROXY: ".example.test:0444,oauth2.googleapis.com" },
  ];
  for (const env of cases) {
    for (const url of targets) {
      const proxy = legacyApiProxyFor(url, env);
      assert.equal(proxy, youtubeProxyFor(url, env));
      assert.equal(proxy, tikTokProxyFor(url, env));
    }
  }
});

test("ACC-egress-pass-01 Windows 可比对已读取的 PAC 地址和互相冲突的代理设置", () => {
  const settings = (url, enable, flags, proxy = "private-proxy.test:54321") => readSystemProxySync({
    platform: "win32",
    run: (_command, args) => args.includes("DefaultConnectionSettings")
      ? `HKEY_CURRENT_USER\\Connections\n    DefaultConnectionSettings    REG_BINARY    0000000000000000${flags}000000\n`
      : `HKEY_CURRENT_USER\\Internet Settings\n    ProxyEnable    REG_DWORD    ${enable}\n    ProxyServer    REG_SZ    ${proxy}\n    AutoConfigURL    REG_SZ    ${url}\n`,
  });
  const salt = "test-machine-route-salt";
  const read = (system) => publishRouteFingerprints({ env: {}, system, salt }).account("tiktok");
  const before = settings("https://private-pac.test/before", "0x0", "05");
  const after = settings("https://private-pac.test/after", "0x0", "05");
  assert.ok(read(before).legacy);
  assert.notEqual(read(before).legacy, read(after).legacy);
  const inconsistent = settings("", "0x1", "01");
  const changed = settings("", "0x1", "01", "private-proxy.test:54322");
  assert.equal(inconsistent.reason, "inconsistent");
  assert.deepEqual(read(inconsistent).selected, null);
  assert.ok(read(inconsistent).legacy);
  assert.notEqual(read(inconsistent).legacy, read(changed).legacy);
  assert.doesNotMatch(JSON.stringify([before, after, inconsistent, changed, read(before), read(changed)]),
    /private-(?:pac|proxy)\.test|5432[12]/);
});

const pacSettings = (name) => `ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : https://private-pac.test/${name}`;
const socksSettings = (port) => `SOCKSEnable : 1\nSOCKSPort : ${port}\nSOCKSProxy : private-socks.test`;
const privateSystemProxy = (password) => [
  httpsSystemProxy(54321), "HTTPSUser : private-operator", `HTTPSPassword : ${password}`,
].join("\n");
const partialSystemProxy = (port) => [
  httpsSystemProxy(port), "ExceptionsList : <array> {", "0 : passport.bilibili.com", "}",
].join("\n");
const routeCases = [
  { name: "YouTube OAuth 直连", platform: "youtube",
    env: { HTTPS_PROXY: localProxy, NO_PROXY: "oauth2.googleapis.com" }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "YouTube 两个目标都走代理", platform: "youtube",
    env: { HTTPS_PROXY: localProxy }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "YouTube 上传会话的 NO_PROXY", platform: "youtube",
    env: { HTTPS_PROXY: localProxy }, changedEnv: { NO_PROXY: "uploads.example.test" } },
  { name: "YouTube 损坏的接口地址", platform: "youtube",
    env: { YOUTUBE_API_BASE: "https://[invalid-before" }, changedEnv: { YOUTUBE_API_BASE: "https://[invalid-after" } },
  { name: "TikTok API 大写优先", platform: "tiktok-api",
    env: { HTTPS_PROXY: localProxy, https_proxy: "http://ignored.test:8080" }, changedEnv: { HTTPS_PROXY: newLocalProxy },
    unchangedEnv: { https_proxy: "http://ignored.test:8081" } },
  { name: "TikTok API 认证代理只改端口", platform: "tiktok-api",
    env: { HTTPS_PROXY: credentialProxy }, changedEnv: { HTTPS_PROXY: credentialProxy.replace("54321", "54322") } },
  { name: "TikTok API 认证代理只改密码", platform: "tiktok-api",
    env: { HTTPS_PROXY: credentialProxy }, changedEnv: { HTTPS_PROXY: credentialProxy.replace("private-first", "private-second") } },
  { name: "TikTok API 只配 ALL_PROXY", platform: "tiktok-api",
    env: { ALL_PROXY: localProxy }, changedEnv: { ALL_PROXY: newLocalProxy } },
  { name: "TikTok API 代理地址写坏", platform: "tiktok-api",
    env: { HTTPS_PROXY: "http://[broken-first" }, changedEnv: { HTTPS_PROXY: "http://[broken-second" } },
  { name: "TikTok 网页 PAC", platform: "tiktok", system: pacSettings("first"), changedSystem: pacSettings("second") },
  { name: "TikTok 网页 SOCKS", platform: "tiktok", system: socksSettings(54321), changedSystem: socksSettings(54322) },
  { name: "TikTok 网页自动检测", platform: "tiktok",
    system: "ProxyAutoDiscoveryEnable : 0", changedSystem: "ProxyAutoDiscoveryEnable : 1" },
  { name: "TikTok 网页系统代理带认证", platform: "tiktok",
    system: privateSystemProxy("private-first"), changedSystem: privateSystemProxy("private-second") },
  { name: "biliup 例外只命中登录主机", platform: "bilibili",
    system: partialSystemProxy(54321), changedSystem: partialSystemProxy(54322) },
  { name: "biliup 冲突只改环境变量", platform: "bilibili", system: httpsSystemProxy(54323),
    env: { HTTPS_PROXY: localProxy }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "biliup 冲突只改系统设置", platform: "bilibili", system: httpsSystemProxy(54323),
    env: { HTTPS_PROXY: localProxy }, changedSystem: httpsSystemProxy(54322) },
];

for (const { name, platform, env, system, changedEnv, changedSystem, unchangedEnv } of routeCases) {
  for (const phase of ["probeNow", "claim", "beforeSubmit"]) {
    for (const changed of [false, true]) {
      test(`ACC-egress-pass-01/02 ${name} ${phase} ${changed ? "变更" : "走法相同"}`, async (t) => {
        const proxy = fakeProxySettings(t);
        const accountId = add(platform);
        const line = egress.lineOf(platform);
        const initialCountry = line === "intl" ? "US" : "CN";
        const logs = [];
        const recheck = (country) => egress.probeNow({
          readSystem: proxy.readSystem, lines: egress.LINES.filter(({ key }) => key === line),
          getText: async () => line === "intl" ? "8.8.8.8" : '{"code":0,"data":{"addr":"8.8.8.8"}}',
          geo: { city: { lookup: () => country ? { country: { iso_code: country } } : null } },
          log: (message) => logs.push(message),
        });
        Object.assign(process.env, env);
        proxy.setSystem(system);
        await recheck(initialCountry);
        await recheck("JP");
        const before = (await recheck(null)).result.lines[0];
        assert.equal(before.ip, "8.8.8.8");
        egress.changePublishPass({
          groupId: group, line, action: "grant", confirmationCode: notice(line).publishPass.code, readSystem: proxy.readSystem,
        });
        const passId = egress.publishPassIds().get(accountId);
        assert.ok(passId);
        const row = queued(accountId);
        const applySettings = () => {
          Object.assign(process.env, changed ? changedEnv : unchangedEnv);
          proxy.setSystem(changed ? changedSystem ?? system : system);
        };
        let submissions = 0;
        const targets = apiTargets[platform];
        const liveProxyChoices = () => targets?.map((target) => adapterProxyFor[platform](target));
        const initialProxyChoices = liveProxyChoices();
        const handlers = buildHandlers([{
          platform, publish: targets ? "api" : "web", collect: "none", adapter: {
            publish({ beforeSubmit }) {
              if (phase === "beforeSubmit") applySettings();
              beforeSubmit();
              assert.deepEqual(liveProxyChoices(), initialProxyChoices);
              submissions++;
              return { id: "fake-submission", state: "published", visibility: "public", url: "https://example.test/one" };
            },
          },
        }]);
        const runner = createRunner({ handlers, readPassSystem: proxy.readSystem, now: () => now });
        if (phase !== "beforeSubmit") applySettings();
        if (phase === "probeNow") {
          const after = (await recheck(null)).result.lines[0];
          assert.equal(after.ip, before.ip);
          assert.equal(egress.publishPassIds().get(accountId), changed ? undefined : passId);
        }
        assert.equal(await runner.tick(), changed && phase !== "beforeSubmit" ? 0 : 1);
        assert.equal(submissions, changed ? 0 : 1);
        assert.equal(store.getPublish(row.id).state, changed ? "queued" : "published");
        assert.ok(egress.pausedAccountIds().includes(accountId));
        assert.equal(egress.publishPassIds().get(accountId), changed ? undefined : passId);
        const expired = events("egress.pass_expired");
        assert.equal(expired.length, changed ? 1 : 0);
        if (changed) {
          assert.equal(expired[0].reason, "route_changed");
          assert.ok(expired[0].accountIds.includes(accountId));
          assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id=?").get(row.runId) }, { state: "queued", attempts: 0 });
          assert.equal(await runner.tick(), 0);
        }
        assert.doesNotMatch(JSON.stringify([view(), expired, logs]),
          /127\.0\.0\.1|5432[123]|ignored\.test|private-(?:operator|first|second|pac|socks)|broken-first|broken-second/);
      });
    }
  }
}

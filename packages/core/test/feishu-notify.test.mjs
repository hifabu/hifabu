// #311 往飞书发什么：三类开关、不用飞书、发送失败的留痕。通道是注入的假对象，不碰飞书和网络。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-fsnotify-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { deliverPending, feishuState, humanizeCardError } = await import("../src/notify.mjs");
const { cardKindOf } = await import("../src/cards.mjs");
const { notifyRoute, buildToday } = await import("../src/overview.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");

const db = () => core.open();
const BINDING = { external_user_id: "ou_owner" };
const TOKEN_URL = "https://accounts.feishu.cn/oauth/v3/token";
const DNS_FAILURE = `API call failed: Post "${TOKEN_URL}": dial tcp: lookup accounts.feishu.cn: no such host`;
const NETWORK_REASON = "发布机连不上飞书，可能是网络断了";
const channel = (fail = null) => {
  const sent = [];
  return { channel: "feishu", sent, async send(p) { if (fail) throw new Error(fail); sent.push(p); return { messageId: `om_${sent.length}` }; } };
};
let n = 0;

function seedPublish() {
  const k = ++n;
  db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES (?,?,?,?)").run(`fa${k}`, "tiktok", `@h${k}`, Date.now());
  db().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?,?,?,?)").run(`fw${k}`, `第 ${k} 条`, "/tmp/a.mp4", Date.now());
  db().prepare("INSERT INTO publish (id, work_id, account_id, state, created_at, updated_at) VALUES (?,?,?,'failed',?,?)").run(`fp${k}`, `fw${k}`, `fa${k}`, Date.now(), Date.now());
  return core.emit({ type: "publish.failed", severity: "warn", publishId: `fp${k}`, payload: { code: "flaky_ui" }, dedupeKey: `fs:${k}` });
}
function seedAwaiting() {
  const k = ++n;
  db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES (?,?,?,?)").run(`fa${k}`, "tiktok", `@h${k}`, Date.now());
  db().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?,?,?,?)").run(`fw${k}`, `新作品 ${k}`, "/tmp/a.mp4", Date.now());
  db().prepare("INSERT INTO publish (id, work_id, account_id, state, created_at, updated_at) VALUES (?,?,?,'pending_confirm',?,?)").run(`fp${k}`, `fw${k}`, `fa${k}`, Date.now(), Date.now());
  return { workId: `fw${k}`, publishId: `fp${k}`, eventId: core.emit({ type: "work.awaiting_confirm", payload: { workId: `fw${k}` }, dedupeKey: `fsw:${k}` }) };
}

before(() => core.migrate());
beforeEach(() => {
  db().exec("DELETE FROM delivery; DELETE FROM event; DELETE FROM channel_binding; DELETE FROM meta WHERE key LIKE 'feishu.%'; DELETE FROM publish; DELETE FROM work; DELETE FROM account;");
});

test("三类：确认 / 出问题 / 每天的结果，各归各的", () => {
  assert.equal(cardKindOf("work.awaiting_confirm"), "confirm");
  assert.equal(cardKindOf("digest.daily"), "daily");
  for (const t of ["publish.failed", "account.expired", "system.dead", "collect.degraded"]) assert.equal(cardKindOf(t), "issue");
});

test("关掉「要你确认的」：新作品卡片不发，别的照发；确认只能在网页上（ACC-v3-feishu-04）", async () => {
  const a = seedAwaiting();
  const p = seedPublish();
  const h = createCoreHandlers({ adapters: [], log: () => {} });
  h["channel.settings"]({ confirm: false });
  const ch = channel();
  await deliverPending({ channel: ch, binding: BINDING, now: Date.now() + 60e3 });
  assert.equal(ch.sent.length, 1, "只发出了出问题的那张");
  assert.match(JSON.stringify(ch.sent[0].card), /发布失败/);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(a.eventId).state, "skipped");
  assert.ok(p);

  // 没有人确认，一条都不会发：平台稿还停在待确认，今天页照常列出
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(a.publishId).state, "pending_confirm");
  const today = buildToday({});
  assert.ok(today.awaiting.some((w) => w.workId === a.workId), "今天页照常列出要你确认的");
  assert.equal(today.notify.why, "none", "没配对时今天页不写飞书的说明");
});

test("不用飞书：一张卡片都不发，今天页写明只在网页上", async () => {
  const a = seedAwaiting();
  seedPublish();
  store.bindChannel("feishu", "ou_owner");
  const h = createCoreHandlers({ adapters: [], log: () => {} });
  store.patchFeishuSettings({ off: true });
  const ch = channel();
  const res = await deliverPending({ channel: ch, binding: BINDING, now: Date.now() + 60e3 });
  assert.equal(res.skipped, "off");
  assert.equal(ch.sent.length, 0);
  assert.equal(notifyRoute().why, "off");
  assert.ok(buildToday({}).awaiting.some((w) => w.workId === a.workId));
  assert.equal(db().prepare("SELECT state FROM publish WHERE id=?").get(a.publishId).state, "pending_confirm");
  assert.ok(h);
});

test("卡片发送失败：记下人话原因、留一条事件（只一条）、今天页说明；送到一张就清掉（ACC-v3-feishu-05）", async () => {
  store.bindChannel("feishu", "ou_owner");
  seedPublish();
  seedPublish();
  const bad = channel("bot has been disabled");
  await deliverPending({ channel: bad, binding: BINDING });
  const d = store.getFeishuDelivery();
  assert.match(d.failure.reason, /机器人被停用或删除/);
  assert.equal(db().prepare("SELECT COUNT(*) c FROM event WHERE type='channel.card_failed'").get().c, 1, "连着失败只记一条事件");
  assert.deepEqual({ why: notifyRoute().why }, { why: "failed" });
  assert.equal(feishuState({ bound: true, configured: true, authorized: true, subscribed: true, failure: d.failure }), "bad");

  const ok = channel();
  await deliverPending({ channel: ok, binding: BINDING, now: Date.now() + 120e3 });
  assert.equal(ok.sent.length, 2);
  assert.equal(store.getFeishuDelivery().failure, null);
  assert.equal(notifyRoute().why, null);
});

test("失败原因翻成人话，不泄露长串标识", () => {
  assert.match(humanizeCardError("spawn lark-cli ENOENT"), /飞书组件找不到/);
  assert.match(humanizeCardError("spawn /tmp/network/lark-cli ENOENT"), /飞书组件找不到/);
  assert.match(humanizeCardError("getaddrinfo ENOTFOUND open.feishu.cn"), /网络/);
  assert.match(humanizeCardError("token expired 99991663"), /授权失效/);
  const odd = humanizeCardError(`weird ${"A1b2".repeat(20)}`);
  assert.ok(!/A1b2A1b2A1b2A1b2A1b2A1b2A1b2A1b2/.test(odd));
});

test("ACC-v3-feishu-13 网络错误优先，授权规则忽略 URL 并保留真实授权错误", () => {
  assert.equal(humanizeCardError(DNS_FAILURE), NETWORK_REASON);
  for (const detail of [
    "no such host", "dial tcp", "lookup accounts.feishu.cn", "i/o timeout",
    "connection refused", "connection reset", "EAI_AGAIN", "proxyconnect", "TLS handshake timeout",
  ]) {
    assert.equal(humanizeCardError(`Post "${TOKEN_URL}": ${detail}`), NETWORK_REASON, detail);
  }
  assert.equal(humanizeCardError("99991663: dial tcp: connection refused"), NETWORK_REASON);
  assert.match(humanizeCardError(`Post ${TOKEN_URL}: unexpected response`), /^飞书拒收了这张卡片/);
  for (const detail of ["99991663", "invalid access token"]) {
    assert.equal(humanizeCardError(`Post "${TOKEN_URL}": ${detail}`), "飞书授权失效了");
  }
});

test("ACC-v3-feishu-13 通知渲染真实投递失败的原因，网络故障等自动重发，授权失效可重新接", async () => {
  const html = readFileSync(new URL("../../web/public/system.html", import.meta.url), "utf8");
  const renderNotify = html.match(/  function tabNotify\(\) \{[\s\S]*?\n  \}/)[0];
  const render = (failure) => vm.runInNewContext(`${renderNotify}; tabNotify();`, {
    ui: { fs: { state: feishuState({ bound: true, subscribed: true, failure }), failure } },
    esc: String,
    whenText: () => "刚才",
    B: (attrs, title) => `<button ${attrs}>${title}</button>`,
  });

  seedPublish();
  const now = Date.now();
  await deliverPending({ channel: channel(DNS_FAILURE), binding: BINDING, now });
  const network = render(store.getFeishuDelivery().failure);
  assert.match(network, /发布机连不上飞书，可能是网络断了/);
  assert.match(network, /网络恢复后会自动重发，不用重新接/);
  assert.doesNotMatch(network, /data-fs="connect"/);

  await deliverPending({ channel: channel("invalid access token"), binding: BINDING, now: now + 61e3 });
  const auth = render(store.getFeishuDelivery().failure);
  assert.match(auth, /飞书授权失效了/);
  assert.match(auth, /<button data-fs="connect">重新接<\/button>/);
  assert.doesNotMatch(auth, /自动重发/);
});

test("状态词表：每个状态都能由事实推出来", () => {
  const base = { installed: true };
  assert.equal(feishuState({ installed: false }), "missing");
  assert.equal(feishuState({ installed: false, skipped: true }), "off");
  assert.equal(feishuState({ ...base }), "none");
  assert.equal(feishuState({ ...base, creating: true }), "qr");
  assert.equal(feishuState({ ...base, configured: true }), "qr");
  assert.equal(feishuState({ ...base, configured: true, authorized: true, bound: true, subscribed: false }), "sub");
  assert.equal(feishuState({ ...base, configured: true, authorized: true, bound: true, subscribed: null }), "sub");
  assert.equal(feishuState({ ...base, bound: true, subscribed: true }), "ok");
  assert.equal(feishuState({ ...base, bound: true, subscribed: true, failure: { reason: "x" } }), "bad");
  assert.equal(feishuState({ ...base, bound: true, subscribed: true, failure: { reason: "x" }, creating: true }), "qr", "重新接的时候不停在红色");
});

test("channel.settings / channel.unbind：改了留事件；断开后记成不用飞书", () => {
  const h = createCoreHandlers({ adapters: [], log: () => {} });
  store.bindChannel("feishu", "ou_owner");
  assert.deepEqual(h["channel.settings"]({}).kinds, { confirm: true, issue: true, daily: true });
  const r = h["channel.settings"]({ confirm: false, daily: false });
  assert.deepEqual(r.kinds, { confirm: false, issue: true, daily: false });
  assert.match(r.next, /只能在网页/);
  assert.equal(db().prepare("SELECT COUNT(*) c FROM event WHERE type='channel.settings_changed'").get().c, 1);
  const d = h["channel.unbind"]();
  assert.equal(d.removed, 1);
  assert.equal(store.getBinding("feishu"), null);
  assert.equal(store.getFeishuSettings().off, true);
  assert.equal(db().prepare("SELECT COUNT(*) c FROM event WHERE type='channel.disconnected'").get().c, 1);
});

test("ACC-xhs-verify-02 飞书只投递仍在等待的扫码事件，每次等待成功投递一次", async () => {
  const { XHS_VERIFICATION_MESSAGE } = await import("../src/events.mjs");
  const now = Date.now();
  const waiting = (expiresAt = now + 600e3) => {
    const { publishId } = seedAwaiting();
    db().prepare("UPDATE publish SET state='auto_running' WHERE id=?").run(publishId);
    const eventId = core.emit({
      type: "publish.verification_waiting", severity: "warn", publishId,
      payload: { message: XHS_VERIFICATION_MESSAGE, expiresAt },
    });
    return { publishId, eventId };
  };
  const current = waiting();
  const scanned = waiting();
  const expired = waiting(now - 1);
  const ended = waiting();
  core.emit({ type: "publish.verification_ended", publishId: scanned.publishId });
  db().prepare("UPDATE publish SET state='published' WHERE id=?").run(ended.publishId);

  const first = channel("offline");
  await deliverPending({ channel: first, binding: BINDING, now });
  const retry = channel();
  await deliverPending({ channel: retry, binding: BINDING, now: now + 61e3 });
  await deliverPending({ channel: retry, binding: BINDING, now: now + 62e3 });

  assert.equal(retry.sent.length, 1);
  assert.equal(retry.sent[0].idempotencyKey, `event:${current.eventId}`);
  assert.ok(JSON.stringify(retry.sent[0].card).includes(XHS_VERIFICATION_MESSAGE));
  assert.ok(retry.sent[0].card.elements.every((element) => element.tag !== "action"));
  for (const { eventId } of [scanned, expired, ended]) {
    assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(eventId).state, "skipped");
  }
});

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function retryOutbox(failures) {
  const calls = [];
  const bound = () => store.getBinding("feishu");
  let authorized = false;
  store.bindChannel("feishu", "ou_owner");
  const ch = {
    channel: "feishu",
    async status() { return { bot: { status: authorized ? "ready" : "expired" } }; },
    async send(payload) {
      calls.push(payload);
      const deliveryFailure = failures.shift();
      if (deliveryFailure instanceof Error) throw deliveryFailure;
      if (deliveryFailure) throw Object.assign(new Error(deliveryFailure), { deliveryFailure });
      return { messageId: `om_${calls.length}` };
    },
  };
  return {
    calls,
    authorizationRestored() { authorized = true; },
    tick: (now, options) => deliverPending({ channel: ch, binding: bound(), now, ...options }),
  };
}

test("ACC-limit-02 六次明确失败后继续补发，重开库也按累计次数退避", async () => {
  const eventId = seedPublish();
  const startedAt = Date.now();
  const failures = Array(6).fill("rejected");
  const outbox = retryOutbox(failures);
  let at = startedAt;
  await outbox.tick(at);
  for (const [i, gap] of [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 2 * HOUR, 2 * HOUR].entries()) {
    at += gap;
    if (i === 2) {
      const run = `
        import { deliverPending } from ${JSON.stringify(import.meta.resolve("../src/notify.mjs"))};
        import { getBinding } from ${JSON.stringify(import.meta.resolve("../src/store.mjs"))};
        const calls = [];
        const channel = { channel: "feishu", async send(payload) {
          calls.push(payload);
          throw Object.assign(new Error("明确失败"), { deliveryFailure: "rejected" });
        } };
        await deliverPending({ channel, binding: getBinding("feishu"), now: ${at - 1} });
        const beforeDue = calls.length;
        await deliverPending({ channel, binding: getBinding("feishu"), now: ${at} });
        console.log(JSON.stringify({ beforeDue, calls }));
      `;
      const restarted = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", run], { encoding: "utf8" }));
      assert.equal(restarted.beforeDue, 0);
      outbox.calls.push(...restarted.calls);
      // The child process consumed the third retry failure instead of the in-process fake.
      failures.shift();
    } else {
      await outbox.tick(at - 1);
      assert.equal(outbox.calls.length, i + 1);
      await outbox.tick(at);
    }
    assert.equal(outbox.calls.length, i + 2);
  }
  assert.deepEqual(new Set(outbox.calls.map((call) => call.idempotencyKey)), new Set([`event:${eventId}`]));
  assert.deepEqual({ ...db().prepare("SELECT state, attempted FROM delivery WHERE event_id=?").get(eventId) },
    { state: "sent", attempted: 7 });
});

test("ACC-limit-02 补发前检查最新状态和文案，已处理和超过七天的通知不补发", async () => {
  const events = [seedPublish(), seedPublish(), seedPublish()];
  const now = Date.now();
  const outbox = retryOutbox(Array(3).fill("rejected"));
  await outbox.tick(now);
  const [{ publish_id: done }, { publish_id: changed }] = events.map((id) => db().prepare("SELECT publish_id FROM event WHERE id=?").get(id));
  core.transitionPublish(done, "queued", { reason: "operator_retry" });
  db().prepare("UPDATE publish SET error_code='platform_reject', error_message='新失败原因', overrides_json=? WHERE id=?").run(JSON.stringify({ title: "最新标题" }), changed);
  db().prepare("UPDATE event SET created_at=? WHERE id=?").run(now - 7 * DAY, events[2]);
  await outbox.tick(now + MINUTE);
  assert.equal(outbox.calls.length, 4);
  assert.match(JSON.stringify(outbox.calls.at(-1).card), /最新标题/);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(events[0]).state, "skipped");
});

test("ACC-limit-02 飞书授权失效时停发，恢复后的第一轮立即补发", async () => {
  const offline = seedPublish();
  seedPublish();
  const now = Date.now();
  db().prepare("UPDATE event SET created_at=? WHERE id=?").run(now - 1000, offline);
  const outbox = retryOutbox(["rejected", "authorization"]);
  await outbox.tick(now);
  assert.equal(outbox.calls.length, 2);
  seedPublish();
  core.close();
  await outbox.tick(now + 5e3);
  assert.equal(outbox.calls.length, 2, "授权未恢复时连新通知也暂停");
  outbox.authorizationRestored();
  const result = await outbox.tick(now + 10e3, { limit: 1 });
  assert.equal(result.sent, 1, "连断网后在退避的通知也立刻补发");
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(offline).state, "sent");
  core.close();
  assert.equal((await outbox.tick(now + 15e3, { limit: 1 })).sent, 1, "重启后也不用等授权失败的退避");
  assert.equal((await outbox.tick(now + 20e3)).sent, 1);
  assert.equal(store.getFeishuDelivery().failure, null);
});

test("ACC-limit-02 状态始终已接通但发送报授权失效，每五秒检查仍按退避发送并计次", async () => {
  const eventId = seedPublish();
  const now = Date.now();
  const outbox = retryOutbox(Array(6).fill("authorization"));
  outbox.authorizationRestored();
  const at = [];
  for (let offset = 0; offset < 10 * MINUTE; offset += 5e3) {
    const before = outbox.calls.length;
    await outbox.tick(now + offset);
    if (outbox.calls.length > before) at.push(offset);
  }
  assert.deepEqual(at, [0, MINUTE, 6 * MINUTE]);
  assert.equal(db().prepare("SELECT attempted FROM delivery WHERE event_id=?").get(eventId).attempted, 3);
  await outbox.tick(now + 36 * MINUTE);
  await outbox.tick(now + 36 * MINUTE + 2 * HOUR - 1);
  assert.equal(outbox.calls.length, 4);
  await outbox.tick(now + 36 * MINUTE + 2 * HOUR);
  assert.equal(outbox.calls.length, 5);
  assert.equal(db().prepare("SELECT attempted FROM delivery WHERE event_id=?").get(eventId).attempted, 5);
});

test("ACC-limit-02 首次结果不明，换号时仍断网，恢复后沿用新编号继续发出", async () => {
  const eventId = seedPublish();
  const now = Date.now();
  const outbox = retryOutbox(["unknown", ...Array(4).fill("rejected")]);
  const rotatedAt = 36 * MINUTE + 2 * HOUR;
  for (const offset of [0, MINUTE, 6 * MINUTE, 36 * MINUTE, rotatedAt]) await outbox.tick(now + offset);
  assert.deepEqual(outbox.calls.map(({ idempotencyKey }) => idempotencyKey),
    [...Array(4).fill(`event:${eventId}`), `again:${eventId}`]);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(eventId).state, "failed");
  core.close();
  assert.equal((await outbox.tick(now + 3 * HOUR)).sent, 0, "断网三小时恢复后仍沿用退避");
  assert.equal((await outbox.tick(now + rotatedAt + 2 * HOUR)).sent, 1);
  assert.equal(outbox.calls.at(-1).idempotencyKey, `again:${eventId}`);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(eventId).state, "sent");
});

test("ACC-limit-02 dial tcp 超时一整天后，连通时仍按原编号补发", async () => {
  const eventId = seedPublish();
  const now = Date.now();
  // 与 channel-feishu 的 send 分类测试使用同一个明确失败。
  const timeout = Object.assign(new Error("dial tcp 203.0.113.1:443: i/o timeout"), { deliveryFailure: "rejected" });
  const outbox = retryOutbox(Array(15).fill(timeout));
  for (const offset of [0, MINUTE, 6 * MINUTE, 36 * MINUTE, ...Array.from({ length: 11 }, (_, i) => (36 * MINUTE) + (i + 1) * 2 * HOUR)]) {
    assert.equal((await outbox.tick(now + offset)).sent, 0);
  }
  assert.equal((await outbox.tick(now + DAY)).sent, 0, "恢复时仍遵守发送间隔");
  assert.equal((await outbox.tick(now + 36 * MINUTE + 24 * HOUR)).sent, 1);
  assert.equal(outbox.calls.length, 16);
  assert.deepEqual(new Set(outbox.calls.map(({ idempotencyKey }) => idempotencyKey)), new Set([`event:${eventId}`]));
});

test("ACC-limit-02 一小时内的不明结果沿用原编号，超出后只再补发一次", async () => {
  const eventId = seedPublish();
  const now = Date.now();
  const outbox = retryOutbox(Array(5).fill("unknown"));
  for (const offset of [0, MINUTE, 6 * MINUTE, 36 * MINUTE]) await outbox.tick(now + offset);
  assert.deepEqual(outbox.calls.map((call) => call.idempotencyKey), Array(4).fill(`event:${eventId}`));
  core.close();
  await outbox.tick(now + 36 * MINUTE + 2 * HOUR);
  assert.notEqual(outbox.calls[4].idempotencyKey, outbox.calls[0].idempotencyKey);
  assert.equal(outbox.calls[4].card.elements.find((el) => el.tag === "action").actions[0].value.key,
    outbox.calls[0].card.elements.find((el) => el.tag === "action").actions[0].value.key);
  await outbox.tick(now + 2 * DAY);
  assert.equal(outbox.calls.length, 5);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(eventId).state, "uncertain");
});

test("ACC-limit-02 旧版本已试满三次的通知会补发，换绑隔离失败及未投递的通知", async () => {
  const legacy = seedPublish();
  const now = Date.now();
  const outbox = retryOutbox([]);
  db().prepare("INSERT INTO delivery (id, event_id, channel, state, attempted, sent_at) VALUES ('legacy', ?, 'feishu', 'failed', 3, ?)")
    .run(legacy, now - HOUR);
  await outbox.tick(now);
  assert.equal(outbox.calls.length, 1);
  assert.equal(db().prepare("SELECT attempted FROM delivery WHERE id='legacy'").get().attempted, 4);
  assert.equal((await outbox.tick(now + MINUTE)).sent, 0);

  const failed = seedPublish();
  db().prepare("INSERT INTO delivery (id, event_id, channel, state, attempted, sent_at) VALUES ('old-owner', ?, 'feishu', 'failed', 3, ?)")
    .run(failed, now);
  seedPublish();
  store.bindChannel("feishu", "ou_new_owner");
  seedPublish();
  await outbox.tick(now + HOUR);
  assert.deepEqual(outbox.calls.map((call) => call.openId), ["ou_owner", "ou_new_owner"]);
  store.bindChannel("feishu", "ou_owner");
  assert.equal((await outbox.tick(now + 2 * HOUR)).sent, 0, "换回旧人也不复活旧投递");
});

function legacyTwoBindings(now, { firstAge = 30 * DAY, secondAge = 20 * DAY } = {}) {
  db().prepare("INSERT INTO channel_binding (id, channel, external_user_id, paired_at) VALUES (?,?,?,?)")
    .run("bind_legacy_a", "feishu", "ou_owner_a", now - firstAge);
  db().prepare("INSERT INTO channel_binding (id, channel, external_user_id, paired_at) VALUES (?,?,?,?)")
    .run("bind_legacy_b", "feishu", "ou_owner_b", now - secondAge);
}

function fakeFeishuOutbox(failures) {
  const calls = [];
  let authorized = false;
  const ch = {
    channel: "feishu",
    async status() { return { bot: { status: authorized ? "ready" : "expired" } }; },
    async send(payload) {
      calls.push(payload);
      const deliveryFailure = failures.shift();
      if (deliveryFailure instanceof Error) throw deliveryFailure;
      if (deliveryFailure) throw Object.assign(new Error(deliveryFailure), { deliveryFailure });
      return { messageId: `om_${calls.length}` };
    },
  };
  return {
    calls,
    authorizationRestored() { authorized = true; },
    tick: (now, options) => deliverPending({ channel: ch, binding: store.getBinding("feishu"), now, ...options }),
  };
}

test("ACC-limit-02 旧库两条绑定：当前绑定人重新接通及连续重接两次后，授权暂停的通知立即补发一次", async () => {
  const now = Date.now();
  legacyTwoBindings(now, { firstAge: 30 * DAY, secondAge: 20 * DAY });
  const authEvent = seedPublish();
  const outbox = fakeFeishuOutbox(["authorization"]);

  await outbox.tick(now);
  assert.equal(outbox.calls.length, 1);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(authEvent).state, "failed");

  store.bindChannel("feishu", "ou_owner_b");
  assert.equal((await outbox.tick(now + 5e3)).sent, 1, "同一个人重新接通后立刻补发一次");
  assert.equal(outbox.calls.length, 2);
  assert.equal(outbox.calls[1].idempotencyKey, `event:${authEvent}`);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(authEvent).state, "sent");
  assert.equal((await outbox.tick(now + 10 * HOUR)).sent, 0, "补发一次后不再重复发送");

  // 连续重新接通两次，授权暂停期间新产生的待发通知仍然补发一次。
  const secondAuth = seedPublish();
  const again = fakeFeishuOutbox(["authorization"]);
  await again.tick(now + 10 * HOUR + MINUTE);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(secondAuth).state, "failed");
  store.bindChannel("feishu", "ou_owner_b");
  store.bindChannel("feishu", "ou_owner_b");
  assert.equal((await again.tick(now + 10 * HOUR + MINUTE + 5e3)).sent, 1);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(secondAuth).state, "sent");
});

test("ACC-limit-02 旧库两条绑定：同一个人连续重接两次，断网退避和授权暂停的待发都补发，换人前的旧通知仍不补发", async () => {
  const now = Date.now();
  // 换人前的旧事件在 7 天窗口内，只靠分界排除，不靠过期时间兜底。
  const priorOwnerEvent = seedPublish();
  db().prepare("UPDATE event SET created_at=? WHERE id=?").run(now - 4 * DAY, priorOwnerEvent);
  legacyTwoBindings(now, { firstAge: 5 * DAY, secondAge: 3 * DAY });

  const backoffEvent = seedPublish();
  const authEvent = seedPublish();
  db().prepare("UPDATE event SET created_at=? WHERE id=?").run(now - 1000, backoffEvent);
  db().prepare("UPDATE event SET created_at=? WHERE id=?").run(now, authEvent);

  const outbox = fakeFeishuOutbox(["rejected", "authorization"]);
  await outbox.tick(now);
  assert.deepEqual(outbox.calls.map((c) => c.idempotencyKey), [`event:${backoffEvent}`, `event:${authEvent}`]);
  assert.equal(db().prepare("SELECT 1 FROM delivery WHERE event_id=?").get(priorOwnerEvent), undefined);

  store.bindChannel("feishu", "ou_owner_b");
  store.bindChannel("feishu", "ou_owner_b");
  const resumed = await outbox.tick(now + 5e3);
  assert.equal(resumed.sent, 2, "授权暂停和断网退避两条都应补发");
  assert.deepEqual(outbox.calls.slice(2).map((c) => c.idempotencyKey), [`event:${backoffEvent}`, `event:${authEvent}`]);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(backoffEvent).state, "sent");
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(authEvent).state, "sent");
  assert.equal(db().prepare("SELECT 1 FROM delivery WHERE event_id=?").get(priorOwnerEvent), undefined, "换人前的旧通知仍然不补发");
  assert.equal((await outbox.tick(now + 10 * HOUR)).sent, 0);
});

test("ACC-limit-02 旧库两条绑定：仅断网退避时当前人连续重接两次，到退避时间仍补发一次且不发换人前旧通知", async () => {
  const now = Date.now();
  const priorOwnerEvent = seedPublish();
  db().prepare("UPDATE event SET created_at=? WHERE id=?").run(now - 4 * DAY, priorOwnerEvent);
  legacyTwoBindings(now, { firstAge: 5 * DAY, secondAge: 3 * DAY });

  const backoffEvent = seedPublish();
  const outbox = fakeFeishuOutbox(["rejected"]);
  await outbox.tick(now);
  assert.equal(outbox.calls.length, 1);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(backoffEvent).state, "failed");

  store.bindChannel("feishu", "ou_owner_b");
  store.bindChannel("feishu", "ou_owner_b");

  assert.equal((await outbox.tick(now + MINUTE - 1)).sent, 0, "未到退避时间不提前重发");
  assert.equal((await outbox.tick(now + MINUTE)).sent, 1, "到退避时间补发一次");
  assert.equal(outbox.calls[1].idempotencyKey, `event:${backoffEvent}`);
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(backoffEvent).state, "sent");
  assert.equal(db().prepare("SELECT 1 FROM delivery WHERE event_id=?").get(priorOwnerEvent), undefined, "换人前的旧通知仍然不补发");
  assert.equal((await outbox.tick(now + 10 * HOUR)).sent, 0);
});

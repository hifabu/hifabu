// 删除待发稿和整个作品（ACC-delete-01 至 05、07、13，ACC-problems-10，ACC-restore-01）。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { useLegacyPublishTable } from "./old-release.mjs";
import { mockChromeVersion } from "../../adapter-bilibili/test/fixtures/chrome-version.mjs";

process.env.HIFABU_OFFLINE = "1";
const home = mkdtempSync(join(tmpdir(), "vk-del-"));
process.env.HIFABU_HOME = home;
const cliFile = fileURLToPath(new URL("../../cli/src/hifabu.mjs", import.meta.url));
const cli = (...args) => promisify(execFile)(process.execPath, [cliFile, ...args], { env: process.env });

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createStatsPusher } = await import("../src/stats-push.mjs");
const { call } = await import("../../cli/src/client.mjs");
const { createRunner } = await import("../src/runner.mjs");
const { startDaemon } = await import("../src/daemon.mjs");
const { cardCallbackValue, findCommand } = await import("../src/commands.mjs");
const { deliverPending, handleCardEvent } = await import("../src/notify.mjs");
const { ROUTES } = await import("../src/routes.mjs");
const { applyApproval, signApproval } = await import("../src/approval.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { applyPublishError, applyPublishResult, applyTerminalFailure, recordSnapshot, publishClickLedger, publishSubmissionLedger } = await import("../src/publish-flow.mjs");

const { baselineFor, play24hOf } = await import("../src/baseline.mjs");
const { buildBootstrap } = await import("../src/overview.mjs");
const { sweepAccountLists } = await import("../src/scheduler.mjs");
const { takenSlots } = await import("../src/schedule-rules.mjs");

const PLATFORMS = ["bilibili", "xiaohongshu", "douyin", "shipinhao", "youtube", "tiktok", "tiktok-api"];
const handlers = createCoreHandlers({ adapters: PLATFORMS.map((platform) => ({ platform, adapter: { ready: () => null } })), log: () => {} });
const db = () => core.open();
const asset = join(home, "a.mp4");
let seq = 0;

before(() => {
  writeFileSync(asset, "video");
  core.migrate();
});
after(() => {
  core.close();
  rmSync(home, { recursive: true, force: true });
});

function fixture(cuts = ["长片"]) {
  const n = ++seq;
  const groupId = store.addGroup({ name: `删除组 ${n}` }).id;
  const work = store.upsertWork({ title: `作品 ${n}`, source: join(home, `source-${n}`), cuts: cuts.map((title) => ({ title, versions: [{ language: "zh", asset }] })) });
  const cutIds = store.showWork(work.id).cuts.map(({ id }) => id);
  const accounts = {};
  const draft = (platform, { cut = 0, mode = "auto", at = Date.now() + 5 * 3600e3, timeSource = "user" } = {}) => {
    accounts[platform] ??= store.addAccount({ platform, handle: `@${platform}${n}`, groupId }).id;
    return store.createPublish({ workId: work.id, cutId: cutIds[cut], accountId: accounts[platform], mode, timeSource, scheduledAt: at }).id;
  };
  return { groupId, workId: work.id, cutIds, draft, accounts, title: `作品 ${n}` };
}
const row = (id) => store.getPublish(id);
const move = (id, ...states) => { for (const [to, reason = "test"] of states.map((s) => [].concat(s))) core.transitionPublish(id, to, { reason }); };
const events = (type) => db().prepare("SELECT publish_id, payload_json FROM event WHERE type = ? ORDER BY rowid").all(type);
const dump = () => JSON.stringify(["publish", "run", "publish_deletion", "work_deletion", "work", "cut"].map((t) => db().prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const counts = () => Object.fromEntries(["publish", "run", "event"].map((t) => [t, db().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
const previewOf = (publishId) => handlers["publish.delete"]({ publishId });
const remove = (args) => {
  const name = args.workId ? "work.delete" : "publish.delete";
  return handlers[name]({ ...args, version: handlers[name](args).version });
};
const running = (publishId) => db().prepare("UPDATE run SET state = 'running', lease_until = ? WHERE target_id = ?").run(Date.now() + 1e6, publishId);

test("ACC-delete-01 两条命令只在命令表登记一次，只能在本机执行，卡片和远端身份调不了", () => {
  for (const [name, path] of [["publish.delete", "/api/publishes/:publishId/delete"], ["work.delete", "/api/works/:workId/delete"]]) {
    const command = findCommand(name);
    assert.deepEqual([command.remote, command.localOnly, command.permission, command.card, command.audit], [false, true, "local", null, "always"]);
    assert.deepEqual(ROUTES.filter((route) => route.command === name).map(({ method, path }) => [method, path]), [["POST", path]]);
  }
});

test("ACC-delete-01 预览列出要删的、要留下的、不能删的和清单版本，不改任何东西；真正删除留事件", () => {
  const f = fixture(["长片", "短片"]);
  const pending = f.draft("bilibili");
  const sent = f.draft("youtube");
  const boxed = f.draft("douyin", { cut: 1 });
  move(sent, "queued", "auto_running", "published");
  move(boxed, "queued", "draft_running", "draft_pending");
  const before = [dump(), counts()];
  const list = handlers["work.delete"]({ workId: f.workId });
  assert.deepEqual([dump(), counts()], before);
  assert.deepEqual([list.delete, list.keep, list.blocked].map((rows) => rows.map(({ publishId }) => publishId).sort()), [[pending, sent].sort(), [], [boxed]]);
  assert.match(list.version, /^[0-9a-f]{64}$/);
  assert.equal(list.canDelete, false);
  assert.match(list.delete.find(({ publishId }) => publishId === pending).reason, /没有提交/);
  assert.match(previewOf(pending).delete[0].reason, /没有提交/);
  assert.match(list.delete.find(({ publishId }) => publishId === sent).reason, /已经发出去了/);
  assert.match(list.blocked[0].reason, /草稿箱/);
  assert.match(list.blocked[0].nextStep, /草稿箱/);
  assert.match(list.note, /成片文件还在。平台上的作品还在，要撤下请到平台处理/);

  const result = remove({ publishId: pending });
  assert.deepEqual([result.state, result.deleted], ["canceled", [pending]]);
  assert.equal(events("publish.deleted").filter((e) => e.publish_id === pending).length, 1);
  assert.equal(JSON.parse(events("publish.state_changed").findLast((e) => e.publish_id === pending).payload_json).to, "canceled");
});

test("ACC-delete-02 预览后加了新稿、改了状态、被领走、改了内容，都整次拒绝并返回新清单", () => {
  const changes = {
    "加了新稿": (f) => f.draft("xiaohongshu"),
    "状态变了": (_, id) => move(id, "queued"),
    "任务被领走": (_, id) => { move(id, "queued"); core.enqueue({ kind: "publish", targetType: "publish", targetId: id }); running(id); },
    "内容改了": (f) => db().prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?").run(f.cutIds[0]),
    "多了提交记录": (_, id) => publishSubmissionLedger("bilibili").recordPublishClick(id, Date.now()),
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = fixture();
    const id = f.draft("bilibili");
    f.draft("youtube");
    const { version } = handlers["work.delete"]({ workId: f.workId });
    change(f, id);
    const before = dump();
    const rejected = events("work.delete_rejected").length;
    assert.throws(() => handlers["work.delete"]({ workId: f.workId, version }), (err) => {
      assert.equal(err.code, "delete_list_changed", name);
      assert.notEqual(err.current.version, version, name);
      assert.equal(err.current.version, handlers["work.delete"]({ workId: f.workId }).version, name);
      return true;
    });
    assert.equal(dump(), before, `${name}：什么都没删`);
    const trace = events("work.delete_rejected");
    assert.equal(trace.length, rejected + 1);
    assert.equal(JSON.parse(trace.at(-1).payload_json).error_code, "delete_list_changed");
  }
  assert.throws(() => handlers["publish.delete"]({ publishId: fixture().draft("bilibili"), version: "旧的" }), { code: "delete_list_changed" });
});

test("ACC-delete-02 重复同一次删除得到同样的结果，不多记事件", () => {
  const f = fixture();
  const one = f.draft("bilibili");
  f.draft("youtube");
  const single = handlers["publish.delete"]({ publishId: one }).version;
  const first = handlers["publish.delete"]({ publishId: one, version: single });
  const { version } = handlers["work.delete"]({ workId: f.workId });
  const whole = handlers["work.delete"]({ workId: f.workId, version });
  const before = [dump(), counts()];
  assert.deepEqual(handlers["publish.delete"]({ publishId: one, version: single }), first);
  assert.deepEqual(handlers["work.delete"]({ workId: f.workId, version }), whole);
  assert.deepEqual(handlers["publish.delete"]({ publishId: one }), first, "删过的不再给新清单");
  assert.deepEqual([dump(), counts()], before);
});

test("ACC-delete-02 重放被拒绝的删除返回相同清单，证据确有变化才另留拒绝事件", () => {
  const f = fixture();
  const publishId = f.draft("bilibili");
  for (const [command, args] of [["publish.delete", { publishId }], ["work.delete", { workId: f.workId }]]) {
    const rejected = `${command}_rejected`;
    const baseline = events(rejected).length;
    const submit = () => {
      let current;
      assert.throws(() => handlers[command]({ ...args, version: "stale" }), (err) => {
        current = err.current;
        return err.code === "delete_list_changed";
      });
      return current;
    };
    const first = submit();
    assert.equal(events(rejected).length, baseline + 1);
    assert.deepEqual(submit(), first);
    assert.equal(events(rejected).length, baseline + 1);
    db().prepare("UPDATE cut SET rev = rev + 1 WHERE id = ?").run(f.cutIds[0]);
    assert.notEqual(submit().version, first.version);
    assert.equal(events(rejected).length, baseline + 2);
  }
});

test("ACC-delete-02 已有的点击记录变化时也要重新预览", () => {
  const f = fixture();
  const id = f.draft("douyin");
  const safe = f.draft("bilibili");
  const ledger = publishClickLedger("douyin", "抖音");
  const args = { workId: f.workId };
  ledger.recordPublishClick(id, 100);
  const first = handlers["work.delete"](args);
  ledger.clearPublishClick(id);
  ledger.recordPublishClick(id, 200);
  const next = handlers["work.delete"](args);
  assert.deepEqual(first.blocked.map(({ publishId, code }) => [publishId, code]), [[id, "submitted"]]);
  assert.deepEqual(next.blocked, first.blocked);
  assert.notEqual(next.version, first.version);
  const before = dump();
  assert.throws(() => handlers["work.delete"]({ ...args, version: first.version }),
    (err) => err.code === "delete_list_changed" && err.current.version === next.version);
  assert.equal(dump(), before);
  assert.equal(row(safe).state, "pending_confirm");
});

test("ACC-delete-02/07 状态、排队任务、删除记录、事件在一个事务里：中途失败全部退回", () => {
  const f = fixture();
  const ids = [f.draft("bilibili"), f.draft("youtube")];
  move(ids[0], "queued");
  core.enqueue({ kind: "publish", targetType: "publish", targetId: ids[0] });
  const { version } = handlers["work.delete"]({ workId: f.workId });
  const before = dump();
  db().exec("CREATE TEMP TRIGGER fail_work BEFORE INSERT ON main.work_deletion BEGIN SELECT RAISE(ABORT, '磁盘满了'); END;");
  try {
    assert.throws(() => handlers["work.delete"]({ workId: f.workId, version }), /磁盘满了/);
  } finally {
    db().exec("DROP TRIGGER fail_work");
  }
  assert.equal(dump(), before);
  assert.ok(handlers["work.delete"]({ workId: f.workId, version }).workRemoved);
  assert.deepEqual(db().prepare("SELECT DISTINCT state FROM run WHERE target_id = ?").all(ids[0]).map(({ state }) => state), ["canceled"]);
});

/** 真的走一遍核对入口：先问一次，人看过平台再确认没发出去。 */
async function checkedRetry(id, run = handlers) {
  if (row(id).state === "pending_confirm") attempt(id);
  if (row(id).state === "auto_running") applyPublishError(id, new AdapterError("result_unconfirmed", "没确认到结果"));
  assert.equal((await run["publish.retry"]({ publishId: id })).requiresConfirmation, true);
  const result = await run["publish.retry"]({ publishId: id, again: true });
  assert.equal(result.state, "queued");
}

// 每一类不能删的：怎么造出来、应该给什么原因码。
const attempt = (id, ...rest) => move(id, "queued", "auto_running", ...rest);
const UNSAFE = {
  "正在发布": ["bilibili", "publishing", (id) => attempt(id)],
  "正在生成平台草稿": ["douyin", "drafting", (id) => move(id, "queued", "draft_running")],
  "任务已被领走": ["bilibili", "claimed", (id) => { move(id, "queued"); core.enqueue({ kind: "publish", targetType: "publish", targetId: id }); running(id); }],
  "已送到平台草稿箱": ["douyin", "in_draft_box", (id) => move(id, "queued", "draft_running", "draft_pending")],
  "草稿箱里的又收走了": ["douyin", "in_draft_box", (id) => move(id, "queued", "draft_running", "draft_pending", "canceled")],
  "等人处理": ["bilibili", "awaiting_manual", (id) => attempt(id, ["notify_pending", "platform_reject"])],
  "结果不明": ["xiaohongshu", "unconfirmed", (id) => attempt(id, ["notify_pending", "result_unconfirmed"])],
  "结果不明后不发了": ["xiaohongshu", "unconfirmed", (id) => attempt(id, ["notify_pending", "result_unconfirmed"], "canceled")],
  "结果不明后恢复成待确认": ["xiaohongshu", "unconfirmed", (id) => { attempt(id, ["notify_pending", "result_unconfirmed"], "canceled"); handlers["publish.restore"]({ publishId: id }); }],
  "有平台编号": ["bilibili", "platform_receipt", (id) => db().prepare("UPDATE publish SET external_id = 'BV1' WHERE id = ?").run(id)],
  "有平台链接": ["bilibili", "platform_receipt", (id) => db().prepare("UPDATE publish SET external_url = 'https://example.invalid/1' WHERE id = ?").run(id)],
  "有发布时间": ["bilibili", "published", (id) => db().prepare("UPDATE publish SET published_at = 1 WHERE id = ?").run(id)],
  "采集过数据": ["bilibili", "has_snapshot", (id) => db().prepare("INSERT INTO snapshot (id, publish_id, captured_at, source, status, metrics_json) VALUES (?, ?, 1, 'test', 'ok', '{}')").run(`s_${id}`, id)],
  "对应到平台作品": ["bilibili", "linked_post", (id) => db().prepare("INSERT INTO post (id, account_id, external_id, publish_id, first_seen_at, last_seen_at, last_checked_at) VALUES (?, ?, ?, ?, 1, 1, 1)").run(`po_${id}`, row(id).account_id, `x_${id}`, id)],
  "抖音点过发布": ["douyin", "submitted", (id) => publishClickLedger("douyin", "抖音").recordPublishClick(id, Date.now())],
  "视频号点过发布": ["shipinhao", "submitted", (id) => publishClickLedger("shipinhao", "视频号").recordPublishClick(id, Date.now())],
  "B 站提交过": ["bilibili", "submitted", (id) => publishSubmissionLedger("bilibili").recordPublishClick(id, Date.now())],
  "YouTube 提交过": ["youtube", "submitted", (id) => publishSubmissionLedger("youtube").recordPublishClick(id, Date.now())],
  "TikTok 提交过": ["tiktok", "submitted", (id) => publishSubmissionLedger("tiktok").recordPublishClick(id, Date.now())],
  "TikTok 用另一个后端提交过": ["tiktok", "submitted", (id) => publishSubmissionLedger("tiktok-api").recordPublishClick(id, Date.now())],
  "小红书发到一半中断": ["xiaohongshu", "attempted", (id) => {
    attempt(id);
    core.emit({ type: "run.interrupted", severity: "warn", payload: { kind: "publish", target: id } });
    move(id, ["failed", "network_unreachable"]);
  }],
  "生成草稿时超时": ["douyin", "attempted", (id) => move(id, "queued", "draft_running", ["failed", "timeout"])],
  // 错误码不是证据：同一个错误码可能发生在提交前，也可能在提交后。
  "发过，只有素材错误码": ["xiaohongshu", "attempted", (id) => attempt(id, ["failed", "asset_invalid"])],
  "发过，只有超时错误码": ["bilibili", "attempted", (id) => attempt(id, ["failed", "timeout"])],
  "发过，只有登录失效错误码": ["douyin", "attempted", (id) => attempt(id, ["blocked", "auth"])],
  // 平台收下后处理失败，适配器会清掉提交账本。
  "提交账本清掉了": ["tiktok-api", "attempted", (id) => {
    const ledger = publishSubmissionLedger("tiktok-api");
    attempt(id);
    ledger.reject(id, ledger.reserve(id));
    applyPublishError(id, new AdapterError("asset_invalid", "TikTok 处理失败"));
  }],
  "失败后不发了又恢复": ["bilibili", "attempted", (id) => { attempt(id, ["failed", "timeout"], "canceled"); handlers["publish.restore"]({ publishId: id }); }],
  "普通重试过": ["xiaohongshu", "attempted", async (id) => { attempt(id, ["failed", "timeout"]); await handlers["publish.retry"]({ publishId: id }); }],
  "普通重试清掉了点击记录": ["douyin", "attempted", async (id) => {
    const ledger = publishClickLedger("douyin", "抖音");
    const adapter = { ready: () => null, clearPublishClick: ledger.clearPublishClick };
    attempt(id);
    ledger.recordPublishClick(id, Date.now());
    move(id, ["failed", "timeout"]);
    await createCoreHandlers({ adapters: [{ platform: "douyin", adapter }], log: () => {} })["publish.retry"]({ publishId: id });
    assert.equal(ledger.hasPublishClick(id), false);
    assert.equal(row(id).state, "queued");
  }],
  "仅核对了第二次，第一次点击后的超时仍有疑点": ["douyin", "attempted", async (id) => {
    const ledger = publishClickLedger("douyin", "抖音");
    const adapter = { ready: () => null, clearPublishClick: ledger.clearPublishClick };
    const own = createCoreHandlers({ adapters: [{ platform: "douyin", adapter }], log: () => {} });
    attempt(id);
    ledger.recordPublishClick(id, 100);
    applyPublishError(id, new AdapterError("timeout"));
    await own["publish.retry"]({ publishId: id });
    assert.equal(row(id).state, "queued");
    assert.equal(ledger.hasPublishClick(id), false);
    move(id, "auto_running");
    await checkedRetry(id, own);
  }],
  "转给人处理后点了重试": ["bilibili", "awaiting_manual", async (id) => { attempt(id, ["notify_pending", "platform_reject"]); await handlers["publish.retry"]({ publishId: id }); }],
  "链接批准重试过": ["bilibili", "attempted", (id) => { attempt(id, ["failed", "timeout"]); applyApproval(signApproval({ publishId: id }), "retry"); }],
  "等配额重新排队": ["youtube", "attempted", (id) => {
    attempt(id);
    db().prepare("UPDATE publish SET error_code = 'quota' WHERE id = ?").run(id);
    move(id, ["queued", core.WAITING_FOR_QUOTA_RESET]);
  }],
  "恢复后重新确认排队": ["xiaohongshu", "attempted", (id) => {
    attempt(id, ["failed", "timeout"], "canceled");
    handlers["publish.restore"]({ publishId: id });
    handlers["publish.approve"]({ publishId: id });
    assert.equal(row(id).state, "queued");
  }],
  "旧记录里的重发没有核对标记": ["xiaohongshu", "unconfirmed", (id) => { attempt(id, ["notify_pending", "result_unconfirmed"]); move(id, ["queued", "manual_retry"]); }],
  "核对的是更早一次，后来又发过": ["xiaohongshu", "attempted", async (id) => { await checkedRetry(id); move(id, "auto_running", ["failed", "timeout"]); }],
  "核对的是更早一次，后来又没确认到": ["xiaohongshu", "unconfirmed", async (id) => {
    await checkedRetry(id);
    move(id, "auto_running", ["notify_pending", "result_unconfirmed"], ["queued", "manual_retry"]);
  }],
  "核对标记指的不是最近一次": ["xiaohongshu", "unconfirmed", (id) => {
    attempt(id);
    const earlier = store.submissionEvidence(row(id)).attempt;
    move(id, ["failed", "timeout"], "queued", "auto_running", ["notify_pending", "result_unconfirmed"]);
    core.transitionPublish(id, "queued", { reason: "manual_retry", checkedAttempt: earlier });
  }],
  "状态和事件对不上": ["bilibili", "evidence_unreadable", (id) => db().prepare("UPDATE publish SET state = 'failed' WHERE id = ?").run(id)],
  "历史事件读不懂": ["bilibili", "evidence_unreadable", (id) => db().prepare("UPDATE event SET payload_json = '{坏' WHERE rowid = (SELECT MAX(rowid) FROM event WHERE publish_id = ?)").run((move(id, "skipped"), id))],
};
for (const [name, [platform, code, setup]] of Object.entries(UNSAFE)) {
  test(`ACC-delete-03 不能删：${name}`, async () => {
    const f = fixture();
    const id = f.draft(platform);
    await setup(id);
    const list = previewOf(id);
    assert.deepEqual(list.blocked.map((b) => [b.publishId, b.code]), [[id, code]]);
    assert.equal(list.canDelete, false);
    const { reason, nextStep } = list.blocked[0];
    assert.match(reason, /[一-龥]/);
    assert.ok(nextStep);
    assert.doesNotMatch(reason + nextStep, /notify_pending|draft_pending|result_unconfirmed|canceled|undefined|null/);
    assert.doesNotMatch(nextStep, /重发|重试/, "点了会真的发出去");
    const before = dump();
    assert.throws(() => handlers["publish.delete"]({ publishId: id, version: list.version }), (err) => err.code === "delete_blocked" && err.message.includes(reason) && err.blocked.length === 1);
    assert.equal(dump(), before);
  });
}

test("ACC-delete-03 同一毫秒的两次开始也要分别留下证据", async (t) => {
  const f = fixture();
  const id = f.draft("xiaohongshu");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  attempt(id, ["failed", "timeout"]);
  await handlers["publish.retry"]({ publishId: id });
  move(id, "auto_running");
  await checkedRetry(id);
  const history = events("publish.state_changed").filter((event) => event.publish_id === id);
  assert.equal(history.filter(({ payload_json }) => JSON.parse(payload_json).to === "auto_running").length, 2);
  assert.equal(previewOf(id).blocked[0].code, "attempted");
});

test("ACC-delete-03 本机发布记录读不出来就拒绝，修好后可以删", () => {
  for (const platform of ["douyin", "shipinhao"]) {
    const id = fixture().draft(platform);
    const file = join(core.paths().credentials, platform, "_state.json");
    mkdirSync(join(file, ".."), { recursive: true });
    let saved = null;
    try { saved = readFileSync(file); } catch { /* 还没有记账文件 */ }
    writeFileSync(file, "{坏的");
    assert.equal(previewOf(id).blocked[0].code, "evidence_unreadable");
    if (saved) writeFileSync(file, saved); else rmSync(file);
    assert.equal(previewOf(id).canDelete, true);
  }
});

test("ACC-delete-03 能证明没提交过的都能删：没确认、先不发、排队、没开始就失败、普通不发了、核对过确认没发出去", async () => {
  const safe = {
    pending: ["bilibili", () => {}],
    skipped: ["bilibili", (id) => move(id, "skipped")],
    queued: ["youtube", (id) => move(id, "queued")],
    // 没装投稿组件时，适配器还没被调用就失败了。
    failedBeforeStart: ["bilibili", (id) => { move(id, "queued"); applyPublishError(id, new AdapterError("component_missing")); assert.equal(row(id).state, "failed"); }],
    dropped: ["shipinhao", (id) => move(id, "canceled")],
    rescheduled: ["bilibili", (id) => { move(id, "queued"); handlers["schedule.move"]({ workId: row(id).work_id, at: Date.now() + 9 * 3600e3, force: true }); }],
    checked: ["xiaohongshu", (id) => checkedRetry(id)],
    checkedWithLedger: ["youtube", (id) => { attempt(id); publishSubmissionLedger("youtube").recordPublishClick(id, Date.now()); return checkedRetry(id); }],
  };
  for (const [name, [platform, setup]] of Object.entries(safe)) {
    const id = fixture().draft(platform);
    await setup(id);
    assert.deepEqual(previewOf(id).blocked, [], name);
    assert.equal(remove({ publishId: id }).state, "canceled", name);
  }
});

test("ACC-delete-03 问过之后又出现提交记录，旧的确认不算数，要重新核对", async () => {
  const ledger = publishClickLedger("douyin", "抖音");
  const own = createCoreHandlers({ adapters: [{ platform: "douyin", adapter: { ready: () => null, clearPublishClick: ledger.clearPublishClick } }], log: () => {} });
  const id = fixture().draft("douyin");
  attempt(id);
  applyPublishError(id, new AdapterError("result_unconfirmed", "没确认到结果"));
  await own["publish.retry"]({ publishId: id });
  ledger.recordPublishClick(id, Date.now());
  assert.equal((await own["publish.retry"]({ publishId: id, again: true })).requiresConfirmation, true);
  assert.equal(row(id).state, "notify_pending");
  assert.equal(ledger.hasPublishClick(id), true, "后来的记录还在");
  assert.equal(previewOf(id).blocked[0].code, "submitted");
  assert.equal((await own["publish.retry"]({ publishId: id, again: true })).state, "queued");
  assert.equal(previewOf(id).canDelete, true);
});

/** 一条结果不明、已经问过一次的抖音稿，用真实的点击记录文件。 */
async function askedDouyin({ click = true, onClear = () => {} } = {}) {
  const ledger = publishClickLedger("douyin", "抖音");
  const adapter = { ready: () => null, clearPublishClick: (...args) => { onClear(...args); ledger.clearPublishClick(...args); } };
  const own = createCoreHandlers({ adapters: [{ platform: "douyin", adapter }], log: () => {} });
  const id = fixture().draft("douyin");
  attempt(id);
  if (click) ledger.recordPublishClick(id, 1000);
  applyPublishError(id, new AdapterError("result_unconfirmed", "没确认到结果"));
  const retry = (again) => own["publish.retry"]({ publishId: id, again });
  return { id, ledger, retry, file: join(core.paths().credentials, "douyin", "_state.json") };
}

test("ACC-delete-03 提交记录连续两次读不出来不算核对过：不排队、不清记录，修好后要重新核对", async () => {
  const { id, retry, file } = await askedDouyin();
  const saved = readFileSync(file);
  const before = dump();
  const refused = { code: "evidence_unreadable", message: /先修复记录，再重新核对/ };
  writeFileSync(file, "{坏的");
  await assert.rejects(async () => retry(false), refused);
  for (let i = 0; i < 2; i++) await assert.rejects(async () => retry(true), refused);
  assert.equal(dump(), before);
  assert.equal(readFileSync(file, "utf8"), "{坏的");
  writeFileSync(file, saved);
  assert.equal((await retry(true)).requiresConfirmation, true, "读不出来的那几次不作数");
  assert.equal(previewOf(id).canDelete, false);
  assert.equal((await retry(true)).state, "queued");
  assert.equal(previewOf(id).canDelete, true);
});

test("ACC-delete-03 问过之后提交记录才读不出来，或者历史事件坏了，也不算核对过", async () => {
  const { id, retry, file } = await askedDouyin();
  assert.equal((await retry(false)).requiresConfirmation, true);
  const saved = readFileSync(file);
  const before = dump();
  writeFileSync(file, "{坏的");
  await assert.rejects(async () => retry(true), { code: "evidence_unreadable" });
  writeFileSync(file, saved);
  db().prepare("UPDATE event SET payload_json = '{坏' WHERE rowid = (SELECT MAX(rowid) FROM event WHERE publish_id = ? AND type = 'publish.state_changed')").run(id);
  await assert.rejects(async () => retry(true), { code: "evidence_unreadable" });
  assert.equal(dump(), before);
});

/** 在取得写锁的那一刻先做一件事，模拟别的进程抢在事务前面写入。 */
async function beforeWriteLock(change, run) {
  const conn = db();
  const exec = conn.exec;
  conn.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") {
      delete conn.exec;
      change();
    }
    return exec.call(conn, sql);
  };
  try { return await run(); } finally { delete conn.exec; }
}

test("ACC-delete-03 核对后、取得写锁前证据变了：拒绝，什么都不改，要重新核对", async () => {
  const ledger = publishSubmissionLedger("youtube");
  const id = fixture().draft("youtube");
  attempt(id);
  applyPublishError(id, new AdapterError("result_unconfirmed", "没确认到结果"));
  const retry = (again) => handlers["publish.retry"]({ publishId: id, again });
  const changes = {
    "多了提交记录": () => ledger.recordPublishClick(id, 1000),
    "又开始过一次": () => core.emit({ type: "publish.state_changed", publishId: id, payload: { from: "queued", to: "auto_running" } }),
  };
  for (const [name, change] of Object.entries(changes)) {
    assert.equal((await retry(false)).requiresConfirmation, true, name);
    const before = dump();
    let seen;
    await assert.rejects(() => beforeWriteLock(() => { change(); seen = counts().event; }, async () => retry(true)), { code: "publish_changed" }, name);
    assert.ok(seen, `${name}：确实走到了写事务`);
    assert.equal(dump(), before, name);
    assert.equal(counts().event, seen, `${name}：没写事件`);
    assert.equal(ledger.hasPublishClick(id), true, `${name}：后来的记录还在`);
    assert.equal(previewOf(id).canDelete, false, name);
    assert.equal((await retry(true)).requiresConfirmation, true, `${name}：旧的确认作废`);
  }
});

test("ACC-delete-03 核对后点击记录文件变了：不管在取得写锁前还是清除前，都不清新记录、不排队", async () => {
  for (const click of [false, true]) {
    for (const when of ["取得写锁前", "取得写锁前读不出来", "清除前"]) {
      const name = `${click ? "原来有记录" : "原来没有记录"}，${when}`;
      let change = () => {};
      const { id, retry, file } = await askedDouyin({ click, onClear: () => { if (when === "清除前") change(); } });
      assert.equal((await retry(false)).requiresConfirmation, true, name);
      const original = readFileSync(file, "utf8");
      const data = JSON.parse(original);
      data.publishClicks[id] = 2000;
      const newer = when === "取得写锁前读不出来" ? "{坏的" : JSON.stringify(data);
      let changed = 0;
      change = () => { changed++; writeFileSync(file, newer); };
      const before = [dump(), counts()];
      const code = when === "取得写锁前读不出来" ? "evidence_unreadable" : "publish_changed";
      const run = async () => retry(true);
      await assert.rejects(() => when === "清除前" ? run() : beforeWriteLock(change, run), { code }, name);
      assert.equal(changed, 1, name);
      assert.deepEqual([dump(), counts()], before, name);
      assert.equal(readFileSync(file, "utf8"), newer, `${name}：新记录还在`);
      writeFileSync(file, original);
    }
  }
});

test("ACC-delete-03 入队失败时整次退回，点击记录也不清", async () => {
  const { id, ledger, retry } = await askedDouyin();
  await retry(false);
  const before = [dump(), counts()];
  db().exec("CREATE TEMP TRIGGER fail_run BEFORE INSERT ON main.run BEGIN SELECT RAISE(ABORT, '磁盘满了'); END;");
  try {
    await assert.rejects(async () => retry(true), /磁盘满了/);
  } finally {
    db().exec("DROP TRIGGER fail_run");
  }
  assert.deepEqual([dump(), counts()], before);
  assert.equal(ledger.hasPublishClick(id), true);
});

test("ACC-delete-03 点击记录清掉后数据库提交失败：重开后仍是结果待确认，没有排队，不能删，重发要重新核对", async () => {
  let failCommit = true;
  // 清除是提交前最后一步。在这里留一条推迟检查的外键错误，让 SQLite 真的在 COMMIT 时失败。
  const { id, ledger, retry } = await askedDouyin({ onClear: () => {
    if (!failCommit) return;
    db().exec("PRAGMA defer_foreign_keys = ON");
    db().prepare("UPDATE publish SET account_id = 'acc_missing' WHERE id = ?").run(id);
  } });
  assert.equal((await retry(false)).requiresConfirmation, true);
  const before = [dump(), counts()];
  const conn = db();
  const exec = conn.exec;
  const sqls = [];
  conn.exec = (sql) => { sqls.push(sql); return exec.call(conn, sql); };
  try {
    await assert.rejects(async () => retry(true), /FOREIGN KEY constraint failed/);
  } finally {
    delete conn.exec;
  }
  assert.deepEqual(sqls.slice(-2), ["COMMIT", "ROLLBACK"], "失败发生在提交这一步");
  assert.equal(ledger.hasPublishClick(id), false, "点击文件已经清掉，退不回来");

  core.close();
  assert.notEqual(db(), conn, "换了新的数据库连接");
  assert.deepEqual([dump(), counts()], before);
  assert.deepEqual([row(id).state, row(id).error_code], ["notify_pending", "result_unconfirmed"]);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM run WHERE target_id = ? AND state IN ('queued', 'running')").get(id).n, 0);
  assert.ok(events("publish.state_changed").filter((e) => e.publish_id === id).every((e) => !Object.hasOwn(JSON.parse(e.payload_json), "checkedAttempt")));
  const list = previewOf(id);
  assert.equal(list.blocked[0].code, "unconfirmed");
  assert.throws(() => handlers["publish.delete"]({ publishId: id, version: list.version }), { code: "delete_blocked" });

  failCommit = false;
  assert.equal((await retry(true)).requiresConfirmation, true, "上次的确认已经用掉，要重新核对");
  assert.equal(row(id).state, "notify_pending");
  assert.equal((await retry(true)).state, "queued");
});

test("ACC-delete-03 没有开始事件：可以人工确认重发，但不记成核对过，仍然不能删", async () => {
  const id = fixture().draft("xiaohongshu");
  move(id, "queued", ["notify_pending", "result_unconfirmed"]);
  db().prepare("UPDATE publish SET error_code = 'result_unconfirmed' WHERE id = ?").run(id);
  assert.equal(store.submissionEvidence(row(id)).attempt, null);
  await checkedRetry(id);
  const last = JSON.parse(events("publish.state_changed").findLast((e) => e.publish_id === id).payload_json);
  assert.deepEqual([last.to, Object.hasOwn(last, "checkedAttempt")], ["queued", false]);
  assert.equal(previewOf(id).blocked[0].code, "unconfirmed");
  // 之前的版本可能已经写下 checkedAttempt: null，读到也不能当核对过。
  db().prepare("UPDATE event SET payload_json = json_set(payload_json, '$.checkedAttempt', NULL) WHERE rowid = (SELECT MAX(rowid) FROM event WHERE publish_id = ?)").run(id);
  assert.equal(previewOf(id).blocked[0].code, "unconfirmed");
});

test("ACC-delete-17/18 整件删除已发布和未发布稿，保留已发布稿的原行和成片", () => {
  const f = fixture();
  const sent = f.draft("bilibili");
  const pending = f.draft("youtube");
  attempt(sent, "published");
  const overrides = JSON.stringify({ title: "原文案", pendingEdit: { title: "新文案", deliveryId: "d" } });
  db().prepare("UPDATE publish SET overrides_json = ? WHERE id = ?").run(overrides, sent);
  const before = row(sent);
  const list = handlers["work.delete"]({ workId: f.workId });
  assert.deepEqual([list.canDelete, list.removesWork], [true, true]);
  const result = handlers["work.delete"]({ workId: f.workId, version: list.version });
  assert.deepEqual([result.workRemoved, new Set(result.deleted), result.kept], [true, new Set([pending, sent]), []]);
  assert.deepEqual(row(sent), before);
  assert.equal(readFileSync(asset, "utf8"), "video");
  assert.throws(() => handlers["work.show"]({ workId: f.workId, group: f.groupId }), { code: "work_deleted" });
  assert.ok(!handlers["work.list"]({ group: f.groupId }).works.some(({ id }) => id === f.workId));
  assert.throws(() => handlers["publish.restore"]({ publishId: pending }), { code: "publish_deleted" });
  assert.deepEqual(remove({ workId: f.workId }), result);
});

test("ACC-delete-17 已发布和部分可见稿有仍在执行的任务时拒绝删除，包括过期租约", () => {
  for (const [state, leaseOffset] of [["published", 60e3], ["published_limited", -60e3]]) {
    const f = fixture();
    const publishId = f.draft("bilibili");
    publishFixture(publishId, Date.now() - 1000, "BV0123456789", state);
    const initial = previewOf(publishId);
    const run = core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId });
    db().prepare("UPDATE run SET state = 'running', lease_until = ? WHERE id = ?").run(Date.now() + leaseOffset, run);
    assert.throws(() => handlers["publish.delete"]({ publishId, version: initial.version }), {
      code: "delete_list_changed",
    });
    for (const [name, args] of [["publish.delete", { publishId }], ["work.delete", { workId: f.workId }]]) {
      const plan = handlers[name](args);
      assert.deepEqual([plan.canDelete, plan.blocked[0].publishId, plan.blocked[0].code], [false, publishId, "claimed"]);
      assert.throws(() => handlers[name]({ ...args, version: plan.version }), { code: "delete_blocked" });
      assert.equal(store.isPublishDeleted(publishId), false);
    }
    db().prepare("UPDATE run SET state = 'done', lease_until = NULL WHERE id = ?").run(run);
    const before = row(publishId);
    const result = remove({ publishId });
    assert.equal(result.workRemoved, true);
    assert.equal(result.state, state);
    assert.equal(store.isWorkDeleted(f.workId), true);
    assert.deepEqual(row(publishId), before);
    assert.deepEqual(remove({ publishId }), result);
  }
});

test("ACC-delete-04 有一条不能删就整次不删，说清是哪条、怎么处理", () => {
  const f = fixture();
  f.draft("bilibili");
  const boxed = f.draft("douyin");
  move(boxed, "queued", "draft_running", "draft_pending");
  const before = dump();
  assert.throws(() => remove({ workId: f.workId }), (err) => err.code === "delete_blocked" && /抖音.*草稿箱/.test(err.message)
    && err.blocked[0].publishId === boxed);
  assert.equal(dump(), before);
});

test("ACC-delete-04 都没发过：作品从作品页、日历、今天、计数里消失，历史行都在", () => {
  const f = fixture();
  const at = Date.now() + 5 * 3600e3;
  const ids = [f.draft("bilibili", { at }), f.draft("youtube", { at })];
  move(ids[1], "queued");
  const range = { from: at - 3600e3, to: at + 3600e3, group: f.groupId };
  assert.ok(JSON.stringify(handlers.today({ group: f.groupId })).includes(f.workId));
  assert.ok(JSON.stringify(handlers["publish.list"](range)).includes(ids[1]));
  const before = counts();
  assert.equal(remove({ workId: f.workId }).workRemoved, true);
  for (const [name, args] of [["today", { group: f.groupId }], ["work.list", { group: f.groupId }], ["publish.list", range], ["publish.list", {}]]) {
    const text = JSON.stringify(handlers[name](args));
    assert.ok(!text.includes(f.workId) && !ids.some((id) => text.includes(id)), name);
  }
  assert.ok(!store.listDroppedPublishes(f.groupId).length);
  assert.throws(() => handlers["work.show"]({ workId: f.workId }), { code: "work_deleted" });
  for (const [table, n] of Object.entries(before)) assert.ok(counts()[table] >= n, `ACC-problems-10 ${table} 不能变少`);
  assert.ok(ids.every((id) => row(id).state === "canceled"));
});

test("ACC-delete-04 有发布时间的历史取消稿在账本损坏时仍留下", () => {
  const f = fixture();
  const sent = f.draft("douyin");
  const pending = f.draft("bilibili");
  move(sent, "canceled");
  db().prepare("UPDATE publish SET published_at = 1 WHERE id = ?").run(sent);
  const file = join(core.paths().credentials, "douyin", "_state.json");
  mkdirSync(join(file, ".."), { recursive: true });
  const saved = readFileSync(file, { throwIfNoEntry: false });
  try {
    writeFileSync(file, "{坏的");
    const list = handlers["work.delete"]({ workId: f.workId });
    assert.deepEqual(list.keep.map(({ publishId }) => publishId), [sent]);
    assert.deepEqual(list.blocked, []);
    assert.equal(list.canDelete, true);
    assert.deepEqual(remove({ workId: f.workId }).deleted, [pending]);
    assert.equal(row(sent).published_at, 1);
    assert.equal(store.isWorkDeleted(f.workId), false);
  } finally {
    if (saved) writeFileSync(file, saved); else rmSync(file);
  }
});

test("ACC-delete-05 删掉的稿在每个入口都拒绝或跳过，并说已经删除", async () => {
  const f = fixture();
  const id = f.draft("bilibili");
  const other = f.draft("xiaohongshu");
  const token = signApproval({ publishId: id });
  remove({ publishId: id });
  const before = row(id);
  const at = Date.now() + 9 * 3600e3;
  const deletedRefusal = { code: "publish_deleted", message: /已经删除/ };
  const entries = {
    "恢复": () => handlers["publish.restore"]({ publishId: id }),
    "重发": () => handlers["publish.retry"]({ publishId: id }),
    "不发了": () => handlers["publish.drop"]({ publishId: id }),
    "确认（旧卡片按钮）": () => handlers["publish.approve"]({ publishId: id }),
    "先不发": () => handlers["publish.skip"]({ publishId: id }),
    "改回来": () => handlers["publish.unskip"]({ publishId: id }),
    "现在发": () => handlers["publish.now"]({ publishId: id }),
    "我自己发": () => handlers["publish.manual"]({ publishId: id }),
    "改内容": () => handlers["publish.edit"]({ publishId: id, title: "新标题" }),
    "确认发出": () => handlers["publish.confirm"]({ publishId: id }),
    "授权链接重试": () => applyApproval(token, "retry"),
    "授权链接取消": () => applyApproval(token, "cancel"),
    "生成授权链接": [() => handlers["approval.link"]({ publishId: id }), deletedRefusal],
    "知道了": [() => handlers["publish.ack"]({ publishId: id }), deletedRefusal],
    "确认已改": [() => handlers["publish.markEdited"]({ publishId: id }), deletedRefusal],
    "放弃修改": [() => handlers["publish.discardEdit"]({ publishId: id }), deletedRefusal],
    "单条立即采集": [() => handlers["collect.now"]({ publishId: id }), deletedRefusal],
  };
  for (const [name, entry] of Object.entries(entries)) {
    const [run, expected = /已经删除/] = [].concat(entry);
    const before = [dump(), counts()];
    await assert.rejects(async () => run(), expected, name);
    assert.deepEqual([dump(), counts()], before, name);
  }
  await assert.rejects(async () => handlers["publish.reschedule"]({ requestId: "deleted-1", items: [{ publishId: id, at: before.scheduled_at, state: "canceled", rev: 0, to: at }] }), (err) => /已经删除/.test(JSON.stringify([err.message, err.conflicts])));

  const applied = handlers["plan.apply"]({ cutId: f.cutIds[0], group: f.groupId });
  assert.ok(applied.skipped.some((s) => s.publishId === id && s.deleted && /已经删除/.test(s.reason)), "补平台不会重新生成");
  assert.ok(!applied.created.some((c) => c.platform === "bilibili"));
  assert.ok(!JSON.stringify(handlers.today({ group: f.groupId }).awaiting.flatMap((w) => w.cuts.flatMap((c) => c.missing))).includes(f.accounts.bilibili));

  const approved = handlers["publish.approve"]({ cutId: f.cutIds[0], when: "now" });
  assert.deepEqual(approved.deleted.map((d) => d.publishId), [id]);
  assert.match(approved.deleted[0].reason, /已经删除/);
  assert.equal(row(other).state, "queued");
  const again = handlers["publish.approve"]({ cutId: f.cutIds[0], when: "now" });
  assert.equal(again.already, true);
  assert.deepEqual(again.deleted, approved.deleted);
  const moved = handlers["schedule.move"]({ workId: f.workId, at, force: true });
  assert.ok(moved.skipped.some((s) => s.publishId === id && s.reason === "这条已经删除"));
  const canceled = handlers["schedule.cancel"]({ workId: f.workId });
  assert.ok(canceled.skipped.some((s) => s.publishId === id && s.reason === "这条已经删除"));
  assert.deepEqual(row(id), before, "哪个入口都没动它");
});

test("ACC-delete-05 单条采集在适配器不采集或账号已移除时仍说明已删除", () => {
  const f = fixture();
  const id = f.draft("tiktok-api");
  remove({ publishId: id });
  const noCollection = createCoreHandlers({
    adapters: [{ platform: "tiktok-api", collect: "none", adapter: { ready: () => null } }], log: () => {},
  });
  const check = (run) => {
    const before = [dump(), counts()];
    assert.throws(() => run({ publishId: id }), { code: "publish_deleted", message: /已经删除/ });
    assert.deepEqual([dump(), counts()], before);
  };
  check(noCollection["collect.now"]);
  store.removeAccount(f.accounts["tiktok-api"]);
  check(handlers["collect.now"]);
});

test("ACC-delete-05 改期和取消排期的业务拒绝保留原文案并列出已删除稿", async (t) => {
  const at = Date.now() + 9 * 3600e3;
  const cases = [
    ["schedule.move", "E_SCHEDULE_NOTHING", "这个作品没有还在排队的发布，没有可以改期的"],
    ["schedule.move", "E_SCHEDULE_RUNNING", "xiaohongshu 正在发布，等它结束再改期", "running"],
    ["schedule.move", "E_SCHEDULE_RUNNING", "小红书 已经开始发布，这次修改没有保存", "claimed"],
    ["schedule.cancel", "E_SCHEDULE_NOTHING", "这个作品没有可以取消的发布（已发出的不能取消）"],
    ["schedule.cancel", "E_SCHEDULE_RUNNING", "xiaohongshu 正在发布，等它结束再取消", "running"],
  ];
  for (const [entry, code, message, phase] of cases) {
    for (const deleted of [false, true]) await t.test(`${entry} ${code} ${phase ?? ""} 有删除稿=${deleted}`, () => {
      const f = fixture();
      const id = f.draft("bilibili");
      if (phase === "running") move(f.draft("xiaohongshu"), "queued", "auto_running");
      if (phase === "claimed") {
        const live = f.draft("xiaohongshu");
        handlers["publish.approve"]({ publishId: live });
        running(live);
      }
      if (!phase) f.draft("xiaohongshu");
      if (deleted) remove({ publishId: id });

      const before = [dump(), counts()];
      const reason = "B站这条已经删除";
      assert.throws(() => handlers[entry]({ workId: f.workId, at }), (err) => {
        assert.equal(err.message, deleted ? `${message}。${reason}` : message);
        assert.deepEqual({ ...err }, { code, ...(deleted ? {
          deleted: [{ publishId: id, platform: "bilibili", handle: store.getAccount(f.accounts.bilibili).handle, reason }],
        } : {}) });
        return true;
      });
      assert.deepEqual([dump(), counts()], before);
    });
  }
});

test("ACC-delete-05 批量改时间优先说明已删除并原子拒绝整批", async (t) => {
  for (const [name, state, mixed] of [
    ["删除前状态", "pending_confirm", false],
    ["删除后状态", "canceled", false],
    ["同批还有正常稿", "pending_confirm", true],
  ]) await t.test(name, () => {
    const f = fixture();
    const id = f.draft("bilibili");
    const { rev } = db().prepare("SELECT rev FROM cut WHERE id = ?").get(f.cutIds[0]);
    const item = (publishId, state) => {
      const { scheduled_at: at } = row(publishId);
      return { publishId, at, state, rev, to: at + 3600e3 };
    };
    const items = [item(id, state)];
    if (mixed) items.unshift(item(f.draft("xiaohongshu"), "pending_confirm"));
    remove({ publishId: id });
    const before = [dump(), counts()];
    assert.throws(() => handlers["publish.reschedule"]({ requestId: `deleted-reschedule-${seq}`, items }), (err) => {
      assert.equal(err.code, "E_STALE");
      assert.match(err.message, /已经删除.*一条都没改/);
      assert.deepEqual(err.conflicts, [{ publishId: id, platform: "bilibili", code: "E_STALE", reason: "B站这条已经删除" }]);
      return true;
    });
    assert.deepEqual([dump(), counts()], before);
  });
});

test("ACC-delete-05 排期的参数、作品不存在和写库错误不附加删除清单", () => {
  const f = fixture();
  handlers["publish.approve"]({ publishId: f.draft("xiaohongshu") });
  remove({ publishId: f.draft("bilibili") });
  const at = Date.now() + 9 * 3600e3;
  const cases = [
    ["schedule.move", { workId: f.workId, at: "无效" }, "E_BAD_TIME"],
    ["schedule.move", { workId: "missing", at }, "E_NOT_FOUND"],
    ["schedule.cancel", { workId: "missing" }, "E_NOT_FOUND"],
    ["schedule.move", { workId: f.workId, at }, "ERR_SQLITE_ERROR"],
    ["schedule.cancel", { workId: f.workId }, "ERR_SQLITE_ERROR"],
  ];
  const before = [dump(), counts()];
  db().exec("CREATE TEMP TRIGGER fail_schedule BEFORE UPDATE ON publish BEGIN SELECT RAISE(ABORT, '测试排期写库失败'); END");
  try {
    for (const [entry, args, code] of cases) {
      assert.throws(() => handlers[entry](args), (err) => {
        assert.equal(err.code, code);
        assert.equal(err.deleted, undefined);
        assert.doesNotMatch(err.message, /已经删除/);
        return true;
      });
      assert.deepEqual([dump(), counts()], before);
    }
  } finally {
    db().exec("DROP TRIGGER fail_schedule");
  }
});

test("ACC-delete-05 领任务时跳过已删除的稿，别的任务照常领", () => {
  const f = fixture();
  const id = f.draft("bilibili");
  const other = f.draft("xiaohongshu");
  remove({ publishId: id });
  // 直接注入旧版遗留的排队任务，测试实际领取逻辑，避免新版入队或迁移先把它处理掉。
  const { sql: guard } = db().prepare("SELECT sql FROM sqlite_schema WHERE name='trg_deleted_publish_run'").get();
  db().exec("DROP TRIGGER trg_deleted_publish_run");
  const stale = core.newId("run");
  db().prepare(`INSERT INTO run (id, kind, target_type, target_id, lane, priority, created_at)
    VALUES (?,'publish','publish',?,?,100,?)`).run(stale, id, f.accounts.bilibili, Date.now());
  db().exec(guard);
  move(other, "queued");
  const live = core.enqueue({ kind: "publish", targetType: "publish", targetId: other, lane: f.accounts.xiaohongshu });
  const runner = createRunner({ handlers: {}, log: () => {} });
  const claimed = [];
  for (let run = runner.claim(); run; run = runner.claim()) claimed.push(run.id);
  runner.stop();
  assert.ok(claimed.includes(live));
  assert.ok(!claimed.includes(stale));
  assert.deepEqual({ ...db().prepare("SELECT state, last_error FROM run WHERE id = ?").get(stale) }, { state: "canceled", last_error: "这条平台稿已经删除" });
});

test("ACC-delete-05 旧卡片按成片先不发时会说明被删除的平台稿", () => {
  const f = fixture(["长片", "另一支"]);
  const id = f.draft("bilibili");
  const [cutId] = f.cutIds;
  f.draft("youtube", { cut: 1 });
  remove({ publishId: id });
  const before = row(id);
  assert.throws(() => handlers["publish.skip"]({ cutId }),
    (err) => err.code === "publish_deleted" && /已经删除/.test(err.message));
  const other = f.draft("xiaohongshu");
  const skipped = handlers["publish.skip"]({ cutId });
  assert.deepEqual(skipped.skipped.map(({ publishId }) => publishId), [other]);
  assert.match(skipped.deleted[0].reason, /已经删除/);
  assert.equal(skipped.deleted[0].publishId, id);
  const again = handlers["publish.skip"]({ cutId });
  assert.equal(again.already, true);
  assert.deepEqual(again.deleted, skipped.deleted);
  assert.deepEqual(row(id), before);
});

test("ACC-delete-05 旧飞书卡片对已删除的唯一平台稿说明删除原因", async () => {
  const f = fixture();
  const [cutId] = f.cutIds;
  const publishId = f.draft("bilibili");
  const now = Date.now();
  const action = cardCallbackValue("publish.skip", { cutId }, { key: `old-skip:${cutId}`, now, ttlMs: 60e3 });
  remove({ publishId });
  const operator = "offline-delete-test";
  const updates = [];
  const result = await handleCardEvent({
    evt: { action_value: action, operator_id: operator, message_id: "old-skip" },
    channel: { channel: "feishu", updateCard: async ({ card }) => { updates.push(card); } },
    binding: { external_user_id: operator },
    handlers, now,
  });
  assert.equal(result.ok, false);
  assert.equal(updates.length, 1);
  assert.match(JSON.stringify(updates[0]), /已经删除/);
  assert.equal(row(publishId).state, "canceled");
});

test("ACC-delete-05 旧飞书成片卡片成功回执只在有删除稿时加说明", async (t) => {
  for (const [command, expected, state] of [
    ["publish.approve", "已确认 1 条，现在发布：", "queued"],
    ["publish.skip", "这支已挂起。", "skipped"],
  ]) {
    for (const partial of [true, false]) await t.test(`${command} ${partial ? "部分删除" : "没有删除"}`, async () => {
      const f = fixture();
      const [cutId] = f.cutIds;
      const live = f.draft("xiaohongshu");
      const deleted = partial ? f.draft("bilibili") : null;
      const now = Date.now();
      const args = { cutId, ...(command === "publish.approve" ? { when: "now" } : {}) };
      const action = cardCallbackValue(command, args, { key: `old-card:${cutId}`, now, ttlMs: 60e3 });
      if (deleted) remove({ publishId: deleted });
      const operator = "offline-delete-test";
      const updates = [];
      const result = await handleCardEvent({
        evt: { action_value: action, operator_id: operator, message_id: "old-card" },
        channel: { channel: "feishu", updateCard: async ({ card }) => { updates.push(card); } },
        binding: { external_user_id: operator },
        handlers, now,
      });
      assert.equal(result.ok, true);
      assert.equal(updates.length, 1);
      const lines = updates[0].body.elements.filter(({ tag }) => tag === "markdown").map(({ content }) => content).join("\n").split("\n");
      const original = command === "publish.approve" ? [expected, "小红书　现在发布"] : [expected];
      assert.deepEqual(lines, partial ? [...original, "B站这条已经删除"] : original);
      assert.equal(row(live).state, state);
      if (deleted) assert.equal(row(deleted).state, "canceled");
    });
  }
});

test("ACC-delete-05 旧飞书卡片撤销跳过和保存表单说明被删除的稿", async (t) => {
  for (const command of ["publish.unskip", "publish.edit"]) {
    for (const kind of ["混有删除稿", "只有删除稿", "没有删除稿"]) await t.test(`${command} ${kind}`, async () => {
      const f = fixture();
      const [cutId] = f.cutIds;
      const deleted = kind === "没有删除稿" ? null : f.draft("bilibili");
      const live = kind === "只有删除稿" ? null : f.draft("xiaohongshu");
      const unrelated = deleted ? f.draft("douyin") : null;
      if (unrelated) remove({ publishId: unrelated });
      const publishIds = [deleted, live].filter(Boolean);
      const undo = command === "publish.unskip";
      const legacyOnlyDeleted = !undo && !live;
      if (undo) handlers["publish.skip"]({ cutId });
      const now = Date.now();
      const key = `old-${command}:${cutId}`;
      const action = legacyOnlyDeleted
        ? { cmd: "card.save_edit", args: { cutId }, key, exp: now + 60e3 }
        : cardCallbackValue(command, undo ? { publishId: publishIds[0], publishIds } : { cutId, publishIds }, { key, now, ttlMs: 60e3 });
      if (deleted) remove({ publishId: deleted });
      const deletedBefore = deleted && row(deleted);
      const before = legacyOnlyDeleted && [dump(), counts()];
      const operator = "offline-delete-test";
      const updates = [];
      const form = { ...(deleted ? { title_bilibili: "不能保存" } : {}), ...(live ? { title_xiaohongshu: "只改正常稿" } : {}) };
      const result = await handleCardEvent({
        evt: { action_value: action, operator_id: operator, message_id: key, form_value: undo ? undefined : form },
        channel: { channel: "feishu", updateCard: async ({ card }) => { updates.push(card); } },
        binding: { external_user_id: operator },
        handlers, now,
      });
      assert.equal(updates.length, 1);
      const card = JSON.stringify(updates[0]);
      if (live) {
        assert.equal(result.ok, true);
        assert.equal(row(live).state, "pending_confirm");
        if (!undo) assert.equal(store.resolvePublishCopy(live).title, "只改正常稿");
        assert.match(card, undo ? /已撤销，回到等待确认。/ : /已改好 1 处，下面是现在的样子。/);
      } else {
        assert.equal(result.ok, false);
        assert.doesNotMatch(card, /已经处理过|没有改动/);
        if (legacyOnlyDeleted) {
          assert.match(result.message, /B站这条已经删除；抖音这条已经删除，没有保存/);
          assert.match(card, /没有保存/);
          assert.deepEqual([dump(), counts()], before);
        }
      }
      if (deleted) {
        const expected = [{
          publishId: deleted, platform: "bilibili", handle: store.getAccount(f.accounts.bilibili).handle, reason: "B站这条已经删除",
        }];
        if (legacyOnlyDeleted) expected.push({
          publishId: unrelated,
          platform: "douyin", handle: store.getAccount(f.accounts.douyin).handle, reason: "抖音这条已经删除",
        });
        assert.deepEqual(result.deleted, expected);
        assert.equal(card.split("B站这条已经删除").length - 1, 1);
        assert.equal(card.includes("抖音这条已经删除"), legacyOnlyDeleted);
        assert.deepEqual(row(deleted), deletedBefore);
      } else {
        assert.doesNotMatch(card, /已经删除/);
        assert.equal(result.message, undo ? "已撤销，回到等待确认。" : "已处理。");
      }
    });
  }
});

test("ACC-delete-05 不带稿件编号的旧表单有删除稿时整张不保存", async (t) => {
  const { cardActions } = await import("../src/cards.mjs");
  for (const scenario of ["同平台第一条已删除", "已删 B 站稿后补了小红书", "没有删除稿"]) await t.test(scenario, async () => {
    const f = fixture(["长片", "另一支"]);
    const [cutId] = f.cutIds;
    const first = f.draft("bilibili");
    let second;
    const form = { title_bilibili: "旧表单里的第一条标题" };
    if (scenario === "同平台第一条已删除") {
      const groupId = store.addGroup({ name: `同平台组 ${seq}` }).id;
      const accountId = store.addAccount({ platform: "bilibili", handle: `@second${seq}`, groupId }).id;
      second = store.createPublish({ workId: f.workId, cutId, accountId }).id;
      form.title_bilibili_2 = "旧表单里的第二条标题";
    }
    const now = Date.now();
    const key = `legacy-form:${cutId}`;
    const action = { cmd: "card.save_edit", args: { cutId }, key, exp: now + 60e3 };
    const deleted = scenario !== "没有删除稿";
    if (scenario === "已删 B 站稿后补了小红书") f.draft("youtube", { cut: 1 });
    if (deleted) remove({ publishId: first });
    if (scenario === "已删 B 站稿后补了小红书") second = f.draft("xiaohongshu");
    const before = [dump(), counts()];
    const titles = [first, second].filter(Boolean).map((id) => store.resolvePublishCopy(id).title);
    const operator = "offline-delete-test";
    const updates = [];
    const result = await handleCardEvent({
      evt: { action_value: action, operator_id: operator, message_id: key, form_value: form },
      channel: { channel: "feishu", updateCard: async ({ messageId, card }) => { updates.push({ messageId, card }); } },
      binding: { external_user_id: operator },
      handlers, now,
    });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].messageId, key);
    if (deleted) {
      assert.equal(result.ok, false);
      assert.match(result.message, /B站这条已经删除；这张卡片是旧的，没有保存，请在下面重新修改/);
      assert.deepEqual(result.deleted.map(({ publishId }) => publishId), [first]);
      assert.deepEqual([dump(), counts()], before);
      assert.deepEqual([first, second].map((id) => store.resolvePublishCopy(id).title), titles);
      const save = cardActions(updates[0].card).find(({ cmd }) => cmd === "publish.edit");
      assert.deepEqual(save?.args.publishIds, [second]);
      assert.match(JSON.stringify(updates[0].card), /请在下面重新修改/);
    } else {
      assert.deepEqual(result, { ok: true, message: "已处理。" });
      assert.equal(store.resolvePublishCopy(first).title, form.title_bilibili);
      assert.match(JSON.stringify(updates[0].card), /已改好 1 处/);
    }
  });
});

test("ACC-delete-05 整个作品删掉后，成片和作品的入口也说已经删除", async () => {
  const f = fixture();
  f.draft("bilibili");
  remove({ workId: f.workId });
  const [cutId] = f.cutIds;
  const entries = {
    "生成平台稿": () => handlers["plan.apply"]({ cutId, group: f.groupId }),
    "整支确认": () => handlers["publish.approve"]({ cutId }),
    "整支先不发": () => handlers["publish.skip"]({ cutId }),
    "改成片": () => handlers["cut.edit"]({ cutId, rev: 1, generic: { title: "新" } }),
    "AI 标记": () => handlers["work.aiGenerated"]({ workId: f.workId, ai_generated: true }),
    "都处理完了": () => handlers["work.settle"]({ workId: f.workId }),
    "整组改时间": () => handlers["schedule.move"]({ workId: f.workId, at: Date.now() + 9e6 }),
    "本机重新入库": () => handlers["work.add"]({ title: f.title, source: join(home, `source-${seq}`), cuts: [{ title: "长片", versions: [{ language: "zh", asset }] }] }),
  };
  const before = dump();
  for (const [name, run] of Object.entries(entries)) await assert.rejects(async () => run(), /已经删除/, name);
  assert.equal(dump(), before);
});

test("ACC-restore-01 普通「不发了」照常能恢复，只有删掉的不能", () => {
  const f = fixture();
  const [plain, deleted] = [f.draft("bilibili"), f.draft("youtube")];
  move(plain, "canceled");
  move(deleted, "canceled");
  remove({ publishId: deleted });
  assert.equal(handlers["publish.restore"]({ publishId: plain }).state, "pending_confirm");
  assert.throws(() => handlers["publish.restore"]({ publishId: deleted }), { code: "publish_deleted" });
  assert.throws(() => db().prepare("UPDATE publish SET state = 'pending_confirm' WHERE id IN (?, ?)").run(plain, deleted), /已经删除/);
  assert.equal(row(deleted).state, "canceled");
});

test("ACC-delete-07 数据库只多了记录表、索引和触发器；旧库重建 publish 后保护还在；提示和代码里的一致", (t) => {
  const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
  const [base] = schema.split("-- account posts migration v1");
  assert.equal(base.split(`'${store.WORK_DELETED_IN_DATABASE}'`).length - 1, 7);
  core.close();
  process.env.HIFABU_HOME = join(home, "rebuild");
  t.after(() => { core.close(); process.env.HIFABU_HOME = home; });
  core.migrate();
  const f = fixture();
  const id = f.draft("bilibili");
  remove({ publishId: id });
  useLegacyPublishTable(db()); // 迁移会重建 publish 表
  core.migrate();
  assert.doesNotMatch(db().prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'publish'").get().sql, /UNIQUE \(work_id, account_id\)/);
  const triggers = db().prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_deleted_%'").all();
  assert.equal(triggers.length, 11);
  assert.ok(triggers.some(({ name }) => name === "trg_deleted_publish_queue"));
  assert.throws(() => db().prepare("DELETE FROM publish_deletion WHERE publish_id = ?").run(id), /删除记录不能去掉/);
  assert.throws(() => db().prepare("UPDATE publish SET state = 'queued' WHERE id = ?").run(id), /已经删除/);
});

test("ACC-delete-08 两页只在展开菜单时查询，处理空结果、重试和迟到回执", async () => {
  for (const page of ["work", "works"]) {
    const f = fixture();
    const sent = f.draft("youtube");
    const safe = f.draft("bilibili");
    move(sent, "queued", "auto_running", "published");
    const path = `/api/works/${f.workId}/delete`;
    const html = readFileSync(new URL(`../../web/public/${page}.html`, import.meta.url), "utf8");
    const script = html.slice(html.indexOf("  const deletionChecks"), html.indexOf("  let showDelete;"));
    const requests = [];
    let onToggle;
    let retry;
    const document = { addEventListener(_type, fn) { onToggle = fn; } };
    const anchor = { focus() { document.activeElement = anchor; }, dataset: { deleteMenu: path, deleteLabel: "删除作品" },
      hasAttribute: () => true };
    const button = { focus() { document.activeElement = button; }, addEventListener(_type, fn) { retry = fn; } };
    const slot = { innerHTML: "", replaceChildren() { this.innerHTML = ""; }, querySelector: () => button };
    const menu = { open: false, isConnected: true, matches: () => true,
      querySelector: (selector) => selector === "[data-delete-slot]" ? slot : anchor };
    const toggle = (open) => { menu.open = open; onToggle({ target: menu }); };
    const tick = () => new Promise(setImmediate);
    runInNewContext(script, { document, window: { addEventListener() {} }, esc: String, VK: {
      request: (path, { method, body }) => {
        const pending = Promise.withResolvers();
        requests.push({ path, method, body: JSON.stringify(body), ...pending });
        return pending.promise;
      },
    } });
    assert.equal(requests.length, 0);
    anchor.focus();
    toggle(true);
    toggle(true);
    assert.equal(requests.length, 1);
    assert.deepEqual([requests[0].path, requests[0].method, requests[0].body], [path, "POST", "{}"]);
    assert.match(slot.innerHTML, /正在查能不能删/);
    const before = handlers["work.delete"]({ workId: f.workId });
    assert.deepEqual(new Set(before.delete.map(({ publishId }) => publishId)), new Set([safe, sent]));
    requests[0].reject(new Error("发布机暂时连不上"));
    await tick();
    assert.match(slot.innerHTML, /没查到删除清单：发布机暂时连不上/);
    button.focus();
    retry();
    assert.equal(document.activeElement, anchor);
    requests[1].resolve(before);
    await tick();
    assert.match(slot.innerHTML, /data-delete-path=.*>删除作品/);
    assert.equal(document.activeElement, button);
    toggle(false);
    toggle(true);
    const stale = requests[2];
    toggle(false);
    remove({ workId: f.workId });
    toggle(true);
    requests[3].resolve(handlers["work.delete"]({ workId: f.workId }));
    await tick();
    assert.match(slot.innerHTML, /没有可删的内容/);
    stale.resolve(before);
    await tick();
    assert.doesNotMatch(slot.innerHTML, /data-delete-path/);
  }
});

test("ACC-delete-09 两个页面显示更新后的清单，收到拒绝后由人再次确认", async () => {
  for (const page of ["work", "works"]) {
    const f = fixture();
    const first = f.draft("bilibili");
    const original = handlers["work.delete"]({ workId: f.workId });
    const html = readFileSync(new URL(`../../web/public/${page}.html`, import.meta.url), "utf8");
    const script = html.slice(html.indexOf("  let showDelete;"), html.indexOf("    return open;") + "    return open;\n  }".length);
    const message = { focus() {} };
    const contents = { replaceChildren() {} };
    const cancel = { focus() {} };
    let confirm;
    const button = { focus() {}, addEventListener(_type, fn) { confirm = fn; } };
    const elements = new Map([["[data-delete-message]", message], ["[data-delete-list]", contents],
      ["[data-delete-confirm]", button], ["form button", cancel], ["h2", {}]]);
    const dialog = { open: false, querySelector: (key) => elements.get(key), addEventListener() {},
      showModal() { this.open = true; } };
    const versions = [];
    await runInNewContext(`${script}\nopenDelete(trigger)`, {
      document: { getElementById: () => dialog }, esc: String, pfName: String,
      trigger: { dataset: { deletePath: `/api/works/${f.workId}/delete` }, closest: () => null },
      VK: { request: async (_path, { body }) => {
        versions.push(body.version);
        return handlers["work.delete"]({ workId: f.workId, ...body });
      } },
    });
    assert.match(contents.innerHTML, /将删除 1 条/);
    const added = f.draft("youtube");
    await confirm();
    assert.match(message.textContent, /清单和你看过的不一样了/);
    assert.match(contents.innerHTML, /将删除 2 条/);
    assert.deepEqual(versions, [undefined, original.version]);
    assert.equal(button.disabled, false);
    assert.deepEqual([row(first).state, row(added).state], ["pending_confirm", "pending_confirm"]);
  }
});

function batchPage(fixtures, { beforeCommit, commit, recheck } = {}) {
  const html = readFileSync(new URL("../../web/public/works.html", import.meta.url), "utf8");
  const script = html.slice(html.indexOf("  let showDelete;"), html.indexOf("  // ---------------------------------------------------------------- 改时间"));
  const elements = new Map();
  const pageEvents = new Map();
  let focused, loads = 0, previewsInFlight = 0, commitsInFlight = 0, mostPreviews = 0, mostCommits = 0;
  const progress = [];
  const el = (id) => {
    if (!elements.has(id)) {
      const events = new Map();
      elements.set(id, {
        textContent: "", innerHTML: "", open: false,
        addEventListener(type, fn) { events.set(type, fn); },
        fire(type) { return events.get(type)?.(); },
        focus() { focused = id; },
        querySelector() { return null; },
        showModal() { this.open = true; el("batch-cancel").focus(); },
        close() { this.open = false; this.fire("close"); },
      });
    }
    return elements.get(id);
  };
  Object.defineProperty(el("batch-progress"), "textContent", { set: (value) => progress.push(value) });
  const state = {
    visibleWorks: fixtures.map(({ workId: id, title }) => ({ id, title })),
    selectedWorks: new Set(fixtures.map(({ workId }) => workId)),
    view: "list",
  };
  const previews = new Map(), commits = [], reads = [];
  const panelWindow = { VK: {}, addEventListener() {} };
  runInNewContext(readFileSync(new URL("../../web/public/panel.js", import.meta.url), "utf8"), {
    window: panelWindow, document: { addEventListener() {} },
    MutationObserver: class { observe() {} },
  });
  const { deletePlatformNotice } = panelWindow.VKPanel({});
  runInNewContext(script, {
    state, esc: String, pfName: String, shell: {}, deletePlatformNotice,
    document: { getElementById: el, querySelectorAll: () => [] },
    window: { addEventListener: (type, fn) => pageEvents.set(type, fn) },
    load: async () => { loads++; },
    VK: {
      async request(path, { method, body }) {
        assert.equal(method, "POST");
        const workId = decodeURIComponent(path.match(/^\/api\/works\/([^/]+)\/delete$/)[1]);
        const execute = () => handlers["work.delete"]({ workId, ...body });
        if (!body.version) {
          if (commits.some((entry) => entry.workId === workId)) {
            reads.push(workId);
            return recheck ? recheck(workId, execute) : execute();
          }
          assert.equal(previews.has(workId), false);
          mostPreviews = Math.max(mostPreviews, ++previewsInFlight);
          try {
            await new Promise(setImmediate);
            const plan = execute();
            previews.set(workId, plan);
            return plan;
          } finally {
            previewsInFlight--;
          }
        }
        mostCommits = Math.max(mostCommits, ++commitsInFlight);
        commits.push({ workId, version: body.version });
        try {
          await beforeCommit?.(workId);
          if (commit) return commit(workId, execute);
          return execute();
        } finally {
          commitsInFlight--;
        }
      },
    },
  });
  return {
    el, previews, commits, reads, progress, state,
    beforeunload: () => pageEvents.get("beforeunload")(),
    pagehide: () => pageEvents.get("pagehide")(),
    stats: () => ({ focused, loads, mostPreviews, mostCommits }),
  };
}

test("ACC-delete-14/15 一次预览确认连续删除 50 个作品", async () => {
  const works = Array.from({ length: 50 }, () => fixture());
  const page = batchPage(works);
  await page.el("batch-delete").fire("click");
  assert.equal(page.previews.size, 50);
  assert.equal(page.stats().mostPreviews, 4);
  assert.match(page.el("batch-plan").innerHTML, /删掉 <b>50<\/b> 个作品/);
  assert.doesNotMatch(page.el("batch-plan").innerHTML, /部分删除 <b>0<\/b>/);
  assert.match(page.el("batch-plan").innerHTML, /平台上的作品还在，要撤下请到平台处理/);
  assert.equal(page.stats().focused, "batch-cancel");
  assert.match(page.el("batch-confirm").textContent, /50/);
  assert.equal(page.commits.length, 0);

  const run = page.el("batch-confirm").fire("click");
  await page.el("batch-confirm").fire("click");
  await run;
  assert.deepEqual(page.commits, works.map(({ workId }) => ({ workId, version: page.previews.get(workId).version })));
  assert.deepEqual(page.progress.filter((s) => s.startsWith("正在删第")), works.map((_, i) => `正在删第 ${i + 1} / 50 个`));
  assert.equal(page.stats().mostCommits, 1);
  assert.equal(page.stats().loads, 1);
  assert.equal(page.state.selectedWorks.size, 0);
  assert.match(page.el("batch-summary").textContent, /删了 50 个，没删成 0 个，跳过 0 个/);
  for (const { workId } of works) assert.throws(() => store.showWork(workId), { code: "work_deleted" });
});

test("ACC-delete-14/15/17 删除已发布作品、跳过正在发的作品，过期与回执丢失只影响各自作品", async () => {
  const [whole, runningWork, stale, partial, lost, last] = Array.from({ length: 6 }, () => fixture());
  const published = partial.draft("bilibili");
  const unpublished = partial.draft("youtube");
  const lostPublished = lost.draft("youtube");
  const otherGroup = store.addGroup({ name: "回执丢失测试账号组" }).id;
  const otherAccount = store.addAccount({ platform: "bilibili", handle: "@lost-receipt", groupId: otherGroup }).id;
  const lostDraft = store.createPublish({
    workId: lost.workId, cutId: lost.cutIds[0], accountId: otherAccount, mode: "auto",
  }).id;
  for (const id of [published, lostPublished]) {
    db().prepare("UPDATE publish SET state = 'published', published_at = ? WHERE id = ?").run(Date.now(), id);
  }
  assert.deepEqual(handlers["work.show"]({ workId: lost.workId, group: lost.groupId })
    .work.cuts.flatMap((cut) => cut.publishes.map((p) => p.id)), [lostPublished]);
  const pending = runningWork.draft("bilibili");
  move(pending, "queued", "auto_running");
  const page = batchPage([whole, runningWork, stale, partial, lost, last], {
    commit(workId, execute) {
      const result = execute();
      if (workId === lost.workId) return {}; // 已执行，但回执读不到。
      return result;
    },
  });
  await page.el("batch-delete").fire("click");
  assert.match(page.el("batch-plan").innerHTML, /删掉 <b>5<\/b> 个作品/);
  assert.doesNotMatch(page.el("batch-plan").innerHTML, /部分删除/);
  const [skippedDraft] = handlers["work.delete"]({ workId: runningWork.workId }).blocked;
  const planText = page.el("batch-plan").innerHTML;
  assert.match(planText, /跳过 1 个作品.*正在发/);
  for (const text of [skippedDraft.cutTitle, skippedDraft.account, skippedDraft.nextStep]) {
    assert.ok(planText.includes(text), text);
  }
  const added = stale.draft("bilibili");
  await page.el("batch-confirm").fire("click");
  assert.deepEqual(page.commits.map(({ workId }) => workId), [whole, stale, partial, lost, last].map((w) => w.workId));
  assert.equal(page.commits[1].version, page.previews.get(stale.workId).version);
  assert.match(page.el("batch-summary").textContent, /删了 3 个，没删成 1 个，跳过 1 个。另核对到 1 个作品已不在列表/);
  assert.match(page.el("batch-issues").innerHTML, /请重新查看删除清单/);
  assert.match(page.el("batch-issues").innerHTML, /没收到结果，重新核对后作品已不在列表/);
  assert.deepEqual(page.reads, [lost.workId]);
  assert.deepEqual([...page.state.selectedWorks], [runningWork, stale].map((w) => w.workId));
  assert.deepEqual([published, unpublished, lostPublished, lostDraft, added, pending].map((id) => row(id).state),
    ["published", "canceled", "published", "canceled", "pending_confirm", "auto_running"]);
  assert.throws(() => store.showWork(last.workId), { code: "work_deleted" });

  const blocked = batchPage([runningWork]);
  await blocked.el("batch-delete").fire("click");
  assert.equal(blocked.el("batch-confirm").hidden, true);
  assert.match(blocked.progress.at(-1), /没有可删/);
  assert.match(blocked.el("batch-plan").innerHTML, /<details open>.*正在发/);
  await blocked.el("batch-confirm").fire("click");
  assert.equal(blocked.commits.length, 0);
});

test("ACC-delete-15 回执丢失后核对所有账号组，区分仍在、无法核对和已不在列表", async () => {
  const [otherGroup, unknown, gone] = Array.from({ length: 3 }, () => fixture());
  const published = otherGroup.draft("bilibili");
  move(published, "queued", "auto_running", "published");
  const secondGroup = store.addGroup({ name: "另一账号组" }).id;
  const accountId = store.addAccount({ platform: "bilibili", handle: "@other-group", groupId: secondGroup }).id;
  const draft = store.createPublish({
    workId: otherGroup.workId, cutId: otherGroup.cutIds[0], accountId, mode: "auto",
  }).id;
  assert.deepEqual(handlers["work.show"]({ workId: otherGroup.workId, group: otherGroup.groupId })
    .work.cuts.flatMap((cut) => cut.publishes.map((p) => p.id)), [published]);
  const page = batchPage([otherGroup, unknown, gone], {
    commit(workId, execute) {
      if (workId === gone.workId) execute();
      throw new Error("连接中断");
    },
    recheck(workId, execute) {
      if (workId === unknown.workId) throw new Error("仍然断网");
      return execute();
    },
  });
  await page.el("batch-delete").fire("click");
  await page.el("batch-confirm").fire("click");
  assert.deepEqual(page.commits.map(({ workId }) => workId), [otherGroup.workId, unknown.workId, gone.workId]);
  assert.deepEqual(page.reads, [otherGroup.workId, unknown.workId, gone.workId]);
  assert.equal(row(draft).state, "pending_confirm");
  const issues = page.el("batch-issues").innerHTML;
  assert.match(issues, /还看到 2 条：.*长片 · bilibili · @other-group/);
  assert.match(issues, /没收到结果，请到各账号组核对/);
  assert.match(issues, /没收到结果，重新核对后作品已不在列表/);
  assert.match(page.el("batch-summary").textContent, /删了 0 个，没删成 2 个，跳过 0 个。另核对到 1 个作品已不在列表/);
  assert.deepEqual([...page.state.selectedWorks], [otherGroup.workId, unknown.workId]);
  assert.throws(() => store.showWork(gone.workId), { code: "work_deleted" });

  const skipped = batchPage([gone]);
  await skipped.el("batch-delete").fire("click");
  assert.match(skipped.el("batch-plan").innerHTML, /作品已经不在了/);
  assert.equal(skipped.el("batch-confirm").hidden, true);
});

test("ACC-delete-15 回执丢失后，部分稿件仍在或原定移除的作品仍在时保留勾选", async () => {
  const partial = fixture();
  const published = partial.draft("youtube");
  move(published, "queued", "auto_running", "published");
  const removedDraft = partial.draft("bilibili");
  const remainingDraft = partial.draft("douyin");
  const whole = fixture();
  const onlyDraft = whole.draft("bilibili");
  const page = batchPage([partial, whole], {
    commit(workId) {
      if (workId === whole.workId) whole.draft("youtube");
      remove({ publishId: workId === partial.workId ? removedDraft : onlyDraft });
      throw new Error("连接中断");
    },
  });
  await page.el("batch-delete").fire("click");
  await page.el("batch-confirm").fire("click");
  assert.deepEqual(page.reads, [partial.workId, whole.workId]);
  assert.deepEqual([published, removedDraft, remainingDraft, onlyDraft].map((id) => row(id).state),
    ["published", "canceled", "pending_confirm", "canceled"]);
  assert.equal(store.showWork(whole.workId).id, whole.workId);
  assert.match(page.el("batch-summary").textContent, /删了 0 个，没删成 2 个，跳过 0 个/);
  const issues = page.el("batch-issues").innerHTML;
  assert.match(issues, /还看到 2 条：.*长片 · douyin/);
  assert.match(issues, /清单中的待删平台稿已全部清理，但原定移除的作品仍在/);
  assert.deepEqual([...page.state.selectedWorks], [partial.workId, whole.workId]);
});

test("ACC-delete-15 删除请求挂起时，反复关闭对话框会恢复进度和焦点", async () => {
  const f = fixture();
  const pending = Promise.withResolvers();
  const page = batchPage([f], { beforeCommit: () => pending.promise });
  const dialog = page.el("batch-dialog");
  await page.el("batch-delete").fire("click");
  const run = page.el("batch-confirm").fire("click");
  for (let i = 0; i < 2; i++) {
    dialog.close();
    assert.equal(dialog.open, true);
    assert.equal(page.stats().focused, "batch-progress");
    assert.equal(page.progress.at(-1), "正在删第 1 / 1 个");
    assert.equal(page.el("batch-confirm").disabled, true);
  }
  pending.resolve();
  await run;
  assert.equal(dialog.open, false);
  assert.equal(page.stats().focused, "batch-summary");
  assert.equal(page.commits.length, 1);
  assert.throws(() => store.showWork(f.workId), { code: "work_deleted" });
});

test("ACC-delete-15 断网后重读仍在的稿，离开页面只允许已发出的请求完成", async () => {
  const [lost, last, first, unsent] = Array.from({ length: 4 }, () => fixture());
  const draft = lost.draft("bilibili");
  const page = batchPage([lost, last], {
    commit(workId, execute) {
      if (workId === lost.workId) throw new Error("连接中断");
      return execute();
    },
  });
  await page.el("batch-delete").fire("click");
  await page.el("batch-confirm").fire("click");
  assert.equal(row(draft).state, "pending_confirm");
  assert.match(page.el("batch-issues").innerHTML, /没收到结果，重新核对后作品仍在.*看到 1 条/);
  assert.deepEqual([...page.state.selectedWorks], [lost.workId]);
  assert.throws(() => store.showWork(last.workId), { code: "work_deleted" });

  const pending = Promise.withResolvers();
  const leaving = batchPage([first, unsent], { beforeCommit: () => pending.promise });
  await leaving.el("batch-delete").fire("click");
  const run = leaving.el("batch-confirm").fire("click");
  leaving.pagehide();
  pending.resolve();
  await run;
  assert.deepEqual(leaving.commits.map(({ workId }) => workId), [first.workId]);
  assert.throws(() => store.showWork(first.workId), { code: "work_deleted" });
  assert.equal(store.showWork(unsent.workId).id, unsent.workId);
});

test("ACC-delete-15 刷新时在途请求先失败、pagehide 后到，也不再删下一个", async () => {
  const [first, next] = [fixture(), fixture()];
  for (const f of [first, next]) f.draft("bilibili");
  const pending = Promise.withResolvers();
  const page = batchPage([first, next], { beforeCommit: () => pending.promise });
  page.beforeunload();
  await page.el("batch-delete").fire("click");
  page.beforeunload(); // 确认框还没点时没走成，不影响之后的删除。
  const run = page.el("batch-confirm").fire("click");
  page.beforeunload();
  pending.reject(new TypeError("Failed to fetch"));
  await run;
  page.pagehide();
  assert.deepEqual(page.commits.map(({ workId }) => workId), [first.workId]);
  assert.equal(store.showWork(next.workId).id, next.workId);
  assert.match(page.el("batch-issues").innerHTML, /离开页面时还未发起删除/);
  assert.deepEqual([...page.state.selectedWorks], [first.workId, next.workId]);
});

test("ACC-delete-01/02 CLI、HTTP 结果一致：先看清单，带版本才删；拒绝时带回新清单", async () => {
  const f = fixture();
  const [one, two] = [f.draft("bilibili"), f.draft("youtube")];
  const daemon = await startDaemon({ offline: true, port: 0, handlers });
  const post = async (path, body) => (await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json();
  try {
    const viaCli = JSON.parse((await cli("publish", "delete", one)).stdout);
    const viaHttp = await post(`/api/publishes/${one}/delete`, {});
    const direct = previewOf(one);
    for (const [key, value] of Object.entries(direct)) {
      assert.deepEqual(viaCli[key], JSON.parse(JSON.stringify(value)), key);
      assert.deepEqual((viaHttp.data ?? viaHttp)[key], JSON.parse(JSON.stringify(value)), key);
    }
    assert.match((await cli("publish", "delete", one, "--human")).stdout, new RegExp(`--confirm ${direct.version}`));
    const stale = await post(`/api/works/${f.workId}/delete`, { version: "旧的" });
    assert.equal(stale.error.code, "delete_list_changed");
    assert.equal(stale.error.current.version, handlers["work.delete"]({ workId: f.workId }).version);
    assert.equal(JSON.parse((await cli("publish", "delete", one, "--confirm", direct.version)).stdout).state, "canceled");
    assert.equal(row(two).state, "pending_confirm");
    const { version } = handlers["work.delete"]({ workId: f.workId });
    assert.match((await cli("work", "delete", f.workId, "--confirm", version, "--human")).stdout, /已经从发布机删除/);
    await assert.rejects(cli("publish", "restore", one), (err) => /已经删除/.test(err.stdout + err.stderr));
    assert.ok(db().prepare("SELECT COUNT(*) AS n FROM command_audit WHERE name = 'work.delete'").get().n >= 2);
  } finally {
    await daemon.close();
  }
});

test("ACC-delete-05 成片确认和先不发的各出口保留原结果，只附加本成片的删除清单", async (t) => {
  updateConfig({ plan: { rules: { default: { min_gap_minutes: 10, daily_cap: 10 } } } });
  t.after(() => updateConfig({ plan: { rules: { default: { min_gap_minutes: null, daily_cap: null } } } }));
  const now = Date.now();
  const at = now + 5 * 3600e3;
  const approve = ({ cutId }, args) => store.approvePublishes({ cutId, now, ...args });
  const skip = ({ cutId }, args) => handlers["publish.skip"]({ cutId, ...args });
  const unset = (f) => f.draft("xiaohongshu", { timeSource: "system", at });
  const marks = ({ cutId }) => store.confirmChoice({ cutId, now }).seen;
  const approveSeen = (_fixture, args) => handlers["publish.approve"](args);
  const tiktokDraft = (f) => { f.tiktokId = f.draft("tiktok-api", { mode: "draft" }); };
  const tiktokSeen = (f) => store.confirmChoice({ publishId: f.tiktokId, now }).seen;
  const tiktokRefusal = "TikTok 官方接口的平台稿要在该条填写设置并单独确认";
  const checkTikTokRefusal = (e) => {
    assert.equal(e.message, `${tiktokRefusal}。${e.deleted[0].reason}`);
    assert.deepEqual(Object.keys(e), ["deleted"]);
  };
  const cases = [
    { name: "确认", action: approve, setup: (f) => f.draft("xiaohongshu"), check: (r) => assert.equal(r.approved.length, 1) },
    { name: "按选定时间确认", action: approve, setup: unset, args: (f) => ({ seen: marks(f), at }), check: (r) => assert.equal(r.approved[0].scheduledAt, at) },
    { name: "重复确认", action: approve, setup: (f) => move(f.draft("xiaohongshu"), "queued"), check: (r) => assert.equal(r.already, true) },
    { name: "时段挡住", action: approve, setup: (f) => {
      move(f.draft("xiaohongshu", { cut: 1, at: now }), "queued");
      f.draft("xiaohongshu", { at });
    }, args: () => ({ when: "now" }), check: (r) => assert.deepEqual([r.approved.length, r.held[0].code], [0, "plan_min_gap"]) },
    { name: "全部被挡", action: approve, setup: (f) => {
      f.draft("xiaohongshu");
      store.setAccountState(f.accounts.xiaohongshu, "banned");
    }, error: "publish_blocked", check: (e) => assert.equal(e.blocked[0].blockers[0].code, "account_banned") },
    { name: "缺平台设置", action: approve, setup: (f) => f.draft("tiktok-api"), error: undefined, check: (e) => assert.match(e.message, /先选隐私级别/) },
    { name: "只剩单独确认的稿", action: approve, setup: (f) => f.draft("tiktok-api", { mode: "draft" }), error: undefined,
      check: (e) => assert.match(e.hint, /--publish/) },
    { name: "只传 seen 点名 TikTok 官方接口稿", action: approveSeen, setup: tiktokDraft,
      args: (f) => ({ seen: tiktokSeen(f) }), error: undefined, check: checkTikTokRefusal },
    { name: "同时传 cutId 和 TikTok 官方接口稿的 seen", action: approveSeen, setup: tiktokDraft,
      args: (f) => ({ cutId: f.cutId, seen: tiktokSeen(f) }), error: undefined, check: checkTikTokRefusal },
    { name: "seen 同时点名普通稿和 TikTok 官方接口稿", action: approveSeen, setup: (f) => {
      tiktokDraft(f);
      f.draft("xiaohongshu");
    }, args: (f) => ({ seen: [...marks(f), ...tiktokSeen(f)] }), error: undefined, check: checkTikTokRefusal },
    { name: "没有删除稿时 TikTok 官方接口稿的拒绝原样返回", action: approveSeen, setup: tiktokDraft,
      args: (f) => ({ seen: tiktokSeen(f) }), error: undefined, include: false, noDeletion: true,
      check: (e) => { assert.equal(e.message, tiktokRefusal); assert.deepEqual(Object.keys(e), []); } },
    { name: "没可确认的稿", action: approve, error: "publish_deleted", check: (e) => assert.match(e.message, /没有等待确认/) },
    { name: "还没选时间", action: approve, setup: unset, error: "time_not_chosen", check: (e) => assert.ok(e.choice.at > now) },
    { name: "选了过去的时间", action: approve, setup: unset, args: (f) => ({ seen: marks(f), at: now - 1 }),
      error: "E_TIME_PAST", check: (e) => assert.ok(e.choice.seen.length && e.conflicts[0].code === "E_TIME_PAST") },
    { name: "选了不存在的钟点", action: approve, setup: unset, args: (f) => ({ seen: marks(f), at, missingClock: true }),
      error: "E_TIME_NONEXISTENT", check: (e) => assert.ok(e.choice.seen.length && e.conflicts[0].code === "E_TIME_NONEXISTENT") },
    { name: "所选时段与另一条稿太近", action: approve, setup: (f) => {
      unset(f);
      move(f.draft("xiaohongshu", { cut: 1, at }), "queued");
    }, args: (f) => ({ seen: marks(f), at }), error: "plan_min_gap",
      check: (e) => assert.ok(e.choice.seen.length && e.conflicts[0].code === "plan_min_gap") },
    { name: "所选日期达到每日上限", action: approve, setup: (f) => {
      unset(f);
      f.cutIds.slice(3).forEach((_, i) => move(f.draft("xiaohongshu", { cut: i + 3, at }), "queued"));
    }, args: (f) => ({ seen: marks(f), at }), error: "plan_daily_cap", extraCuts: 10,
      check: (e) => assert.ok(e.choice.seen.length && e.conflicts[0].code === "plan_daily_cap") },
    { name: "确认前时段被占", action: approve, setup: (f) => {
      f.live = f.draft("xiaohongshu", { at });
      f.seen = marks(f);
      move(f.draft("xiaohongshu", { cut: 1, at }), "queued");
    }, args: (f) => ({ seen: f.seen }), error: "confirm_stale",
      check: (e, f) => assert.match(e.current.find(({ publishId }) => publishId === f.live).reason, /最早|可用时间/) },
    { name: "同账号的两支片需分开选", action: approve, setup: (f) => {
      unset(f);
      f.draft("xiaohongshu", { cut: 1, timeSource: "system", at });
    }, args: (f) => ({ cutId: null, seen: f.cutIds.slice(0, 2).flatMap((cutId) => marks({ cutId })) }),
      error: "confirm_split", check: (e) => assert.equal(e.choice.split.length, 2) },
    { name: "确认参数错误", action: approve, args: (f) => ({ publishId: f.id }), error: undefined, include: false,
      check: (e) => assert.match(e.message, /二选一/) },
    { name: "只传核对标记但跨作品", action: approve, setup: (f) => {
      f.draft("xiaohongshu");
      f.other = fixture();
      f.other.draft("xiaohongshu");
    }, args: (f) => ({ cutId: null, seen: [...marks(f), ...marks({ cutId: f.other.cutIds[0] })] }),
      error: undefined, include: false, check: (e) => assert.match(e.message, /同一个作品/) },
    { name: "批量操作写库失败", action: approve, setup: (f) => f.draft("xiaohongshu"), sqlFailure: true,
      error: "ERR_SQLITE_ERROR", include: false, check: (e) => assert.match(e.message, /测试写库失败/) },
    { name: "先不发", action: skip, setup: (f) => f.draft("xiaohongshu"), check: (r) => assert.equal(r.skipped.length, 1) },
    { name: "已经先不发", action: skip, setup: (f) => move(f.draft("xiaohongshu"), "skipped"), check: (r) => assert.equal(r.already, true) },
    { name: "没稿可先不发", action: skip, error: "publish_deleted", check: (e) => assert.match(e.message, /没有等待确认.*可以挂起/) },
    { name: "先不发参数错误", action: skip, args: (f) => ({ publishId: f.id }), error: "invalid_skip_target", include: false },
    { name: "先不发写库失败", action: skip, setup: (f) => f.draft("xiaohongshu"), sqlFailure: true,
      error: "ERR_SQLITE_ERROR", include: false, check: (e) => assert.match(e.message, /测试写库失败/) },
    { name: "确认拿不到写锁", action: approve, lock: true, error: "publish_busy", include: false },
    { name: "先不发拿不到写锁", action: skip, lock: true, error: "publish_busy", include: false },
    { name: "确认整个已删作品的成片", action: approve, whole: true, error: "work_deleted" },
    { name: "先不发整个已删作品的成片", action: skip, whole: true, error: "work_deleted" },
  ];
  for (const entry of cases) await t.test(entry.name, () => {
    const f = fixture(["操作成片", "另一支成片", "这次不涉及的成片",
      ...Array.from({ length: entry.extraCuts ?? 0 }, (_, i) => `其他排期成片 ${i + 1}`)]);
    f.cutId = f.cutIds[0];
    f.id = f.draft("bilibili");
    const unrelated = f.draft("youtube", { cut: 2 });
    if (entry.whole) remove({ workId: f.workId });
    else if (!entry.noDeletion) {
      f.draft("shipinhao", { cut: 2 });
      remove({ publishId: f.id });
      remove({ publishId: unrelated });
    }
    entry.setup?.(f);
    const args = entry.args?.(f);
    const run = () => entry.action(f, args);
    const before = dump();
    const blocker = entry.lock ? new DatabaseSync(core.paths().db) : null;
    if (entry.sqlFailure) db().exec("CREATE TEMP TRIGGER fail_batch BEFORE UPDATE OF state ON publish BEGIN SELECT RAISE(ABORT, '测试写库失败'); END");
    try {
      blocker?.exec("BEGIN IMMEDIATE");
      const check = (value) => {
        if (entry.include === false) {
          assert.equal(value.deleted, undefined);
          assert.doesNotMatch(value.message, /B站这条已经删除/);
        } else {
          assert.deepEqual(value.deleted.map(({ publishId }) => publishId), [f.id]);
          assert.match(value.deleted[0].reason, /已经删除/);
          if (value instanceof Error) assert.ok(value.message.includes(value.deleted[0].reason));
        }
        entry.check?.(value, f);
      };
      if ("error" in entry) {
        assert.throws(run, (err) => {
          assert.equal(err.code, entry.error);
          check(err);
          return true;
        });
        assert.equal(dump(), before);
      } else check(run());
    } finally {
      blocker?.close();
      if (entry.sqlFailure) db().exec("DROP TRIGGER fail_batch");
    }
  });
});

test("ACC-delete-05 只传 seen 跨成片确认，附带每支相邻删除稿，其他成片不涉及", () => {
  const f = fixture(["甲", "乙", "丙"]);
  const live = [f.draft("xiaohongshu"), f.draft("douyin", { cut: 1 })];
  const deleted = [f.draft("bilibili"), f.draft("youtube", { cut: 1 }), f.draft("tiktok", { cut: 2 })];
  deleted.forEach((publishId) => remove({ publishId }));
  const seen = f.cutIds.slice(0, 2).flatMap((cutId) => store.confirmChoice({ cutId }).seen);
  const r = handlers["publish.approve"]({ seen });
  assert.deepEqual(new Set(r.approved.map(({ publishId }) => publishId)), new Set(live));
  assert.deepEqual(new Set(r.deleted.map(({ publishId }) => publishId)), new Set(deleted.slice(0, 2)));
});

test("ACC-delete-05 删除稿已在 current 里，原字段保留，HTTP 和 CLI 客户端只报告一次", async () => {
  const f = fixture(["长片", "另一支"]);
  const [cutId] = f.cutIds;
  const publishId = f.draft("bilibili");
  f.draft("youtube", { cut: 1 });
  const args = { cutId, seen: store.confirmChoice({ cutId }).seen };
  remove({ publishId });
  const daemon = await startDaemon({ offline: true, port: 0, handlers });
  try {
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/publishes/approve`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
    });
    const { error } = await res.json();
    assert.equal(error.code, "confirm_stale");
    assert.equal(error.current[0].publishId, publishId);
    assert.equal(error.current[0].state, "canceled");
    assert.equal(error.current[0].reason, error.deleted[0].reason);
    assert.equal(error.message.split(error.deleted[0].reason).length, 2);
    await assert.rejects(call("publish.approve", args), (err) => {
      assert.deepEqual([err.code, err.message, err.current, err.deleted], [error.code, error.message, error.current, error.deleted]);
      return true;
    });
    await assert.rejects(cli("publish", "approve", "--cut", cutId, "--seen", args.seen.join(",")), (err) => {
      const viaCli = JSON.parse(err.stdout).error;
      assert.deepEqual([viaCli.code, viaCli.message, viaCli.current, viaCli.deleted],
        [error.code, error.message, error.current, error.deleted]);
      return true;
    });
  } finally {
    await daemon.close();
  }
});

test("ACC-delete-05 提交结果未知，确认和跳过都不附带删除清单", (t) => {
  const f = fixture();
  const [cutId] = f.cutIds;
  f.draft("xiaohongshu");
  remove({ publishId: f.draft("bilibili") });
  const before = dump();
  const conn = db();
  const exec = conn.exec.bind(conn);
  t.mock.method(conn, "exec", (sql) => {
    if (sql === "COMMIT") throw new Error("测试提交异常");
    exec(sql);
    if (sql === "ROLLBACK") throw new Error("测试回滚回执丢失");
  });
  for (const name of ["publish.approve", "publish.skip"]) {
    assert.throws(() => handlers[name]({ cutId }), (err) => err.code === "publish_outcome_unknown"
      && err.deleted === undefined && !err.message.includes("已经删除"));
    assert.equal(dump(), before);
  }
});

for (const platform of ["youtube", "tiktok", "tiktok-api"]) {
  for (const hasSubmission of [true, false]) {
    test(`ACC-restore-01 ${platform} 结果不明且${hasSubmission ? "有" : "没有"}提交记录，恢复后再确认不创建发布任务`, () => {
      const publishId = fixture().draft(platform, { mode: platform === "tiktok-api" ? "draft" : "auto" });
      const ledger = publishSubmissionLedger(platform);
      attempt(publishId);
      if (hasSubmission) ledger.recordPublishClick(publishId, Date.now());
      applyPublishError(publishId, new AdapterError("result_unconfirmed", "上次没确认到结果"));
      const runs = () => db().prepare("SELECT * FROM run WHERE kind = 'publish' AND target_id = ?").all(publishId);
      const before = runs();
      handlers["publish.drop"]({ publishId });
      assert.equal(row(publishId).state, "canceled");
      assert.equal(row(publishId).error_code, "result_unconfirmed");
      const message = row(publishId).error_message;
      const restored = handlers["publish.restore"]({ publishId });
      assert.equal(restored.state, "pending_confirm");
      assert.match(restored.reconfirmReason, /先到.*看一眼/);
      assert.deepEqual([row(publishId).error_code, row(publishId).error_message], ["result_unconfirmed", message]);
      assert.deepEqual(runs(), before);
      assert.equal(ledger.hasPublishClick(publishId), hasSubmission);
      const { approved } = handlers["publish.approve"]({ publishId });
      assert.deepEqual([approved[0].state, approved[0].runId], ["notify_pending", null]);
      assert.deepEqual([row(publishId).state, row(publishId).error_code], ["notify_pending", "result_unconfirmed"]);
      assert.deepEqual(runs(), before);
    });
  }
}

const markPublishedDeleted = (publishId) => remove({ publishId });

function publishFixture(publishId, publishedAt, externalId, state = "published") {
  move(publishId, "queued", "auto_running");
  core.transitionPublish(publishId, state, { patch: { published_at: publishedAt, external_id: externalId } });
}

test("ACC-delete-18 已发布稿从作品、日历、今天和数据查询消失，保留排期占用和其他作品的排名", () => {
  const f = fixture(["删除的成片", "还在的成片"]);
  const day = 86400e3;
  // 两条稿相隔 1 小时，固定在中午，任何时刻运行都落在同一天。
  const at = new Date(Date.now() - 3 * day).setHours(12, 0, 0, 0);
  const deleted = f.draft("bilibili", { at });
  const live = f.draft("bilibili", { cut: 1, at });
  const accountId = f.accounts.bilibili;
  const externalId = "BV0123456789";
  publishFixture(deleted, at, externalId);
  publishFixture(live, at + 3600e3, "BV1123456789");
  recordSnapshot({ publishId: deleted, source: "api", status: "ok", metrics: { play: 600 }, capturedAt: at + day });
  recordSnapshot({ publishId: live, source: "api", status: "ok", metrics: { play: 200 }, capturedAt: at + day + 3600e3 });
  const post = db().prepare("SELECT id FROM post WHERE publish_id=?").get(deleted).id;
  const list = (seen, total) => store.recordListPage(accountId, [
    { externalId, title: "已删除平台作品", publishedAt: at, source: "api", metrics: { play: total } },
    ...Array.from({ length: 4 }, (_, i) => ({
      externalId: `unlinked-${i}`, title: `账号作品 ${i}`, publishedAt: at, source: "api", metrics: { play: i + 1 },
    })),
  ], { capturedAt: seen, followersTotal: total });
  list(at + day + 3600e3, 800);
  list(at + 2 * day, 900);
  assert.equal(handlers["stats.posts"]({ group: f.groupId }).rows.find((p) => p.publishId === live).ranks.play.of, 6);
  assert.equal(baselineFor({ publishId: live, accountId, publishedAt: at + 3600e3 }).historyCount, 1);
  const totals = () => handlers["stats.daily"]({ group: f.groupId, metric: "fans_delta" });
  const followers = totals();
  assert.ok(followers.accounts.length);
  const beforePlay = handlers["stats.daily"]({ group: f.groupId, metric: "play" });
  const count = buildBootstrap().rollup.counts.publishedPublishes;
  const before = row(deleted);

  markPublishedDeleted(deleted);

  assert.deepEqual(row(deleted), before);
  assert.equal(buildBootstrap().rollup.counts.publishedPublishes, count - 1);
  assert.deepEqual(store.showWork(f.workId).cuts.flatMap((cut) => cut.publishes.map(({ id }) => id)), [live]);
  assert.deepEqual(handlers["work.list"]({ group: f.groupId }).works.find((w) => w.id === f.workId).platformList.map((p) => p.publishId), [live]);
  assert.ok(!JSON.stringify(handlers.today({ group: f.groupId })).includes(deleted));
  const calendar = handlers["publish.list"]({ group: f.groupId, from: at, to: at + 3600e3 });
  assert.deepEqual(calendar.rows.map((r) => r.id), [live]);
  assert.equal(calendar.quota[0].used, 2);
  const slot = takenSlots(accountId, "").find((item) => item.t === at);
  assert.deepEqual(slot, { t: at, state: "published", message: "这条作品已在 Hifabu 删除，但已发布，仍计入排期规则" });
  assert.ok(!JSON.stringify(handlers["schedule.list"]({ group: f.groupId, from: at, to: at + 3600e3 })).includes(deleted));
  assert.deepEqual(handlers["stats.works"]({ group: f.groupId }).rows.map((r) => r.publishId), [live]);
  assert.deepEqual(handlers["stats.series"]({ publishId: deleted }).points, []);
  assert.equal(play24hOf(deleted, at), null);
  assert.equal(baselineFor({ publishId: live, accountId, publishedAt: at + 3600e3 }).historyCount, 0);
  assert.deepEqual(totals(), followers);
  assert.notDeepEqual(handlers["stats.daily"]({ group: f.groupId, metric: "play" }), beforePlay);
  assert.equal(handlers["stats.posts"]({ group: f.groupId }).rows.find((p) => p.publishId === live).ranks.play.of, 5);
  assert.deepEqual(handlers["stats.post"]({ id: db().prepare("SELECT id FROM post WHERE publish_id=?").get(live).id }).ranks.play, { rank: 1, of: 5 });
  assert.throws(() => handlers["stats.post"]({ id: post }), /没有这条作品/);
  assert.ok(!store.feedbackRecords({ groupId: f.groupId }).posts.some((p) => p.externalId === externalId));
  assert.ok(!store.statsPushPosts([accountId], Date.now()).some((p) => p.external_id === externalId));
  assert.ok(!store.collectDetailCandidates(accountId, Date.now()).includes(externalId));
  const snapshots = db().prepare("SELECT * FROM post_snapshot WHERE post_id=?").all(post);
  store.recordListPostDetail(accountId, externalId, { capturedAt: Date.now(), metrics: { play: 999 }, fields: ["play"] });
  list(Date.now(), 1000);
  assert.deepEqual(db().prepare("SELECT * FROM post_snapshot WHERE post_id=?").all(post), snapshots);
});

test("ACC-delete-18 列表按账号和编号拦截删除记录，异账号和同名不同编号照常记入", () => {
  const f = fixture(["同名", "另一支成片"]);
  const deleted = f.draft("bilibili");
  const other = f.draft("bilibili", { cut: 1 });
  const noId = f.draft("shipinhao");
  const otherGroup = store.addGroup({ name: "异账号组" }).id;
  const anotherAccount = store.addAccount({ platform: "bilibili", handle: "@different-account", groupId: otherGroup }).id;
  const at = Date.now();
  const externalId = "BV0123456789";
  publishFixture(deleted, at, externalId);
  publishFixture(other, at, externalId);
  publishFixture(noId, at - 7 * 86400e3, "同名");
  markPublishedDeleted(deleted);
  markPublishedDeleted(noId);
  // 模拟早期列表留过一条尚未关联任何发布稿的同编号作品。
  db().prepare("UPDATE post SET publish_id=NULL WHERE publish_id=?").run(deleted);
  const item = { externalId, title: "同名", source: "api", publishedAt: at, metrics: { play: 99 } };
  store.recordListPage(f.accounts.bilibili, [item], { capturedAt: at + 1 });
  assert.equal(db().prepare("SELECT publish_id FROM post WHERE account_id=? AND external_id=?").get(f.accounts.bilibili, externalId).publish_id, null);
  assert.ok(!handlers["stats.posts"]({ group: f.groupId }).rows.some((p) => p.externalId === externalId));
  store.recordListPage(anotherAccount, [item], { capturedAt: at + 1 });
  store.recordListPage(f.accounts.shipinhao, [{ ...item, externalId: "actual-platform-id" }], { capturedAt: at + 1 });
  assert.deepEqual(handlers["stats.posts"]({ group: f.groupId }).rows.map((p) => p.accountId), [f.accounts.shipinhao]);
  assert.deepEqual(handlers["stats.posts"]({ group: otherGroup }).rows.map((p) => p.accountId), [anotherAccount]);
  db().prepare("DELETE FROM post WHERE account_id=? AND external_id=?").run(f.accounts.bilibili, externalId);
  store.recordListPage(f.accounts.bilibili, [item], { capturedAt: at + 2 });
  assert.equal(db().prepare("SELECT id FROM post WHERE account_id=? AND external_id=?").get(f.accounts.bilibili, externalId), undefined);
});

test("ACC-delete-18 实际删除将可靠编号和当时的 Hifabu 账号一起留给同步，重启后仍可补报", async () => {
  const f = fixture();
  const publishId = f.draft("bilibili");
  const externalId = "BV0123456789";
  const cloudAccount = f.workId;
  publishFixture(publishId, Date.now() - 100 * 86400e3, externalId);
  const authenticated = createCoreHandlers({ samples: { access: () => ({ account: cloudAccount, current: () => true }) } });
  const plan = authenticated["work.delete"]({ workId: f.workId });
  assert.deepEqual(store.statsPushDeletions(cloudAccount), []);
  authenticated["work.delete"]({ workId: f.workId, version: plan.version });
  core.close();
  core.migrate();
  assert.deepEqual(store.statsPushDeletions("different-account"), []);
  assert.deepEqual(store.statsPushDeletions(cloudAccount).map(({ id, platform, externalId }) => [id, platform, externalId]),
    [[publishId, "bilibili", externalId]]);
  const sent = [];
  const pusher = createStatsPusher({ access: () => ({
    identity: cloudAccount, account: cloudAccount, current: () => true,
    async push(body) {
      sent.push(...(body.deletions ?? []));
      return { collectFor: [], results: Object.fromEntries(Object.entries(body).map(([kind, rows]) => [kind, rows.map(() => "accepted")])) };
    },
  }) });
  await pusher.pulse();
  assert.deepEqual(sent.map(({ platform, externalId }) => [platform, externalId]), [["bilibili", externalId]]);
  assert.deepEqual(store.statsPushDeletions(cloudAccount), []);
});

test("ACC-delete-18 只有标题的删除记录不隐藏历史误关联的同名作品，也不补报它的编号", () => {
  const f = fixture(["同名"]);
  const now = Date.now();
  const day = 86400e3;
  const at = now - 9 * day;
  const publishId = f.draft("shipinhao", { at });
  const accountId = f.accounts.shipinhao;
  const cloudAccount = "fixture-account";
  publishFixture(publishId, at, "同名");
  const item = {
    externalId: "different-post-id", title: "同名", publishedAt: at + 7 * day,
    source: "api", metrics: { play: 42 },
  };
  store.recordListPage(accountId, [item], { capturedAt: now - 2000 });
  const post = db().prepare("SELECT id, publish_id FROM post WHERE account_id=? AND external_id=?").get(accountId, item.externalId);
  assert.equal(post.publish_id, publishId, "旧版列表的标题匹配确实建立了关联");

  store.inTransaction(() => store.recordPublishDeletion(db(), { publishId, workId: f.workId, version: "fixture", now, cloudAccount }));
  const read = () => handlers["stats.posts"]({ group: f.groupId }).rows;
  assert.deepEqual(read().map(({ externalId, publishId }) => [externalId, publishId]), [[item.externalId, null]]);
  assert.equal(handlers["stats.post"]({ id: post.id }).fromHifabu, false);
  assert.ok(store.collectDetailCandidates(accountId, now).includes(item.externalId));
  assert.deepEqual(store.statsPushDeletions(cloudAccount), []);
  assert.deepEqual(store.feedbackRecords({ groupId: f.groupId, publishedOnly: true }).posts, []);
  const [ordinaryPost] = store.statsPushPosts([accountId], now);
  assert.equal(ordinaryPost.external_id, item.externalId);
  assert.equal(ordinaryPost.publish_id, null);
  assert.equal(ordinaryPost.work_id, null);

  store.recordListPage(accountId, [{ ...item, metrics: { play: 84 } }], { capturedAt: now - 1000 });
  const [after] = read();
  assert.equal(after.id, post.id);
  assert.equal(after.latest.metrics.play, 84);
  assert.equal(after.publishId, null);
  assert.equal(db().prepare("SELECT publish_id FROM post WHERE id=?").get(post.id).publish_id, null);
  assert.deepEqual(store.statsPushDeletions(cloudAccount), []);
});

function titleDeletionFixture(cuts = ["短标题"], { platform = "shipinhao", age = 3600e3 } = {}) {
  const f = fixture(cuts);
  const now = Date.now();
  const publishedAt = now - age;
  const id = f.draft(platform, { at: publishedAt });
  const accountId = f.accounts[platform];
  const cloudAccount = f.workId;
  publishFixture(id, publishedAt, "短标题");
  const removeTitlePublish = (publishId = id, deletedAt = now) => store.inTransaction(() =>
    store.recordPublishDeletion(db(), { publishId, workId: f.workId, version: "title-fixture", now: deletedAt, cloudAccount }));
  const post = (externalId, at = publishedAt) => ({
    externalId, title: "平台显示的正文", shortTitle: "短标题", publishedAt: at, source: "api", metrics: { play: 42 },
  });
  const read = () => handlers["stats.posts"]({ group: f.groupId }).rows;
  const deletions = () => store.statsPushDeletions(cloudAccount);
  return { ...f, now, id, publishedAt, platform, accountId, removeTitlePublish, post, read, deletions };
}

test("ACC-delete-18 时间窗内互相唯一的旧视频号作品在登记删除时隐藏并补报", () => {
  const f = titleDeletionFixture();
  const minute = 60e3;
  const submittedAt = f.publishedAt - 25 * minute;
  publishClickLedger("shipinhao").recordPublishClick(f.id, submittedAt);
  const { shortTitle, ...legacyPost } = f.post("already-collected", submittedAt - 10 * minute);
  const item = { ...legacyPost, title: shortTitle };
  store.recordListPage(f.accountId, [item], {
    capturedAt: f.now - 1, complete: true, oldestSeenAt: item.publishedAt, stopReason: "since",
  });
  assert.deepEqual(f.read().map(({ externalId }) => externalId), [item.externalId]);
  assert.equal(f.read()[0].publishId, null, "认定不依赖已有的标题关联");
  const state = row(f.id);

  f.removeTitlePublish();

  assert.deepEqual(row(f.id), state);
  assert.deepEqual(f.read(), []);
  assert.equal(db().prepare("SELECT external_id FROM publish_deletion_push WHERE publish_id=?").get(f.id).external_id, item.externalId);
  assert.deepEqual(f.deletions().map(({ externalId }) => externalId), [item.externalId]);
  assert.deepEqual(store.statsPushPosts([f.accountId], f.now), []);
});

test("ACC-delete-18 删除后才采集到的视频号作品在发布时刻前后十分钟内隐藏并补报", () => {
  const f = titleDeletionFixture();
  f.removeTitlePublish();
  assert.deepEqual(f.deletions(), []);
  const item = f.post("collected-after-delete", f.publishedAt + 10 * 60e3);

  store.recordListPage(f.accountId, [{ ...item, publishedAt: null }], { capturedAt: f.now - 1 });
  assert.deepEqual(f.deletions(), []);
  store.recordListPage(f.accountId, [item], { capturedAt: f.now, stopReason: "budget" });
  assert.deepEqual(f.read().map(({ externalId }) => externalId), [item.externalId]);
  assert.deepEqual(f.deletions(), []);
  store.recordListPage(f.accountId, [item], { capturedAt: f.now + 1, complete: true });

  assert.deepEqual(f.read(), []);
  assert.deepEqual(f.deletions().map(({ externalId }) => externalId), [item.externalId]);
  assert.equal(db().prepare("SELECT external_id FROM publish_deletion_push WHERE publish_id=?").get(f.id).external_id, item.externalId);
  assert.equal(store.recordListPage(f.accountId, [item], { capturedAt: f.now + 2 }).snapshots, 0);
});

test("ACC-delete-18 登记删除时，未覆盖完整时间窗的历史采集不能确认标题回执", () => {
  const f = titleDeletionFixture();
  const item = f.post("only-observed");
  store.recordListPage(f.accountId, [item], { capturedAt: f.now - 2, stopReason: "budget" });
  store.recordListPage(f.accountId, [item], {
    capturedAt: f.now - 1, complete: true, oldestSeenAt: item.publishedAt, stopReason: "since",
  });

  f.removeTitlePublish();

  assert.deepEqual(f.read().map(({ externalId, publishId }) => [externalId, publishId]), [[item.externalId, null]]);
  assert.deepEqual(f.deletions(), []);
  const older = { ...f.post("before-window", f.publishedAt - 11 * 60e3), shortTitle: "其他作品" };
  store.recordListPage(f.accountId, [older], {
    capturedAt: f.now, complete: true, oldestSeenAt: older.publishedAt, stopReason: "since",
  });
  assert.ok(f.read().some(({ externalId }) => externalId === item.externalId));
  assert.deepEqual(f.deletions(), []);
  store.recordListPage(f.accountId, [item, older], {
    capturedAt: f.now + 1, complete: true, oldestSeenAt: older.publishedAt, stopReason: "since",
  });
  assert.deepEqual(f.read().map(({ externalId }) => externalId), [older.externalId]);
  assert.deepEqual(f.deletions().map(({ externalId }) => externalId), [item.externalId]);
});

test("ACC-delete-18 同一时间窗的两条同名作品分两页采集时都保留且不补报", () => {
  const f = titleDeletionFixture();
  f.removeTitlePublish();
  const first = f.post("first-page");
  const second = f.post("second-page", f.publishedAt + 60e3);
  for (const item of [first, second]) {
    store.recordListPage(f.accountId, [item], { capturedAt: f.now, markCollected: false });
    assert.deepEqual(f.deletions(), []);
  }
  store.recordListPage(f.accountId, [], {
    capturedAt: f.now, complete: true, oldestSeenAt: first.publishedAt, stopReason: null,
  });

  assert.deepEqual(f.read().map(({ externalId, publishId }) => [externalId, publishId]), [
    [second.externalId, null], [first.externalId, null],
  ]);
  assert.deepEqual(f.deletions(), []);
});

function titleListFixture(f, list) {
  let now = f.now;
  const accountHandlers = createCoreHandlers({
    offline: true,
    collectClock: { now: () => now, wait: async () => {} },
    adapters: [{ platform: f.platform, list: "api", adapter: { list } }],
  });
  const budget = { pagesLeft: () => 2, publishDue: () => false, holdPages: () => () => {}, beforePage: () => true };
  return {
    now: () => now,
    async run(targetType = "collect_deep") {
      const kind = targetType === "collect_head" ? "list_head" : "list";
      const result = await accountHandlers[kind]({ kind, target_type: targetType, lane: f.accountId }, budget);
      now += 1000;
      return result;
    },
  };
}

function pagedTitleList(pagesFor) {
  return async ({ since, pageBudget, beforePage, onPage }) => {
    const available = pagesFor(since);
    const pages = available.slice(0, pageBudget);
    for (const page of pages) {
      assert.equal(await beforePage(), true);
      onPage(page);
    }
    const complete = pages.length === available.length;
    return { posts: pages.flat(), pages: pages.length, complete,
      oldestSeenAt: pages.at(-1)?.at(-1)?.publishedAt ?? null, stopReason: complete ? "since" : "budget" };
  };
}

for (const [sameTitle, scenario] of [
  [true, "两条同名作品在完整采集前后都不误报删除"],
  [false, "采全确认只有一条候选后才隐藏并补报"],
]) {
  test(`ACC-delete-18 单页检查点结束后，${scenario}`, async () => {
    const f = titleDeletionFixture();
    f.removeTitlePublish();
    const first = f.post("first-page", f.publishedAt + 60e3);
    const second = f.post("second-page");
    const older = { ...f.post("older", f.publishedAt - 11 * 60e3), shortTitle: "其他作品" };
    const list = titleListFixture(f, pagedTitleList(() => [[first], sameTitle ? [second, older] : [older]]));
    const sent = [];
    const pusher = createStatsPusher({ now: list.now, access: () => ({
      identity: "title-fixture", account: f.workId, current: () => true,
      async push(body) {
        sent.push(...(body.deletions ?? []).map(({ externalId }) => externalId));
        return { collectFor: [], results: Object.fromEntries(Object.entries(body).map(([key, records]) =>
          [key, records.map(() => "accepted")])) };
      },
    }) });

    assert.deepEqual(await list.run("collect_head"), { pages: 1, stopReason: "budget" });
    assert.deepEqual(f.read().map(({ externalId }) => externalId), [first.externalId]);
    assert.deepEqual(f.deletions(), []);
    await pusher.pulse();
    assert.deepEqual(sent, []);

    assert.deepEqual(await list.run(), { pages: 2, stopReason: "since" });
    const visible = sameTitle ? [first, second, older] : [older];
    const deleted = sameTitle ? [] : [first.externalId];
    assert.deepEqual(f.read().map(({ externalId, publishId }) => [externalId, publishId]),
      visible.map(({ externalId }) => [externalId, null]));
    assert.deepEqual(f.deletions().map(({ externalId }) => externalId), deleted);
    await pusher.pulse();
    assert.deepEqual(sent, deleted);
    assert.deepEqual(f.deletions(), []);
  });
}

describe("B 站列表到末页", () => {
  mockChromeVersion();
  test("ACC-delete-18 B 站账号只有一条作品，采到底时按本轮 since 确认标题回执", async (t) => {
    const f = titleDeletionFixture(undefined, { platform: "bilibili" });
    const externalId = "BV0123456789";
    const credential = join(home, "title-list-bilibili.json");
    writeFileSync(credential, JSON.stringify({ cookies: [{ name: "SESSDATA", value: "x" }] }));
    store.recordAccountCredentialRef(f.accountId, credential);
    const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
      assert.equal(new URL(url).searchParams.get("pn"), "1");
      return Response.json({ code: 0, data: { arc_audits: [{
        Archive: { bvid: externalId, title: "短标题", ptime: Math.floor(f.publishedAt / 1000) }, stat: { view: 42 },
      }] } });
    });
    const { default: adapter } = await import("../../adapter-bilibili/src/index.mjs");
    const list = titleListFixture(f, adapter.list);

    f.removeTitlePublish();
    assert.deepEqual(f.deletions(), []);
    assert.deepEqual(await list.run(), { pages: 1, stopReason: "since" });
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.deepEqual(f.read(), []);
    assert.deepEqual(f.deletions().map(({ externalId }) => externalId), [externalId]);
  });
});

test("ACC-delete-18 90 天采集后再采 7 天，仍可认定 7 天前的作品", async () => {
  const day = 86400e3;
  const f = titleDeletionFixture(undefined, { age: 30 * day });
  const older = f.post("from-deep-window");
  const recent = { ...f.post("from-daily-window", f.now - day), shortTitle: "其他作品" };
  const cutoffs = [];
  const list = titleListFixture(f, pagedTitleList((since) => {
    cutoffs.push(since);
    return [since <= older.publishedAt ? [recent, older] : [recent]];
  }));
  assert.deepEqual(await list.run(), { pages: 1, stopReason: "since" });
  assert.deepEqual(await list.run("collect_daily"), { pages: 1, stopReason: "since" });
  assert.deepEqual(cutoffs, [f.now - 90 * day, f.now + 1000 - 7 * day]);
  assert.deepEqual(f.read().map(({ externalId }) => externalId), [recent.externalId, older.externalId]);

  f.removeTitlePublish(f.id, list.now());

  assert.deepEqual(f.read().map(({ externalId }) => externalId), [recent.externalId]);
  assert.deepEqual(f.deletions().map(({ externalId }) => externalId), [older.externalId]);
});

test("ACC-delete-18 采全后又采一页，再登记删除仍可认定", async () => {
  const f = titleDeletionFixture();
  const item = f.post("collected-again");
  const older = { ...f.post("older", f.publishedAt - 11 * 60e3), shortTitle: "其他作品" };
  const list = titleListFixture(f, pagedTitleList(() => [[item], [older]]));
  assert.deepEqual(await list.run(), { pages: 2, stopReason: "since" });
  assert.deepEqual(await list.run("collect_head"), { pages: 1, stopReason: "budget" });
  assert.equal(db().prepare("SELECT last_seen_at FROM post WHERE account_id=? AND external_id=?")
    .get(f.accountId, item.externalId).last_seen_at, f.now + 1000);

  f.removeTitlePublish(f.id, list.now());

  assert.deepEqual(f.read().map(({ externalId }) => externalId), [older.externalId]);
  assert.deepEqual(f.deletions().map(({ externalId }) => externalId), [item.externalId]);
});

for (const seenBefore of [false, true]) {
  test(`ACC-delete-18 完整采集没见过的同名作品又在首页出现时不认定${seenBefore ? "，更早见过也不算" : ""}`, async () => {
    const f = titleDeletionFixture();
    const candidate = f.post("reappeared-same-title", f.publishedAt + 60e3);
    const actual = f.post("late-same-title");
    const older = { ...f.post("older", f.publishedAt - 11 * 60e3), shortTitle: "其他作品" };
    let pages = [[candidate], [older]];
    const list = titleListFixture(f, pagedTitleList(() => pages));
    if (seenBefore) await list.run("collect_head");
    pages = [[older]];
    assert.deepEqual(await list.run(), { pages: 1, stopReason: "since" });
    pages = [[candidate], [actual, older]];
    assert.deepEqual(await list.run("collect_head"), { pages: 1, stopReason: "budget" });

    f.removeTitlePublish(f.id, list.now());
    assert.ok(f.read().some(({ externalId }) => externalId === candidate.externalId));
    assert.deepEqual(f.deletions(), []);

    assert.deepEqual(await list.run(), { pages: 2, stopReason: "since" });
    assert.deepEqual(f.read().map(({ externalId }) => externalId).sort(),
      [candidate, actual, older].map(({ externalId }) => externalId).sort());
    assert.deepEqual(f.deletions(), []);
  });
}

for (const seenInDeep of [true, false]) {
  test(`ACC-delete-18 90 天采全后再采全几轮 7 天，${seenInDeep ? "原有认定依据仍有效" : "90 天那轮没见过的作品不认定"}`, async () => {
    const day = 86_400_000;
    // The 7-day cutoff falls inside the submission window, so only the 90-day round covers it.
    const f = titleDeletionFixture(undefined, { age: 7 * day - 5 * 60e3 });
    const item = f.post("near-weekly-cutoff");
    const older = { ...f.post("older", f.publishedAt - 11 * 60e3), shortTitle: "其他作品" };
    const cutoffs = [];
    let visible = seenInDeep ? [item, older] : [older];
    const list = titleListFixture(f, pagedTitleList((since) => {
      cutoffs.push(since);
      return [visible.filter(({ publishedAt }) => publishedAt >= since)];
    }));
    assert.deepEqual(await list.run(), { pages: 1, stopReason: "since" });
    visible = [item, older];
    for (let round = 0; round < 3; round += 1) {
      assert.deepEqual(await list.run("collect_daily"), { pages: 1, stopReason: "since" });
    }
    assert.ok(cutoffs[0] < f.publishedAt - 10 * 60e3);
    for (const since of cutoffs.slice(1)) assert.ok(since > f.publishedAt - 10 * 60e3 && since < f.publishedAt);

    f.removeTitlePublish(f.id, list.now());
    assert.equal(f.read().some(({ externalId }) => externalId === item.externalId), !seenInDeep);
    assert.deepEqual(f.deletions().map(({ externalId }) => externalId), seenInDeep ? [item.externalId] : []);
  });
}

test("ACC-delete-18 同账号有不带发布时间的同名作品时保留两条且不补报", () => {
  const f = titleDeletionFixture();
  f.removeTitlePublish();
  const undated = f.post("undated-same-title", null);
  const dated = f.post("dated-same-title");
  store.recordListPage(f.accountId, [undated], { capturedAt: f.now - 1, complete: true });
  const { id } = db().prepare("SELECT id FROM post WHERE account_id=? AND external_id=?").get(f.accountId, undated.externalId);
  assert.equal(handlers["stats.post"]({ id }).publishedAt, null);
  assert.deepEqual(f.deletions(), []);

  store.recordListPage(f.accountId, [dated, undated], { capturedAt: f.now, complete: true });
  assert.deepEqual(f.read().map(({ externalId, publishId }) => [externalId, publishId]), [[dated.externalId, null]]);
  const { externalId, publishedAt, publishId } = handlers["stats.post"]({ id });
  assert.deepEqual([externalId, publishedAt, publishId], [undated.externalId, null, null]);
  assert.deepEqual(f.deletions(), []);
});

test("ACC-delete-18 同一作品能对上两个时间窗时，已删除和未删除的稿都计入", () => {
  const f = titleDeletionFixture(["短标题", "另一个成片"]);
  const other = f.draft("shipinhao", { cut: 1, at: f.publishedAt });
  publishFixture(other, f.publishedAt, "短标题");
  f.removeTitlePublish();
  const item = f.post("matches-two-publishes");
  store.recordListPage(f.accountId, [item], { capturedAt: f.now - 1, complete: true });
  assert.deepEqual(f.read().map(({ externalId }) => externalId), [item.externalId]);
  assert.deepEqual(f.deletions(), []);

  f.removeTitlePublish(other);
  store.recordListPage(f.accountId, [item], { capturedAt: f.now, complete: true });
  assert.deepEqual(f.read().map(({ externalId, publishId }) => [externalId, publishId]), [[item.externalId, null]]);
  assert.deepEqual(f.deletions(), []);
});

test("ACC-delete-18 已发布稿拒绝重试、恢复、核实、审批和旧卡，迟到的成功或失败都不改稿", async (t) => {
  const f = fixture();
  const publishId = f.draft("bilibili");
  publishFixture(publishId, Date.now(), "BV0123456789", "published_limited");
  const token = signApproval({ publishId });
  const restoreRun = core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId, lane: f.accounts.bilibili });
  const collectRun = core.enqueue({ kind: "collect", targetType: "publish", targetId: publishId, lane: f.accounts.bilibili });
  const operator = "offline-deleted-published";
  store.bindChannel("feishu", "notification-boundary");
  store.unbindChannel("feishu");
  store.bindChannel("feishu", operator);
  const binding = store.getBinding("feishu");
  const note = core.emit({ type: "publish.needs_followup", publishId, payload: { kind: "notes", hint: "不应发出" } });
  const before = row(publishId);
  markPublishedDeleted(publishId);
  const codes = { code: "publish_deleted" };
  for (const cmd of ["publish.retry", "publish.restore", "publish.drop", "publish.release", "publish.confirm", "approval.link",
    "publish.approve", "publish.now", "publish.manual", "publish.skip", "publish.unskip", "collect.now", "publish.ack"]) {
    assert.throws(() => handlers[cmd]({ publishId }), codes, cmd);
  }
  for (const decision of ["retry", "cancel"]) assert.throws(() => applyApproval(token, decision), codes);
  assert.throws(() => db().prepare("UPDATE publish SET state='canceled' WHERE id=?").run(publishId), /已经删除/);
  assert.throws(() => db().prepare("UPDATE publish SET state='published' WHERE id=?").run(publishId), /已经删除/);
  assert.throws(() => core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId }), codes);
  const result = { id: "BV9876543210", url: "https://www.bilibili.com/video/BV9876543210", visibility: "public", state: "published", followups: [] };
  assert.equal(applyPublishResult(publishId, result).skipped, true);
  assert.equal(applyPublishError(publishId, new AdapterError("auth")).code, "publish_deleted");
  assert.equal(applyTerminalFailure(publishId, new AdapterError("timeout")), null);
  assert.deepEqual(row(publishId), before);
  assert.deepEqual([restoreRun, collectRun].map((id) => db().prepare("SELECT state FROM run WHERE id=?").get(id).state), ["canceled", "canceled"]);

  const daemon = await startDaemon({ offline: true, port: 0, handlers });
  t.after(() => daemon.close());
  for (const method of ["GET", "POST"]) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/a/${token}`, {
      method, ...(method === "POST" && { body: new URLSearchParams({ decision: "retry" }) }),
    });
    const page = await response.text();
    assert.equal(response.status, 410);
    assert.match(page, /已在 Hifabu 删除/);
    assert.ok(!page.includes(f.title));
    assert.doesNotMatch(page, /<form|<button/);
  }

  const updates = [];
  const channel = { channel: "feishu", send: async ({ card }) => { assert.doesNotMatch(JSON.stringify(card), /不应发出/); return { messageId: "sent" }; }, updateCard: async ({ card }) => { updates.push(card); } };
  const now = Date.now();
  await deliverPending({ channel, binding, handlers, now });
  assert.equal(db().prepare("SELECT state FROM delivery WHERE event_id=?").get(note)?.state, "skipped");
  const action = { ...cardCallbackValue("collect.now", { publishId }, { key: "old-collect", now, ttlMs: 60e3 }), binding: binding.id };
  const card = await handleCardEvent({ evt: { action_value: action, operator_id: operator, message_id: "old" },
    channel, binding, handlers, now });
  assert.equal(card.code, "publish_deleted");
  assert.match(JSON.stringify(updates), /删除/);
  assert.ok(!JSON.stringify(updates).includes(publishId));
});

test("ACC-delete-18 删除后不领取原检查点，采集中删除不重试也不再排下一次", async (t) => {
  const previousHome = process.env.HIFABU_HOME;
  core.close();
  process.env.HIFABU_HOME = join(home, "deleted-checkpoints");
  core.migrate();
  t.after(() => { core.close(); process.env.HIFABU_HOME = previousHome; });
  let now = Date.now();
  const hour = 3600e3;
  const listPlatforms = { bilibili: "web" };
  const sweep = () => sweepAccountLists({ now, random: () => 0, listPlatforms });
  const seed = (externalId) => {
    const f = fixture();
    const publishId = f.draft("bilibili");
    const accountId = f.accounts.bilibili;
    publishFixture(publishId, now - 6 * hour, externalId);
    store.recordListPage(accountId, [], { capturedAt: now - hour });
    return { publishId, accountId };
  };
  const entered = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const calls = [];
  const runner = createRunner({
    now: () => now,
    handlers: { listPlatforms, list_head: async (run) => { calls.push(run.lane); entered.resolve(); return complete.promise; } },
    log: () => {},
  });
  t.after(() => runner.stop());
  const first = seed("BV1234567890");
  const [queued] = sweep();
  assert.equal(db().prepare("SELECT lane FROM run WHERE id=?").get(queued).lane, first.accountId);
  markPublishedDeleted(first.publishId);
  assert.equal(await runner.tick(), 0);
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(queued).state, "canceled");
  assert.deepEqual(calls, []);

  const second = seed("BV1234567891");
  const [running] = sweep();
  assert.equal(db().prepare("SELECT lane FROM run WHERE id=?").get(running).lane, second.accountId);
  const tick = runner.tick();
  await entered.promise;
  markPublishedDeleted(second.publishId);
  complete.reject(new AdapterError("timeout", "采集结束前发生超时"));
  await tick;
  assert.deepEqual(calls, [second.accountId]);
  assert.equal(db().prepare("SELECT state FROM run WHERE id=?").get(running).state, "canceled");
  now += 18 * hour;
  assert.ok(sweep().every((id) => db().prepare("SELECT target_type FROM run WHERE id=?").get(id).target_type !== "collect_head"));
});

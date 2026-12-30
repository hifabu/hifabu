import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "vk-list-schedule-"));
process.env.HIFABU_HOME = home;
process.env.TZ = "America/Los_Angeles";

const { close, enqueue, migrate, open } = await import("../src/index.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createRunner, BACKOFF_MS } = await import("../src/runner.mjs");
const { dueAccounts, sweepAccountLists } = await import("../src/scheduler.mjs");
const { AdapterError } = await import("../src/errors.mjs");
const { feedbackRecords, getAccount, getCollectBudget, recordAccountHealth, recordListPage, setEgressHolds, statsPushCollectionDue } = await import("../src/store.mjs");
const { listAccountViews } = await import("../src/overview.mjs");
const { feedbackTime } = await import("../src/stats-feedback.mjs");
const { matchRoute } = await import("../src/routes.mjs");
const { executeAction } = await import("../src/notify.mjs");

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 5, 4);
let at;
const now = () => at;
const random = () => 0;

before(() => migrate());
after(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  at = START;
  open().exec(`DELETE FROM post_snapshot; DELETE FROM post; DELETE FROM collect_budget;
    DELETE FROM run; DELETE FROM event; DELETE FROM publish; DELETE FROM work; DELETE FROM account; DELETE FROM account_group;
    DELETE FROM meta WHERE key GLOB 'collect.*';`);
});

function account(id, platform = "bilibili", group = null) {
  open().prepare("INSERT INTO account (id, platform, handle, group_id, last_ok_at, created_at) VALUES (?, ?, ?, ?, 1, ?)").run(id, platform, id, group, at);
}

function publish(id, accountId, publishedAt, state = "published") {
  open().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?, ?, '/tmp/test.mp4', ?)").run(id, id, at);
  open().prepare("INSERT INTO publish (id, work_id, account_id, state, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, id, accountId, state, publishedAt, at, at);
}

const jobs = (kind) => open().prepare("SELECT * FROM run WHERE kind=? ORDER BY run_after, id").all(kind);
const adapter = (platform, list, fn) => ({ platform, collect: "none", list, adapter: { list: fn } });
const empty = { posts: [], pages: 1, complete: true, stopReason: "since" };
const post = (id, publishedAt = at - DAY) => ({ externalId: id, publishedAt, source: "api", metrics: { play: 41 } });
const setup = (adapters, clock = {}) => {
  const handlers = createCoreHandlers({ adapters, collectClock: { now, random, ...clock } });
  const runner = createRunner({ handlers, now, heldLanes: () => [] });
  const sweep = () => sweepAccountLists({ now: at, random, listPlatforms: handlers.listPlatforms });
  return { handlers, runner, sweep };
};

test("ACC-collect-robust-01 半夜排程、睡醒合并巡检和检查点，20 小时轻翻、七天深翻", async () => {
  at = Date.UTC(2026, 11, 5, 7);
  const initial = at; // 本机与北京时间分属不同日期；两地都不看采集时段。
  account("cn");
  account("us", "youtube");
  const calls = [];
  const list = async (args) => { calls.push(args); return empty; };
  const { runner, sweep } = setup([adapter("bilibili", "web", list), adapter("youtube", "api", list)]);
  sweep();
  assert.deepEqual(jobs("list").map((run) => run.run_after), [at, at]);
  assert.deepEqual(sweep(), []);
  assert.equal(statsPushCollectionDue(["cn", "us"], at), true);
  assert.equal(statsPushCollectionDue(["unknown"], at), false);
  assert.equal(await runner.tick(), 1);
  assert.equal(await runner.tick(), 1);
  assert.equal(calls[0].since, at - 90 * DAY);
  assert.ok(!dueAccounts({ now: at + HOUR }).some(({ id }) => id === "cn"), "同一天列表成功已算登录检查");
  assert.equal(statsPushCollectionDue(["cn", "us"], at), false);

  at = initial + 20 * HOUR - 1;
  assert.deepEqual(sweep(), []);
  at++;
  sweep();
  const overdueIds = jobs("list").filter((run) => run.state === "queued").map(({ id }) => id);
  publish("missed", "cn", at - HOUR);
  at += 2 * DAY;
  assert.deepEqual(sweep(), []);
  assert.equal(await runner.tick(), 1);
  assert.equal(await runner.tick(), 1);
  assert.equal(await runner.tick(), 0);
  assert.deepEqual(sweep(), []);
  assert.equal(calls.length, 4);
  const recent = calls.find((call, i) => i >= 2 && call.accountId === "cn");
  assert.equal(recent.since, at - 7 * DAY);
  assert.equal(recent.pageBudget, 3);
  assert.deepEqual(jobs("list").filter((run) => overdueIds.includes(run.id)).map(({ state }) => state), ["done", "done"]);

  at = initial + 7 * DAY;
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(calls.at(-1).since, at - 90 * DAY);
});

test("ACC-collect-robust-01 巡检在到期后十分钟内随机错开", async () => {
  account("cn");
  const { handlers, runner } = setup([adapter("bilibili", "web", async () => empty)]);
  const start = at;
  const sweep = () => sweepAccountLists({ now: at, random: () => 0.75, listPlatforms: handlers.listPlatforms });
  assert.equal(sweep().length, 1);
  assert.equal(jobs("list")[0].run_after, start + 7.5 * MINUTE);
  at += MINUTE;
  publish("checkpoint", "cn", at - DAY);
  assert.deepEqual(sweep(), []);
  assert.equal(await runner.tick(), 0);
  at = start + 7.5 * MINUTE;
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(sweep(), []);
});

test("ACC-collect-robust-01 24h 加密点合并只向后，浏览器无 1h 点，接口有", async () => {
  account("cn");
  recordListPage("cn", [], { capturedAt: at - 10 * MINUTE });
  publish("first", "cn", at - DAY + 3 * MINUTE);
  publish("second", "cn", at - DAY + 22 * MINUTE);
  publish("third", "cn", at - DAY + 50 * MINUTE);
  publish("one-hour", "cn", at - HOUR + 2 * MINUTE);
  const { runner, sweep } = setup([adapter("bilibili", "web", async () => empty)]);
  const day = at;
  sweep();
  assert.deepEqual(jobs("list_head").map((run) => run.run_after), [day + 22 * MINUTE]);
  at = day + 3 * MINUTE;
  assert.equal(await runner.tick(), 0);
  at = day + 22 * MINUTE;
  assert.equal(await runner.tick(), 1);
  at = day + 40 * MINUTE;
  sweep();
  assert.deepEqual(jobs("list_head").map((run) => run.run_after), [day + 22 * MINUTE, day + 50 * MINUTE]);
  account("us", "youtube");
  recordListPage("us", [], { capturedAt: at });
  publish("api-one-hour", "us", at - HOUR + 2 * MINUTE);
  const api = setup([adapter("youtube", "api", async () => empty)]);
  api.sweep();
  assert.equal(jobs("list_head").find((run) => run.lane === "us").run_after, at + 2 * MINUTE);
});

test("ACC-collect-robust-01 巡检、检查点和手动共用一条任务，手动随时只翻一页", async () => {
  account("cn");
  publish("first", "cn", at - DAY + 5 * MINUTE);
  publish("second", "cn", at - 30 * MINUTE);
  let calls = 0;
  const list = async ({ pageBudget, beforePage, onPage }) => {
    calls++;
    assert.equal(pageBudget, 1);
    assert.equal(await beforePage(), true);
    assert.equal(await beforePage(), false);
    onPage([post("cn")]);
    return { ...empty, posts: [post("cn")] };
  };
  const { handlers, runner, sweep } = setup([adapter("bilibili", "web", list)]);
  sweep();
  const [future] = jobs("list");
  const manual = handlers["collect.now"]({});
  assert.equal(manual.queued, 1);
  assert.equal(manual.targets[0].runId, future.id);
  assert.equal(jobs("list_head")[0].run_after, at);
  assert.deepEqual(sweep(), []);
  assert.equal(await runner.tick(), 1);
  assert.equal(getCollectBudget("cn", "2026-12-05").pages, 1);
  const initial = at;
  at += MINUTE;
  sweep();
  const upcoming = jobs("list_head").find((run) => run.state === "queued");
  assert.equal(upcoming.run_after, initial + 5 * MINUTE);
  assert.equal(handlers["collect.now"]({ publishId: "first" }).targets[0].runId, upcoming.id);
  assert.equal(await runner.tick(), 1);
  at += MINUTE;
  assert.equal(handlers["collect.now"]({ publishId: "second" }).queued, 1);
  assert.equal(await runner.tick(), 1);
  assert.equal(calls, 3);
});

test("ACC-data-02 分页前扣账和随机等待，全机串行，发布到点便留下已取页", async () => {
  account("cn");
  account("other", "xiaohongshu");
  const delays = [];
  const { runner, sweep } = setup([adapter("bilibili", "web", async ({ beforePage, onPage, shouldYield }) => {
    assert.equal(await beforePage(), true);
    assert.equal(getCollectBudget("cn", "2026-12-05").pages, 1);
    assert.equal(runner.claim(), undefined, "另一账号的列表要等本轮释放");
    onPage([post("page-one")]);
    assert.equal(await beforePage(), true);
    onPage([post("page-two")]);
    assert.equal(open().prepare("SELECT COUNT(*) AS count FROM post").get().count, 2);
    publish("waits", "cn", null, "queued");
    enqueue({ kind: "publish", targetType: "publish", targetId: "waits", lane: "cn" });
    assert.equal(shouldYield(), true);
    assert.equal(await beforePage(), false);
    return { posts: [], pages: 2, complete: false, stopReason: "yield" };
  }), adapter("xiaohongshu", "web", async () => empty)], { wait: async (ms) => { delays.push(ms); at += ms; } });
  sweep();
  open().prepare("UPDATE run SET priority=221 WHERE lane='other'").run();
  assert.equal(await runner.tick(), 1);
  assert.deepEqual(delays, [4000]);
  const budget = getCollectBudget("cn", "2026-12-05");
  assert.deepEqual({ ...budget }, { sessions: 1, pages: 2 });
  assert.equal(getAccount("cn").last_collected_at, null);
  assert.equal(runner.claim().kind, "publish");
});

test("ACC-collect-robust-01/02 10 分钟中止，已保存的页保留，成功时间等整轮重试成功", async () => {
  account("cn");
  let expire;
  let calls = 0;
  const { runner, sweep } = setup([adapter("bilibili", "api", async ({ beforePage, onPage, deadline, signal }) => {
    assert.equal(deadline, at + 10 * MINUTE);
    assert.equal(await beforePage(), true);
    if (calls++) return empty;
    onPage([post("saved")]);
    expire();
    assert.equal(signal.aborted, true);
    return new Promise(() => {});
  })], { setTimer: (fn) => { expire = fn; }, clearTimer: () => {} });
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(jobs("list")[0].state, "queued");
  assert.equal(open().prepare("SELECT external_id FROM post").get().external_id, "saved");
  assert.equal(getAccount("cn").last_collected_at, null);
  at += BACKOFF_MS[0];
  assert.equal(await runner.tick(), 1);
  assert.equal(jobs("list")[0].state, "done");
  assert.equal(getAccount("cn").last_collected_at, at, "空列表也算成功");
});

test("ACC-collect-robust-02 退避跨重启和 100 次巡检，认证失效后重新登录立刻补采", async () => {
  account("cn");
  let error = new AdapterError("network_unreachable", "列表暂时连不上");
  const visits = [];
  const adapters = [adapter("bilibili", "api", async ({ beforePage, onPage }) => {
    visits.push(at);
    assert.equal(await beforePage(), true);
    if (error) throw error;
    onPage([post("recovered")]);
    return { ...empty, posts: [post("recovered")] };
  })];
  const { runner, sweep, handlers } = setup(adapters);
  const [id] = sweep();
  const getRun = () => jobs("list").find((run) => run.id === id);
  assert.equal(await runner.tick(), 1);
  const restarted = setup(adapters).runner;
  for (const [attempts, delay] of [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 2 * HOUR].entries()) {
    const due = at + delay;
    assert.equal(getRun().run_after, due);
    assert.equal(getRun().attempts, attempts + 1);
    publish(`checkpoint-${attempts}`, "cn", at - DAY);
    for (let i = 0; i < 100; i++) assert.deepEqual(sweep(), []);
    at = due - 1;
    assert.equal(await restarted.tick(), 0);
    at++;
    if (attempts === 4) error = null;
    assert.equal(await restarted.tick(), 1);
  }
  assert.deepEqual(visits.map((time) => (time - START) / MINUTE), [0, 1, 6, 36, 156, 276]);
  assert.equal(getRun().attempts, 0);
  assert.equal(getRun().state, "done");
  assert.equal(getAccount("cn").last_collected_at, at);
  assert.equal(open().prepare("SELECT external_id FROM post").get().external_id, "recovered");

  at += DAY;
  error = new AdapterError("auth", "请重新登录");
  sweep();
  await restarted.tick();
  assert.equal(open().prepare("SELECT json_extract(payload_json, '$.source') AS source FROM event WHERE type='account.expired'").get().source, "list");
  assert.equal(handlers["collect.status"]({}).accounts[0].state, "expired");
  at += MINUTE;
  assert.deepEqual(sweep(), []);
  assert.equal(await restarted.tick(), 0);
  error = null;
  recordAccountHealth("cn", { state: "ok" }, at);
  assert.deepEqual(sweep(), []);
  assert.equal(await restarted.tick(), 1);
  assert.equal(getAccount("cn").last_collected_at, at);
  assert.equal(open().prepare("SELECT COUNT(*) AS n FROM event WHERE type='account.expired'").get().n, 1);
});

test("ACC-collect-robust-02 手动提前不重置退避，解析错误从尝试起等满 20 小时", async () => {
  account("cn");
  recordListPage("cn", [], { capturedAt: at - 2 * DAY });
  let error = new Error("Chrome 启动即退出");
  let visits = 0;
  const { runner, sweep, handlers } = setup([adapter("bilibili", "web", async () => {
    visits++;
    if (error) throw error;
    return empty;
  })]);
  const [id] = sweep();
  assert.equal(await runner.tick(), 1);
  at += 1000;
  assert.equal(handlers["collect.now"]({}).targets[0].runId, id);
  assert.equal(await runner.tick(), 1);
  const [retry] = jobs("list_head");
  assert.equal(retry.attempts, 2);
  assert.equal(retry.run_after, at + 5 * MINUTE);
  error = new SyntaxError("返回的列表无法解析");
  at = retry.run_after;
  const failedAt = at;
  assert.equal(await runner.tick(), 1);
  assert.equal(jobs("list_head")[0].state, "failed");
  at = failedAt + 20 * HOUR - 1;
  for (let i = 0; i < 100; i++) assert.deepEqual(sweep(), []);
  assert.equal(await runner.tick(), 0);
  assert.equal(visits, 3);
  at++;
  assert.equal(sweep().length, 1);
  error = null;
  assert.equal(await runner.tick(), 1);
  assert.equal(getAccount("cn").last_collected_at, at);

  at += 20 * HOUR;
  error = Object.assign(new Error("无法写入采集数据"), { code: "SQLITE_IOERR" });
  const [storageRun] = sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(jobs("list").find((run) => run.id === storageRun).state, "failed");
  assert.deepEqual(sweep(), []);
  at++;
  error = null;
  assert.equal(handlers["collect.now"]({}).queued, 1, "手动允许越过存储错误后的 20 小时等待");
  assert.equal(await runner.tick(), 1);
  assert.equal(getAccount("cn").last_collected_at, at);
});

test("ACC-collect-robust-01/02 YouTube 采到一半耗尽配额，手动保留太平洋时间重置点", async () => {
  account("yt", "youtube");
  let requests = 0;
  const retryAt = Date.UTC(2026, 11, 5, 8);
  const { runner, sweep, handlers } = setup([adapter("youtube", "api", async ({ beforePage, onPage }) => {
    requests++;
    if (at < retryAt) {
      assert.equal(await beforePage(), true);
      onPage([post("before-quota")]);
      throw Object.assign(new AdapterError("platform_reject", "YouTube 的接口配额等待重置"), { platformCode: "quotaExceeded" });
    }
    return empty;
  })]);
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.match(handlers["collect.now"]({}).message, /接口配额等待重置/);
  assert.equal(jobs("list")[0].run_after, retryAt);
  assert.equal(jobs("list")[0].attempts, 0);
  assert.equal(getAccount("yt").last_collected_at, null);
  assert.equal(open().prepare("SELECT external_id FROM post").get().external_id, "before-quota");
  assert.deepEqual(sweep(), []);
  assert.equal(await runner.tick(), 0);
  assert.equal(requests, 1);
  at = retryAt;
  assert.equal(await runner.tick(), 1);
  assert.equal(requests, 2);
});

test("ACC-data-02 查询作品尊重账号组和天数，状态显示回填和暂停", async () => {
  open().exec("INSERT INTO account_group VALUES ('group-a', 'A', 1), ('group-b', 'B', 2)");
  account("one", "bilibili", "group-a");
  account("two", "bilibili", "group-b");
  const { handlers, sweep } = setup([adapter("bilibili", "web", async () => empty)]);
  sweep();
  recordListPage("one", [post("recent", at - DAY), post("older", at - 10 * DAY)], { capturedAt: at });
  recordListPage("two", [post("elsewhere")], { capturedAt: at });
  const until = at + 3 * DAY;
  open().prepare("UPDATE account SET paused_until=?, pause_reason='平台要求验证' WHERE id='one'").run(until);
  const status = handlers["collect.status"]({ group: "A" });
  assert.equal(status.accounts[0].backfill.state, "queued");
  assert.equal(status.accounts[0].backfill.posts, 2);
  assert.equal(status.accounts[0].lastCollectedAt, at);
  assert.equal(status.accounts[0].pausedUntil, until);
  assert.equal(status.accounts[0].pauseReason, "平台要求验证");
  assert.equal(Object.hasOwn(status.accounts[0], "budget"), false);
  const stats = handlers["stats.posts"]({ group: "A", account: "one", days: 7 });
  assert.deepEqual(stats.rows.map((row) => [row.externalId, row.publishId, row.latest.metrics.play]), [["recent", null, 41]]);
  assert.deepEqual(handlers["stats.posts"]({ group: "A", account: "two" }).rows, []);
  assert.equal(matchRoute("GET", "/api/collect/status").command, "collect.status");
  assert.equal(matchRoute("GET", "/api/stats/posts?days=7").command, "stats.posts");
});

const december = (day) => Date.UTC(2026, 11, day, 12);
const pointValues = (period) => period.points.map(({ value }) => value);

test("ACC-bi-11 先取检查点、再补 90 天内播放前 30，详情和列表共用持久账本", async () => {
  account("xhs", "xiaohongshu");
  const recent = "1".repeat(24);
  publish("recent", "xhs", at - DAY - MINUTE);
  open().prepare("UPDATE publish SET external_id=? WHERE id='recent'").run(recent);
  const history = Array.from({ length: 31 }, (_, index) => ({
    ...post(`history-${index}`, at - 40 * DAY), metrics: { play: index + 1 },
  }));
  const posts = [
    ...history, post(recent, at - DAY - MINUTE),
    { ...post("old-top", at - 91 * DAY), metrics: { play: 500 } },
  ];
  open().prepare("INSERT INTO collect_budget VALUES ('xhs', '2026-12-05', 0, 7)").run();
  const attempts = [];
  const firstAt = at;
  let session = 0;
  const list = async ({ beforePage, onPage, detail }) => {
    assert.equal(await beforePage(), true);
    onPage(posts);
    const candidates = detail.candidates();
    detail.onMissingEntry("history-1");
    if (session++ === 0) {
      assert.deepEqual(candidates, [recent, ...history.slice(1).reverse().map(({ externalId }) => externalId)]);
    }
    for (const id of candidates) {
      if (!(await detail.beforeRequest())) break;
      attempts.push(id);
      detail.onResult(id, id === recent
        ? { metrics: { exit_3s_rate: 0.40 }, fields: ["videoExit3sPercent"] }
        : { metrics: { finish_rate: 0.55 }, fields: ["full_view_rate"] });
    }
    return { ...empty, posts };
  };
  const clock = { wait: async (ms) => { at += ms; } };
  const run = async () => {
    const id = enqueue({ kind: "list", targetType: "account", targetId: "xhs" });
    assert.equal(await setup([adapter("xiaohongshu", "web", list)], clock).runner.tick(), 1);
    assert.equal(open().prepare("SELECT state FROM run WHERE id=?").get(id).state, "done");
  };
  await run();
  assert.deepEqual(attempts.splice(0), [recent, "history-30", "history-29"]);
  assert.equal(getCollectBudget("xhs", "2026-12-05").pages, 11);

  const latest = (id) => open().prepare(
    `SELECT s.captured_at, s.metrics_json FROM post_snapshot s JOIN post p ON s.post_id=p.id
      WHERE p.account_id='xhs' AND p.external_id=? ORDER BY s.captured_at DESC LIMIT 1`,
  ).get(id);
  assert.equal(latest(recent).captured_at, firstAt + 4000);
  assert.deepEqual(JSON.parse(latest(recent).metrics_json), { play: 41, exit_3s_rate: 0.4 });
  const fields = () => open().prepare("SELECT payload_json FROM event WHERE type='collect.detail_fields'").all()
    .map(({ payload_json }) => JSON.parse(payload_json));
  assert.deepEqual(fields(), [{ accountId: "xhs", fields: ["videoExit3sPercent"] }]);

  at += MINUTE;
  await run();
  assert.deepEqual(attempts, []);
  assert.equal(getCollectBudget("xhs", "2026-12-05").pages, 12);
  assert.deepEqual(JSON.parse(latest(recent).metrics_json), { play: 41, exit_3s_rate: 0.4 });

  at = firstAt + DAY;
  await run();
  assert.deepEqual(attempts.splice(0), ["history-28", "history-27", "history-26"]);
  assert.equal(getCollectBudget("xhs", "2026-12-06").pages, 4);
  assert.deepEqual(fields(), [{ accountId: "xhs", fields: ["videoExit3sPercent"] }]);
  const missed = open().prepare("SELECT payload_json FROM event WHERE type='collect.detail_entry_missing'").all();
  assert.equal(missed.length, 1);
  assert.deepEqual(JSON.parse(missed[0].payload_json), {
    accountId: "xhs", externalId: "history-1", error_code: "detail_entry_missing",
    message: "小红书作品列表未找到可识别的数据详情入口，本次已跳过",
  });
});

test("ACC-bi-11 详情风控留下已取列表、连续停账号三天且不重试", async () => {
  account("xhs", "xiaohongshu");
  const row = post("top");
  const { runner } = setup([adapter("xiaohongshu", "web", async ({ beforePage, onPage, detail }) => {
    assert.equal(await beforePage(), true);
    onPage([row]);
    assert.deepEqual(detail.candidates(), [row.externalId]);
    assert.equal(await detail.beforeRequest(), true);
    throw Object.assign(new AdapterError("platform_reject", "小红书操作频繁"), { platformCode: "xiaohongshu_risk_control" });
  })], { wait: async () => {} });
  const list = enqueue({ kind: "list", targetType: "account", targetId: "xhs" });
  const check = enqueue({ kind: "check", targetType: "account", targetId: "xhs" });
  assert.equal(await runner.tick(), 1);
  assert.equal(runner.claim(), undefined);
  const deadline = at + 3 * DAY;
  assert.equal(open().prepare("SELECT paused_until FROM account WHERE id='xhs'").get().paused_until, deadline);
  assert.equal(getCollectBudget("xhs", "2026-12-05").pages, 2);
  assert.equal(open().prepare("SELECT COUNT(*) AS count FROM post_snapshot").get().count, 1);
  const failed = open().prepare("SELECT state, attempts FROM run WHERE id=?").get(list);
  assert.deepEqual({ ...failed }, { state: "failed", attempts: 1 });
  const { payload_json } = open().prepare("SELECT payload_json FROM event WHERE type='run.failed'").get();
  assert.equal(JSON.parse(payload_json).platform_error, "xiaohongshu_risk_control");
  at = deadline;
  assert.equal(runner.claim()?.id, check);
});

test("ACC-bi-01 粉丝首尾差、作品涨粉回退、缺日与过期账号、上一段不足", async () => {
  at = december(8);
  open().exec("INSERT INTO account_group VALUES ('group-a', 'A', 1), ('group-b', 'B', 2)");
  account("yt", "youtube", "group-a");
  account("xhs", "xiaohongshu", "group-a");
  account("elsewhere", "youtube", "group-b");
  for (const [day, followersTotal] of [[3, 90], [5, 100], [7, 109]]) {
    recordListPage("yt", [], { capturedAt: december(day), followersTotal });
  }
  recordListPage("yt", [], { capturedAt: december(7) + MINUTE, followersTotal: 110 });
  recordListPage("yt", [], { capturedAt: december(7), followersTotal: 999 });
  recordListPage("elsewhere", [], { capturedAt: december(7), followersTotal: 1000 });
  recordAccountHealth("yt", { state: "expired", last_checked_at: at });
  for (const [day, fans_delta, play, interactions] of [
    [3, 1, 20, { like: 1, fav: 10 }],
    [5, 3, 40, { like: 3 }],
    [6, 4, 50, { like: 3, fav: 13 }],
    [8, 4, 55, { like: 3, fav: 13 }],
  ]) {
    recordListPage("xhs", [{ ...post("note", december(1)), metrics: { fans_delta, play, ...interactions } }], { capturedAt: december(day) });
  }
  const { handlers } = setup([]);
  const args = { group: "A", days: 4 };
  const result = handlers["stats.daily"](args);
  assert.deepEqual(result.group, { id: "group-a", name: "A" });
  assert.deepEqual(pointValues(result.current), [12, 1, 10, 0]);
  assert.equal(result.current.total, 13, "账号涨粉取段内首尾差，再加作品回退");
  assert.deepEqual(result.accounts, [
    { accountId: "xhs", platform: "xiaohongshu", state: "ok", source: "post_fans_delta", lastDay: "2026-12-08" },
    { accountId: "yt", platform: "youtube", state: "expired", source: "account_followers", lastDay: "2026-12-07" },
  ]);
  assert.deepEqual(result.previous.points.map(({ day }) => day), ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
  assert.deepEqual(pointValues(result.previous), [null, null, null, null]);
  assert.equal(result.previous.total, null);
  assert.equal(result.previous.message, "没有上一段");
  const only = handlers["stats.daily"]({ ...args, account: "yt" });
  assert.deepEqual(pointValues(only.current), [10, null, 10, null]);
  assert.equal(only.current.total, 10);
  assert.deepEqual(handlers["stats.daily"]({ ...args, account: "elsewhere" }).accounts, []);

  const play = handlers["stats.daily"]({ ...args, metric: "play" });
  assert.deepEqual(pointValues(play.current), [20, 10, null, 5]);
  assert.equal(play.current.total, 35);
  const interactions = handlers["stats.daily"]({ ...args, metric: "interactions" });
  assert.deepEqual(pointValues(interactions.current), [2, 3, null, 0]);
  assert.equal(interactions.current.total, 5);
  assert.throws(() => handlers["stats.daily"]({ days: 91 }), { code: "invalid_days" });
  assert.throws(() => handlers["stats.daily"]({ metric: "toString" }), { code: "invalid_metric" });

  const binding = { external_user_id: "operator" };
  const card = await executeAction({ action: { cmd: "stats.daily", args, exp: at + MINUTE }, operator: "operator", binding, handlers, now: at });
  assert.deepEqual(card.result, result);
  assert.equal(matchRoute("GET", "/api/stats/daily?days=4").command, "stats.daily");
});

test("ACC-bi-01 新表迁移可重跑，区分缺失与真实零粉丝以及上一段零涨粉", () => {
  at = december(6);
  open().exec("DROP TABLE account_follower_snapshot");
  account("yt", "youtube");
  recordListPage("yt", [post("old")], { capturedAt: december(1) });
  migrate();
  for (const day of [1, 2, 4, 6]) recordListPage("yt", [], { capturedAt: december(day), followersTotal: 0 });
  recordListPage("yt", [], { capturedAt: december(5) });
  migrate();
  assert.equal(open().prepare("SELECT count(*) AS total FROM post_snapshot").get().total, 1);
  assert.equal(open().prepare("SELECT count(*) AS total FROM account_follower_snapshot").get().total, 4);
  const { handlers } = setup([]);
  const { current, previous } = handlers["stats.daily"]({ account: "yt", days: 3 });
  assert.deepEqual(pointValues(current), [0, null, 0]);
  assert.equal(current.total, 0);
  assert.equal(previous.total, 0);
  assert.equal(previous.message, undefined);
});


for (const [code, issue, reason, risk] of [
  ["network_unreachable", "network", "网络打不开，会自动再试"],
  ["flaky_ui", "network", "网络打不开，会自动再试", "net::ERR_NETWORK_CHANGED"],
  ["auth", "auth_expired", "要重新登录"],
  ["platform_reject", "verification", "平台要求验证", "bilibili_risk_control"],
  ["platform_reject", "platform_no_data", "平台暂时没给数据，会自动再试"],
  ["unknown", "collect_error", "采集出错，我们会查"],
]) {
  test(`ACC-collect-robust-04: ${code} → ${issue}`, async () => {
    const firstSuccess = at;
    account("demo");
    recordListPage("demo", [post("sample")], { capturedAt: firstSuccess });
    const diagnostic = "内部诊断 https://example.test";
    let error = new AdapterError(code, code === "flaky_ui" ? risk : diagnostic);
    if (risk === "bilibili_risk_control") error.platformCode = risk;
    const { handlers, runner, sweep } = setup([adapter("bilibili", "api", async ({ beforePage }) => {
      assert.equal(await beforePage(), true);
      if (error) throw error;
      return empty;
    })]);
    at += 23 * HOUR;
    sweep();
    assert.equal(await runner.tick(), 1);
    const status = () => handlers["collect.status"]({}).accounts[0];
    assert.equal(status().collectionNote, "");
    assert.equal(status().collectIssue, undefined);
    at += 2 * HOUR;
    assert.equal(status().collectIssue, issue);
    assert.equal(status().collectionNote, `数据停在 ${feedbackTime(firstSuccess)}：${reason}`);
    assert.equal(listAccountViews({ now: at })[0].collectionNote, status().collectionNote);
    assert.equal(feedbackRecords({ now: at }).accounts[0].collectIssue, issue);
    assert.doesNotMatch(status().collectionNote, /内部诊断|example.test/);
    if (issue === "network") {
      error = null;
      assert.equal(await runner.tick(), 1);
      assert.equal(status().lastCollectedAt, at);
      assert.equal(status().collectIssue, undefined);
      assert.equal(status().collectionNote, "");
    }
  });
}

test("ACC-collect-robust-04/05: the first login determines the threshold, and the egress hold discloses no location", async () => {
  const loginAt = at;
  for (const [id, platform] of [["demo", "bilibili"], ["unsupported", "shipinhao"]]) {
    account(id, platform);
    open().prepare("UPDATE account SET last_ok_at = NULL WHERE id = ?").run(id);
    recordAccountHealth(id, { state: "ok", last_ok_at: loginAt }, loginAt);
  }
  const { handlers, runner, sweep } = setup([adapter("bilibili", "api", async () => empty)]);
  const status = (id) => handlers["collect.status"]({}).accounts.find(({ accountId }) => accountId === id);
  at += 23 * HOUR;
  recordAccountHealth("demo", { state: "ok", last_ok_at: at }, at);
  assert.equal(status("demo").collectionNote, "");
  assert.equal(status("unsupported").collectionNote, "视频号还没有接上数据采集");
  assert.equal(status("unsupported").freshness.level, "unknown");
  at += HOUR;
  assert.equal(status("demo").collectionNote, "还没有采到数据：暂时没有新数据");
  at += HOUR;
  setEgressHolds({ demo: { lastKnown: { country: "ZZ" } } });
  assert.equal(status("demo").collectIssue, "egress_changed");
  assert.equal(status("demo").collectionNote, "还没有采到数据：网络出口的国家变了，先暂停");
  setEgressHolds({});
  sweep();
  assert.equal(await runner.tick(), 1);
  assert.equal(status("demo").collectionNote, "");
  assert.equal(status("unsupported").collectIssue, undefined);
  assert.equal(jobs("list").some(({ lane }) => lane === "unsupported"), false);
});

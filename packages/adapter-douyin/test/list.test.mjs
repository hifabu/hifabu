import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const { createAdapter, parseWorkPage } = await import("../src/index.mjs");
const { normaliseCapabilities } = await import("../../core/src/contract.mjs");
const driver = await import("../../driver-browser/src/index.mjs");
const { fakeSite, work, workPage } = await import("./fixtures/work-list.mjs");

const SINCE = Date.parse("2031-01-01T00:00:00Z");
const run = (site, options = {}) => {
  const saved = [];
  const adapter = createAdapter({ driver: site.driver, env: {} });
  const promise = adapter.list({ accountId: "dy", since: SINCE, pageBudget: 12, onPage: (posts) => saved.push(...posts), ...options });
  return { saved, promise };
};

test("ACC-douyin-data-01 打开作品管理页后台读两页，靠滚动翻页，到最后一页停；缺的字段不写不补 0", async () => {
  const site = fakeSite({ responses: [
    workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true, cursor: 111 }),
    workPage([work("7000000000000000002", "2031-03-03T02:00:00Z", {
      item_title: undefined, desc: undefined, create_time: undefined, statistics: { play_count: 0, digg_count: 7 },
    })]),
  ] });
  assert.equal(normaliseCapabilities(createAdapter({ driver: site.driver })).list, "web");
  const { saved, promise } = run(site);
  const result = await promise;

  assert.deepEqual([result.pages, result.complete, result.stopReason], [2, true, null]);
  assert.deepEqual(site.gotos, ["https://creator.douyin.com/creator-micro/content/manage"]);
  assert.equal(site.scrolls, 1, "第二页靠滚动，最后一页之后不再滚");
  assert.equal(site.opened[0].background, true, "不抢焦点");
  assert.equal(site.opened[0].network, "direct");
  const [first, second] = saved;
  assert.deepEqual(first.metrics, { play: 120, like: 12, comment: 3, share: 2, fav: 5, forward: 1 });
  assert.equal(first.publishedAt, Date.parse("2031-03-04T02:00:00Z"));
  assert.equal(first.url, "https://www.douyin.com/video/7000000000000000001");
  assert.deepEqual(second.metrics, { play: 0, like: 7 });
  assert.equal(second.publishedAt, null);
  assert.equal(Object.hasOwn(second, "title"), false);
});

test("ACC-douyin-data-01 只认 creator.douyin.com 的作品列表响应", async () => {
  let pattern;
  const site = fakeSite();
  const open = site.driver.openAccount;
  site.driver.openAccount = async (options) => ({
    ...await open(options),
    async collectJson(match) { pattern = match; return []; },
  });
  await assert.rejects(run(site).promise, { code: "flaky_ui" });
  assert.ok(pattern.test("https://creator.douyin.com/janus/douyin/creator/pc/work_list?count=12"));
  assert.ok(!pattern.test("https://creator.douyin.com/janus/douyin/creator/pc/work_list/config"));
  assert.ok(!pattern.test("https://evil.example/janus/douyin/creator/pc/work_list"));
});

test("ACC-douyin-data-02 风控页和明确的风控回答带着次日零点暂停和现场抛出，不再翻页", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vk-douyin-list-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const options of [
    { state: "risk", responses: [] },
    { responses: [{ status_code: 2154, status_msg: "操作太频繁，请稍后" }] },
    { responses: [{ status_code: 5, status_msg: "需要身份验证" }] },
    { responses: [{ httpStatus: 429, body: {} }] },
  ]) {
    const site = fakeSite(options);
    site.evidence = join(home, "risk.png");
    await assert.rejects(run(site).promise, (error) => {
      assert.equal(error.platformCode, "douyin_risk_control");
      assert.ok(error.pause.until > Date.now());
      assert.equal(new Date(error.pause.until).getHours(), 0);
      assert.match(error.message, /过一下验证/);
      assert.equal(error.evidence.screenshot, site.evidence);
      return true;
    });
    assert.equal(site.scrolls, 0);
  }
});

test("ACC-douyin-data-02 失败截图自己出错时，抛出的还是原来的错误", async () => {
  for (const [options, code] of [[{ state: "risk" }, "platform_reject"], [{ signedOut: true }, "auth"], [{ responses: [] }, "flaky_ui"]]) {
    const site = fakeSite(options);
    const open = site.driver.openAccount;
    site.driver.openAccount = async (args) => ({ ...await open(args), screenshot: async () => { throw new Error("截图失败"); } });
    await assert.rejects(run(site).promise, (error) => error.code === code && !error.evidence && !/截图失败/.test(error.message));
  }
});

test("ACC-douyin-data-02 普通业务码不是登录失效；只有明确退出登录才算", async () => {
  const site = fakeSite({ responses: [workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true }),
    { status_code: 2053, status_msg: "系统繁忙" }] });
  const { saved, promise } = run(site);
  await assert.rejects(promise, (error) => error.code === "platform_reject" && error.quiet === true &&
    error.platformCode === "douyin_work_list_2053" && !error.pause && !error.evidence);
  assert.equal(saved.length, 1, "已收到的数据保留");

  for (const options of [{ signedOut: true }, { responses: [{ status_code: 8, status_msg: "用户未登录" }] }, { responses: [{ httpStatus: 401, body: {} }] }]) {
    await assert.rejects(run(fakeSite(options)).promise, { code: "auth" });
  }
  assert.equal(parseWorkPage({ status_code: 0 }), null, "没有列表的响应不当成一页");
});

/**
 * 业务码 8、文字为空的假页面。screen(ms) 按第一次被拒后过去的时间给出页面上有什么：
 * login = 整页扫码登录（dialog = 弹层登录），title = 有作品标题就叫「扫码登录」，risk = listPageState 认出的验证页。
 * 登录判断跑真实的 loginShown。时间用模拟时钟走。
 */
function loginDom({ login, dialog, title }) {
  const leaf = (inside) => ({
    offsetParent: {}, children: [], innerText: "扫码登录", checkVisibility: () => true,
    closest: (selector) => (inside && selector.split(", ").includes(inside) ? {} : null),
  });
  return [...(title ? [leaf(null)] : []), ...(login ? [leaf(dialog ? '[role="dialog"]' : '[id^="douyin_login_"]')] : [])];
}
async function rejected(t, screen, { before = [], options = {}, onTick } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: SINCE });
  const site = fakeSite({ responses: [...before, { status_code: 8, status_msg: "" }] });
  const open = site.driver.openAccount;
  let since = null;
  const now = () => {
    if (site.served <= before.length) return {};
    since ??= Date.now();
    return screen(Date.now() - since);
  };
  site.driver.openAccount = async (args) => {
    const tab = await open(args);
    return { ...tab, async eval(fn, ...rest) {
      if (fn.name === "loginShown") {
        const nodes = loginDom(now());
        return runInNewContext(`(${fn})(...args)`, {
          args: rest, location: { pathname: "/creator-micro/content/manage" }, document: { querySelectorAll: () => nodes },
        });
      }
      if (fn.name === "listPageState") return now().risk ? "risk" : null;
      return tab.eval(fn, ...rest);
    } };
  };
  const { promise } = run(site, options);
  let outcome;
  promise.then((value) => (outcome = { value }), (error) => (outcome = { error }));
  let elapsed = 0;
  while (!outcome) {
    await new Promise((resolve) => setImmediate(resolve));
    if (outcome) break;
    assert.ok(elapsed <= 15e3, "等待没有结束");
    t.mock.timers.tick(250);
    elapsed += 250;
    onTick?.(elapsed);
  }
  return { ...outcome, elapsed };
}

const ordinary = (error) => error.code === "platform_reject" && error.platformCode === "douyin_work_list_8" && !error.pause;

test("ACC-collect-robust-03 业务码 8、文字为空，页面稍后才显示扫码登录：报登录失效", async (t) => {
  const { error, elapsed } = await rejected(t, (ms) => ({ login: ms >= 3000 }));
  assert.equal(error.code, "auth");
  assert.ok(elapsed >= 3000 && elapsed < 10e3, `认出登录就结束：${elapsed}`);
});

test("ACC-collect-robust-03 后面几页被拒时认登录弹层", async (t) => {
  const before = [workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true })];
  const { error } = await rejected(t, (ms) => ({ login: ms >= 1000, dialog: true }), { before });
  assert.equal(error.code, "auth");
});

test("ACC-collect-robust-03 地址不变、整页换成扫码登录：第几页被拒都报登录失效", async (t) => {
  const before = [workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true })];
  const { error } = await rejected(t, (ms) => ({ login: ms >= 1000 }), { before });
  assert.equal(error.code, "auth");
});

test("ACC-collect-robust-03 作品标题就叫「扫码登录」：第一页和后面几页都不当成登录失效", async (t) => {
  const page1 = workPage([work("7000000000000000001", "2031-03-04T02:00:00Z")], { hasMore: true });
  for (const before of [[], [page1]]) {
    await t.test(`前面收到 ${before.length} 页`, async (t) => {
      const { error } = await rejected(t, () => ({ title: true }), { before });
      assert.ok(ordinary(error), error.message);
    });
  }
});

test("ACC-collect-robust-03 同样的业务码但页面正常：等满 10 秒后按普通业务拒绝", async (t) => {
  const { error, elapsed } = await rejected(t, () => ({}));
  assert.ok(ordinary(error), error.message);
  assert.ok(elapsed >= 10e3 && elapsed <= 10_500, String(elapsed));
});

test("ACC-collect-robust-03 登录页带「验证码」字样：先认登录，不按风控", async (t) => {
  const { error } = await rejected(t, () => ({ login: true, risk: true }));
  assert.equal(error.code, "auth");
});

test("ACC-collect-robust-03 验证页按风控", async (t) => {
  const { error } = await rejected(t, (ms) => ({ risk: ms >= 2000 }));
  assert.equal(error.platformCode, "douyin_risk_control");
  assert.ok(error.pause.until > SINCE);
});

test("ACC-collect-robust-03 页面读不出来不当成登录失效", async (t) => {
  const { error } = await rejected(t, () => { throw new Error("Execution context was destroyed"); });
  assert.ok(ordinary(error), error.message);
});

test("ACC-collect-robust-03 等待中被中止或要让路、到了会话总时限：立即结束", async (t) => {
  for (const reason of ["abort", "yield", "deadline"]) {
    await t.test(reason, async (t) => {
      const controller = new AbortController();
      let yielding = false;
      const { value, elapsed } = await rejected(t, () => ({}), {
        options: {
          signal: controller.signal,
          shouldYield: () => yielding,
          ...(reason === "deadline" && { deadline: SINCE + 2000 }),
        },
        onTick: (ms) => {
          if (ms < 2000) return;
          if (reason === "abort") controller.abort();
          if (reason === "yield") yielding = true;
        },
      });
      assert.equal(value.stopReason, reason === "yield" ? "yield" : "deadline");
      assert.equal(value.complete, false);
      assert.ok(elapsed <= 2500, String(elapsed));
    });
  }
});

test("ACC-collect-robust-03 有明确文字的拒绝不额外等待", () => {
  assert.ok(parseWorkPage({ status_code: 8 }).error.settleMs > 0);
  assert.equal(parseWorkPage({ status_code: 2053, status_msg: "系统繁忙" }).error.settleMs, undefined);
});

const chrome = process.env.HIFABU_TEST_CHROME_BIN ?? driver.findChrome();
test("ACC-douyin-data-01 真实 Chrome 打开离线假页面：滚动让页面自己请求下一页", {
  skip: chrome ? false : "Chrome/Chromium is not installed",
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vk-douyin-scroll-"));
  process.env.HIFABU_HOME = home;
  process.env.HIFABU_CHROME_BIN = chrome;
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify(["--no-sandbox", "--no-proxy-server", "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]);
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture.invalid");
    if (url.pathname === "/janus/douyin/creator/pc/work_list") {
      const cursor = Number(url.searchParams.get("max_cursor"));
      requests.push(cursor);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(workPage([work(`700000000000000000${cursor + 1}`, "2031-03-04T02:00:00Z")], { hasMore: cursor === 0, cursor: cursor + 1 })));
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><div id="box" style="height:200px;overflow:auto"><div id="rows" style="height:900px">作品</div></div>
      <script>
        let cursor = 0, busy = false;
        async function load() {
          busy = true;
          const body = await (await fetch("/janus/douyin/creator/pc/work_list?max_cursor=" + cursor)).json();
          cursor = body.max_cursor; busy = false;
        }
        box.addEventListener("scroll", () => { if (!busy && box.scrollTop + box.clientHeight >= box.scrollHeight - 2) load(); });
        load();
      </script>`);
  });
  t.after(async () => {
    await driver.closeAllAccounts();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = { HIFABU_DOUYIN_BASE: `http://127.0.0.1:${server.address().port}` };
  const result = await createAdapter({ env }).list({ accountId: "dy", since: SINCE, pageBudget: 12, deadline: Date.now() + 45e3 });
  assert.equal(result.pages, 2);
  assert.equal(result.posts.length, 2);
  assert.deepEqual(requests, [0, 1]);
});

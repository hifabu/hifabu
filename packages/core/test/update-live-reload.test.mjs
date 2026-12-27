// ACC-update-07：发布机换了版本后，已打开的页面跟着换新。
// shell.js 是浏览器脚本：这里用最小的假 window/document 载入它，只测检测与提示的逻辑。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

function loadShell(fields = []) {
  const window = {};
  const document = {
    readyState: "loading",
    body: { dataset: {}, prepend() {} },
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => fields,
    createElement: () => ({ content: { firstElementChild: null } }),
  };
  const ctx = vm.createContext({ window, document, location: { reload() {} }, EventSource: undefined, console });
  vm.runInContext(readFileSync(new URL("../../web/public/shell.js", import.meta.url), "utf8"), ctx);
  return { shell: window.VKShell, document };
}

const field = (props) => ({ tagName: "INPUT", type: "text", value: "", defaultValue: "", closest: () => null, ...props });

test("提交号变了、没有编辑中的内容：自动刷新一次，不出提示", () => {
  const { shell } = loadShell();
  const calls = { reload: 0, banner: [] };
  const watch = shell.makeBuildWatcher({ reload: () => calls.reload++, banner: (v) => calls.banner.push(v), dirty: () => false });
  watch({ commit: "a".repeat(40), version: "0.1.0+aaaaaaa" }); // 载入时的基线
  watch({ commit: "a".repeat(40), version: "0.1.0+aaaaaaa" });
  assert.equal(calls.reload, 0, "提交号没变不刷新");
  watch({ commit: "b".repeat(40), version: "0.1.0+bbbbbbb" });
  watch({ commit: "b".repeat(40), version: "0.1.0+bbbbbbb" });
  assert.equal(calls.reload, 1, "只刷新一次");
  assert.deepEqual(calls.banner, []);
});

test("提交号变了、有未保存的输入：只出提示，不刷新，输入还在", () => {
  const typed = field({ value: "写到一半的标题", defaultValue: "" });
  const { shell } = loadShell([typed]);
  assert.equal(shell.hasUnsavedInput(), true);
  const calls = { reload: 0, banner: [] };
  const watch = shell.makeBuildWatcher({ reload: () => calls.reload++, banner: (v) => calls.banner.push(v) });
  watch({ commit: "a".repeat(40), version: "0.1.0+aaaaaaa" });
  watch({ commit: "b".repeat(40), version: "0.1.0+bbbbbbb" });
  assert.equal(calls.reload, 0);
  assert.equal(calls.banner[0], "0.1.0+bbbbbbb");
  assert.equal(typed.value, "写到一半的标题", "输入不丢");
});

test("没改过的输入框不算编辑中；缺提交号的帧忽略", () => {
  const { shell } = loadShell([field({ value: "原值", defaultValue: "原值" }), field({ type: "hidden", value: "x" })]);
  assert.equal(shell.hasUnsavedInput(), false);
  const calls = { reload: 0 };
  const watch = shell.makeBuildWatcher({ reload: () => calls.reload++, banner() {}, dirty: () => false });
  watch(undefined);
  watch({ commit: null });
  watch({ commit: "a".repeat(40) });
  assert.equal(calls.reload, 0);
});

test("/api/stream 的帧带当前提交号（来自 buildInfo）", async () => {
  process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-live-"));
  const core = await import("../src/index.mjs");
  core.migrate();
  const { startDaemon } = await import("../src/daemon.mjs");
  const { buildInfo, displayVersion } = await import("../src/update.mjs");
  const daemon = await startDaemon({ runQueue: false, port: 0, socketPath: join(process.env.HIFABU_HOME, "vk.sock"), handlers: {} });
  try {
    const frame = await new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: daemon.port, path: "/api/stream" }, (res) => {
        let buf = "";
        res.on("data", (c) => {
          buf += c;
          const m = buf.match(/data: (.*)\n\n/);
          if (m) {
            req.destroy();
            resolve(JSON.parse(m[1]));
          }
        });
      });
      req.on("error", (e) => (e.code === "ECONNRESET" ? null : reject(e)));
      req.end();
    });
    assert.equal(frame.build.commit, buildInfo().commit);
    assert.equal(frame.build.version, displayVersion());
  } finally {
    await daemon.close?.();
  }
});

// ACC-update-12：打开系统页时，太久没查过新版本就自动查一次。
// 用假 window/document 跑整页脚本，时钟固定，「恰好 10 分钟」才测得准。
const pub = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise((r) => setTimeout(r, 15));
const NOW = Date.UTC(2026, 11, 27, 4);
const MIN = 60e3;
const NEW_CHECK = { latestVersion: "0.4.0", up_to_date: false, notes: "修了几个问题" };

async function openSystem({ update = {}, online = true, checkFails = false, history: saved = null, tab = "devices", unreadable = 0, updateUrl } = {}) {
  let state = { version: "0.3.9", auto: true, ...update };
  let html = "";
  const posts = [];
  const toasts = [];
  const events = {};
  const main = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; },
    addEventListener(type, fn) { (events[type] ??= []).push(fn); },
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const window = { addEventListener() {} };
  const context = vm.createContext({
    window,
    document: {
      activeElement: null, readyState: "complete", documentElement: {},
      getElementById: (id) => (id === "main" ? main : null),
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    },
    history: { state: saved, replaceState(s) { this.state = s; } },
    location: { search: "", hash: `#tab=${tab}`, reload() {}, replace() {} },
    URLSearchParams,
    CSS: { escape: (s) => s },
    MutationObserver: class { observe() {} },
    Date: class extends Date { static now() { return NOW; } },
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout,
    setInterval: (fn, ms) => setInterval(fn, ms).unref(),
    clearInterval,
    async fetch(path, { method = "GET", body, headers } = {}) {
      const ok = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data) });
      if (path === "/api/update" && updateUrl) {
        if (method === "POST") posts.push(JSON.parse(body));
        return fetch(updateUrl, { method, body, headers });
      }
      if (method === "POST") {
        const args = body ? JSON.parse(body) : {};
        if (path !== "/api/update") return ok({});
        posts.push(args);
        if (args.check && checkFails) {
          state = { ...state, lastCheckError: { at: NOW, message: "连不上下载服务" } };
          return { ok: false, status: 502, json: async () => ({ ok: false, error: { message: "连不上下载服务" } }) };
        }
        if (args.check) state = { ...state, lastCheckAt: NOW, lastCheck: NEW_CHECK, lastCheckError: null };
        if (args.auto) state = { ...state, auto: args.auto === "on" };
        return ok({});
      }
      if (path === "/api/update") {
        if (unreadable-- > 0) return { ok: false, status: 502, json: async () => ({ ok: false, error: { message: "读不到" } }) };
        return ok(state);
      }
      if (path === "/api/bootstrap") return ok({ current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts: [] });
      if (path.startsWith("/api/accounts?")) return ok({ accounts: [] });
      if (path === "/api/platforms") return ok({ platforms: [] });
      if (path.startsWith("/api/machine")) return ok({ online, name: "演示发布机" });
      if (path === "/api/today") return ok({ awaiting: [], problems: [], others: [] });
      if (path === "/api/components") return ok({ components: [] });
      if (path === "/api/cloud/status") return ok({ loggedIn: true, email: "demo@example.com", reachable: true });
      if (path === "/api/relay") return ok({ configured: false, failures: [], downloading: [], recent: [] });
      if (path === "/api/channels/feishu/status") return ok({ offline: true, ready: "离线" });
      if (path.startsWith("/api/egress")) return ok({ paused: [], lines: [], notes: [] });
      if (path.startsWith("/api/plan")) return ok({ rows: [], groupPlatforms: [], installedPlatforms: [], rules: [] });
      return ok({});
    },
  });
  vm.runInContext(pub("api.js"), context);
  vm.runInContext(pub("panel.js"), context);
  window.VKShell = { toast: (m) => toasts.push(m), refreshHealth() {}, retryRead: (fn) => fn(), showReconnect() {} };
  await vm.runInContext(pub("system.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1], context);
  await settle();
  return {
    get html() { return html; },
    posts,
    toasts,
    checks: () => posts.filter((p) => p.check).length,
    async click(dataset) {
      const btn = { dataset, getAttribute: () => null };
      for (const fn of events.click ?? []) await fn({ target: { closest: () => btn }, preventDefault() {}, stopPropagation() {} });
      await settle();
    },
  };
}

test("ACC-update-12 从没检查过：打开就只查一次，当场出现「现在更新」", async () => {
  const page = await openSystem();
  assert.deepEqual(page.posts, [{ check: true }], "只查，不更新、不改设置、不装东西");
  assert.match(page.html, /有新版本 0\.4\.0/);
  assert.match(page.html, /data-updnow[^>]*>现在更新</);
  await page.click({ details: "" });
  assert.match(page.html, /<details class="pub-more" open>.*<button class="btn" data-updcheck id="upd-check">检查更新</s);
  await page.click({ updcheck: "" });
  assert.deepEqual(page.posts, [{ check: true }, { check: true }]);
});

test("ACC-update-12 距上次检查超过 10 分钟才查，恰好 10 分钟和不到都不查", async () => {
  for (const [age, expected] of [[10 * MIN + 1, 1], [10 * MIN, 0], [10 * MIN - 1, 0]]) {
    const ok = await openSystem({ update: { lastCheckAt: NOW - age } });
    assert.equal(ok.checks(), expected, `上次成功在 ${age}ms 前`);
    const failed = await openSystem({ update: { lastCheckError: { at: NOW - age, message: "连不上" } } });
    assert.equal(failed.checks(), expected, `上次失败在 ${age}ms 前`);
  }
});

test("ACC-update-12 成功和失败取较新的那个时间：刚失败过不查", async () => {
  const page = await openSystem({ update: { lastCheckAt: NOW - 60 * MIN, lastCheckError: { at: NOW - MIN, message: "连不上" } } });
  assert.equal(page.checks(), 0);
  const recent = await openSystem({ update: { lastCheckAt: NOW - MIN, lastCheckError: { at: NOW - 60 * MIN, message: "连不上" } } });
  assert.equal(recent.checks(), 0);
});

test("ACC-update-12 正在检查、正在更新、更新排队中、发布机不在线：不查", async () => {
  const cases = {
    正在检查: { update: { checking: true } },
    正在更新: { update: { inProgress: true } },
    排队中: { update: { waiting: { message: "等这条发完就更新" } } },
    重载前发起的更新还在跟: { history: { systemUpdate: { running: { since: NOW }, result: "" } } },
    不在线: { online: false },
  };
  for (const [name, options] of Object.entries(cases)) {
    assert.equal((await openSystem(options)).checks(), 0, name);
  }
});

test("ACC-update-12 离线服务已在查：打开系统页不发第二次检查", { timeout: 20e3 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-system-update-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../../cli/src/vk.mjs", import.meta.url));
  const env = { ...process.env, VK_HOME: home, HIFABU_HOME: home };
  const seed = spawn(process.execPath, [cli, "demo", "seed"], { env, stdio: "ignore" });
  assert.deepEqual(await once(seed, "close"), [0, null]);

  const firstRequest = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  let requests = 0;
  const source = createServer(async (req, res) => {
    assert.equal(req.url, "/latest.json");
    if (++requests === 1) {
      firstRequest.resolve();
      await releaseFirst.promise;
    }
    res.end("{}"); // 无效的版本指针，顺带验证失败后清除「正在检查」。
  });
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  const service = spawn(process.execPath, [cli, "serve", "--offline", "--port", "0"], {
    env: {
      ...env,
      HIFABU_UPDATE_API: `http://127.0.0.1:${source.address().port}`,
      HIFABU_UPDATE_START_DELAY_MS: "600000",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(service, "close");
  let log = "";
  service.stderr.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  let check;
  try {
    const deadline = Date.now() + 10e3;
    let base;
    while (!(base = log.match(/守护进程已启动：(http:\/\/127\.0\.0\.1:\d+)/)?.[1])) {
      assert.ok(service.exitCode === null && Date.now() < deadline, log || "离线服务未启动");
      await delay(25);
    }
    const updateUrl = base + "/api/update";
    const postUpdate = (args) => fetch(updateUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    assert.equal((await postUpdate({ auto: "off" })).ok, true);
    check = postUpdate({ check: true });
    await Promise.race([firstRequest.promise, check.then(() => assert.fail("检查没到达本地发布源"))]);
    const page = await openSystem({ updateUrl });
    assert.deepEqual(page.posts, []);
    assert.equal(requests, 1);
    assert.equal((await (await fetch(updateUrl)).json()).checking, true);

    releaseFirst.resolve();
    assert.equal((await check).ok, false);
    const view = await (await fetch(updateUrl)).json();
    assert.equal(view.checking, false);
    assert.match(view.lastCheckError.message, /版本指针无效/);
  } finally {
    releaseFirst.resolve();
    await check?.catch(() => {});
    service.kill();
    await exited;
    source.close();
  }
});

test("ACC-update-12 自动更新关着也查，开关不动、不安装", async () => {
  const page = await openSystem({ update: { auto: false } });
  assert.deepEqual(page.posts, [{ check: true }]);
  assert.match(page.html, /aria-checked="false" aria-label="自动更新"/);
  assert.match(page.html, />现在更新</);
});

test("ACC-update-12 切换面板、重新绘制、刷新读数都不重复查", async () => {
  for (const checkFails of [false, true]) {
    const page = await openSystem({ tab: "accounts", checkFails });
    for (const tab of ["devices", "plan", "notify", "devices"]) await page.click({ tab });
    await page.click({ notes: "" });
    await page.click({ autoupd: "off" }); // 会整页重读一遍
    assert.equal(page.checks(), 1);
  }
});

test("ACC-update-12 自动查失败：不弹提示、不展开详情，详情里留下时间和说明，还能手动查", async () => {
  const page = await openSystem({ checkFails: true });
  assert.deepEqual(page.toasts, []);
  assert.match(page.html, /<details class="pub-more"><summary/);
  assert.match(page.html, /上次检查更新没连上（[^）]+），会自动再试/);
  assert.match(page.html, /<button class="btn" data-updcheck id="upd-check">检查更新</);
  await page.click({ updcheck: "" });
  assert.equal(page.checks(), 2);
});

test("ACC-update-12 刚查过也能随时手动查", async () => {
  const page = await openSystem({ update: { lastCheckAt: NOW - MIN } });
  await page.click({ updcheck: "" });
  assert.deepEqual(page.posts, [{ check: true }]);
});

test("ACC-update-12 打开时没读到更新状态：第一次读到时才查", async () => {
  const page = await openSystem({ unreadable: 1 });
  assert.equal(page.checks(), 0);
  await page.click({ autoupd: "off" }); // 会整页重读一遍
  assert.equal(page.checks(), 1);
});

test("ACC-update-12 上一次更新的结果留着；查到新版本后不再和「有新版本」并排", async () => {
  const history = { systemUpdate: { running: null, result: "已经是最新版本" } };
  const failed = await openSystem({ history, checkFails: true });
  assert.match(failed.html, /已经是最新版本/);
  const found = await openSystem({ history: structuredClone(history) });
  assert.doesNotMatch(found.html, /已经是最新版本/);
});

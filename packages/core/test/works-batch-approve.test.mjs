import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";

const home = mkdtempSync(join(tmpdir(), "vk-works-approve-"));
process.env.HIFABU_HOME = home;
process.env.HIFABU_OFFLINE = "1";
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { createDispatcher } = await import("../src/daemon.mjs");
const { updateConfig } = await import("../src/config.mjs");
const { publishSubmissionLedger } = await import("../src/publish-flow.mjs");
const asset = join(home, "video.mp4");
const handlers = createCoreHandlers({ offline: true, log: () => {} });
const dispatch = createDispatcher({ handlers, offline: true });
const web = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const minute = 60e3;
const start = Math.ceil(Date.now() / minute) * minute + 3600e3;
const at = (offset) => start + offset * minute;
let sequence = 0;

before(() => {
  writeFileSync(asset, "test video");
  core.migrate();
});
after(() => {
  core.close();
  rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const group = store.addGroup({ name: `定时发布组 ${++sequence}` });
  const accounts = new Map();
  return {
    group,
    work(title, specs) {
      const { id } = store.upsertWork({
        title, source: `${asset}#${++sequence}`,
        cuts: [{ title, versions: [{ language: "zh", asset }] }],
      });
      const [cut] = store.showWork(id).cuts;
      const ids = specs.map(({ platform, time = at(0), source = "user", copy }) => {
        if (!accounts.has(platform)) {
          const accountId = store.addAccount({ platform, handle: `${platform}-${group.id}`, groupId: group.id }).id;
          accounts.set(platform, accountId);
          core.open().prepare("UPDATE account SET state='ok', last_ok_at=? WHERE id=?").run(Date.now(), accountId);
        }
        return store.createPublish({
          workId: id, cutId: cut.id, accountId: accounts.get(platform), scheduledAt: time, timeSource: source,
          ...(source === "delivery" ? { requestedAt: time } : {}),
          ...(copy ? { overrides: copy } : {}),
        }).id;
      });
      return { id, ids, title, cut };
    },
  };
}

const row = (id) => store.getPublish(id);
const states = (work) => work.ids.map((id) => row(id).state);
const detail = async (work, group) => (await handlers["work.show"]({ workId: work.id, group: group.id })).work.cuts.flatMap((c) => c.publishes);
const markIds = ({ seen }) => seen.map((mark) => mark.split(":")[0]);

// 页面与 HTTP 命令走真实实现，只在浏览器边界模拟事件和请求丢失。
async function openPage(group, { transport = (_request, send) => send() } = {}) {
  const elements = new Map(), events = new Map(), requests = [], receipts = [];
  let focused;
  const el = (id) => {
    if (!elements.has(id)) {
      const own = new Map();
      elements.set(id, {
        addEventListener(type, fn) { own.set(type, fn); },
        fire(type, event = {}) { return own.get(type)?.({ target: this, ...event }); },
        focus() { focused = id; },
        showModal() { this.open = true; el("batch-cancel").focus(); },
        close() { this.open = false; this.fire("close"); },
      });
    }
    return elements.get(id);
  };
  const window = { addEventListener(type, fn) { (events.get(type) ?? events.set(type, []).get(type)).push(fn); } };
  const document = {
    readyState: "loading", getElementById: el, addEventListener() {},
    querySelectorAll: () => [], querySelector: (selector) => selector === "nav.nav" ? { querySelector: () => null } : null,
    documentElement: {},
  };
  const context = vm.createContext({
    window, document, URL, URLSearchParams, console, CSS: { escape: (x) => x },
    location: { pathname: "/works", search: "", hash: "" }, history: { replaceState() {} },
    MutationObserver: class { observe() {} },
    async fetch(path, { method, body, headers, keepalive }) {
      const request = { path, method, body: body && JSON.parse(body), keepalive };
      requests.push(request);
      if (path === "/api/bootstrap") {
        return { ok: true, status: 200, json: async () => ({ current: group, groups: [group], accounts: [] }) };
      }
      return transport(request, async () => {
        const url = method === "GET" ? `${path}?group=${encodeURIComponent(group.id)}` : path;
        const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { url, method, headers, socket: { remoteAddress: "127.0.0.1" } });
        let status, data;
        await dispatch(req, { writeHead(n) { status = n; }, end(text) { data = JSON.parse(text); } });
        if (method === "POST") receipts.push(data);
        return { ok: status < 400, status, json: async () => data };
      });
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(web(js), context);
  vm.runInContext("window.VKShell.watchPublishes = () => {}", context);
  await vm.runInContext(web("works.html").match(/<script>([\s\S]*?)<\/script>/)[1], context);
  return {
    el, requests, receipts, focused: () => focused, posts: () => requests.filter((r) => r.method === "POST"),
    selectAll() { el("select-works").checked = true; el("select-works").fire("change"); },
    select(works) {
      for (const { id } of works) el("list").fire("change", { target: { checked: true, dataset: { selectWork: id } } });
    },
    preview: () => el("batch-approve").fire("click"),
    confirm: () => el("batch-confirm").fire("click"),
    leave(type) { for (const fn of events.get(type) ?? []) fn({}); },
  };
}

test("ACC-batch-confirm-01 一次预览 24 个作品的各自排期，取消不写入，原样提交看到的时间和标记", async () => {
  const { work, group } = fixture();
  const works = Array.from({ length: 24 }, (_, i) => work(`视频 ${i + 1} 期`, [{ platform: "bilibili", time: at(i) }]));
  const extra = work("多平台时间", [
    { platform: "bilibili", time: at(45) },
    { platform: "douyin", time: at(55) },
    { platform: "shipinhao", time: at(65), source: "system" },
    { platform: "youtube", time: at(75), source: "system" },
    { platform: "xiaohongshu", time: Date.now() - 3600e3, source: "delivery" },
  ]);
  const [login] = extra.ids;
  core.open().prepare("UPDATE account SET state='expired' WHERE id=?").run(row(login).account_id);
  const mixed = work("有些稿带不上", [
    { platform: "bilibili", time: at(80) },
    { platform: "tiktok-api", time: at(81) },
    { platform: "douyin", time: at(82), copy: { title: "超长文案".repeat(2000) } },
    { platform: "youtube", time: at(83) },
    { platform: "xiaohongshu", time: at(84) },
  ]);
  const [ready, solo, invalid, skipped, confirmed] = mixed.ids;
  core.transitionPublish(skipped, "skipped", { reason: "test" });
  core.transitionPublish(confirmed, "queued", { reason: "test" });
  work("没有生成稿", []);
  const page = await openPage(group);
  assert.equal(page.el("batch-approve").disabled, true);
  page.selectAll();
  await page.preview();
  assert.equal(page.el("batch-title").textContent, "定时发布 26 个作品");
  assert.equal(page.focused(), "batch-cancel");
  page.el("batch-dialog").close();
  assert.equal(page.posts().length, 0);
  assert.deepEqual(states(extra), extra.ids.map(() => "pending_confirm"));
  assert.equal(page.focused(), "batch-approve");
  await page.preview();
  const plan = page.el("batch-plan").innerHTML;
  assert.deepEqual([...plan.matchAll(/<strong>(视频 \d+ 期)<\/strong>/g)].map((m) => m[1]), works.map((w) => w.title));
  assert.match(plan, /原定.+登录后才会发/);
  assert.match(plan, /这次不包括[\s\S]*TikTok 官方接口要单独填写设置并确认/);
  assert.match(plan, /标题、正文、话题合计 8000 字，抖音最多 1000 字/);
  for (const reason of ["已挂起", "已经确认过", "没有等待确认的稿"]) assert.ok(plan.includes(reason), reason);
  const advice = [...plan.matchAll(/建议 ([^<]+)/g)].map((m) => m[1]);
  assert.equal(advice.length, 2);
  assert.equal(advice[0], advice[1]);
  const viewed = await detail(extra, group);
  const run = page.confirm();
  assert.match(page.el("batch-summary").textContent, /^正在确认第 1 \/ 26 个$/);
  assert.equal(page.el("batch-dialog").open, false, "确认后可以使用页面导航");
  await page.confirm();
  await run;
  assert.equal(page.posts().length, 26);
  const extraPost = page.posts().find(({ body }) => markIds(body).includes(login)).body;
  assert.equal(extraPost.at, at(75));
  for (const t of [at(45), at(55), at(75), viewed.find(({ shifted }) => shifted).scheduledAt]) {
    assert.ok(plan.includes(new Date(t).toTimeString().slice(0, 5)));
  }
  assert.deepEqual(extra.ids.map((id) => row(id).scheduled_at), [at(45), at(55), at(75), at(75), Number(extraPost.seen.find((s) => s.startsWith(extra.ids[4] + ":")).split(":")[2])]);
  assert.deepEqual(extra.ids.slice(2, 4).map((id) => row(id).time_source), ["user", "user"]);
  assert.deepEqual(works.map((w) => row(w.ids[0]).scheduled_at), works.map((_, i) => at(i)));
  assert.equal(page.receipts.find(({ approved }) => approved?.some((p) => p.publishId === login)).approved.find((p) => p.publishId === login).waitingForLogin, true);
  assert.deepEqual(page.posts().find(({ body }) => markIds(body).includes(ready)).body.seen.map((s) => s.split(":")[0]), [ready]);
  assert.deepEqual([ready, solo, invalid, skipped, confirmed].map((id) => row(id).state), ["queued", "pending_confirm", "pending_confirm", "skipped", "queued"]);
  assert.equal(page.el("batch-summary").textContent, "已排好 25 个");
  assert.ok(page.requests.some(({ path }) => path === "/api/today"));
});

test("ACC-batch-confirm-02 预览后内容、时间、状态变更不确认，混合回执逐条归类，可重选剩余稿", async () => {
  const { work, group } = fixture();
  const works = ["内容变化", "时间变化", "状态变化", "继续处理"].map((title, i) => work(title, [{ platform: "bilibili", time: at(i) }]));
  const [content, time, status, last] = works;
  const mixed = work("混合回执", [{ platform: "youtube", time: at(5) }, { platform: "douyin", time: at(6) }]);
  publishSubmissionLedger("youtube").recordPublishClick(mixed.ids[0], Date.now());
  const page = await openPage(group);
  page.select([...works, mixed]);
  await page.preview();
  handlers["cut.edit"]({ cutId: content.cut.id, rev: content.cut.rev, generic: { title: "刚修改" } });
  handlers["publish.edit"]({ publishId: time.ids[0], at: at(70) });
  core.transitionPublish(status.ids[0], "skipped", { reason: "test" });
  await page.confirm();
  assert.equal(page.posts().length, 5);
  assert.deepEqual(works.map(states), [["pending_confirm"], ["pending_confirm"], ["skipped"], ["queued"]]);
  assert.deepEqual(states(mixed), ["notify_pending", "queued"]);
  assert.deepEqual(page.receipts.filter((r) => r.error).map((r) => r.error.code), Array(3).fill("confirm_stale"));
  assert.match(page.el("batch-issues").innerHTML, /混合回执：YouTube[^<]+待核对/);
  assert.doesNotMatch(page.el("batch-issues").innerHTML, /混合回执：抖音/);
  assert.equal(page.el("batch-summary").textContent, "已排好 1 个");
  assert.equal(page.el("selection-count").textContent, "已选 4 个");
  await page.preview();
  await page.confirm();
  assert.deepEqual(page.posts().slice(5).flatMap(({ body }) => markIds(body)), [content.ids[0], time.ids[0]]);
  assert.equal(row(time.ids[0]).scheduled_at, at(70));
  assert.equal(row(last.ids[0]).scheduled_at, at(3));
});

test("ACC-batch-confirm-02 发布机回执里已排和被配置的间隔挡住的稿分别处理", async (t) => {
  updateConfig({ plan: { rules: { default: { min_gap_minutes: 10 } } } });
  t.after(() => updateConfig({ plan: { rules: { default: { min_gap_minutes: null } } } }));
  const { work, group } = fixture();
  const occupied = work("已占用时段", [{ platform: "bilibili", time: at(20) }]);
  core.transitionPublish(occupied.ids[0], "queued", { reason: "test" });
  const mixed = work("一条排上，一条被挡", [
    { platform: "bilibili", time: at(21) }, { platform: "douyin", time: at(22) },
  ]);
  const page = await openPage(group);
  page.select([mixed]);
  await page.preview();
  await page.confirm();
  assert.deepEqual(markIds(page.posts()[0].body).sort(), [...mixed.ids].sort());
  assert.deepEqual(states(mixed), ["pending_confirm", "queued"]);
  assert.deepEqual(page.receipts[0].held.map((p) => p.publishId), [mixed.ids[0]]);
  assert.match(page.el("batch-issues").innerHTML, /B站[^<]+未排：[^<]+要隔 10 分钟/);
  assert.doesNotMatch(page.el("batch-issues").innerHTML, /抖音/);
  assert.equal(page.el("batch-summary").textContent, "已排好 0 个");
  assert.equal(page.el("selection-count").textContent, "已选 1 个");
});

test("ACC-batch-confirm-02 断网、无效回执与结果不明时按原稿和原排期回读，不重发", async () => {
  const { work, group } = fixture();
  const works = ["回执丢失", "未送达", "仍然断网", "回执格式异常", "排期不同"].map((title, i) =>
    work(title, [{ platform: "bilibili", time: at(i) }]));
  const [lost, unsent, unreachable, malformed, different] = works;
  const postIds = new Set();
  const page = await openPage(group, { async transport(request, send) {
    if (request.path === `/api/works/${unreachable.id}` && postIds.has(unreachable.ids[0])) throw new TypeError("Failed to fetch");
    if (request.method !== "POST") return send();
    const [id] = markIds(request.body);
    postIds.add(id);
    if (id === lost.ids[0] || id === malformed.ids[0]) await send();
    if (id === malformed.ids[0]) return { ok: true, status: 200, json: async () => ({ approved: "无效" }) };
    if (id === different.ids[0]) {
      handlers["publish.edit"]({ publishId: id, at: at(90) });
      handlers["publish.approve"]({ seen: [(await detail(different, group))[0].seen] });
      return { ok: false, status: 400, json: async () => ({ error: { code: "publish_outcome_unknown", message: "结果无法确认" } }) };
    }
    throw new TypeError("Failed to fetch");
  } });
  page.select(works);
  await page.preview();
  await page.confirm();
  assert.equal(page.posts().length, 5);
  assert.deepEqual(works.map(states), [["queued"], ["pending_confirm"], ["pending_confirm"], ["queued"], ["queued"]]);
  assert.equal(page.el("batch-summary").textContent, "已排好 2 个");
  const issues = page.el("batch-issues").innerHTML;
  assert.match(issues, /未送达[^<]+仍在等待确认/);
  assert.match(issues, /仍然断网[^<]+没收到结果，请打开作品核对/);
  assert.match(issues, /排期不同[^<]+与确认的时间不同/);
  assert.equal(page.el("selection-count").textContent, "已选 3 个");
  assert.equal(page.requests.filter(({ path }) => works.some((w) => path === `/api/works/${w.id}`)).length, 10);
});

for (const drop of [false, true]) {
  test(`ACC-batch-confirm-02 离页后 keepalive ${drop ? "部分未送达" : "全部送达"}，两个离页事件不重复提交，重开只列实际待确认稿`, async () => {
    const { work, group } = fixture();
    const works = ["在途", "离页后送达", "最后一件"].map((title, i) => work(title, [{ platform: "bilibili", time: at(i) }]));
    const first = Promise.withResolvers();
    const page = await openPage(group, { async transport(request, send) {
      if (request.method === "POST" && markIds(request.body).includes(works[0].ids[0])) await first.promise;
      if (drop && request.keepalive && markIds(request.body).includes(works[2].ids[0])) throw new TypeError("Keepalive budget exceeded");
      return send();
    } });
    page.selectAll();
    await page.preview();
    const run = page.confirm();
    page.leave("beforeunload");
    page.leave("pagehide");
    assert.deepEqual(page.posts().map(({ body, keepalive }) => [markIds(body), keepalive]), works.map((w, i) => [w.ids, i > 0]));
    first.resolve();
    await run;
    assert.equal(page.posts().length, 3);
    assert.deepEqual(works.map(states), [["queued"], ["queued"], [drop ? "pending_confirm" : "queued"]]);

    const returned = await openPage(group);
    returned.selectAll();
    assert.equal(returned.posts().length, 0);
    assert.equal(returned.el("batch-approve").disabled, !drop);
    if (drop) {
      await returned.preview();
      await returned.confirm();
      assert.deepEqual(returned.posts().map(({ body }) => markIds(body)), [works[2].ids]);
      assert.equal(states(works[2])[0], "queued");
    }
  });
}

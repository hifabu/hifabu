// 作品列表一行一个作品（#686，ACC-layout-04）：
// - 一行一个作品：缩略图、标题、平台标志、一句还差什么；去掉表格、最好的一条、入库/送到列和图例
// - 都发完的作品不带颜色、不写状态句
// - 走查 B19：「有 0 条出了问题」不再出现（含未确认的 visibility_forced_private）
// - 走查 B20：计数与说法与作品页（work.html）完全一致
// - 走查 B21：已用另一支成片发出的平台算已发布，不标红
// - work.list（有组与无组）向后兼容返回 error / coveredBy / ackedAt
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { browserReady, closeAllAccounts, openAccount } from "../../driver-browser/src/index.mjs";

const WEB = new URL("../../web/public/", import.meta.url);
const readWeb = (file) => readFileSync(new URL(file, WEB), "utf8");

async function renderWorksList(works, { group = { id: "g1", name: "测试组" } } = {}) {
  const byId = new Map();
  const docListeners = new Map();
  const makeEl = () => {
    const ls = new Map();
    return {
      innerHTML: "", textContent: "", hidden: false, value: "",
      addEventListener(type, fn) { (ls.get(type) ?? ls.set(type, []).get(type)).push(fn); },
      fire(type, event) { for (const fn of ls.get(type) ?? []) fn(event); },
      querySelectorAll: () => [], querySelector: () => null,
    };
  };
  const getEl = (id) => (byId.has(id) ? byId.get(id) : byId.set(id, makeEl()).get(id));
  const win = { addEventListener() {} };
  const doc = {
    readyState: "loading", title: "",
    getElementById: getEl,
    addEventListener(type, fn) { (docListeners.get(type) ?? docListeners.set(type, []).get(type)).push(fn); },
    querySelectorAll: () => [], querySelector: () => null, documentElement: {},
  };
  const loc = { pathname: "/works", search: "", hash: "", replace() {} };
  const sandbox = vm.createContext({
    window: win, document: doc, location: loc, history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} },
    CSS: { escape: (x) => x },
    async fetch(path) {
      const key = String(path).split("?")[0];
      if (key === "/api/bootstrap") return { ok: true, status: 200, json: async () => ({ current: group, groups: [group], accounts: [] }) };
      if (key === "/api/works") return { ok: true, status: 200, json: async () => ({ group, works }) };
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  const scripts = [...readWeb("works.html").matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const code of scripts) await vm.runInContext(code, sandbox);
  return {
    getEl,
    listHtml: () => getEl("list").innerHTML,
    clickData(attr, value) {
      const target = { closest: (sel) => (sel.includes(attr) ? { dataset: { [attr.replace(/^data-/, "")]: value } } : null) };
      for (const fn of docListeners.get("click") ?? []) fn({ target, preventDefault() {} });
    },
    typeSearch(value) {
      getEl("q").value = value;
      getEl("q").fire("input", { target: { value } });
    },
  };
}

async function renderWorkHeaderState(work, { group = { id: "g1", name: "测试组" } } = {}) {
  const byId = new Map();
  const makeEl = () => ({ innerHTML: "", textContent: "", hidden: false, value: "", addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const getEl = (id) => (byId.has(id) ? byId.get(id) : byId.set(id, makeEl()).get(id));
  const win = { addEventListener() {} };
  const doc = { readyState: "loading", title: "", getElementById: getEl, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {} };
  const loc = { pathname: "/work", search: `?id=${encodeURIComponent(work.id)}`, hash: "", replace() {} };
  const sandbox = vm.createContext({
    window: win, document: doc, location: loc, history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} },
    CSS: { escape: (x) => x },
    Intl,
    async fetch(path) {
      const key = String(path).split("?")[0];
      if (key === "/api/bootstrap") return { ok: true, status: 200, json: async () => ({ current: group, groups: [group], accounts: [] }) };
      if (key === `/api/works/${work.id}`) return { ok: true, status: 200, json: async () => ({ group, work }) };
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  const scripts = [...readWeb("work.html").matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const code of scripts) await vm.runInContext(code, sandbox);
  const html = getEl("main").innerHTML;
  return html.match(/<div class="wh-sum">([^<]*)<\/div>/)?.[1].trim() ?? null;
}

test("ACC-layout-04 结构检查：一行一个作品、无表格/最好的一条/送到列与图例、右上角切换视图", () => {
  const src = readWeb("works.html");
  assert.doesNotMatch(src, /<table>|<th>最好的一条<\/th>|<th>送到<\/th>|<th>入库<\/th>/, "列表不再使用五列表格");
  assert.doesNotMatch(src, /class="legend"|id="legend"/, "作品页不显示图例");
  assert.match(src, /<div class="hd works-hd">[\s\S]*?id="views"/, "列表/周/月分段控件位于页头右上角");
});

test("ACC-layout-04 列表渲染：缩略图、标题、平台标志、一句还差什么；都发完不带颜色、不写状态句", async () => {
  const now = Date.now();
  const page = await renderWorksList([
    {
      id: "w_wait", title: "待处理作品", createdAt: now, coverVersionId: "v1", cover: "/media/v1?cover=1",
      status: { key: "awaiting_confirm", label: "等确认" },
      platformList: [
        { publishId: "p1", platform: "xiaohongshu", state: "published", cutId: "c1" },
        { publishId: "p2", platform: "bilibili", state: "pending_confirm", cutId: "c1" },
        { publishId: "p3", platform: "tiktok", state: "pending_confirm", cutId: "c1" },
        { publishId: "p4", platform: "douyin", state: "notify_pending", cutId: "c1", error: { code: "result_unconfirmed", message: "未确认结果" } },
      ],
    },
    {
      id: "w_done", title: "都发完的作品", createdAt: now - 86400e3, coverVersionId: "v2", cover: null,
      status: { key: "done", label: "都发完了" },
      platformList: [
        { publishId: "p5", platform: "xiaohongshu", state: "published", cutId: "c2" },
        { publishId: "p6", platform: "youtube", state: "published", cutId: "c2" },
      ],
    },
  ]);

  const html = page.listHtml();
  const rows = [...html.matchAll(/<a class="wrow"[\s\S]*?<\/a>/g)].map((m) => m[0]);
  assert.equal(rows.length, 2, "一行一个作品");

  // 待处理作品：缩略图、标题、平台标志、一句还差什么
  assert.match(rows[0], /href="\/work\?id=w_wait"/);
  assert.match(rows[0], /class="cv"/, "带缩略图");
  assert.match(rows[0], /待处理作品/);
  assert.match(rows[0], /data-logo="xiaohongshu"/);
  assert.match(rows[0], /class="pf bili dot-wait"/, "等确认的平台带黄点");
  assert.match(rows[0], /class="pf dy dot-wait"/, "要核对的平台带黄点");
  assert.match(rows[0], /class="say wait"[^>]*><i class="sdot"[^>]*><\/i>1 条要你核对 · 2 条等待确认/);

  // 都发完的作品：不带颜色、不写这一句
  assert.match(rows[1], /href="\/work\?id=w_done"/);
  assert.match(rows[1], /都发完的作品/);
  assert.match(rows[1], /aria-label="小红书：已发布"/);
  assert.match(rows[1], /aria-label="YouTube：已发布"/);
  assert.doesNotMatch(rows[1], /class="say|class="sdot|dot-wait|pf [^"]*\berr\b|都发完了/, "都发完的不写状态句也不带颜色");

  // 筛选与搜标题行为照旧可用
  page.clickData("data-f", "done");
  assert.match(page.listHtml(), /都发完的作品/);
  assert.doesNotMatch(page.listHtml(), /待处理作品/);
  page.clickData("data-f", "all");
  page.typeSearch("待处理");
  assert.match(page.listHtml(), /待处理作品/);
  assert.doesNotMatch(page.listHtml(), /都发完的作品/);
});

test("ACC-layout-04 B19/B20：列表无「有 0 条出了问题」，作品页页头按 ACC-layout-19 精简", async () => {
  const now = Date.now();
  const cases = [
    {
      name: "未确认的锁成私享（B19 根因）",
      status: { key: "problem", label: "出了问题" },
      publishes: [
        { id: "p1", publishId: "p1", platform: "youtube", state: "published_limited", cutId: "c1", error: { code: "visibility_forced_private", message: "被锁私享" } },
      ],
      expectSay: "有 1 条出了问题",
    },
    {
      name: "要核对 + 等确认混合（B20）",
      status: { key: "awaiting_confirm", label: "等确认" },
      publishes: [
        { id: "p1", publishId: "p1", platform: "douyin", state: "notify_pending", cutId: "c1", error: { code: "result_unconfirmed", message: "结果未确认" } },
        { id: "p2", publishId: "p2", platform: "bilibili", state: "pending_confirm", cutId: "c1" },
        { id: "p3", publishId: "p3", platform: "tiktok", state: "pending_confirm", cutId: "c1" },
      ],
      expectSay: "1 条要你核对 · 2 条等待确认",
    },
    {
      name: "失败已被另一支成片覆盖，只剩待确认（B20/B21）",
      status: { key: "awaiting_confirm", label: "等确认" },
      publishes: [
        { id: "p1", publishId: "p1", platform: "bilibili", state: "failed", cutId: "c1", coveredBy: { publishId: "p2", cutTitle: "横屏", state: "published" } },
        { id: "p2", publishId: "p2", platform: "bilibili", state: "published", cutId: "c2" },
        { id: "p3", publishId: "p3", platform: "tiktok", state: "pending_confirm", cutId: "c1" },
      ],
      expectSay: "1 条等待确认",
    },
    {
      name: "抖音旧草稿（B20）",
      status: { key: "awaiting_confirm", label: "等确认" },
      publishes: [
        { id: "p1", publishId: "p1", platform: "douyin", state: "draft_pending", cutId: "c1" },
      ],
      expectSay: "1 条抖音旧草稿",
    },
  ];

  for (const c of cases) {
    const listPage = await renderWorksList([{
      id: "w1", title: c.name, createdAt: now, status: c.status, platformList: c.publishes,
    }]);
    const listHtml = listPage.listHtml();
    assert.doesNotMatch(listHtml, /有 0 条出了问题|0 条/, `${c.name} 不得出现 0 条计数`);
    const listSay = listHtml.match(/<span class="say[^"]*">(?:<i[^>]*><\/i>)?([^<]+)<\/span>/)?.[1];
    assert.equal(listSay, c.expectSay, `${c.name} 列表文案不对`);

    const workHeader = await renderWorkHeaderState({
      id: "w1", title: c.name, createdAt: now, status: c.status,
      cuts: [{ id: "c1", title: "主成片", versions: [{ id: "v1", language: "zh" }], publishes: c.publishes }],
    });
    const platforms = new Set(c.publishes.map((p) => p.platform)).size;
    const awaiting = c.publishes.filter((p) => p.state === "pending_confirm").length;
    const summary = ` · 发布 ${platforms} 个平台` + (awaiting ? ` · ${awaiting} 条等待确认` : "");
    assert.equal(workHeader?.replace(/^上传于 今天 \d\d:\d\d/, ""), summary, c.name);
  }

  // 兜底：即便后端/旧数据给了 status=problem 但 platformList 为空，也不出现「有 0 条出了问题」
  const emptyProb = await renderWorksList([{ id: "w_empty", title: "兜底", createdAt: now, status: { key: "problem" }, platformList: [] }]);
  assert.doesNotMatch(emptyProb.listHtml(), /有 0 条出了问题/);
  assert.match(emptyProb.listHtml(), /出了问题/);
});

test("ACC-layout-04 B21 + 后端 work.list：已用另一支发出的平台算已发布，且 platformList 带 error/coveredBy/ackedAt", async () => {
  const home = mkdtempSync(join(tmpdir(), "vk-works-layout-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  const core = await import("../src/index.mjs");
  try {
    const store = await import("../src/store.mjs");
    const { createCoreHandlers } = await import("../src/handlers.mjs");
    core.migrate();
    const handlers = createCoreHandlers({ adapters: [], log: () => {} });
    const g = handlers["group.add"]({ name: "列表组" });
    const bili = handlers["account.add"]({ platform: "bilibili", name: "B站号", group: g.name });
    const yt = handlers["account.add"]({ platform: "youtube", name: "YT号", group: g.name });
    const dy = handlers["account.add"]({ platform: "douyin", name: "抖音号", group: g.name });

    const asset = (name) => {
      const p = join(home, name);
      writeFileSync(p, "demo");
      return p;
    };

    // 作品 1（B21）：B站 成片1 failed，成片2 published -> 算已发布，不标红，整体都发完
    const w1 = handlers["work.add"]({
      title: "跨成片补发",
      cuts: [
        { title: "竖屏", versions: [{ language: "zh", asset: asset("v.mp4") }] },
        { title: "横屏", versions: [{ language: "zh", asset: asset("h.mp4") }] },
      ],
    });
    const pFail = store.createPublish({ workId: w1.id, cutId: w1.work.cuts[0].id, accountId: bili.id });
    const pPub = store.createPublish({ workId: w1.id, cutId: w1.work.cuts[1].id, accountId: bili.id });
    const db = core.open();
    db.prepare("UPDATE publish SET state = 'failed', error_code = 'network', error_message = '超时' WHERE id = ?").run(pFail.id);
    db.prepare("UPDATE publish SET state = 'published', published_at = ? WHERE id = ?").run(Date.now(), pPub.id);

    // 作品 2（B19/B20）：YouTube 被锁私享（未 ack）+ 抖音 result_unconfirmed
    const w2 = handlers["work.add"]({
      title: "私享与待核对",
      cuts: [{ title: "主成片", versions: [{ language: "zh", asset: asset("m.mp4") }] }],
    });
    const pPriv = store.createPublish({ workId: w2.id, cutId: w2.work.cuts[0].id, accountId: yt.id });
    const pRev = store.createPublish({ workId: w2.id, cutId: w2.work.cuts[0].id, accountId: dy.id });
    db.prepare("UPDATE publish SET state = 'published_limited', error_code = 'visibility_forced_private', error_message = '私享' WHERE id = ?").run(pPriv.id);
    db.prepare("UPDATE publish SET state = 'notify_pending', error_code = 'result_unconfirmed', error_message = '没核对到' WHERE id = ?").run(pRev.id);

    // 有账号组（overview.listWorksInScope）和无账号组（store.listWorks）都返回完整字段
    const scoped = handlers["work.list"]({ group: g.name }).works;
    const raw = store.listWorks();
    for (const [label, list] of [["scoped", scoped], ["raw", raw]]) {
      const r1 = list.find((w) => w.id === w1.id);
      const failItem = r1.platformList.find((p) => p.publishId === pFail.id);
      assert.equal(r1.status.key, "done", `${label}: 已被另一支发出的作品状态应为 done`);
      assert.equal(failItem.coveredBy?.publishId, pPub.id, `${label}: failed 条目应带 coveredBy`);
      assert.equal(failItem.error?.code, "network", `${label}: failed 条目应带 error.code`);

      const r2 = list.find((w) => w.id === w2.id);
      const privItem = r2.platformList.find((p) => p.publishId === pPriv.id);
      const revItem = r2.platformList.find((p) => p.publishId === pRev.id);
      assert.equal(privItem.error?.code, "visibility_forced_private", `${label}: 私享条目应带 error.code`);
      assert.equal(revItem.error?.code, "result_unconfirmed", `${label}: 待核对条目应带 error.code`);
    }

    // 端到端喂给 works.html 渲染校验
    const page = await renderWorksList(scoped, { group: { id: g.id, name: g.name } });
    const rows = [...page.listHtml().matchAll(/<a class="wrow"[\s\S]*?<\/a>/g)].map((m) => m[0]);
    const row1 = rows.find((r) => r.includes("跨成片补发")) ?? "";
    assert.ok(row1, "应渲染跨成片补发");
    assert.match(row1, /aria-label="B站：已发布"/, "已用另一支发出的平台算已发布");
    assert.doesNotMatch(row1, /pf [^"]*\berr\b|class="say|都发完了/, "已补发的平台不标红，都发完的不写状态句");

    const row2 = rows.find((r) => r.includes("私享与待核对")) ?? "";
    assert.ok(row2, "应渲染私享与待核对");
    assert.match(row2, /1 条要你核对 · 有 1 条出了问题/);
    assert.doesNotMatch(row2, /有 0 条出了问题/);
  } finally {
    core.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("ACC-works-date-01 每行写「上传于 <日期> <时间>」，用 createdAt；没有就不写，也不影响排序和筛选", async () => {
  const uploadedAt = new Date(2020, 2, 4, 9, 5).getTime(); // 周三
  const publishedAt = new Date(2021, 6, 8, 18, 30).getTime();
  const status = { key: "done", label: "都发完了" };
  const platformList = [{ publishId: "p1", platform: "bilibili", state: "published", cutId: "c1", publishedAt, scheduledAt: publishedAt }];
  const page = await renderWorksList([
    { id: "w_none", title: "没有上传时间", status, platformList },
    { id: "w_old", title: "较早上传", createdAt: uploadedAt, publishedAt, status, platformList },
    { id: "w_new", title: "较晚上传", createdAt: uploadedAt + 86400e3, status: { key: "awaiting_confirm" }, platformList: [] },
  ]);
  const rows = () => [...page.listHtml().matchAll(/<a class="wrow"[\s\S]*?<\/a>/g)].map((m) => m[0]);
  const dates = () => rows().map((r) => r.match(/<div class="faint">([^<]*)<\/div>/)?.[1] ?? null);
  const ids = () => rows().map((r) => r.match(/work\?id=(\w+)/)[1]);

  assert.deepEqual(dates(), [null, "上传于 03-04 周三 09:05", "上传于 03-05 周四 09:05"]);
  assert.deepEqual(ids(), ["w_none", "w_old", "w_new"], "顺序照接口给的，不按上传时间重排");
  page.clickData("data-f", "done");
  assert.deepEqual(ids(), ["w_none", "w_old"], "筛选只看状态");
});

test("ACC-works-date-02 列表发布摘要区分计划、原定、建议和实际发布时间", async () => {
  const early = new Date(2040, 0, 2, 9, 5).getTime();
  const late = early + 2 * 60e3;
  const past = new Date(2020, 2, 4, 9, 5).getTime();
  const planned = { platform: "bilibili", state: "pending_confirm", scheduledAt: early, timeSource: "delivery" };
  const other = { ...planned, platform: "youtube", timeSource: "user" };
  const suggested = { ...other, timeSource: "system" };
  const overdue = { ...planned, originalAt: past };
  const sent = { ...planned, state: "published", publishedAt: past };
  const secondSent = { ...other, state: "published_limited", publishedAt: past + 60e3 };
  const skipped = { ...planned, state: "skipped", scheduledAt: past };
  const canceled = { ...planned, state: "canceled", scheduledAt: past };
  const covered = { ...planned, state: "failed", scheduledAt: past, coveredBy: { publishId: "sent" } };
  const cases = [
    ["同一时间", [planned, other], "计划 01-02 周一 09:05 发布"],
    ["不同时间", [{ ...other, scheduledAt: late }, planned, skipped, canceled], "计划 01-02 周一 09:05 起发布"],
    ["建议时间最早", [suggested, { ...planned, scheduledAt: late }], "建议 01-02 周一 09:05 发布"],
    ["原定时间已过并顺延", [overdue, other], "原定 03-04 周三 09:05"],
    ["已确认过点", [{ ...planned, state: "queued", scheduledAt: past }], "原定 03-04 周三 09:05"],
    ["全部发完", [secondSent, sent, skipped, canceled, covered], "发布于 03-04 周三 09:05", "B站 03-04 周三 09:05、YouTube 03-04 周三 09:06"],
    ["同一分钟发完", [{ ...secondSent, publishedAt: past + 20e3 }, sent], "发布于 03-04 周三 09:05"],
    ["部分已发，其余计划", [sent, other], "已发 1 个 · 其余计划 01-02 周一 09:05 发布"],
    ["部分已发，其余建议", [sent, suggested], "已发 1 个 · 其余建议 01-02 周一 09:05 发布"],
    ["部分已发，其余已过点", [secondSent, overdue], "已发 1 个 · 其余原定 03-04 周三 09:05"],
    ["发过但缺实际时间", [{ ...sent, publishedAt: null }], null],
    ["有实际记录时只展示有时间的", [{ ...sent, publishedAt: null }, secondSent], "发布于 03-04 周三 09:06"],
    ["全部挂起或不发", [skipped, canceled], null],
  ];
  const page = await renderWorksList(cases.map(([title, platformList], i) => ({ id: `w${i}`, title, createdAt: past, platformList })));
  const rows = [...page.listHtml().matchAll(/<a class="wrow"[\s\S]*?<\/a>/g)].map((m) => m[0]);
  assert.equal(rows.length, cases.length);
  for (const [i, [label, , summary, detail]] of cases.entries()) {
    const row = rows[i];
    assert.equal(row.match(/class="publish-date"[^>]*>([^<]*)<\/span>/)?.[1] ?? null, summary, label);
    assert.match(row, /class="faint">上传于 03-04 周三 09:05<\/div>/, label);
    if (summary) assert.ok(row.indexOf(summary) < row.indexOf("上传于"), label);
    if (detail) {
      assert.ok(row.includes(`title="${detail}" aria-hidden="true"`), label);
      assert.ok(row.includes(`class="sr">${summary}，${detail}</span>`), label);
    } else {
      assert.doesNotMatch(row, /class="publish-date" title=|class="sr"/, label);
    }
  }
});

test("ACC-works-date-02 两条 work.list 路径共用顺延和系统建议读数，保留缺失的实际时间", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-works-times-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  const core = await import("../src/index.mjs");
  t.after(() => {
    core.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const store = await import("../src/store.mjs");
  const { createCoreHandlers } = await import("../src/handlers.mjs");
  core.migrate();
  const handlers = createCoreHandlers({ adapters: [], log: () => {} });
  const group = handlers["group.add"]({ name: "本组" });
  const foreign = handlers["group.add"]({ name: "另一组" });
  const asset = join(home, "clip.mp4");
  writeFileSync(asset, "demo");
  const work = handlers["work.add"]({
    title: "列表时间",
    cuts: [{ title: "成片", versions: [{ language: "zh", asset }] }],
  });
  const publish = (platform, name, opts, groupName = group.name) => {
    const account = handlers["account.add"]({ platform, name, group: groupName });
    return store.createPublish({ workId: work.id, cutId: work.work.cuts[0].id, accountId: account.id, ...opts });
  };
  const originalAt = now - 3600e3;
  const delivery = publish("bilibili", "B站号", { scheduledAt: originalAt, requestedAt: originalAt });
  const system = publish("douyin", "抖音号", { scheduledAt: null });
  const legacy = publish("youtube", "YouTube 号", { scheduledAt: originalAt, timeSource: "user" });
  const sent = publish("xiaohongshu", "小红书号", { scheduledAt: originalAt, timeSource: "user" });
  const outOfGroup = publish("bilibili", "另一组的 B站号", { scheduledAt: originalAt }, foreign.name);
  const db = core.open();
  db.prepare("UPDATE publish SET state = 'published', published_at = ? WHERE id = ?").run(null, legacy.id);
  db.prepare("UPDATE publish SET state = 'published', published_at = ? WHERE id = ?").run(originalAt + 60e3, sent.id);

  const raw = store.listWorks().find((w) => w.id === work.id).platformList;
  const scoped = handlers["work.list"]({ group: group.name }).works.find((w) => w.id === work.id).platformList;
  assert.ok(raw.some((p) => p.publishId === outOfGroup.id));
  assert.ok(!scoped.some((p) => p.publishId === outOfGroup.id));
  const detail = store.showWork(work.id).cuts[0].publishes;
  for (const list of [raw, scoped]) {
    const times = (id) => {
      const { scheduledAt, originalAt, publishedAt, timeSource } = list.find((p) => p.publishId === id);
      return { scheduledAt, originalAt, publishedAt, timeSource };
    };
    const shifted = detail.find((p) => p.id === delivery.id);
    assert.ok(shifted.scheduledAt > now);
    assert.deepEqual(times(delivery.id), { scheduledAt: shifted.scheduledAt, originalAt, publishedAt: null, timeSource: "delivery" });
    const suggestion = detail.find((p) => p.id === system.id).suggestedAt;
    assert.ok(suggestion > now);
    assert.deepEqual(times(system.id), { scheduledAt: suggestion, originalAt: null, publishedAt: null, timeSource: "system" });
    assert.deepEqual(times(legacy.id), { scheduledAt: originalAt, originalAt: null, publishedAt: null, timeSource: "user" });
    assert.equal(times(sent.id).publishedAt, originalAt + 60e3);
  }
  assert.equal(store.getPublish(delivery.id).scheduled_at, originalAt, "读数顺延不写库");
  assert.equal(store.getPublish(system.id).scheduled_at, null, "系统建议不写库");
});

test("ACC-delete-14 全选覆盖全部搜索结果，搜索或筛选更新时移除不可见选择", async () => {
  const works = Array.from({ length: 50 }, (_, i) => ({
    id: `work-${i}`, title: i < 48 ? `同一系列 ${i}` : `另一系列 ${i}`,
    status: { key: i % 2 === 0 ? "done" : "problem" }, platformList: [],
  }));
  const page = await renderWorksList(works);
  const all = page.getEl("select-works");
  page.typeSearch("同一系列");
  all.checked = true;
  all.fire("change");
  assert.equal(page.getEl("selection-count").textContent, "已选 48 个");
  page.clickData("data-f", "done");
  assert.equal(page.getEl("selection-count").textContent, "已选 24 个");
  assert.equal([...page.listHtml().matchAll(/data-select-work="[^"]+"[^>]* checked/g)].length, 24);
  page.typeSearch("另一系列");
  assert.equal(page.getEl("selection-actions").hidden, true);
  assert.doesNotMatch(page.listHtml(), / checked/);
  page.typeSearch("同一系列");
  assert.doesNotMatch(page.listHtml(), / checked/);
  page.getEl("list").fire("change", { target: { dataset: { selectWork: "work-2" }, checked: true } });
  assert.equal(page.getEl("selection-count").textContent, "已选 1 个");
  assert.equal(all.indeterminate, true);
});

const skipBrowser = browserReady() ?? (process.env.CI === "true" ? "CI 不跑真浏览器用例（实例竞态）" : false);

test("ACC-works-date-01/02、ACC-works-menu-01 1360 和 390 两种宽度的日期和菜单（真浏览器）", { skip: skipBrowser, timeout: 90e3 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vk-works-date-"));
  const prevHome = process.env.HIFABU_HOME;
  process.env.HIFABU_HOME = home;
  const group = { id: "g1", name: "测试组" };
  const createdAt = new Date(2020, 11, 28, 23, 59).getTime();
  const platformList = ["xiaohongshu", "bilibili", "douyin", "shipinhao", "tiktok", "youtube"]
    .map((platform, i) => i === 0
      ? { publishId: "p0", platform, state: "published", publishedAt: createdAt, cutId: "c1" }
      : { publishId: `p${i}`, platform, state: "pending_confirm", scheduledAt: createdAt, timeSource: "user", cutId: "c1" });
  const works = [{ id: "w1", title: "很长的作品标题".repeat(12), createdAt, status: { key: "awaiting_confirm" }, platformList }];
  const work = { id: "w1", title: "作品", createdAt, cuts: [{ id: "c1", publishes: platformList.map((p) => ({ ...p, id: p.publishId })) }] };
  const longError = "发布机暂时读不到删除清单，请检查发布机是否在线，恢复连接后再试一次。".repeat(3);
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path.startsWith("/api/")) {
      if (path === "/api/works/w1/delete" && req.method === "POST") {
        server.emit("delete-preview", (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)));
        return;
      }
      const body = path === "/api/bootstrap" ? { current: group, groups: [group], accounts: [] }
        : path === "/api/works" ? { group, works }
        : path === "/api/works/w1" ? { group, work } : {};
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(body));
    }
    const file = path === "/works" ? "works.html" : path === "/work" ? "work.html" : path.slice(1);
    try {
      const data = readFileSync(new URL(file, WEB));
      const type = { html: "text/html; charset=utf-8", js: "text/javascript", css: "text/css" }[file.split(".").pop()];
      res.writeHead(200, type ? { "content-type": type } : {});
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  let tab = null;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    tab = await openAccount({ accountId: `works-date-${process.pid}`, url: `${base}/works`, headless: true });
    for (const width of [1360, 390]) {
      await tab.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await tab.waitFor(`innerWidth === ${width} && document.querySelector(".wrow .faint")`, [], { timeout: 25e3, what: "列表行" });
      const m = await tab.eval(`(() => {
        const row = document.querySelector(".wrow"), date = row.querySelector(".faint"), publish = row.querySelector(".publish-date");
        const outer = row.getBoundingClientRect();
        return {
          text: date.textContent,
          published: publish.textContent,
          page: document.documentElement.scrollWidth - innerWidth,
          row: row.scrollWidth - row.clientWidth,
          cut: date.scrollWidth - date.clientWidth,
          publishCut: publish.scrollWidth - publish.clientWidth,
          inside: [date, publish].every((item) => {
            const box = item.getBoundingClientRect();
            return box.left >= outer.left && box.right <= outer.right && outer.right <= innerWidth;
          }),
          muted: getComputedStyle(date).color !== getComputedStyle(publish).color,
        };
      })()`);
      assert.match(m.text, /^上传于 12-28 周一 23:59$/);
      assert.equal(m.published, "已发 1 个 · 其余原定 12-28 周一 23:59");
      assert.ok(m.page <= 0, `${width}: 页面横向溢出 ${m.page}px`);
      assert.ok(m.row <= 0, `${width}: 列表行溢出 ${m.row}px`);
      assert.ok(m.cut <= 0, `${width}: 上传时间被截掉 ${m.cut}px`);
      assert.ok(m.publishCut <= 0, `${width}: 发布时间被截掉 ${m.publishCut}px`);
      assert.ok(m.inside && m.muted, `${width}: 日期在列表行里，上传时间颜色较淡`);
    }
    const selection = await tab.eval(`(() => {
      const checkbox = document.querySelector("[data-select-work]");
      const all = document.querySelector("#select-works");
      const label = checkbox.closest("label");
      const rect = label.getBoundingClientRect();
      checkbox.focus();
      label.click();
      return {
        width: rect.width, height: rect.height,
        label: checkbox.getAttribute("aria-label"), outsideLink: !checkbox.closest("a"),
        checked: checkbox.checked, allChecked: all.checked,
        focused: document.activeElement === checkbox, path: location.pathname,
      };
    })()`);
    assert.ok(selection.width >= 44 && selection.height >= 44);
    assert.match(selection.label, /^选择 很长的作品标题/);
    assert.ok(selection.outsideLink && selection.checked && selection.allChecked && selection.focused);
    assert.equal(selection.path, "/works");
    await tab.eval(`document.querySelector('[data-view="month"]').click()`);
    await tab.waitFor(`document.querySelector("#work-selection").hidden && !document.querySelector("[data-select-work]")`, [], { timeout: 25e3, what: "日历不显示选择控件" });

    for (const path of ["/works", "/work?id=w1"]) {
      await tab.goto(base + path);
      await tab.waitFor(`document.querySelector('summary[data-delete-menu="/api/works/w1/delete"]')`, [], { what: "作品更多操作" });
      const anchor = `document.querySelector('summary[data-delete-menu="/api/works/w1/delete"]')`;
      const popup = `${anchor}.nextElementSibling`;
      const measure = async (width, content) => {
        await tab.waitFor(`${popup}.textContent.includes(${JSON.stringify(content)})`, [], { what: content });
        const metrics = await tab.eval(`(() => {
          const menu = ${popup}, note = menu.querySelector(".delete-menu-note");
          const box = menu.getBoundingClientRect();
          const range = document.createRange();
          if (note) range.selectNodeContents(note);
          return {
            width: box.width,
            visible: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
            lines: note ? range.getClientRects().length : 0,
            overflow: menu.scrollWidth > menu.clientWidth,
          };
        })()`);
        assert.ok(metrics.visible && !metrics.overflow, `${path} ${width}: ${content}菜单超出视口`);
        assert.ok(metrics.width >= 160 && metrics.width <= 260, `${path} ${width}: ${content}菜单宽 ${metrics.width}px`);
        return metrics;
      };
      for (const width of [1360, 390]) {
        await tab.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        const pending = once(server, "delete-preview", { signal: t.signal });
        await tab.eval(`${anchor}.click()`);
        assert.equal((await measure(width, "正在查能不能删…")).lines, 1);
        const [fail] = await pending;
        fail(500, { error: { message: longError } });
        const failure = await measure(width, "没查到删除清单：");
        assert.equal(failure.width, 260);
        assert.ok(failure.lines > 1 && failure.lines < longError.length / 4, "长句正常换行");
        const retried = once(server, "delete-preview", { signal: t.signal });
        await tab.eval(`${popup}.querySelector("[data-delete-slot] button").click()`);
        assert.equal((await measure(width, "正在查能不能删…")).lines, 1);
        const [succeed] = await retried;
        succeed(200, { removesWork: true, delete: [] });
        await measure(width, "删除作品");
        assert.ok(await tab.eval(`document.activeElement === ${popup}.querySelector("[data-delete-path]")`));
        await tab.eval(`${anchor}.click()`);
        await tab.waitFor(`!${anchor}.parentElement.open && !${popup}.querySelector("[data-delete-slot]").textContent`, [], { what: "关闭菜单" });
      }
    }
  } finally {
    await tab?.close?.().catch(() => {});
    await closeAllAccounts({ shutdown: true });
    server.closeAllConnections();
    server.close();
    if (prevHome === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
});

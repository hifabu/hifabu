// 月视图（#688、#1216，ACC-layout-06）：宽屏七列月历，640px 及以下小月历加当天的作品（ACC-layout-17）；卡片先写作品名，再写时间和平台标志。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const WEB = new URL("../../web/public/", import.meta.url);
const readWeb = (file) => readFileSync(new URL(file, WEB), "utf8");

// 固定「现在」是 2026-12-02 周三 14:30（本地时区），测试不随运行日期变。
const NOW = new Date(2026, 11, 2, 14, 30).getTime();
class FixedDate extends Date {
  constructor(...a) { super(...(a.length ? a : [NOW])); }
  static now() { return NOW; }
}
const row = (id, month, day, h, extra = {}) => ({
  id, workId: "w1", cutId: "c1", cutCount: 1, title: "演示作品", platform: "bilibili",
  at: new Date(2026, month - 1, day, h).getTime(), cal: "sched", calLabel: "已确认", paused: false, ...extra,
});

async function renderMonth(rows, { hash = "#view=month" } = {}) {
  const byId = new Map();
  const clicks = [];
  const makeEl = () => ({ innerHTML: "", textContent: "", hidden: false, value: "", addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
  const getEl = (id) => (byId.get(id) ?? byId.set(id, makeEl()).get(id));
  const sandbox = vm.createContext({
    Date: FixedDate,
    window: { addEventListener() {} },
    document: {
      readyState: "loading", title: "", getElementById: getEl, querySelectorAll: () => [], querySelector: () => null, documentElement: {},
      addEventListener(type, fn) { if (type === "click") clicks.push(fn); },
    },
    location: { pathname: "/works", search: "", hash, replace() {} }, history: { replaceState() {} },
    URL, URLSearchParams, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} }, CSS: { escape: (x) => x },
    async fetch(path) {
      const key = String(path).split("?")[0];
      const ok = (body) => ({ ok: true, status: 200, json: async () => body });
      if (key === "/api/bootstrap") return ok({ current: { id: "g1", name: "演示组" }, groups: [{ id: "g1", name: "演示组" }], accounts: [] });
      if (key === "/api/works") return ok({ works: [] });
      if (key === "/api/publishes") {
        const q = new URL(path, "http://x").searchParams;
        return ok({ rows: rows.filter((r) => r.at >= Number(q.get("from")) && r.at <= Number(q.get("to"))), quota: [] });
      }
      return ok({});
    },
  });
  for (const js of ["api.js", "shell.js", "panel.js"]) vm.runInContext(readWeb(js), sandbox);
  for (const m of readWeb("works.html").matchAll(/<script>([\s\S]*?)<\/script>/g)) await vm.runInContext(m[1], sandbox);
  const settle = () => new Promise((r) => setTimeout(r, 10));
  await settle();
  return {
    list: () => getEl("list").innerHTML,
    nav: () => getEl("calnav").innerHTML,
    count: () => getEl("count").textContent,
    async click(attr, value) {
      const target = { closest: (sel) => (sel === `[${attr}]` ? { dataset: { [attr.slice(5)]: value } } : null) };
      for (const fn of clicks) fn({ target, preventDefault() {} });
      await settle();
    },
  };
}

/** 月历里的每一格：日期、class 和内容。 */
const cells = (html) => html.split('<div class="mini"')[0].split(/(?=<div class="mc\b)/)
  .map((s) => s.match(/^<div class="(mc[^"]*)" data-date="([^"]+)">([\s\S]*)<\/div>(?:<\/div>)?$/))
  .filter(Boolean).map((m) => ({ cls: m[1], date: m[2], body: m[3] }));
const cell = (html, date) => cells(html).find((c) => c.date === date);
const filled = (html) => cells(html).filter((c) => c.body.includes('class="mcard'));

test("ACC-layout-06 七列月历，卡片放在发布的那一天，写标题和当天的平台标志", async () => {
  const html = (await renderMonth([
    row("a", 12, 3, 10, { reschedulable: true }),
    row("b", 12, 3, 20, { platform: "youtube", cutId: "c2", reschedulable: true }),
    row("c", 12, 17, 9, { platform: "douyin" }),
  ])).list();
  assert.deepEqual([...html.matchAll(/<div class="mh">(周.)<\/div>/g)].map((m) => m[1]), ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]);
  assert.equal(cells(html).length, 35);
  assert.deepEqual([cells(html)[0].date, cells(html).at(-1).date], ["2026-11-30", "2027-01-03"]);
  assert.deepEqual(filled(html).map((c) => c.date), ["2026-12-03", "2026-12-17"]);
  const day = cell(html, "2026-12-03").body;
  assert.equal(day.match(/class="mcard/g).length, 1, "同一天同一作品收成一张卡");
  assert.match(day, /<a class="tt"[^>]*>演示作品<\/a>[\s\S]*<button class="tm"[^>]*>10:00<\/button>[\s\S]*data-logo="bilibili"/);
  assert.match(day, /data-logo="youtube"/);
  assert.match(day, /<a class="tt" href="\/work\?id=w1" /, "跨成片的卡进作品页，不指定成片");
  assert.doesNotMatch(day, /data-logo="douyin"/, "只写当天的平台");
  assert.match(cell(html, "2026-12-17").body, /data-logo="douyin"/);
  assert.doesNotMatch(html, /calnote|class="sub cnt"/, "没有图例和条数");
});

test("ACC-layout-06 等人处理的黄底、出问题红底、其余白底", async () => {
  const html = (await renderMonth([
    row("a", 12, 3, 10, { cal: "wait", calLabel: "等你确认" }),
    row("b", 12, 4, 10, { cal: "pub", calLabel: "已发布" }),
    row("c", 12, 5, 10, { cal: "bad", calLabel: "出了问题" }),
    row("d", 12, 6, 10, { calLabel: "暂停中", paused: true }),
    row("e", 12, 7, 10),
  ])).list();
  assert.match(cell(html, "2026-12-03").body, /class="mcard wait"[\s\S]*class="sdot"/);
  assert.match(cell(html, "2026-12-04").body, /class="mcard"/);
  assert.match(cell(html, "2026-12-05").body, /class="mcard bad"[\s\S]*class="sdot bad"/);
  assert.match(cell(html, "2026-12-06").body, /class="mcard wait"[\s\S]*暂停中/);
  assert.doesNotMatch(cell(html, "2026-12-07").body, /sdot/);
  assert.match(readWeb("works.html"), /\.mcard\.wait\{[^}]*background:var\(--mark-bg\)/);
});

test("ACC-layout-06 今天有标记", async () => {
  const html = (await renderMonth([])).list();
  assert.deepEqual(cells(html).filter((c) => /\btoday\b/.test(c.cls)).map((c) => c.date), ["2026-12-02"]);
  assert.match(readWeb("works.html"), /\.mo \.today \.mn span\{background:var\(--ink\)/);
});

test("ACC-layout-06 能换月，「今天」回到本月", async () => {
  const page = await renderMonth([row("p1", 11, 18, 20), row("p2", 1, 1, 9)]);
  assert.match(page.nav(), /2026 年 12 月/);
  assert.match(page.nav(), /data-go="0" disabled>今天</);
  assert.equal(filled(page.list()).length, 0);
  await page.click("data-go", "-1");
  assert.match(page.nav(), /2026 年 11 月/);
  assert.match(page.nav(), /data-go="0">今天</);
  assert.deepEqual(filled(page.list()).map((c) => c.date), ["2026-11-18"]);
  await page.click("data-go", "0");
  assert.match(page.nav(), /2026 年 12 月/);
});

test("ACC-layout-06 一天超过三个作品时要处理的排前面，其余点进那一周", async () => {
  const rows = [1, 2, 3, 4].map((n) => row(`p${n}`, 12, 10, 8 + n, { workId: `w${n}`, title: `作品${n}` }));
  rows[3] = { ...rows[3], cal: "wait", calLabel: "等你确认" };
  const body = cell((await renderMonth(rows)).list(), "2026-12-10").body;
  assert.deepEqual([...body.matchAll(/<a class="tt"[^>]*>([^<]+)</g)].map((m) => m[1]), ["作品4", "作品1", "作品2"]);
  assert.match(body, /class="mmore" href="#view=week&off=1" data-week="1">还有 1 个</);
});

test("ACC-layout-06 640px 以上保留七列，640px 及以下换成小月历；任何宽度都不藏作品名和时间", () => {
  const css = readWeb("works.html");
  assert.match(css, /\.mo\{display:grid;grid-template-columns:repeat\(7,minmax\(0,1fr\)\)/);
  assert.match(css, /@media \(max-width:640px\)\{[^@]*\.mo\{display:none\}\s*\.mini\{display:grid\}\s*\.dayl\{display:block\}/);
  assert.doesNotMatch(css, /\.(tt|tm)\b[^{}]*\{[^}]*(display:none|width:1px)/);
});

// ------------------------------------------------------------------ 小月历（ACC-layout-17）

/** 小月历的日子按钮。 */
const minis = (html) => [...html.matchAll(/<button class="(md[^"]*)" type="button" data-sel="([^"]+)" data-date="\2" aria-pressed="(true|false)" aria-label="([^"]*)">(\d+)<span class="dots">((?:<i class="\w+"><\/i>)*)<\/span><\/button>/g)]
  .map(([, cls, date, pressed, label, num, dots]) => ({ cls, date, pressed: pressed === "true", label, num: Number(num), dots: [...dots.matchAll(/class="(\w+)"/g)].map((m) => m[1]) }));
const mini = (html, date) => minis(html).find((d) => d.date === date);
const selected = (html) => minis(html).filter((d) => d.pressed).map((d) => d.date);
/** 小月历下面那一段。 */
const dayList = (html) => html.split('<section class="dayl"')[1];
const titles = (html) => [...html.matchAll(/<a class="tt"[^>]*>([^<]+)</g)].map((m) => m[1]);

test("ACC-layout-17 七列小月历只放本月的日子；默认选今天，下面列当天的作品，卡片和月历里同一种", async () => {
  const html = (await renderMonth([row("a", 12, 2, 20, { reschedulable: true }), row("b", 12, 3, 9)])).list();
  const grid = html.split('<div class="mini" role="group" aria-label="选日期">')[1].split("<section")[0];
  assert.deepEqual([...grid.matchAll(/<div class="mh">(.)<\/div>/g)].map((m) => m[1]), [..."一二三四五六日"]);
  assert.deepEqual(minis(html).map((d) => d.num), [...Array(31)].map((_, i) => i + 1));
  assert.equal(grid.match(/<span><\/span>/g).length, 4, "前面补一格、后面补三格空白");
  assert.deepEqual(selected(html), ["2026-12-02"]);
  assert.match(dayList(html), /data-date="2026-12-02"><h2>12 月 2 日 周三<span>今天<\/span><\/h2>/);
  assert.match(dayList(html), /class="mcard can"[\s\S]*<a class="tt"[^>]*>演示作品<\/a>[\s\S]*<button class="tm"[^>]*>20:00<\/button>[\s\S]*data-logo="bilibili"/);
  assert.doesNotMatch(dayList(html), /09:00/, "只列选中那一天");
});

test("ACC-layout-17 点某天列当天全部作品；空的一天写「这天没有作品」", async () => {
  const page = await renderMonth([1, 2, 3, 4].map((n) => row(`p${n}`, 12, 10, 8 + n, { workId: `w${n}`, title: `作品${n}` })));
  assert.match(dayList(page.list()), /<p>这天没有作品<\/p>/);
  await page.click("data-sel", "2026-12-10");
  assert.deepEqual(selected(page.list()), ["2026-12-10"]);
  assert.deepEqual(titles(dayList(page.list())), ["作品1", "作品2", "作品3", "作品4"], "按时间排，不收起");
  assert.match(dayList(page.list()), /<h2>12 月 10 日 周四<\/h2>/);
  await page.click("data-sel", "2026-12-11");
  assert.match(dayList(page.list()), /<p>这天没有作品<\/p>/);
});

test("ACC-layout-17 翻到别的月选第一个有作品的日子，整月没有选 1 号；回到本月选今天", async () => {
  const page = await renderMonth([row("a", 11, 18, 20), row("b", 11, 25, 20)]);
  await page.click("data-sel", "2026-12-09");
  await page.click("data-go", "-1");
  assert.deepEqual(selected(page.list()), ["2026-11-18"]);
  await page.click("data-go", "-1");
  assert.deepEqual(selected(page.list()), ["2026-10-01"]);
  assert.match(dayList(page.list()), /这天没有作品/);
  await page.click("data-go", "0");
  assert.deepEqual(selected(page.list()), ["2026-12-02"]);
});

test("ACC-layout-17 点：红、黄各画各的；都没有时没发完画墨圈、发完画灰点；读屏念日期、个数和状态", async () => {
  const cals = (day, ...list) => list.map((cal, i) => row(`p${day}-${i}`, 12, day, 9 + i, { cal, workId: `w${i}`, cutId: `c${i}` }));
  const html = (await renderMonth([
    ...cals(2, "wait"),
    ...cals(3, "bad", "sched", "pub"),
    ...cals(4, "wait", "pub"),
    ...cals(5, "bad", "wait"),
    ...cals(6, "sched", "pub"),
    ...cals(7, "pub"),
    row("x", 12, 9, 9), row("y", 12, 9, 10, { platform: "douyin" }),
  ])).list();
  const dots = (day) => mini(html, `2026-12-0${day}`).dots;
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8].map(dots), [["wait"], ["bad"], ["wait"], ["bad", "wait"], ["sched"], ["pub"], []]);
  const label = (day) => mini(html, `2026-12-0${day}`).label;
  assert.equal(label(2), "12 月 2 日，今天，1 个作品，有等你确认的");
  assert.equal(label(3), "12 月 3 日，3 个作品，有出问题的");
  assert.equal(label(5), "12 月 5 日，2 个作品，有出问题的，有等你确认的");
  assert.equal(label(6), "12 月 6 日，2 个作品，已确认");
  assert.equal(label(7), "12 月 7 日，1 个作品，已发布");
  assert.equal(label(8), "12 月 8 日，没有作品");
  assert.equal(label(9), "12 月 9 日，1 个作品，已确认", "按作品数，不按条数");
});

test("ACC-layout-17 样式：选中墨底、今天加粗带框、格高 48px、七列不撑宽；641px 以上不出现", () => {
  const css = readWeb("works.html");
  assert.match(css, /\.mini\{grid-template-columns:repeat\(7,minmax\(0,1fr\)\)/);
  assert.match(css, /\n\.md\{[^}]*min-width:0;height:48px/);
  assert.match(css, /\.md\.today\{font-weight:700;box-shadow:inset 0 0 0 1px var\(--ctl\)\}/);
  assert.match(css, /\.md\[aria-pressed=true\]\{background:var\(--ink\)/);
  assert.match(css, /\n\.mini\{display:none\}\n\.dayl\{display:none\}/);
  for (const [name, style] of [["bad", "var\\(--bad\\)"], ["wait", "var\\(--mark\\)"], ["sched", "none;border:1\\.5px solid"]]) {
    assert.match(css, new RegExp(`\\.dots \\.${name}\\{[^}]*background:${style}`));
  }
  assert.match(css, /\.dots i\{[^}]*background:var\(--ink3\)/);
});

test("ACC-layout-17 周视图不带小月历", async () => {
  const html = (await renderMonth([row("a", 12, 3, 10)], { hash: "#view=week" })).list();
  assert.doesNotMatch(html, /class="(?:mini|md|dayl)\b/);
  assert.match(html, /<div class="wk">[\s\S]*<div class="agenda">/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const web = new URL("../../web/public/", import.meta.url);
const source = (name) => readFileSync(new URL(name, web), "utf8");
const workScript = source("work.html").match(/<script>\s*([\s\S]+?)<\/script>/)[1];

function node() {
  const events = {};
  return {
    events, dataset: {},
    addEventListener(type, listener) { events[type] = listener; },
    focus() {},
  };
}

function fixture() {
  return { id: "work", title: "作品", cuts: [
    { id: "cut", publishes: [
      { id: "pending", platform: "youtube", accountName: "等待频道", state: "pending_confirm" },
      { id: "queued", platform: "bilibili", accountName: "预约频道", state: "queued" },
      { id: "published", platform: "tiktok-api", accountName: "已发账号", state: "published" },
      { id: "other", platform: "douyin", accountName: "另一个账号", state: "pending_confirm" },
    ] },
  ] };
}

async function openPage(work, commands) {
  const main = node();
  const win = node();
  const dialog = node();
  const controls = new Map([
    "#select-publishes", "[data-batch-count]", "[data-batch-actions]", "[data-action-controls]",
    "[data-publish-batch-result]", "[data-batch-progress]", "[data-batch-plan]",
    "[data-batch-confirm]", "form button",
  ].map((selector) => [selector, node()]));
  const selectAll = controls.get("#select-publishes");
  selectAll.id = "select-publishes";
  const boxes = new Map(work.cuts[0].publishes.map(({ id }) => [id, { dataset: { selectPublish: id } }]));
  let opens = 0;
  Object.assign(dialog, {
    querySelector: (selector) => controls.get(selector),
    showModal() { this.open = true; opens++; },
    close() { this.open = false; this.events.close(); },
  });
  Object.assign(main, {
    innerHTML: "",
    querySelector: (selector) => controls.get(selector) ?? null,
    querySelectorAll: (selector) => selector === "[data-select-publish]"
      ? [...boxes.values()].filter(({ dataset }) => main.innerHTML.includes(`data-select-publish="${dataset.selectPublish}"`))
      : [],
  });
  win.VK = {
    ready: async () => {},
    work: async () => ({ work: structuredClone(work) }),
    request: async () => { throw new Error("unexpected API call"); },
    current: () => ({ id: "group" }),
    snapshot: () => ({ accounts: [] }),
    ...commands,
  };
  const document = {
    readyState: "loading",
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: (id) => ({ main, "publish-batch-dialog": dialog })[id] ?? null,
    addEventListener() {},
  };
  const sandbox = vm.createContext({
    window: win, document, location: { search: "?id=work", hash: "" }, URLSearchParams, Intl,
    MutationObserver: class { observe() {} },
  });
  for (const name of ["shell.js", "panel.js"]) vm.runInContext(source(name), sandbox);
  let watcher;
  Object.assign(win.VKShell, {
    toast() {},
    watchPublishes(options) { watcher = options; },
    refreshTodo: async () => {},
  });
  await vm.runInContext(workScript, sandbox);
  const change = (target, checked) => main.events.change({ target: Object.assign(target, { checked }) });
  return {
    main, dialog,
    control: (selector) => controls.get(selector),
    all: () => change(selectAll, true),
    select: (id, checked = true) => change(boxes.get(id), checked),
    checked: (id) => Boolean(boxes.get(id).checked),
    click: (publishBatch) => main.events.click({ target: { closest: () => ({ dataset: { publishBatch } }) } }),
    confirm: () => controls.get("[data-batch-confirm]").events.click(),
    opens: () => opens,
    refresh: () => watcher.refresh(() => !watcher.editing()),
    leave: () => win.events.beforeunload(),
  };
}

function deleteApi(work, commits, override = async () => {}) {
  const publishes = work.cuts[0].publishes;
  return async (path, { method, body } = {}) => {
    if (path.startsWith("/api/egress")) return {};
    const id = path.match(/^\/api\/publishes\/([^/]+)\/delete$/)?.[1];
    assert.ok(id, `unexpected path: ${path}`);
    assert.equal(method, "POST");
    const publish = publishes.find((p) => p.id === id);
    if (body.version) {
      commits.push([id, body.version]);
      assert.equal(body.version, `preview-${id}`);
      const response = await override(id);
      if (response) return response;
      publishes.splice(publishes.indexOf(publish), 1);
      return { deleted: [id] };
    }
    assert.deepEqual(Object.keys(body), []);
    const row = { publishId: id, platform: publish.platform, account: publish.accountName };
    const blocked = ["auto_running", "draft_running"].includes(publish.state);
    return {
      preview: true, canDelete: !blocked, version: `preview-${id}`,
      delete: blocked ? [] : [row],
      blocked: blocked ? [{ ...row, reason: "正在发布", nextStep: "等它结束再看" }] : [],
    };
  };
}

test("ACC-delete-16/17 混选删除含已发布稿，只确认一次，冲突和正在发布的稿保留勾选", async () => {
  const work = fixture();
  work.cuts[0].publishes.push({ id: "running", platform: "shipinhao", accountName: "在发账号", state: "auto_running" });
  const commits = [];
  const page = await openPage(work, { request: deleteApi(work, commits, async (id) => {
    if (id === "queued") throw Object.assign(new Error("清单变了，请重新查看"), { code: "delete_list_changed" });
  }) });
  assert.equal(page.control("[data-batch-actions]").hidden, true);
  await page.all();
  assert.equal(page.control("[data-batch-count]").textContent, "已选 5 条");
  await page.click("delete");
  assert.deepEqual(commits, []);
  assert.equal(page.opens(), 1);
  assert.match(page.control("[data-batch-plan]").innerHTML, /YouTube · 等待频道[\s\S]*B站 · 预约频道/);
  assert.match(page.control("[data-batch-plan]").innerHTML, /TikTok · 已发账号/);
  assert.match(page.control("[data-batch-plan]").innerHTML, /视频号 · 在发账号：正在发布。等它结束再看/);
  assert.match(page.control("[data-batch-plan]").innerHTML, /平台上的作品还在，要撤下请到平台处理/);
  await page.confirm();
  assert.deepEqual(commits, [["pending", "preview-pending"], ["queued", "preview-queued"], ["published", "preview-published"], ["other", "preview-other"]]);
  assert.equal(page.opens(), 1);
  assert.match(page.main.innerHTML, /删了 3 条，没删成 1 条，跳过 1 条/);
  assert.match(page.main.innerHTML, /清单变了，请重新查看/);
  assert.doesNotMatch(page.main.innerHTML, /data-select-publish="(?:pending|published|other)"/);
  assert.ok(page.checked("queued") && page.checked("running"));
  await page.click("clear");
  assert.equal(page.control("[data-batch-actions]").hidden, true);
  assert.ok(!page.checked("queued") && !page.checked("running"));
});

test("ACC-delete-16 混选挂起仅提交待确认稿，单条失败不阻断且保持勾选", async () => {
  const work = fixture();
  const calls = [];
  const page = await openPage(work, {
    skipPublish: async (id) => {
      calls.push(id);
      if (id === "pending") throw Object.assign(new Error("稿件状态已变化"), { code: "not_skippable" });
      work.cuts[0].publishes.find((p) => p.id === id).state = "skipped";
      return { publishId: id, state: "skipped" };
    },
  });
  await page.all();
  await page.click("skip");
  assert.deepEqual(calls, ["pending", "other"]);
  assert.equal(page.opens(), 0);
  assert.match(page.main.innerHTML, /挂起了 1 条，没挂起 1 条，跳过 2 条/);
  assert.match(page.main.innerHTML, /已确认的稿不能挂起，可单独取消发布/);
  assert.match(page.main.innerHTML, /已发布，不能挂起/);
  assert.match(page.main.innerHTML, /稿件状态已变化/);
  assert.match(page.main.innerHTML, /data-unskip-pub="other"/);
  assert.equal(page.checked("other"), false);
  assert.ok(page.checked("pending") && page.checked("queued") && page.checked("published"));
});

test("ACC-delete-16 操作中刷新保留还在的稿件选择，去掉已消失的稿件", async () => {
  const work = fixture();
  let release;
  const pause = new Promise((resolve) => { release = resolve; });
  const commits = [];
  const page = await openPage(work, { request: deleteApi(work, commits, async (id) => {
    if (id === "pending") await pause;
  }) });
  await page.all();
  await page.click("delete");
  const running = page.confirm();
  assert.equal(page.control("[data-batch-progress]").textContent, "正在删第 1 / 4 条");
  work.cuts[0].publishes.pop();
  await page.refresh();
  assert.equal(page.control("[data-action-controls]").disabled, true);
  assert.equal(page.dialog.open, true);
  assert.ok(page.checked("pending") && page.checked("queued") && page.checked("published"));
  assert.doesNotMatch(page.main.innerHTML, /data-select-publish="other"/);
  release();
  await running;
  assert.deepEqual(commits.map(([id]) => id), ["pending", "queued", "published"]);
  assert.match(page.main.innerHTML, /这条已不在作品页/);
  assert.equal(page.control("[data-batch-count]").textContent, "已选 0 条");
});

test("ACC-delete-16 删除没收到回执时重新读取实际状态，只有明确回执计入已删", async () => {
  const work = fixture();
  const commits = [];
  const page = await openPage(work, { request: deleteApi(work, commits, async (id) => {
    if (id === "pending") work.cuts[0].publishes.shift();
    throw new Error("连接中断");
  }) });
  await page.select("pending");
  await page.select("queued");
  await page.click("delete");
  await page.confirm();
  assert.match(page.main.innerHTML, /删了 0 条，没删成 1 条，跳过 0 条/);
  assert.match(page.main.innerHTML, /没收到结果，重新核对后已不在作品页/);
  assert.match(page.main.innerHTML, /没收到结果，重新核对后仍在作品页/);
  assert.equal(page.control("[data-batch-count]").textContent, "已选 1 条");
});

test("ACC-delete-16 预览没有可删稿件时不给确认按钮，取消后保留勾选", async () => {
  const commits = [];
  const work = fixture();
  work.cuts[0].publishes.push({ id: "running", platform: "shipinhao", accountName: "在发账号", state: "auto_running" });
  const page = await openPage(work, { request: deleteApi(work, commits) });
  await page.select("running");
  await page.click("delete");
  assert.equal(page.control("[data-batch-confirm]").hidden, true);
  await page.confirm();
  assert.deepEqual(commits, []);
  page.dialog.close();
  assert.equal(page.control("[data-action-controls]").disabled, false);
  assert.equal(page.checked("running"), true);
});

test("ACC-delete-16 页面离开后不发送下一条删除", async () => {
  const work = fixture();
  let release;
  const pause = new Promise((resolve) => { release = resolve; });
  const commits = [];
  const page = await openPage(work, { request: deleteApi(work, commits, () => pause) });
  await page.all();
  await page.click("delete");
  const running = page.confirm();
  page.leave();
  release();
  await running;
  assert.deepEqual(commits.map(([id]) => id), ["pending"]);
});

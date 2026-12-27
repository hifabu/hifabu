import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import shipinhao from "../../adapter-shipinhao/src/index.mjs";
import * as core from "../src/index.mjs";
import * as store from "../src/store.mjs";
import { buildHandlers, loadAdapters } from "../src/adapters.mjs";
import { createCoreHandlers } from "../src/handlers.mjs";
import { startDaemon } from "../src/daemon.mjs";
import { findCommand } from "../src/commands.mjs";
import { call as callCommand } from "../../cli/src/client.mjs";
import { AdapterError } from "../src/errors.mjs";
import { applyPublishError, publishClickLedger, publishSubmissionLedger } from "../src/publish-flow.mjs";

const source = (file) => readFileSync(new URL(`../../web/public/${file}`, import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);
const platformUrl = "https://example.invalid/post";

async function openPage(page, routes) {
  const requests = [];
  const clipboard = [];
  const toasts = [];
  const listeners = {};
  const main = {
    innerHTML: "",
    addEventListener(type, listener) { listeners[type] = listener; },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const window = { addEventListener() {} };
  const document = { readyState: "loading", getElementById: () => main, addEventListener() {}, querySelector: () => null, documentElement: {} };
  const sandbox = vm.createContext({
    window, document, URLSearchParams, location: { search: "?id=w1" },
    navigator: { clipboard: { writeText: (text) => clipboard.push(text) } },
    MutationObserver: class { observe() {} },
    async fetch(path, { method, body }) {
      const args = body ? JSON.parse(body) : undefined;
      requests.push({ method, path, args });
      const route = routes[path];
      if (route) return { ok: true, json: async () => route(args) };
      if (path === "/api/bootstrap") return { ok: true, json: async () => ({ current: { id: "g1", name: "演示组" } }) };
      return { ok: false, status: 404, json: async () => ({ error: { message: "找不到请求" } }) };
    },
  });
  for (const file of ["api.js", "shell.js", "panel.js"]) vm.runInContext(source(file), sandbox);
  window.VKShell.toast = (message) => toasts.push(message);
  await vm.runInContext(source(`${page}.html`).match(/<script>\s*([\s\S]+?)<\/script>/)[1], sandbox);
  const click = (dataset) => listeners.click({ target: { closest: () => ({ dataset }) } });
  return { main, click, requests, clipboard, toasts };
}

test("ACC-edit-08 / ACC-edit-base-03 今天对比已发和交片文案，处理动作带卡片版本", async () => {
  const row = (publishId, fields) => ({
    publishId, workId: "w1", cutId: "c1", workTitle: "线下测试作品", cutTitle: "横屏", platform: "xiaohongshu",
    accountName: "@test", state: "published", ...fields,
  });
  const action = (label, command, publishId) => ({ label, command: `publish.${command}`, args: { publishId, deliveryId: "d1" } });
  const pending = (publishId) => row(publishId, {
    pendingEdit: { body: "新正文", deliveryId: "d1" },
    publishedEditBefore: { body: "旧正文" },
    error: { code: "published_copy_changed", message: "已发出的和最新文案不一样，请在小红书里编辑。" },
    actions: [
      { label: "打开这条", url: platformUrl },
      action("我已在平台上改好", "markEdited", publishId),
      action("不改了", "discardEdit", publishId),
    ],
  });
  const problems = [pending("mark"), pending("discard")];
  const remove = ({ publishId }) => {
    problems.splice(problems.findIndex((p) => p.publishId === publishId), 1);
    return { message: "已记下" };
  };
  const { main, click, requests } = await openPage("today", {
    "/api/today": () => ({ problems }),
    "/api/works": () => ({ works: [] }),
    "/api/publishes/mark/mark-edited": remove,
    "/api/publishes/discard/discard-edit": remove,
  });

  assert.match(main.innerHTML, /data-task="w1"/);
  assert.doesNotMatch(main.innerHTML, /今天没有要你处理的/);
  assert.match(main.innerHTML, /href="https:\/\/example\.invalid\/post" target="_blank" rel="noopener noreferrer">打开这条/);
  assert.match(main.innerHTML, /已发出的和最新文案不一样，请在小红书里编辑。/);
  assert.match(main.innerHTML, /上次发出或确认改好的内容<\/b><br>正文　旧正文/);
  assert.match(main.innerHTML, /制作机后来交的是<\/b><br>正文　新正文/);
  assert.match(main.innerHTML, /已经发出去的不会自动改。请去平台上改，或点「不改了」保留平台上的内容。/);
  assert.match(main.innerHTML, /data-publish-id="mark">我已在平台上改好/);
  assert.match(main.innerHTML, /data-publish-id="discard">不改了/);
  assert.deepEqual([...main.innerHTML.matchAll(/data-published-todo="([^"]+)"/g)].map((m) => m[1]), ["mark", "discard"]);

  for (const [publishId, editCommand] of [["mark", "publish.markEdited"], ["discard", "publish.discardEdit"]]) {
    click({ publishId, editCommand, deliveryId: "d1" });
    await settle();
    assert.ok(!main.innerHTML.includes(`data-published-todo="${publishId}"`));
  }
  assert.match(main.innerHTML, /今天没有要你处理的/);
  assert.deepEqual(requests.filter(({ method }) => method === "POST"), [
    { method: "POST", path: "/api/publishes/mark/mark-edited", args: { publishId: "mark", deliveryId: "d1" } },
    { method: "POST", path: "/api/publishes/discard/discard-edit", args: { publishId: "discard", deliveryId: "d1" } },
  ]);
});

test("ACC-edit-07 / ACC-edit-base-03 作品页按成片显示新旧内容，复制完整文案，确认带卡片版本", async () => {
  const publish = {
    id: "p1", platform: "bilibili", accountName: "@test", state: "published",
    title: "标题未变", body: "旧开头。保留原句。旧结尾。", tags: ["旧话题"],
    publishedCover: "/demo/old.png", url: platformUrl, publishedAt: Date.now(),
    pendingEdit: { body: "新开头。保留原句。新结尾。<补充>", tags: [], cover: null, at: 1, deliveryId: "d1" },
  };
  const work = {
    id: "w1", title: "线下测试作品", createdAt: Date.now(), status: { key: "done" },
    cuts: [
      { id: "c0", title: "竖屏", versions: [], publishes: [] },
      { id: "c1", title: "横屏", versions: [], publishes: [publish] },
    ],
  };
  const { main, click, requests, clipboard, toasts } = await openPage("work", {
    "/api/works/w1": () => ({ work }),
    "/api/publishes/p1/mark-edited": () => {
      const { body, tags } = publish.pendingEdit;
      Object.assign(publish, { body, tags });
      delete publish.pendingEdit;
      return { message: "你在平台上改好了：正文、话题、封面" };
    },
  });

  assert.match(main.innerHTML, /<summary>看经过<\/summary>/);
  const note = main.innerHTML.match(/<section class="note" data-published-edit="p1">([\s\S]+?)<\/section>/)?.[1] ?? "";
  assert.match(note, /已发出的和最新文案不一样/);
  assert.doesNotMatch(note, /<dt>标题|\/demo\/|<补充>/);
  assert.match(note, /上次发出或确认改好的内容[\s\S]*旧开头。保留原句。旧结尾。[\s\S]*#旧话题[\s\S]*old\.png/);
  assert.match(note, /制作机后来交的是[\s\S]*新开头。保留原句。新结尾。&lt;补充&gt;[\s\S]*没有封面文件/);
  assert.match(note, /已经发出去的不会自动改。请去平台上改，或点「不改了」保留平台上的内容。/);
  assert.match(note, /data-copy-published-edit="p1">复制新文案/);
  assert.match(note, /href="https:\/\/example\.invalid\/post"[^>]*>打开这条/);
  assert.match(note, /data-mark-published-edit="p1">我已在平台上改好/);
  assert.match(note, /data-discard-published-edit="p1">不改了/);

  click({ copyPublishedEdit: "p1" });
  await settle();
  assert.deepEqual(clipboard, ["标题未变\n\n新开头。保留原句。新结尾。<补充>"]);
  assert.equal(toasts.at(-1), "已复制新文案");
  assert.ok(requests.every(({ method }) => method === "GET"));
  click({ markPublishedEdit: "p1" });
  await settle();
  assert.doesNotMatch(main.innerHTML, /data-published-edit=/);
  assert.match(main.innerHTML, /B站 已发布/);
  assert.deepEqual(requests.filter(({ method }) => method === "POST"), [
    { method: "POST", path: "/api/publishes/p1/mark-edited", args: { publishId: "p1", deliveryId: "d1" } },
  ]);
});

function failedWork(publishes) {
  const work = {
    id: "w1", title: "线下测试作品", createdAt: Date.now(), status: { key: "problem" },
    cuts: [{ id: "c1", title: "横屏", versions: [], publishes }],
  };
  return () => ({ work });
}

function platformRow(html, id) {
  const rows = html.split('<div class="below">')[0].split(/<div class="plat-row[^"]*" data-platform-row=/);
  const row = rows.slice(1).find((row) => row.includes(`data-publish-id="${id}"`));
  assert.ok(row, `缺少平台行 ${id}`);
  return row;
}


test("ACC-fail-row-01 行上展示两行以内的失败原因，经过保留全文", async () => {
  const long = "平台上传后一直没有返回结果。".repeat(12) + "末尾原因。";
  const paths = [
    "/ 私人目录（第二版）：复核 Folder/原片.mp4",
    "'/Users/demo/Editor's Cut (二).mp4'",
    "/Users/demo/片段、参考/介绍.mp4。最后一版/成片.mp4",
    "C:\\Users\\demo\\私人素材/原片.mp4",
    "\\\\共享服务器\\私人素材\\原片.mp4",
    "//服务器/私人素材/原片.mp4",
    "./私人素材/原片.mp4",
    "素材 Folder/剪辑/原片.mp4 里有 2 个文件",
    "exports/shorts/clip.mp4",
    "Editor's Cut/原片.mp4",
    "/Users/demo/" + "私人素材".repeat(150).slice(0, 477),
    "素材/没有后缀的文件",
    "素材/",
    "file:///Users/demo/原片.mp4",
    "私人（第二版）目录/原片.mp4",
    "素材 Folder /剪辑/原片.mp4",
  ];
  const unknown = (id, message) => ({ id, platform: "youtube", state: "failed", error: { code: "unknown", message } });
  const publishes = [
    ...paths.map((path, i) => unknown(`path-${i}`, "读取素材失败：" + path)),
    unknown("url", "[unknown] ENOENT 上传停止。帮助 https://example.invalid/help/index.html?token=local#debug"),
    unknown("path-after-url", "帮助 https://example.invalid/?token=local；读取素材失败：/Users/demo/原片.mp4"),
    unknown("path-after-url-short", "帮助 https://example.invalid/?token=local；读取素材失败：/Users/demo/a.mp4"),
    { id: "missing", platform: "xiaohongshu", state: "blocked" },
    { id: "long", platform: "tiktok-api", state: "expired", error: { code: "timeout", message: long } },
    { ...unknown("covered", "这支成片的失败原因"), coveredBy: { cutTitle: "竖屏", state: "published" } },
  ];
  const { main, click } = await openPage("work", { "/api/works/w1": failedWork(publishes) });
  for (const [i, path] of paths.entries()) {
    assert.match(platformRow(main.innerHTML, `path-${i}`), /failure-reason">读取素材失败：文件<\/p>/, path);
  }
  const url = platformRow(main.innerHTML, "url");
  assert.match(url, /上传停止。帮助 https:\/\/example\.invalid\/help\/index\.html/);
  assert.doesNotMatch(url, /unknown|ENOENT|token=local|#debug|出了问题/);
  assert.match(platformRow(main.innerHTML, "path-after-url"), /https:\/\/example\.invalid\/；读取素材失败：文件<\/p>/);
  assert.match(platformRow(main.innerHTML, "path-after-url-short"), /failure-reason">帮助 https:\/\/example\.invalid\/；读取素材失败：文件<\/p>/);
  assert.match(platformRow(main.innerHTML, "missing"), /没发出去，原因没记下来/);
  assert.match(platformRow(main.innerHTML, "long"), /class="say bad failure-reason"/);
  assert.match(source("work.html"), /\.plat-row \.failure-reason\{[^}]*-webkit-line-clamp:2;[^}]*overflow:hidden/);
  assert.match(platformRow(main.innerHTML, "covered"), /已用另一支发/);
  assert.doesNotMatch(platformRow(main.innerHTML, "covered"), /这支成片的失败原因|平台上可能已经有了/);
  click({ openHistory: "1" });
  const history = main.innerHTML.split('<details class="panel hist" id="history" open>')[1];
  assert.ok(history?.includes(long));
  for (const path of paths) assert.ok(history?.includes(path), path);
});

test("ACC-fail-row-01 路径从消息冒号遮到末尾，起点拿不准时用通用说明", async () => {
  const generic = "原因里有文件位置，点「看经过」看完整说明";
  const cases = [
    // 相对路径、空格、括号、引号、中英文标点
    ["读取素材失败：秘档/甲片.mov", "读取素材失败：文件"],
    ["读取素材失败：秘档 一号 /甲片 终版.mov，请重试", "读取素材失败：文件"],
    ["读取素材失败：秘档(二)[备份]/甲片（终）.mov", "读取素材失败：文件"],
    ["读取素材失败：“秘档”/‘甲片’.mov 不存在", "读取素材失败：文件"],
    ["读取素材失败：秘档。一，二；三！四？/甲片、乙.mov", "读取素材失败：文件"],
    ["上传停止: 秘档/甲片.mov", "上传停止: 文件"],
    ["读取素材失败：..\\秘档\\甲片.mov", "读取素材失败：文件"],
    // Windows 与 UNC
    ["读取素材失败：D:\\秘档 一号\\甲片.mov", "读取素材失败：文件"],
    ["读取素材失败：d:/秘档/甲片.mov", "读取素材失败：文件"],
    ["读取素材失败：\\\\秘机\\秘档\\甲片.mov", "读取素材失败：文件"],
    // 路径里带冒号、多个冒号
    ["读取素材失败：秘档/第一: 花絮/甲片：终.mov", "读取素材失败：文件"],
    ["读取素材失败：第一集：花絮/甲片.mov", "读取素材失败：文件"],
    ["上传失败：读取素材失败: /Users/demo/甲片.mov", "上传失败：文件"],
    ["ENOENT: no such file or directory, open '/Users/demo/甲片.mov'", "文件"],
    // 网址在前或在后
    ["帮助 https://example.invalid/a/b?path=/Users/demo#x。读取素材失败：秘档/甲片.mov", "帮助 https://example.invalid/a/b。读取素材失败：文件"],
    ["读取素材失败：秘档/甲片.mov；帮助 https://example.invalid/help", "读取素材失败：文件"],
    ["帮助 https://example.invalid/help看秘档/甲片.mov", generic],
    ["帮助 https://example.invalid/help?a=1,token=local。稍后再试", "帮助 https://example.invalid/help。稍后再试"],
    // 只有文件名
    ["读取素材失败：甲片 终版.MOV", "读取素材失败：文件"],
    ["读取素材失败：甲片.jpeg已损坏", "读取素材失败：文件"],
    // 没有消息冒号：起点能确定就从起点遮
    ["/Users/demo/甲片.mov 读不到", "文件"],
    ["~/秘档/甲片.mov", "文件"],
    ["./秘档/甲片.mov", "文件"],
    ["打不开 D:\\秘档\\甲片.mov", "打不开 文件"],
    ["打不开 \\\\秘机\\秘档\\甲片.mov", "打不开 文件"],
    ["打不开 file:///Users/demo/甲片.mov", "打不开 文件"],
    ["打不开 '/Users/demo/甲片.mov' 了", "打不开 文件"],
    ["打不开（“D:\\秘档\\甲片.mov”）", "打不开（文件"],
    // 没有消息冒号：起点拿不准就整句换掉
    ["秘档 一号/甲片.mov 读不到", generic],
    ["打不开 /Users/demo/甲片.mov", generic],
    ["甲片 终版.mov 读不到", generic],
    ["秘档 D:x/甲片.mov", generic],
  ];
  // 没有路径的失败原因原样显示
  const plain = [
    "平台上传后一直没有返回结果。",
    "标题 120 字，YouTube 最多 100 字：改短后再发（没有上传）",
    "小红书只认了 2 张图（要发 3 张）: 图片可能有一张没上传成功",
    "登录过期了，请重新登录；时间 21:30。",
  ];
  const all = [...cases, ...plain.map((message) => [message, message])];
  const publishes = all.map(([message], i) =>
    ({ id: `case-${i}`, platform: "youtube", state: "failed", error: { code: "unknown", message } }));
  const { main } = await openPage("work", { "/api/works/w1": failedWork(publishes) });
  for (const [i, [message, expected]] of all.entries()) {
    const shown = platformRow(main.innerHTML, `case-${i}`).match(/failure-reason">([\s\S]*?)<\/p>/)?.[1]
      .replaceAll("&#39;", "'").replaceAll("&quot;", '"');
    assert.equal(shown, expected, message);
    assert.doesNotMatch(shown, /秘档|秘机|甲片|花絮|第一|Users|demo|token/, message);
  }
});

test("ACC-fail-row-01 待核对行藏起路径时指向经过，没有原因时不说没发出去", async () => {
  const review = (id, message) =>
    ({ id, platform: "youtube", state: "notify_pending", error: { code: "result_unconfirmed", message } });
  const { main } = await openPage("work", { "/api/works/w1": failedWork([
    review("review-hidden", "秘档 一号/甲片.mov 上传后没读到回执"),
    review("review-empty", ""),
  ]) });
  // 只看状态说明：操作区原有的「没发出去，重发」按钮是给用户选的。
  const status = (id) => platformRow(main.innerHTML, id).split('<div class="acts">')[0];
  const hidden = status("review-hidden");
  assert.match(hidden, /failure-reason">原因里有文件位置，点「看经过」看完整说明<\/p>/);
  assert.doesNotMatch(hidden, /没发出去|秘档|甲片/);
  const empty = status("review-empty");
  assert.match(empty, /平台上可能已经有了，先去看一眼/);
  assert.doesNotMatch(empty, /没发出去|class="say failure-reason"/);
});

test("ACC-fail-row-02/03 真实短标题错误入库截断，旧按钮不能越过后来出现的提交证据", async (t) => {
  const home = process.env.HIFABU_HOME;
  const dir = mkdtempSync(join(tmpdir(), "vk-fail-row-"));
  process.env.HIFABU_HOME = dir;
  let daemon;
  t.after(async () => {
    await daemon?.close();
    core.close();
    if (home === undefined) delete process.env.HIFABU_HOME;
    else process.env.HIFABU_HOME = home;
    rmSync(dir, { recursive: true, force: true });
  });
  core.migrate();
  const accounts = new Map();
  const groupId = store.addGroup({ name: "离线" }).id;
  const { adapters } = await loadAdapters({ only: ["shipinhao"] });
  const runner = buildHandlers(adapters);
  const commands = createCoreHandlers({ offline: true });
  daemon = await startDaemon({ handlers: commands, port: 0, offline: true });
  const base = "http://127.0.0.1:" + daemon.port;
  const postRetry = (id, body, origin = "web") => fetch(base + "/api/publishes/" + id + "/retry", {
    method: "POST", headers: { "content-type": "application/json", "x-vk-origin": origin },
    body: JSON.stringify(body),
  });
  const longTitle = "短标题".repeat(200);
  let rawError;
  await assert.rejects(shipinhao.publish({ publishId: "validation", copy: { title: longTitle } }), (err) => {
    rawError = err;
    return err.code === "asset_invalid" && err.failedBeforeSubmission === true;
  });
  assert.equal(rawError.message.length, 638);

  function draft(name, platform = "shipinhao", state = "auto_running") {
    if (!accounts.has(platform)) accounts.set(platform, store.addAccount({ platform, handle: platform, groupId }));
    const account = accounts.get(platform);
    const work = store.createWork({ title: name, assetPath: join(dir, "unused.mp4") });
    const { id } = store.createPublish({ workId: work.id, accountId: account.id, timeSource: "user" });
    core.open().prepare("UPDATE publish SET state=? WHERE id=?").run(state, id);
    return { id, workId: work.id };
  }
  function view(target) {
    return store.showWork(target.workId).cuts[0].publishes.find((p) => p.id === target.id);
  }
  function queueSize(id) {
    return core.open().prepare("SELECT count(*) AS total FROM run WHERE target_id=? AND kind='publish'").get(id).total;
  }

  const early = draft("short-title", "shipinhao", "queued");
  core.open().prepare("UPDATE publish SET overrides_json=? WHERE id=?")
    .run(JSON.stringify({ shipinhao: { shortTitle: longTitle } }), early.id);
  await runner.publish({ target_id: early.id });
  const earlyView = view(early);
  assert.equal(earlyView.error.message, rawError.message.slice(0, 500));
  assert.equal(store.getPublish(early.id).failed_before_submission, 1);
  assert.ok(earlyView.failureRevision);

  const after = draft("platform-error");
  applyPublishError(after.id, new AdapterError(rawError.code, rawError.message));
  assert.deepEqual(view(after).error, earlyView.error);
  assert.equal(view(after).failureRevision, undefined);
  const review = draft("review");
  applyPublishError(review.id, new AdapterError("result_unconfirmed", "已点发表，没读到回执"));
  const reviewView = view(review);

  const targets = [
    ["视频号点击", early, (id) => publishClickLedger("shipinhao").recordPublishClick(id, Date.now())],
    ["抖音点击", draft("douyin-ledger", "douyin"), (id) => publishClickLedger("douyin").recordPublishClick(id, Date.now())],
    ["海外账本", draft("youtube-ledger", "youtube"), (id) => publishSubmissionLedger("youtube").recordPublishClick(id, Date.now())],
    ["小红书点击", draft("xhs-ledger", "xiaohongshu"), (id) => publishSubmissionLedger("xiaohongshu").recordPublishClick(id, Date.now())],
    ["外部编号", draft("platform-id"), (id) => core.open().prepare("UPDATE publish SET external_id='remote-id' WHERE id=?").run(id)],
    ["平台链接", draft("platform-url"), (id) => core.open().prepare("UPDATE publish SET external_url=? WHERE id=?").run(platformUrl, id)],
    ["已发布时间", draft("published-at"), (id) => core.open().prepare("UPDATE publish SET published_at=1 WHERE id=?").run(id)],
    ["已发布历史", draft("published-history"), (id) => core.emit({ type: "publish.published", publishId: id })],
    ["待确认历史", draft("review-history"), (id) => core.emit({
      type: "publish.needs_human", publishId: id, payload: { reason: "result_unconfirmed", to: "notify_pending" },
    })],
    ["请求可能送达", draft("request-sent"), (id) => applyPublishError(id, Object.assign(new AdapterError("asset_invalid"), { requestSent: true }))],
    ["账本无法读", draft("bad-ledger", "douyin"), () => {
      const stateDir = join(core.paths().credentials, "douyin");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "_state.json"), "{invalid");
    }],
  ];
  for (const [, target] of targets.slice(1)) applyPublishError(target.id, rawError);
  const fresh = draft("fresh");
  applyPublishError(fresh.id, rawError);
  const firstRevision = view(fresh).failureRevision;
  const retry = findCommand("publish.retry");
  assert.equal(retry.idempotent({ publishId: fresh.id }), "retry:" + fresh.id);
  assert.notEqual(retry.idempotent({ publishId: fresh.id, failureRevision: firstRevision }),
    retry.idempotent({ publishId: fresh.id, failureRevision: firstRevision + "-new" }));
  const command = commands["publish.retry"];
  const runRetry = (target, failureRevision) => command({ publishId: target.id, failureRevision });

  const publications = () => [view(early), view(after), view(review), view(fresh)];
  const routes = {
    "/api/works/w1": () => failedWork(publications())(),
    [`/api/publishes/${early.id}/retry`]: ({ failureRevision }) => command({ publishId: early.id, failureRevision }),
    [`/api/publishes/${fresh.id}/retry`]: ({ failureRevision }) => command({ publishId: fresh.id, failureRevision }),
  };
  const { main, requests, click } = await openPage("work", routes);
  assert.match(platformRow(main.innerHTML, early.id), /平台上没有这条，可以再试.*再试一次/);
  for (const target of [after, review]) {
    const row = platformRow(main.innerHTML, target.id);
    assert.match(row, /平台上可能已经有了，先去看一眼.*去平台核对/);
    assert.doesNotMatch(row, /data-retry=|再试一次/);
  }
  assert.match(platformRow(main.innerHTML, review.id), /data-review-action="confirm".*data-review-action="retry".*data-review-action="drop"/);
  assert.equal(reviewView.state, "notify_pending");
  assert.ok(requests.every(({ method }) => method === "GET"));

  for (const [label, target, addEvidence] of targets) {
    const revision = view(target).failureRevision;
    assert.ok(revision, label);
    addEvidence(target.id);
    assert.equal(view(target).failureRevision, undefined, label);
    assert.throws(() => runRetry(target, revision), { code: "publish_changed" }, label);
    assert.equal(queueSize(target.id), 0, label);
  }
  click({ retry: early.id, failureRevision: earlyView.failureRevision });
  await settle();
  assert.ok(publishClickLedger("shipinhao").hasPublishClick(early.id));
  assert.ok(publishSubmissionLedger("youtube").hasPublishClick(targets[2][1].id));
  assert.equal(queueSize(early.id), 0, "页面上的旧按钮也不能重投");
  assert.equal(requests.find(({ path }) => path.endsWith(`/${early.id}/retry`))?.args.failureRevision, earlyView.failureRevision);

  for (const [body, origin] of [[{}, "cli"], [{ failureRevision: "" }, "web"], [{ again: true }, "web"],
    [{ again: true, failureRevision: null }, "web"], [{ again: true, failureRevision: earlyView.failureRevision }, "web"], [{ failureRevision: earlyView.failureRevision }, "web"]]) {
    const response = await postRetry(early.id, body, origin);
    assert.ok(!response.ok, JSON.stringify(body));
    assert.match((await response.json()).error.message, /刷新/);
  }
  assert.ok(publishClickLedger("shipinhao").hasPublishClick(early.id));
  assert.equal(queueSize(early.id), 0);

  const today = await fetch(base + "/api/today").then((response) => response.json());
  assert.equal(today.problems.find((p) => p.publishId === fresh.id)?.failureRevision, firstRevision);
  assert.equal(today.problems.find((p) => p.publishId === early.id)?.failureRevision, undefined);

  const responses = await Promise.all([
    postRetry(fresh.id, { failureRevision: firstRevision }),
    postRetry(fresh.id, { failureRevision: firstRevision }),
  ]);
  assert.equal(responses.filter((response) => response.ok).length, 1, "两个页面只能有一个操作成功");
  assert.equal(queueSize(fresh.id), 1);
  assert.equal(store.getPublish(fresh.id).failed_before_submission, null);
  assert.equal(store.getPublish(fresh.id).error_code, null);
  applyPublishError(fresh.id, new AdapterError("asset_invalid", rawError.message, { cause: rawError }));
  assert.equal(store.getPublish(fresh.id).failed_before_submission, null, "同码、同文案和错误包装均不能继承");
  assert.throws(() => runRetry(fresh, firstRevision), { code: "publish_changed" });
  assert.equal(queueSize(fresh.id), 1);

  const cli = await callCommand("publish.retry", { publishId: after.id });
  assert.equal(cli.state, "queued", "CLI 走 IPC，仍能无版本做旧式重试");
  assert.equal(queueSize(after.id), 1);

  const inspect = await postRetry(review.id, {});
  assert.equal(inspect.ok, true);
  assert.equal((await inspect.json()).requiresConfirmation, true);
  assert.equal(queueSize(review.id), 0, "人工核对不会重投");
  assert.equal(store.getPublish(review.id).state, "notify_pending");
  const resend = await postRetry(review.id, { again: true });
  assert.equal(resend.ok, true);
  assert.equal((await resend.json()).state, "queued");
  assert.equal(queueSize(review.id), 1, "确认重发才入队");
});

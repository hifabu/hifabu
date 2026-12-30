// 视频号助手发表页的填表流程：上传成片 → 等处理完 → 封面 → 描述 → 短标题 → 位置 → 标注 → 回读 。
//
// ported from trustbridge@1f9c92f videos/factory/publishers/channels.mjs
// 表单在 wujie 微前端里，所以表单控件从它的 shadow root 内查找。
//
// 搬过来的踩坑知识（别当成多余的）：
//   · 点之前 scrollIntoView({behavior:'instant'})：页面平滑滚动，量到的坐标会指向别的元素；
//   · 上传完成 = 封面卡片出现「编辑」且页面没有 上传中/生成中/正在处理/百分比；
//   · 9:16 的成片一张封面卡片、16:9 的两张；只点看得见的「编辑」，关着的对话框里也有「编辑」，点了没反应；
//   · 封面编辑框第一次常常点不开，最多点三次；另一张卡片已有图时会先弹「直接编辑」；
//   · 封面上传中「确认」会变成转圈并吞掉点击，等它回来再点。

import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { AdapterError } from "../../core/src/errors.mjs";
import { waitForVideoUpload } from "../../core/src/publish-flow.mjs";
import { EXPIRED_DETAIL as EXPIRED } from "./login.mjs";

export const CREATE = "https://channels.weixin.qq.com/platform/post/create";
export const VIDEO_LIST = "https://channels.weixin.qq.com/platform/post/list";
export const UPLOAD_TIMEOUT_MS = 20 * 60e3;

const R = `document.querySelector('wujie-app')?.shadowRoot`;
// 页面动画级别的短等待。测试把它压到几乎为零（setPace），真实运行就是原值。
let pace = 1;
export const setPace = (n) => { pace = n; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * pace));
const ON_LOGIN = `location.pathname.includes('login')`;
const q = (s) => JSON.stringify(s);

/** 页面落点：登录页（二维码）/ 发表表单 / 还没渲染出来。 */
export const WHERE = `location.pathname.includes('login') ? 'login' : (${R}?.querySelector('input[type=file]') ? 'form' : '')`;

const at = (tab, find) =>
  tab.eval(`(() => { const R = ${R}; const e = (${find})(R); if (!e) return null; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);

const leaf = (label, nth = 0) =>
  `(R) => [...R.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.innerText?.trim() === ${q(label)})[${nth}]`;
const visibleBtn = (label, last = false) =>
  `(R) => [...R.querySelectorAll('button')].filter((e) => e.offsetParent && e.innerText.trim() === ${q(label)})${last ? ".pop()" : ".shift()"}`;

async function clickOn(tab, find, what) {
  const p = await at(tab, find);
  if (!p) throw new AdapterError("flaky_ui", `视频号助手页面上找不到「${what}」，页面可能改版了`);
  await tab.click(p);
  await sleep(800);
}

/** 填完逐项读回：写进去了不等于留住了，编辑器会吞字、下拉会选错。 */
export async function readForm(tab) {
  return tab.eval(`(() => {
    const R = ${R};
    const body = R.querySelector('body').innerText;
    return {
      place: R.querySelector('.position-display-wrap')?.innerText.trim() ?? null,
      shortTitle: R.querySelector('input[placeholder*=短标题]')?.value ?? null,
      description: R.querySelector('.input-editor')?.innerText ?? null,
      body,
    };
  })()`);
}

const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

const isVisible = `(e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true })`;
const visibleEdits = `(R) => [...(R?.querySelectorAll('.edit-btn') ?? [])].filter(${isVisible})`;
const dialogInput = `[...${R}.querySelectorAll('.weui-desktop-dialog__bd')].find((d) => d.offsetParent)?.querySelector('input[type=file][accept*=image]')`;
const popover = `[...${R}.querySelectorAll('button')].find((e) => e.offsetParent && e.innerText.trim() === '直接编辑')`;
const editorClosed = `!(${dialogInput} || ${popover})`;
const coverCard = `(R, nth) => (${visibleEdits})(R)[nth]?.parentElement`;

function previewOf(card) {
  const image = [...(card?.querySelectorAll("img") ?? [])]
    .find((img) => img.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
  const background = card?.querySelector("[style*=background-image]")?.style.backgroundImage;
  const source = image?.currentSrc || image?.getAttribute("src")
    || background?.match(/^url\(["']?(.*?)["']?\)$/)?.[1] || "";
  return { image, source };
}

const previewSources = `(() => {
  const root = ${R};
  return (${visibleEdits})(root).slice(0, 2).map((edit) => {
    const { image, source } = (${previewOf})(edit.parentElement);
    return image && !image.naturalWidth ? '' : source;
  });
})()`;

async function waitForCoverPreviews(tab, signal, maxCards = 2) {
  let previous = [];
  let stable = [];
  // 给晚出现的第二张卡片和平台自动封面留一个有上限的观察窗口。
  for (let poll = 0; poll < 13; poll++) {
    signal?.throwIfAborted();
    const current = await tab.eval(previewSources);
    stable = current.map((source, nth) => source && source === previous[nth] ? source : null);
    if (current.length >= maxCards && stable.every(Boolean)) break;
    previous = current;
    if (poll < 12) await sleep(350);
  }
  return stable;
}

function sampleCover(image) {
  if (!image?.naturalWidth || !image.naturalHeight) return null;
  const canvas = document.createElement("canvas");
  const size = 16;
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  try {
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, size, size);
    return {
      ratio: image.naturalWidth / image.naturalHeight,
      pixels: Array.from(context.getImageData(0, 0, size, size).data),
    };
  } catch {
    return null;
  }
}

function sameCover(actual, expected) {
  if (!actual || Math.abs(actual.ratio / expected.ratio - 1) > 0.02) return false;
  let total = 0;
  let outliers = 0;
  for (const [index, pixel] of actual.pixels.entries()) {
    const difference = Math.abs(pixel - expected.pixels[index]);
    if (difference > 32) outliers++;
    total += difference;
  }
  return total <= 8 * actual.pixels.length && outliers <= 0.05 * actual.pixels.length;
}

async function expectedCover(tab, path) {
  const ext = extname(path).toLowerCase();
  const mime = { ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" }[ext] ?? "png";
  const source = `data:image/${mime};base64,${readFileSync(path).toString("base64")}`;
  const expected = await tab.eval(`async (source) => {
    const image = document.createElement('img');
    image.src = source;
    await image.decode();
    return (${sampleCover})(image);
  }`, source).catch(() => null);
  if (!expected) throw new AdapterError("asset_invalid", "封面文件无法解码");
  return expected;
}

const checkCoverPreview = `async (nth, expected) => {
  const sample = ${sampleCover};
  const preview = () => (${previewOf})((${coverCard})(${R}, nth));
  const { image, source } = preview();
  let actual = sample(image);
  if (!actual && source) {
    // CSS 背景及不可直接读像素的图片，用浏览器允许的同源/CORS 方式解码。
    const loaded = document.createElement('img');
    loaded.crossOrigin = 'anonymous';
    loaded.src = source;
    let timer;
    try {
      actual = await Promise.race([
        loaded.decode().then(() => sample(loaded), () => null),
        new Promise((resolve) => { timer = setTimeout(resolve, 1500, null); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return { source, matches: !!source && source === preview().source && (${sameCover})(actual, expected) };
}`;

function waitForCoverMatch(tab, nth, expected, signal) {
  return tab.waitFor(`async (nth, expected) => (await (${checkCoverPreview})(nth, expected)).matches`,
    [nth, expected], {
      timeout: 10e3, what: "封面卡片显示上传的图片",
      beforePoll() { signal?.throwIfAborted(); return 0; },
    }).catch(() => false);
}

async function coverPageSummary(tab) {
  const summary = await tab.eval(`(() => {
    const R = ${R};
    const visible = ${isVisible};
    const roots = [document, R].filter(Boolean);
    const dialogs = roots.flatMap((root) => [...root.querySelectorAll(
      'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true], .weui-desktop-dialog__bd',
    )]).filter(visible);
    // 只记录固定控件文案；未知按钮可能带账号名或作品内容。
    const labels = ['编辑', '直接编辑', '确认', '取消', '保存草稿', '手机预览', '发表'];
    const buttons = roots.flatMap((root) => [...root.querySelectorAll('button, [role=button]')])
      .filter(visible).slice(0, 10)
      .map((button) => {
        const label = button.innerText?.trim();
        return label && labels.includes(label) ? label : '〈其他〉';
      });
    return {
      cards: (${visibleEdits})(R).length,
      dialog: dialogs.length > 0,
      imageInput: dialogs.some((dialog) => dialog.querySelector('input[type=file][accept*=image]')),
      buttons,
    };
  })()`);
  return `可见 .edit-btn：${summary.cards}；可见弹窗：${summary.dialog ? "有" : "无"}；弹窗内图片上传框：${summary.imageInput ? "有" : "无"}；可见按钮：${summary.buttons.join("、") || "无"}`;
}

async function uploadCover(tab, nth, img) {
  const visibleEdit = `(R) => (${visibleEdits})(R)[${nth}]`;
  const confirmBtn = visibleBtn("确认", true);
  let opened = "";
  let blocked = 0;
  let clicks = 0;
  for (let i = 0; i < 3 && !opened; i++) {
    const point = await at(tab, visibleEdit);
    if (!point) {
      await sleep(800);
      continue;
    }
    const clicked = await tab.click(point, { beforePress: () => tab.eval(`(() => {
      const R = ${R};
      const card = (${visibleEdit})(R)?.parentElement;
      return !!card && document.elementFromPoint(...${q(point)}) === R.host
        && card.contains(R.elementFromPoint(...${q(point)}));
    })()`) });
    await sleep(800);
    if (clicked === false) {
      blocked++;
      continue;
    }
    clicks++;
    opened = await tab.waitFor(`${dialogInput} ? 'dialog' : ${popover} ? 'popover' : ''`, [], { timeout: 12e3, what: "封面编辑框" }).catch(() => "");
  }
  if (!opened) {
    const summary = await coverPageSummary(tab).catch(() => "页面结构摘要不可用");
    const attempt = clicks === 3 ? "点了三次「编辑」" : `尝试三次，点了 ${clicks} 次「编辑」`;
    const obstruction = blocked ? `（${blocked} 次落点被挡住或已不在封面卡片上）` : "";
    throw new AdapterError("flaky_ui", `${attempt}，封面编辑框都没有打开${obstruction}；${summary}`);
  }
  if (opened === "popover") {
    await clickOn(tab, visibleBtn("直接编辑", true), "直接编辑");
    await tab.waitFor(`!!${dialogInput}`, [], { timeout: 15e3, what: "封面上传控件" });
  }
  await tab.upload(dialogInput, [img]);
  await tab.waitFor(`!!(${confirmBtn})(${R})`, [], { timeout: 30e3, what: "封面上传完成" });
  await clickOn(tab, confirmBtn, "确认");
  const closed = await tab.waitFor(editorClosed, [], { timeout: 20e3, what: "封面编辑框关闭" }).catch(() => null);
  if (!closed) {
    await clickOn(tab, confirmBtn, "确认");
    await tab.waitFor(editorClosed, [], { timeout: 20e3, what: "封面编辑框关闭" });
  }
}

/**
 * 填表并逐项回读。
 * plan: { file, shortTitle, description, location, aiMark, covers: { profile?, share? } | null }
 * hooks: { step, signal, onUploadProgress, uploadTimeoutMs, captureCoverFailure }
 */
export async function fillDraft(tab, plan, options = {}) {
  try {
    return await fillDraftSteps(tab, plan, options);
  } catch (err) {
    // 发布途中被送到二维码页：不管当时卡在哪一步，都是「登录过期」，不能报成找不到元素。
    if (!(err instanceof AdapterError && err.code === "auth") && (await tab.eval(ON_LOGIN).catch(() => false))) throw new AdapterError("auth", EXPIRED, { cause: err });
    throw err;
  }
}

async function fillDraftSteps(tab, plan, options) {
  const { step = () => {}, signal, onUploadProgress, uploadTimeoutMs = UPLOAD_TIMEOUT_MS, captureCoverFailure } = options;
  step("打开视频号助手发表页");
  const where = await tab.waitFor(WHERE, [], { timeout: 90e3, every: 1000, what: "视频号助手发表页" });
  if (where === "login") throw new AdapterError("auth", EXPIRED);

  signal?.throwIfAborted();
  step("上传成片");
  await tab.upload(`${R}.querySelector('input[type=file][accept*=video]')`, [plan.file]);
  step("等视频上传和处理完成");
  // 等待期间也检查登录状态，跳到二维码页时立即报错。
  const uploaded = await waitForVideoUpload(tab,
    `(() => {
      if (${ON_LOGIN}) return { login: true };
      const R = ${R};
      if (!R?.querySelector('body')) return null;
      return { ready: R.querySelectorAll('.edit-btn').length >= 1, text: R.querySelector('body').innerText };
    })()`,
    { timeoutMs: uploadTimeoutMs, signal, onUploadProgress, pause: sleep },
  );
  if (uploaded === "login") throw new AdapterError("auth", EXPIRED);
  await sleep(1500);
  signal?.throwIfAborted();

  const covers = plan.covers;
  const notes = [];
  const uploadedCovers = [];
  const labelOf = (nth) => nth === 0 ? "个人主页" : "分享";
  const coverFailure = async (label, reason) => {
    const shot = await captureCoverFailure?.().catch(() => null);
    notes.push(`封面没设上：${label}封面，${reason}${shot ? `；现场截图：${shot}` : ""}`);
  };
  async function recoverCoverError(label, err) {
    signal?.throwIfAborted();
    if (await tab.eval(ON_LOGIN)) throw new AdapterError("auth", EXPIRED, { cause: err });
    const reason = err.code && !(err instanceof AdapterError) ? "封面文件无法读取" : err.message;
    await coverFailure(label, reason);
    if (await tab.eval(editorClosed)) return null;
    const cancel = await at(tab, visibleBtn("取消", true));
    if (cancel) await tab.click(cancel);
    else await tab.key("Escape", "Escape", 27);
    const dismissed = await tab.waitFor(editorClosed, [], { timeout: 10e3, what: "取消封面编辑" }).catch(() => false);
    if (dismissed) return null;
    signal?.throwIfAborted();
    if (await tab.eval(ON_LOGIN)) throw new AdapterError("auth", EXPIRED, { cause: err });
    // 编辑框挡住表单时重开发表页。此时还没有点过「发表」。
    await tab.goto(CREATE);
    const fallback = await fillDraftSteps(tab, { ...plan, covers: null }, options);
    return { ...fallback, notes: [...notes, "封面没设上：无法关闭编辑框，已用平台默认封面"] };
  }

  async function setCover(nth, before) {
    const label = labelOf(nth);
    const img = nth === 0 ? covers.profile : covers.share;
    if (!img || !statSync(img, { throwIfNoEntry: false })?.isFile()) {
      await coverFailure(label, img ? "封面文件不存在或不是文件" : "缺少封面文件路径");
      return null;
    }
    const expected = await expectedCover(tab, img);
    await uploadCover(tab, nth, img);
    const confirmed = await waitForCoverMatch(tab, nth, expected, signal);
    uploadedCovers.push({ nth, img, label, expected, before, confirmed, retried: false });
    return null;
  }

  let want = 0;
  if (covers) {
    step("设置封面");
    let previews = await waitForCoverPreviews(tab, signal);
    // 一张卡片传一张图：9:16 的成片一张（3:4 个人主页），16:9 的两张（再加 4:3 分享）。
    want = Math.max(1, previews.length);
    for (let nth = 0; nth < want; nth++) {
      if (nth > 0) previews = await waitForCoverPreviews(tab, signal, want);
      const fallback = await setCover(nth, previews[nth]).catch((err) => recoverCoverError(labelOf(nth), err));
      if (fallback) return fallback;
    }
  }

  step("填描述");
  await clickOn(tab, `(R) => R.querySelector('.input-editor')`, "视频描述");
  await tab.type(`${plan.description} `);
  step("填短标题");
  await clickOn(tab, `(R) => R.querySelector('input[placeholder*=短标题]')`, "短标题");
  await tab.type(plan.shortTitle);

  step("设置位置");
  await clickOn(tab, `(R) => R.querySelector('.position-display-wrap')`, "位置");
  // 下拉里的行是 .option-item，里面的文字不是点击目标。
  await clickOn(tab, `(R) => [...R.querySelectorAll('.option-item')].find((e) => e.offsetParent && e.innerText.trim().startsWith(${q(plan.location)}))`, plan.location);
  if (plan.aiMark) {
    step("设置视频标注");
    await clickOn(tab, leaf("选择视频标注"), "视频标注");
    await clickOn(tab, `(R) => [...R.querySelectorAll('.mark-tag-option')].find((e) => e.offsetParent && e.innerText.trim() === ${q(plan.aiMark)})`, plan.aiMark);
  }

  step("回读表单");
  if (covers && want === 1 && (await tab.eval(previewSources)).length === 2) {
    const previews = await waitForCoverPreviews(tab, signal);
    const fallback = await setCover(1, previews[1]).catch((err) => recoverCoverError("分享", err));
    if (fallback) return fallback;
  }
  // 修复一张卡片也可能影响另一张，每次重设后重新检查全部已上传的封面。
  while (uploadedCovers.length) {
    signal?.throwIfAborted();
    const mismatches = [];
    for (const cover of uploadedCovers) {
      const preview = await tab.eval(checkCoverPreview, cover.nth, cover.expected).catch(() => null);
      if (!preview?.matches) mismatches.push({ cover, source: preview?.source });
    }
    const retry = mismatches.find(({ cover }) => !cover.retried)?.cover;
    if (!retry) {
      for (const { cover, source } of mismatches) {
        const reason = cover.confirmed ? "确认后封面被替换" :
          cover.before && cover.before === source ? "卡片仍显示上传前的封面" : "卡片无法确认显示上传的图片";
        await coverFailure(cover.label, `${reason}，重设后仍未核对到上传的封面`);
      }
      break;
    }
    retry.retried = true;
    try {
      await waitForCoverPreviews(tab, signal, retry.nth + 1);
      await uploadCover(tab, retry.nth, retry.img);
      await waitForCoverMatch(tab, retry.nth, retry.expected, signal);
    } catch (err) {
      const fallback = await recoverCoverError(retry.label, err);
      if (fallback) return fallback;
      uploadedCovers.splice(uploadedCovers.indexOf(retry), 1);
    }
  }
  const form = await readForm(tab);
  const wrong = [];
  if (squash(form.description) !== squash(plan.description)) wrong.push("描述没有填成要发的内容");
  if (squash(form.shortTitle) !== squash(plan.shortTitle)) wrong.push(`短标题没有填进去（现在是「${form.shortTitle ?? ""}」）`);
  if (!String(form.place ?? "").startsWith(plan.location)) wrong.push(`位置没有设成「${plan.location}」（现在是「${form.place ?? ""}」）`);
  if (plan.aiMark && !form.body.includes(plan.aiMark)) wrong.push(`视频标注没有设成「${plan.aiMark}」`);
  const over = form.body.match(/[^\n]*超过\d+字限制[^\n]*/);
  if (over) wrong.push(`表单有超长提示：${over[0]}`);
  if (wrong.length) throw new AdapterError("flaky_ui", `视频号表单回读对不上：${wrong.join("；")}`);

  return { form, notes };
}

const POST_LIST_RESPONSE = /^https:\/\/channels\.weixin\.qq\.com\/micro\/content\/cgi-bin\/mmfinderassistant-bin\/post\/post_list(?:[?#]|$)/;

function publicationPage() {
  if (location.pathname.includes("login")) return { login: true };
  const shadow = document.querySelector("wujie-app")?.shadowRoot;
  const dialogs = [document, shadow].flatMap((root) => [...(root?.querySelectorAll(
    'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true], .weui-desktop-dialog__bd',
  ) ?? [])]).filter((node) => node.checkVisibility());
  if (dialogs.length) return { dialog: dialogs.map((node) => node.innerText.trim()).filter(Boolean).join("\n") };
  return { list: location.pathname === "/platform/post/list" };
}

function containsCopy(value, expected) {
  if (typeof value === "string") return expected.has(squash(value));
  return value != null && typeof value === "object" && Object.values(value).some((part) => containsCopy(part, expected));
}

function findPublishedVideo(response, plan, clickedAt) {
  if (response?.errCode !== 0 || !Array.isArray(response.data?.list)) return null;
  const expected = new Set([squash(plan.description), squash(plan.shortTitle)].filter(Boolean));
  const matches = response.data.list.flatMap((item) => {
    const id = typeof item?.objectId === "string" || Number.isSafeInteger(item?.objectId) ? String(item.objectId).trim() : "";
    const time = String(item?.createTime ?? "");
    const at = /^\d{10}$/.test(time) ? Number(time) * 1000 : /^\d{13}$/.test(time) ? Number(time) : NaN;
    if (!id || !(at >= clickedAt) || !item.desc || typeof item.desc !== "object") return [];
    // 真机只确认 desc 是对象。用完整文案匹配其中的字符串，不依赖尚未核实的字段名或状态值。
    return containsCopy(item.desc, expected) ? [{ id }] : [];
  });
  return matches.length === 1 ? matches[0] : null;
}

export async function publishFilledForm(tab, plan, { step, signal, recordClick, beforeSubmit, withPublishOwnership, listTimeoutMs = 60e3 }) {
  const point = await at(tab, `(R) => {
    const buttons = [...(R?.querySelectorAll('button') ?? [])].filter((e) => e.offsetParent && e.innerText.trim() === '发表');
    if (buttons.length !== 1) return null;
    const [button] = buttons;
    return button.disabled || button.getAttribute('aria-disabled') === 'true' ? null : button;
  }`);
  if (await tab.eval(ON_LOGIN)) throw new AdapterError("auth", EXPIRED);
  if (!point) throw new AdapterError("flaky_ui", "视频号助手页面上找不到可用的「发表」按钮");
  // 在鼠标点击前开始监听。只看页面自己发出的列表响应，不另造平台请求。
  const observer = await tab.observeJson(POST_LIST_RESPONSE);
  const nativeDialog = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.reject(signal.reason);
  let stopped = false;
  signal?.addEventListener("abort", onAbort, { once: true });
  const off = tab.onEvent?.(({ method, params }) => {
    if (method === "Page.javascriptDialogOpening") nativeDialog.resolve({ dialog: params.message });
  });
  try {
    signal?.throwIfAborted();
    step("点「发表」");
    let clickedAt;
    const read = async () => {
      await tab.click(point, { beforePress: () => {
        signal?.throwIfAborted();
        beforeSubmit?.();
        clickedAt = withPublishOwnership ? withPublishOwnership(recordClick) : recordClick();
        if (clickedAt === undefined) throw new AdapterError("timeout", "发布任务已被收回");
      } });
      signal?.throwIfAborted();
      step("到「内容管理 → 视频」核对");
      const deadline = Date.now() + listTimeoutMs;
      while (!stopped) {
        const page = await tab.eval(publicationPage).catch(() => null);
        if (stopped) return null;
        if (page?.login || (page && Object.hasOwn(page, "dialog"))) return page;
        if (page?.list) {
          const response = (await observer.read()).at(-1)?.body;
          const match = findPublishedVideo(response, plan, clickedAt);
          if (match) return { match };
        }
        if (Date.now() >= deadline) throw new Error("等不到视频列表里本次发表的作品");
        await sleep(250);
      }
      return null;
    };
    return await Promise.race([read(), nativeDialog.promise, aborted.promise]);
  } finally {
    stopped = true;
    observer.close();
    signal?.removeEventListener("abort", onAbort);
    off?.();
  }
}

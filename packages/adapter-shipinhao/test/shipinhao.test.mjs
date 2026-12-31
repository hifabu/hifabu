// 视频号适配器（ACC-shipinhao-01/02/03/06 的适配器一侧）。
//
// 全部在离线模拟页上跑（fixtures/channels-mock.mjs：wujie shadow root 结构 + 真实文案），
// 不打开 channels.weixin.qq.com，不碰任何真实账号，不起 Chrome。
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { attachVersion } from "../../core/test/fixtures/attach-version.mjs";
import { capturePublishOpen, loadAdapterWithPublishBrowser } from "../../core/test/fixtures/capture-publish-open.mjs";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-sph-"));

const core = await import("../../core/src/index.mjs");
const adapter = (await import("../src/index.mjs")).default;
const { MIN_SHORT_TITLE, checkShortTitle, checkDescription, shipinhaoParams, planDraft } = await import("../src/copy.mjs");
const { fillDraft, setPace, UPLOAD_TIMEOUT_MS, CREATE } = await import("../src/form.mjs");
const { startQrLogin, qrLoginStatus, QR_SESSION_MS } = await import("../src/login.mjs");
const { ChannelsMock: BaseChannelsMock, fakeTab, LIST_PATH } = await import("../fixtures/channels-mock.mjs");
const { validateAdapter } = await import("../../core/src/contract.mjs");
const { buildHandlers } = await import("../../core/src/adapters.mjs");
const { createRunner } = await import("../../core/src/runner.mjs");
const { AdapterError } = await import("../../core/src/errors.mjs");

setPace(0.001); // 页面动画级别的等待压到几乎为零；超时与重试次数照旧
const db = () => core.open();
const tmp = process.env.HIFABU_HOME;
const file = (name, contents = "x") => { const p = join(tmp, name); writeFileSync(p, contents); return p; };
const VIDEO = file("成片.mp4");
const png = (encoded) => Buffer.from(encoded, "base64");
const COVER34 = file("cover34.png", png("iVBORw0KGgoAAAANSUhEUgAAAAMAAAAECAIAAADETxJQAAAAEElEQVR4nGP4b8QAQQx4WQAqGw5NMZGaswAAAABJRU5ErkJggg=="));
const COVER43 = file("cover43.png", png("iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAD0lEQVR4nGNgWH8CgXByAE2cEZUzdQ1AAAAAAElFTkSuQmCC"));
const AUTO34 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAAECAIAAADETxJQAAAAEElEQVR4nGPgkrgEQQx4WQDbiAtxa/OfGQAAAABJRU5ErkJggg==";
const AUTO43 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGPgkrgERww4OQDVzwtxwRxwxgAAAABJRU5ErkJggg==";
const RESIZED34 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAYAAAAICAIAAABVpBlvAAAAEUlEQVR4nGP4bcKEhhgGgxAAKoc5MSF9JaYAAAAASUVORK5CYII=";

// 迷你 DOM 没有浏览器图片解码和 Canvas。普通用例解码单色、单 IDAT 的 RGB PNG，
// 细节封面用例读浏览器采样数据。卡片选择、比例和像素比较都执行真实代码。
function decodeTestCover(image, source) {
  if (!source) return;
  const bytes = source.startsWith("data:") ? png(source.split(",")[1]) : readFileSync(source);
  const row = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)));
  image.naturalWidth = bytes.readUInt32BE(16);
  image.naturalHeight = bytes.readUInt32BE(20);
  image.rgba = [...row.subarray(1, 4), 255];
}

class ChannelsMock extends BaseChannelsMock {
  decodeCover(image, source) {
    const sample = this.coverSamples?.get(source);
    if (sample) {
      image.naturalWidth = sample.width;
      image.naturalHeight = sample.height;
      image.sampledPixels = Buffer.from(sample.rgba, "base64");
      return;
    }
    decodeTestCover(image, source);
  }

  buildProcessed(body) {
    super.buildProcessed(body);
    const auto = [AUTO34, AUTO43];
    for (const [index, card] of body.querySelectorAll(".cover-card").entries()) {
      const image = card.querySelector("img");
      const source = this.covers[index] ?? auto[index];
      image.currentSrc = image.attrs.src = source;
      this.decodeCover(image, source);
    }
  }

  get document() {
    const doc = super.document;
    if (this.path !== new URL(CREATE).pathname) return doc;
    const page = this;
    return {
      ...doc,
      createElement(tag) {
        if (tag === "img") {
          return { async decode() { page.decodeCover(this, this.src); } };
        }
        if (tag !== "canvas") return doc.createElement(tag);
        const canvas = {};
        canvas.getContext = () => {
          let image;
          return {
            drawImage(source) { image = source; },
            getImageData() {
              const data = image.sampledPixels
                ?? Array.from({ length: canvas.width * canvas.height }, () => image.rgba).flat();
              return { data };
            },
          };
        };
        return canvas;
      },
    };
  }
}

const plan = (extra = {}) => ({ file: VIDEO, shortTitle: "三分钟看懂汇率", description: "这是正文\n\n#汇率 #理财", location: "不显示位置", aiMark: "含AI生成内容", covers: null, ...extra });
const run = (page, p = plan(), opts = {}) => fillDraft(fakeTab(page), p, { listTimeoutMs: 200, ...opts });

before(() => core.migrate());

test("ACC-nav-dialog-02 视频号把 onNote 原样传给 openAccount", async () => {
  const onNote = () => {};
  const options = await capturePublishOpen(new URL("../src/index.mjs", import.meta.url), {
    publishId: "p_on_note", asset: VIDEO, copy: { title: "视频号测试标题" }, fillOptions: { accountId: "a_on_note" }, onNote,
  });
  assert.equal(options.onNote, onNote);
});

// ---------------------------------------------------------------- ACC-shipinhao-01 契约与移植

test("ACC-shipinhao-01 契约：按 adapter-contract 导出，draft 为 false，直接发表", () => {
  const info = validateAdapter(adapter, "adapter-shipinhao");
  assert.equal(info.platform, "shipinhao");
  assert.equal(adapter.capabilities.draft, false);
  assert.equal(adapter.capabilities.publish, "web");
  assert.equal(adapter.capabilities.collect, "none", "采集不在本单：工厂就是 stats: null");
  assert.equal(adapter.draftOnly, undefined);
  assert.equal(adapter.loginTracked, true);
});

test("ACC-shipinhao-01 移植：文件头写来源；工厂里的硬编码一个不留；不引入运行时依赖", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  walk(dir);
  const code = files.filter((f) => /\.mjs$/.test(f) && !f.includes(`${sep}test${sep}`));
  const all = code.map((f) => readFileSync(f, "utf8")).join("\n");
  assert.match(readFileSync(join(dir, "src/form.mjs"), "utf8"), /^.*ported from trustbridge@1f9c92f videos\/factory\/publishers\/channels\.mjs/m);
  assert.match(readFileSync(join(dir, "src/login.mjs"), "utf8"), /ported from trustbridge@1f9c92f videos\/factory\/keepalive\.mjs/);
  for (const banned of ["assurelane", "channels-error.png", "filesOf(", "youtube.json", "short_title", "ffmpeg", "lark.mjs", "execFileSync"]) {
    assert.ok(!all.includes(banned), `不该出现：${banned}`);
  }
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies ?? {}), []);
  // 通知不直接调飞书：适配器里没有任何对 lark / feishu 的引用。
  assert.ok(!/lark|feishu/i.test(all.replace(/飞书/g, "")), "只发事件，不直推飞书");
});

test("ACC-shipinhao-01 dry-run：true 只做本地校验（不开浏览器）；\"form\" 停在「发表」前一步并截图", async () => {
  // 本地校验口径：标题合规、素材存在。
  const copy = { title: "三分钟看懂汇率", body: "正文", tags: ["汇率"], metaJson: null, overridesJson: null };
  const local = await adapter.publish({ publishId: "p_x", asset: VIDEO, copy, dryRun: true });
  assert.equal(local.dryRun, true);
  assert.equal(local.target.shortTitle, "三分钟看懂汇率");

  const page = new ChannelsMock();
  const tab = fakeTab(page);
  await tab.goto(CREATE);
  db().prepare("INSERT OR IGNORE INTO account (id,platform,handle,state,created_at) VALUES ('a_dry','shipinhao','@dry','ok',?)").run(Date.now());
  db().prepare("INSERT OR IGNORE INTO work (id,title,asset_path,created_at) VALUES ('w_dry','干跑',?,?)").run(VIDEO, Date.now());
  db().prepare("INSERT OR IGNORE INTO publish (id,work_id,account_id,mode,visibility,state,created_at,updated_at) VALUES ('p_dry','w_dry','a_dry','draft','public','draft_running',?,?)").run(Date.now(), Date.now());
  const r = await adapter.publish({ publishId: "p_dry", asset: VIDEO, copy, dryRun: "form", tab, fillOptions: { listTimeoutMs: 100 } });
  assert.equal(r.dryRun, true);
  assert.ok(r.screenshot, "留了一张截图");
  assert.ok(!page.log.includes("click:保存草稿"), "没点保存草稿");
  assert.ok(!page.log.includes("click:发表"), "没点发表");
  assert.equal(page.videos.length, 0, "平台上什么都没有留下");
});

test("ACC-shipinhao-pub-01 9:16 命中封面图仍设成封面并发表，视频列表用时间区分同名旧作品", async () => {
  const page = new ChannelsMock({ ratio: "9:16", processingPolls: 3, unrelatedEdit: true, videos: [
    { id: "old", shortTitle: plan().shortTitle, publishedAt: Date.now() - 60e3 },
  ] });
  const steps = [];
  const result = await adapter.publish({
    publishId: "pub_916", asset: VIDEO, copy: { title: plan().shortTitle, body: "正文" },
    covers: { "3:4": COVER34, "4:3": COVER43 }, tab: fakeTab(page), onStep: (s) => steps.push(s),
    fillOptions: { accountId: "sph_916", listTimeoutMs: 100 },
  });
  assert.equal(result.state, "published");
  assert.equal(result.visibility, "public");
  assert.equal(result.id, "video-new");
  assert.equal(result.url, `https://channels.weixin.qq.com${LIST_PATH}`);
  assert.deepEqual(page.log.filter((l) => l.startsWith("cover:")), ["cover:0:cover34.png"]);
  assert.deepEqual(page.log.filter((l) => l.startsWith("click:编辑#")), ["click:编辑#0"]);
  assert.equal(result.notes, undefined);
  assert.ok(!page.log.includes("click:无关编辑"));
  assert.equal(page.videos.length, 2);
  assert.equal(page.videos[1].shortTitle, plan().shortTitle);
  assert.equal(page.path, LIST_PATH);
  assert.equal(page.log.filter((l) => l === "click:发表").length, 1);
  assert.ok(!page.log.includes("click:保存草稿"));
  assert.ok(!page.log.includes("click:手机预览"));
  assert.ok(page.log.includes("place:不显示位置") && page.log.includes("mark:含AI生成内容"));
  assert.ok(steps.indexOf("回读表单") < steps.indexOf("点「发表」"));
  assert.equal(steps.at(-1), "到「内容管理 → 视频」核对");
});

test("ACC-shipinhao-02 封面：16:9 两张卡片均命中封面图并设成封面，第二张先弹「直接编辑」", async () => {
  const page = new ChannelsMock({ ratio: "16:9", unrelatedEdit: true });
  const result = await run(page, plan({ covers: { profile: COVER34, share: COVER43 } }));
  assert.deepEqual(page.log.filter((l) => l.startsWith("cover:")), ["cover:0:cover34.png", "cover:1:cover43.png"]);
  assert.deepEqual(page.log.filter((l) => l.startsWith("click:编辑#")), ["click:编辑#0", "click:编辑#1"]);
  assert.deepEqual(result.notes, []);
  assert.ok(!page.log.includes("click:无关编辑"));
  assert.ok(page.log.includes("click:直接编辑"), "另一张已有图时先弹直接编辑");
});

test("ACC-shipinhao-02 shadow root 内卡片外的遮挡移开后才点封面卡片", async () => {
  const page = new ChannelsMock({ coverOverlayRoot: "shadow", coverOverlayChecks: 1 });
  const result = await run(page, plan({ covers: { profile: COVER34 } }));
  assert.equal(page.blockedCoverHits, 1);
  assert.ok(!page.log.includes("click:遮挡"));
  assert.equal(page.editClicks, 1);
  assert.deepEqual(page.log.filter((l) => l.startsWith("cover:")), ["cover:0:cover34.png"]);
  assert.deepEqual(result.notes, []);
});

test("ACC-shipinhao-02 外层页面持续挡住封面卡片时不点击并记录原因", async () => {
  const page = new ChannelsMock({ coverOverlayRoot: "document" });
  const result = await run(page, plan({ covers: { profile: COVER34 } }));
  assert.equal(page.blockedCoverHits, 3);
  assert.ok(!page.log.includes("click:遮挡"));
  assert.equal(page.editClicks, 0);
  assert.match(result.notes[0], /封面没设上.*3 次落点被挡住/);
  assert.match(result.notes[0], /可见弹窗：无；弹窗内图片上传框：无/);
});

for (const failure of ["无", "截图", "摘要"]) {
  test(`ACC-shipinhao-pub-01 封面编辑框三次打不开仍发表，取证故障：${failure}`, async () => {
    const title = "私人作品标题";
    const description = "私人作品描述";
    const accountName = "私人账号昵称";
    const accountId = `sph_cover_evidence_${["无", "截图", "摘要"].indexOf(failure)}`;
    const page = new ChannelsMock({
      ignoreEditClicks: 9,
      diagnosticButtons: [title, description, accountName, "https://example.test/?secret=private"],
    });
    const tab = fakeTab(page);
    const originalScreenshot = tab.screenshot;
    const shots = [];
    tab.screenshot = async (options) => {
      shots.push({ path: page.path, clicks: page.editClicks, active: page.active });
      if (failure === "截图" && page.path !== LIST_PATH) throw new Error("截图失败");
      return originalScreenshot(options);
    };
    if (failure === "摘要") {
      const originalEval = tab.eval;
      tab.eval = (fn, ...args) => String(fn).includes("const labels =")
        ? Promise.reject(new Error(accountName)) : originalEval(fn, ...args);
    }
    const result = await adapter.publish({
      publishId: accountId, asset: VIDEO, copy: { title, body: description },
      covers: { "3:4": COVER34 }, tab, fillOptions: { accountId, listTimeoutMs: 100 },
    });
    assert.equal(result.state, "published");
    assert.equal(page.videos.length, 1);
    assert.equal(page.videos[0].shortTitle, title);
    assert.equal(page.editClicks, 3);
    assert.equal(page.log.filter((l) => l === "click:发表").length, 1);
    assert.deepEqual(shots[0], { path: new URL(CREATE).pathname, clicks: 3, active: null });
    const note = result.notes[0];
    assert.match(note, /封面没设上.*点了三次/);
    if (failure === "摘要") assert.match(note, /页面结构摘要不可用/);
    else {
      assert.match(note, /可见 \.edit-btn：1；可见弹窗：有；弹窗内图片上传框：无/);
      assert.match(note, /可见按钮：.*〈其他〉.*发表/);
    }
    for (const secret of [title, description, accountName, "secret=private"]) assert.ok(!note.includes(secret));
    const dir = join(tmp, ".local", "state", "versekit", "evidence", accountId);
    const files = readdirSync(dir).filter((name) => name.startsWith("shipinhao-cover-failed-"));
    assert.equal(files.length, failure === "截图" ? 0 : 1);
    if (files.length) {
      assert.equal(readFileSync(join(dir, files[0]), "utf8"), "png");
      assert.ok(note.includes(files[0]));
    }
  });
}

test("ACC-egress-pass-02 视频号真正点击前复核，撤销时不点击、不留投稿记录", async () => {
  const page = new ChannelsMock({ ratio: "9:16" });
  const publishId = "pub_pass_revoked";
  await assert.rejects(adapter.publish({
    publishId, asset: VIDEO, copy: { title: plan().shortTitle, body: "正文" },
    tab: fakeTab(page), fillOptions: { accountId: "sph_pass_revoked", listTimeoutMs: 100 },
    beforeSubmit: () => { throw Object.assign(new AdapterError("timeout", "临时放行已失效"), { egressPassEnded: true }); },
  }), { egressPassEnded: true });
  assert.ok(!page.log.includes("click:发表"));
  assert.equal(adapter.publishClickError(publishId), null);
});

test("ACC-shipinhao-02 封面：入库清单没给就用平台默认，一张都不传", async () => {
  const page = new ChannelsMock({ ratio: "16:9" });
  await run(page, plan({ covers: null }));
  assert.deepEqual(page.log.filter((l) => l.startsWith("cover:")), []);
  assert.equal(page.videos.length, 0);
});

test("ACC-cover-01 视频号封面编辑框打不开时仍可发表，最多尝试三次并留原因", async () => {
  const slow = new ChannelsMock({ ratio: "9:16", ignoreEditClicks: 2 });
  await run(slow, plan({ covers: { profile: COVER34, share: COVER43 } }));
  assert.equal(slow.log.filter((l) => l.startsWith("click:编辑")).length, 3, "点了三次才开");
  const dead = new ChannelsMock({ ratio: "9:16", ignoreEditClicks: 9 });
  const result = await run(dead, plan({ covers: { profile: COVER34, share: COVER43 } }));
  assert.equal(dead.log.filter((l) => l.startsWith("click:编辑")).length, 3, "只点三次，不无限重试");
  assert.equal(dead.videos.length, 0);
  assert.match(result.notes[0], /封面没设上.*点了三次/);
});

test("ACC-cover-01 先等空白卡片长出自动封面，确认后以像素识别缩放过的上传图片", async () => {
  const page = new class extends ChannelsMock {
    tick() {
      super.tick();
      if (this.uploaded && this.polls === 8) {
        this.covers[0] = AUTO34;
        this.rebuild();
      }
    }
    onEdit(index) {
      assert.ok(this.polls > 8, "等自动封面出现并复读后才打开编辑");
      assert.equal(this.covers[0], AUTO34);
      super.onEdit(index);
    }
    onCover(file) {
      super.onCover(file);
      this.covers[0] = RESIZED34;
      this.rebuild();
    }
  }();
  page.covers[0] = "";
  const result = await run(page, plan({ covers: { profile: COVER34 } }));
  assert.deepEqual(result.notes, []);
  assert.equal(page.editClicks, 1);
  assert.equal(page.covers[0], RESIZED34);
});

test("ACC-cover-01 自动预览一直空白也能继续，随后出现的首帧不能冒充上传成功", async () => {
  const page = new class extends ChannelsMock {
    onCover(file) {
      super.onCover(file);
      if (this.editClicks === 1) {
        this.covers[0] = AUTO34;
        this.rebuild();
      }
    }
  }();
  page.covers[0] = "";
  const result = await run(page, plan({ covers: { profile: COVER34 } }));
  assert.deepEqual(result.notes, []);
  assert.equal(page.editClicks, 2);
  assert.equal(page.covers[0], COVER34);
});

for (const firstFrame of [false, true]) {
  test(`ACC-cover-01 细节封面缩成 810×1080 并重新压缩后可核对${firstFrame ? "，自动首帧仍触发重设" : ""}`, async () => {
    // Chromium 离线绘制带细密条纹和文字的 1080×1440 封面，缩成 810×1080 后以质量 0.03 编码为 JPEG。
    // 保存两张图经 16×16 Canvas 采样的浏览器原始 RGBA。平均差 7.77，6 个通道差值超过 32。
    const { original, preview } = JSON.parse(readFileSync(new URL("./fixtures/resized-cover-samples.json", import.meta.url), "utf8"));
    const uploadFile = file("detailed-cover.png", Buffer.from(original.rgba, "base64"));
    const previewSource = "https://preview.invalid/resized-cover.jpg";
    const page = new class extends ChannelsMock {
      onCover(path) {
        super.onCover(path);
        this.covers[0] = firstFrame && this.editClicks === 1 ? AUTO34 : previewSource;
        this.rebuild();
      }
    }();
    page.coverSamples = new Map([
      [uploadFile, original],
      [`data:image/png;base64,${original.rgba}`, original],
      [previewSource, preview],
    ]);

    const result = await run(page, plan({ covers: { profile: uploadFile } }));
    assert.deepEqual(result.notes, []);
    assert.equal(page.editClicks, firstFrame ? 2 : 1);
    assert.equal(page.covers[0], previewSource);
  });
}

for (const retrySucceeds of [true, false]) {
  test(`ACC-cover-01 填描述时首帧覆盖封面，重设${retrySucceeds ? "成功" : "失败"}后仍只发表一次`, async () => {
    const page = new class extends ChannelsMock {
      typeText(text) {
        if (this.active === this.editor) {
          assert.equal(this.covers[0], COVER34, "封面已设上才开始填描述");
          this.covers[0] = AUTO34;
        }
        super.typeText(text);
      }
      onCover(file) {
        super.onCover(file);
        if (this.editClicks === 2 && !retrySucceeds) {
          this.covers[0] = AUTO34;
          this.rebuild();
        }
      }
      onPublish() {
        assert.equal(this.covers[0], retrySucceeds ? COVER34 : AUTO34);
        super.onPublish();
      }
    }();
    const publishId = `p_cover_overwrite_${retrySucceeds}`;
    const now = Date.now();
    db().prepare("INSERT INTO account (id, platform, handle, state, created_at) VALUES (?, 'shipinhao', ?, 'ok', ?)").run(publishId, publishId, now);
    db().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?, ?, ?, ?)").run(publishId, plan().shortTitle, VIDEO, now);
    db().prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(publishId, publishId, publishId, now, now);
    attachVersion(db(), publishId);
    core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId, lane: publishId });
    const tab = fakeTab(page);
    const shots = [];
    const screenshot = tab.screenshot;
    tab.screenshot = async () => {
      shots.push({ path: page.path, source: page.covers[0], editClicks: page.editClicks });
      return screenshot();
    };
    const fixture = await loadAdapterWithPublishBrowser(new URL("../src/index.mjs", import.meta.url), [tab]);
    const handlers = buildHandlers([{
      ...validateAdapter(adapter),
      adapter: { ...fixture.adapter, publish(input) {
        return fixture.adapter.publish({
          ...input, copy: { title: plan().shortTitle, body: "正文" }, covers: { "3:4": COVER34 },
          fillOptions: { listTimeoutMs: 100 },
        });
      } },
    }]);
    await createRunner({ handlers }).tick();

    assert.equal(db().prepare("SELECT state FROM publish WHERE id = ?").get(publishId).state, "published");
    assert.equal(page.editClicks, 2);
    assert.equal(page.log.filter((line) => line === "click:发表").length, 1);
    const event = db().prepare("SELECT payload_json FROM event WHERE publish_id = ? AND type = 'publish.cover_not_set'").get(publishId);
    if (retrySucceeds) {
      assert.equal(event, undefined);
      assert.deepEqual(shots.map(({ path }) => path), [LIST_PATH]);
    } else {
      assert.match(JSON.parse(event.payload_json).message, /封面没设上.*被替换.*重设后.*现场截图：shipinhao-cover-failed-/);
      assert.deepEqual(shots[0], { path: new URL(CREATE).pathname, source: AUTO34, editClicks: 2 });
      assert.equal(shots[1].path, LIST_PATH);
    }
  });
}

test("ACC-cover-01 晚出现的分享卡片缺少图片路径时留下原因", async () => {
  const page = new class extends ChannelsMock {
    tick() {
      super.tick();
      if (this.uploaded && this.polls === 8) {
        this.o.ratio = "16:9";
        this.rebuild();
      }
    }
  }();
  const result = await run(page, plan({ covers: { profile: COVER34 } }));
  assert.deepEqual(page.log.filter((line) => line.startsWith("cover:")), ["cover:0:cover34.png"]);
  assert.deepEqual(result.notes, ["封面没设上：分享封面，缺少封面文件路径"]);
});

test("ACC-cover-01 视频号使用版本封面，分比例指定时优先，文件缺失仍可发表", async () => {
  const copy = { title: "视频号封面标题", body: "正文", metaJson: { cover: COVER34 } };
  const preview = await adapter.publish({ publishId: "p_cover", asset: VIDEO, copy, dryRun: true });
  assert.deepEqual(preview.target.covers, { profile: COVER34, share: COVER34 });
  const custom = { ...copy, overridesJson: { shipinhao: { cover43: COVER43 } } };
  const page = new ChannelsMock({ ratio: "16:9", descriptionOnly: true });
  const input = { publishId: "p_cover", asset: VIDEO, fillOptions: { accountId: "a_cover", listTimeoutMs: 100 } };
  const published = await adapter.publish({ ...input, copy: { ...custom, body: "正文第一行\n正文第二行" }, tab: fakeTab(page) });
  assert.equal(published.state, "published", "列表只显示完整描述时也能核对");
  assert.deepEqual(page.log.filter((l) => l.startsWith("cover:")), ["cover:0:cover34.png", "cover:1:cover43.png"]);

  const missing = new ChannelsMock();
  const result = await adapter.publish({ ...input, publishId: "p_missing_cover", copy: { ...copy, metaJson: { cover: join(tmp, "missing.png") } }, tab: fakeTab(missing) });
  assert.equal(result.state, "published");
  assert.match(result.notes[0], /封面没设上.*文件不存在/);
  assert.equal(missing.videos.length, 1);
});

test("ACC-shipinhao-02 上传完成按工厂的判定等：处理中（上传中/生成中/百分比）不算完；独立调用上限 20 分钟", async () => {
  assert.equal(UPLOAD_TIMEOUT_MS, 20 * 60e3);
  const stuck = new ChannelsMock({ stuckProcessing: true });
  await assert.rejects(run(stuck, plan(), { uploadTimeoutMs: 80 }), (e) => /视频上传完成/.test(e.message));
  assert.ok(!stuck.log.includes("click:保存草稿"), "没处理完不往下走");
  const slow = new ChannelsMock({ processingPolls: 5 });
  const progress = [];
  await run(slow, plan(), { onUploadProgress: (value) => progress.push(value) });
  assert.deepEqual(progress, [45], "从 shadow DOM 读取上传百分比并去重");
  assert.equal(slow.videos.length, 0, "填表由发表步骤另行提交");
});

test("ACC-shipinhao-02 位置、标注是平台稿参数：改位置、关掉标注都生效", async () => {
  const page = new ChannelsMock();
  await run(page, plan({ location: "深圳市", aiMark: null }));
  assert.ok(page.log.includes("place:深圳市 · 某某大厦"));
  assert.ok(!page.log.some((l) => l.startsWith("mark:")), "aiMark 关掉就不点标注");
  const p = shipinhaoParams({ metaJson: JSON.stringify({ shipinhao: { aiMark: true } }), overridesJson: JSON.stringify({ shipinhao: { location: "深圳市" } }) });
  assert.equal(p.location, "深圳市");
  assert.equal(p.aiMark, "含AI生成内容");
  assert.equal(shipinhaoParams({}).location, "不显示位置", "默认不显示位置");
  assert.equal(shipinhaoParams({}).aiMark, "含AI生成内容", "默认标注");
});

test("ACC-shipinhao-02 短标题：16 字（含空格）、标点白名单；不合规在确认前就拦下并说明", () => {
  assert.equal(checkShortTitle("三分钟看懂汇率《指南》：50%？"), "三分钟看懂汇率《指南》：50%？");
  assert.equal(checkShortTitle("一二三四五六七八九十一二三四五六"), "一二三四五六七八九十一二三四五六", "恰好 16 字可以");
  assert.throws(() => checkShortTitle("一二三四五六七八九十一二三四五六七"), (e) => e.code === "asset_invalid" && /超过 16 字.*现在是 17 字/.test(e.message));
  assert.throws(() => checkShortTitle("一二三四五六七八九十一二三 四五六"), (e) => e.code === "asset_invalid" && /空格也算/.test(e.message), "空格也算一个字：17 个");
  for (const bad of ["你好，世界", "真的吗！", "a/b", "好#话题", "（括号）"]) {
    assert.throws(() => checkShortTitle(bad), (e) => e.code === "asset_invalid" && /不允许的符号/.test(e.message), bad);
  }
  assert.throws(() => checkShortTitle("  "), (e) => e.code === "asset_invalid");
});

test("ACC-shipinhao-pub-07 短标题最少 6 个字：确认前就拦下，区分单独填的和取自作品标题", () => {
  assert.equal(MIN_SHORT_TITLE, 6);
  assert.equal(checkShortTitle("一二三四五六"), "一二三四五六", "恰好 6 个字可以");
  assert.equal(checkShortTitle("一二三四五六七八九十一二三四五六"), "一二三四五六七八九十一二三四五六", "恰好 16 个字可以");
  assert.throws(() => checkShortTitle("一二三四五"), (e) =>
    e.code === "asset_invalid"
    && /少于 6 个字/.test(e.message) && /现在是 5 字/.test(e.message)
    && /最少 6 个字/.test(e.message) && /补长.*再确认/.test(e.message)
    && !/取自作品标题/.test(e.message));
  assert.throws(() => checkShortTitle("一二三四五六七八九十一二三四五六七"), (e) => e.code === "asset_invalid" && /超过 16 字.*现在是 17 字/.test(e.message));
  assert.throws(() => checkShortTitle("  一二三四五  "), (e) => e.code === "asset_invalid" && /少于 6 个字.*现在是 5 字/.test(e.message), "去掉首尾空格后算字数");
  // 没单独填短标题、取自作品标题：提示可以在这条平台稿里另写一个短标题。
  assert.throws(() => planDraft({ title: "五个字标题", body: "b" }), (e) =>
    e.code === "asset_invalid"
    && /取自作品标题/.test(e.message) && /少于 6 个字/.test(e.message)
    && /现在是 5 字/.test(e.message) && /另写一个.*短标题/.test(e.message)
    && /补长.*再确认/.test(e.message));
  // 单独填的短标题：不说取自作品标题，提示补长后再确认。
  assert.throws(() => planDraft({ title: "合规的作品标题", body: "b", overridesJson: JSON.stringify({ shipinhao: { shortTitle: "五个字标题" } }) }), (e) =>
    e.code === "asset_invalid"
    && /少于 6 个字/.test(e.message) && /现在是 5 字/.test(e.message)
    && !/取自作品标题/.test(e.message) && /补长到最少 6 个字后再确认/.test(e.message));
  // 不替人补字或改字。
  const copy = { title: "五个字标题", body: "b" };
  assert.throws(() => planDraft(copy), (e) => e.code === "asset_invalid");
  assert.equal(copy.title, "五个字标题");
  // preflight 在确认之前就拦下，不开浏览器。
  assert.throws(() => adapter.preflight({ publishId: "p_x", copy: { title: "五个字标题", body: "b" } }), (e) => e.code === "asset_invalid" && /取自作品标题/.test(e.message));
  assert.equal(planDraft({ title: "六个字的标题", body: "b" }).shortTitle, "六个字的标题");
});

test("ACC-shipinhao-02 描述：正文加话题最多 950 字，超了在确认前拦下；没有从 YouTube 文案推导，也没有「更多：」", () => {
  const d = checkDescription({ body: "正文", tags: ["汇率", "#理财"] });
  assert.equal(d, "正文\n\n#汇率 #理财");
  assert.equal([...checkDescription({ body: "字".repeat(950) })].length, 950);
  assert.throws(() => checkDescription({ body: "字".repeat(951) }), (e) => e.code === "asset_invalid" && /超过 950 字/.test(e.message));
  assert.throws(() => checkDescription({ body: "字".repeat(940), tags: ["一二三四五六七八九十"] }), (e) => /超过 950 字/.test(e.message), "话题也算");
  assert.equal(checkDescription({ body: "", title: "只有标题" }), "只有标题");
  assert.ok(!/更多：/.test(d));
  // 短标题没写：标题本身合规才能当短标题，否则要人写。
  assert.equal(planDraft({ title: "三分钟看懂汇率", body: "b" }).shortTitle, "三分钟看懂汇率");
  assert.throws(() => planDraft({ title: "这是一个远远超过十六个字的很长很长的作品标题啊", body: "b" }), (e) => e.code === "asset_invalid");
  assert.equal(planDraft({ title: "很长很长很长很长很长很长很长很长很长很长很长很长标题", body: "b", overridesJson: JSON.stringify({ shipinhao: { shortTitle: "短一点也可以" } }) }).shortTitle, "短一点也可以");
});

test("ACC-shipinhao-02 填完逐项回读：描述被编辑器吞字、位置没选对，抛 flaky_ui 并留截图，不点发表", async () => {
  const page = new ChannelsMock({ eatDescription: true });
  await assert.rejects(run(page), (e) => e.code === "flaky_ui" && /回读对不上.*描述/.test(e.message));
  assert.ok(!page.log.includes("click:保存草稿"));

  // 经由适配器：失败带截图路径（证据在驱动的证据目录，不是写死的家目录文件）。
  const k = Date.now();
  db().prepare("INSERT INTO account (id,platform,handle,state,created_at) VALUES (?,?,?,'ok',?)").run(`a${k}`, "shipinhao", `@e${k}`, k);
  db().prepare("INSERT INTO work (id,title,asset_path,created_at) VALUES (?,?,?,?)").run(`w${k}`, "回读", VIDEO, k);
  db().prepare("INSERT INTO publish (id,work_id,account_id,mode,visibility,state,created_at,updated_at) VALUES (?,?,?,'draft','public','draft_running',?,?)").run(`p${k}`, `w${k}`, `a${k}`, k, k);
  const bad = new ChannelsMock({ eatDescription: true });
  await assert.rejects(
    adapter.publish({ publishId: `p${k}`, asset: VIDEO, copy: { title: "回读测试标题", body: "正文", tags: [] }, tab: fakeTab(bad), fillOptions: { listTimeoutMs: 50 } }),
    (e) => e.code === "flaky_ui" && /页面截图：/.test(e.message) && e.evidence && !e.message.includes("channels-error.png"),
  );
});

const publishMock = (page, publishId, extra = {}) => adapter.publish({
  publishId, asset: VIDEO, copy: { title: plan().shortTitle, body: "正文" }, tab: fakeTab(page),
  fillOptions: { accountId: "sph_publish", listTimeoutMs: 35 }, ...extra,
});

test("ACC-aigc-06 视频号提交逐条选择，勾选时保留自定义标注文案", async () => {
  for (const [ai_label, aiMark, expected] of [
    [false, "含虚构内容", null],
    [true, "含虚构内容", "含虚构内容"],
    [true, false, "含AI生成内容"],
  ]) {
    const page = new ChannelsMock();
    const result = await publishMock(page, `pub_ai_${ai_label}_${aiMark}`, {
      copy: { title: plan().shortTitle, body: "正文", metaJson: { ai_generated: !ai_label }, overridesJson: { ai_label, shipinhao: { aiMark } } },
    });
    assert.equal(result.state, "published");
    assert.deepEqual(page.log.filter((line) => line.startsWith("mark:")), expected ? [`mark:${expected}`] : []);
  }
});

for (const [outcome, message] of [
  ["missing", /等不到视频列表/],
  ["list-error", /等不到视频列表/],
  ["stay", /等不到视频列表/],
  ["dialog", /未知对话框：需要补充发表声明/],
  ["login", /视频号登录过期了，请重新扫码/],
]) {
  test(`ACC-shipinhao-pub-02 点完发表：${outcome} 落结果待确认，并留证据`, async () => {
    const page = new ChannelsMock({ publishOutcome: outcome, listError: outcome === "list-error" ? 4321 : 0, videos: [
      { shortTitle: plan().shortTitle, publishedAt: Date.now() - 60e3 },
    ] });
    await assert.rejects(publishMock(page, `pub_${outcome}`), (e) => {
      assert.equal(e.code, "result_unconfirmed");
      assert.match(e.message, /视频号助手「内容管理 → 视频」/);
      assert.match(e.message, message);
      assert.equal(e.loginExpired === true, outcome === "login");
      assert.equal(readFileSync(e.evidence, "utf8"), "png");
      return true;
    });
    assert.equal(page.log.filter((l) => l === "click:发表").length, 1);
    assert.ok(!page.log.includes("click:继续发表"));
    assert.ok(!page.log.includes("click:保存草稿"));
  });
}

test("ACC-shipinhao-pub-03 点击后连接断开，下一次运行在上传前被账本拦下", async () => {
  const page = new ChannelsMock({ publishOutcome: "stay" });
  const tab = fakeTab(page);
  const click = tab.click;
  tab.click = async (...args) => {
    await click(...args);
    if (page.log.includes("click:发表")) throw new Error("浏览器连接已断开");
  };
  await assert.rejects(publishMock(page, "pub_interrupted", { tab }), { code: "result_unconfirmed" });
  assert.equal(page.log.filter((l) => l === "click:发表").length, 1);

  const reopened = new ChannelsMock();
  await assert.rejects(publishMock(reopened, "pub_interrupted"), { code: "result_unconfirmed" });
  assert.deepEqual(reopened.log, []);
  adapter.clearPublishClick("pub_interrupted");
  assert.equal((await publishMock(reopened, "pub_interrupted")).state, "published");
});

test("ACC-shipinhao-pub-03 找不到可用发表按钮时不记账，可以重试", async () => {
  const page = new ChannelsMock({ disabledPublish: true });
  await assert.rejects(publishMock(page, "pub_disabled"), { code: "flaky_ui" });
  assert.ok(!page.log.includes("click:发表"));
  assert.equal(adapter.publishClickError("pub_disabled"), null);
  assert.equal((await publishMock(new ChannelsMock(), "pub_disabled")).state, "published");
});

test("ACC-shipinhao-02 preflight：短标题不合规在确认之前就抛 asset_invalid，不开浏览器", () => {
  assert.throws(() => adapter.preflight({ publishId: "p_x", copy: { title: "合规的作品标题", body: "b", overridesJson: JSON.stringify({ shipinhao: { shortTitle: "这个短标题其实有一点点长超过了十六个字" } }) } }), (e) => e.code === "asset_invalid");
  assert.equal(adapter.preflight({ publishId: "p_x", copy: { title: "合规的作品标题", body: "b" } }).shortTitle, "合规的作品标题");
});

// ---------------------------------------------------------------- ACC-shipinhao-03 登录检查

test("ACC-shipinhao-03 check：打开只读页面；二维码页 = 过期，人话「视频号登录过期了，请重新扫码」，不是找不到元素", async () => {
  const ok = await adapter.check({ accountId: "acc_ok", tab: fakeTab(new ChannelsMock({ loggedIn: true })) });
  assert.deepEqual(ok, { state: "ok" });
  const page = new ChannelsMock({ loggedIn: false });
  const expired = await adapter.check({ accountId: "acc_expired", tab: fakeTab(page) });
  assert.equal(expired.state, "expired");
  assert.equal(expired.detail, "视频号登录过期了，请重新扫码");
  assert.deepEqual(page.log, ["goto:/platform"], "只打开了首页这一个只读页面");
});

test("ACC-shipinhao-03 发布一开始就落到二维码页：抛 auth，人话同上", async () => {
  await assert.rejects(run(new ChannelsMock({ loggedIn: false })), (e) => e.code === "auth" && e.message === "视频号登录过期了，请重新扫码");
});

test("ACC-shipinhao-03 发布途中登录掉了（上传后被送去二维码页）：同样抛 auth，不报成找不到元素", async () => {
  const page = new ChannelsMock({ expireAfterUpload: true, processingPolls: 9 });
  await assert.rejects(run(page), (e) => e.code === "auth" && /请重新扫码/.test(e.message));
  assert.ok(!page.log.includes("click:保存草稿"));
  // 填表中途掉线（元素已经找不到）也算 auth。
  const mid = new ChannelsMock({ processingPolls: 0 });
  const tab = fakeTab(mid);
  const realClick = tab.click;
  let n = 0;
  tab.click = async (p) => { if (++n === 2) { mid.path = "/login.html"; mid.rebuild(); } return realClick(p); };
  await assert.rejects(fillDraft(tab, plan(), { listTimeoutMs: 50 }), (e) => e.code === "auth");
});

// ---------------------------------------------------------------- ACC-shipinhao-06 网页扫码

test("ACC-account-12 / ACC-shipinhao-06 扫码：先清旧登录 → 出码 → 已扫 → 确认成功", async () => {
  const page = new ChannelsMock({ loggedIn: true });
  page.loginPhase = "ok";
  const tab = fakeTab(page);
  const tabFor = async () => ({ tab, ownsBrowser: false });
  const start = await startQrLogin({ accountId: "acc_qr1", tabFor });
  assert.deepEqual(page.log.slice(0, 2), ["clearSiteCookies:weixin.qq.com", "goto:/login.html"]);
  assert.equal(start.state, "waiting");
  assert.match(start.qr, /^data:image\/png;base64,QR1/);
  assert.equal((await qrLoginStatus({ accountId: "acc_qr1" })).state, "waiting");
  page.scan();
  assert.equal((await qrLoginStatus({ accountId: "acc_qr1" })).state, "scanned");
  page.confirm();
  const done = await qrLoginStatus({ accountId: "acc_qr1" });
  assert.equal(done.state, "ok");
  assert.equal(done.persisted, true);
  assert.equal(tab.closed, true, "收尾关掉自己开的标签");
  assert.equal((await qrLoginStatus({ accountId: "acc_qr1" })).state, "idle", "会话结束后不再读旧页面");
});

test("ACC-shipinhao-06 二维码过期 → 换一个：新码和旧码不一样", async () => {
  const page = new ChannelsMock({ loggedIn: false });
  const tabFor = async () => ({ tab: fakeTab(page), ownsBrowser: false });
  const first = await startQrLogin({ accountId: "acc_qr2", tabFor });
  page.expireQr();
  const st = await qrLoginStatus({ accountId: "acc_qr2" });
  assert.equal(st.state, "expired");
  page.loginPhase = "waiting";
  page.rebuild();
  assert.equal((await qrLoginStatus({ accountId: "acc_qr2" })).state, "expired", "不会重新显示旧码");
  page.refreshQr();
  const next = await qrLoginStatus({ accountId: "acc_qr2" });
  assert.equal(next.state, "waiting");
  assert.notEqual(next.qr, first.qr);
  assert.equal(next.refreshed, true);
});

test("ACC-shipinhao-07 取不到码时给超时提示和失败事件", async () => {
  const page = new ChannelsMock({ loggedIn: false });
  const tab = fakeTab(page);
  tab.evalFrame = async () => null;
  tab.screenshot = async () => assert.fail("没有找到二维码图片时不能截图");
  const failures = [];
  const r = await startQrLogin({
    accountId: "acc_qr3", tabFor: async () => ({ tab, ownsBrowser: false }),
    qrTimeoutMs: 60, onFailure: (failure) => failures.push(failure),
  });
  assert.equal(r.state, "failed");
  assert.equal(r.reason, "qr_timeout");
  assert.equal(r.qr, undefined);
  assert.match(r.note, /二维码没加载出来.*重试.*打开登录窗口/);
  assert.deepEqual(failures, [{ error_code: "qr_timeout", note: r.note }]);
  assert.equal(tab.closed, true);
});

test("ACC-shipinhao-03 主文档或 shadow root 有视频号 ID 就认出首页", async () => {
  for (const homeId of ["document", "shadow"]) {
    const tab = fakeTab(new ChannelsMock({ homeId }));
    assert.deepEqual(await adapter.check({ accountId: "acc_check", tab }), { state: "ok" });
    const window = await qrLoginStatus({ accountId: "acc_check", windowTab: tab });
    assert.equal(window.state, "ok");
    assert.equal(window.finish, "window");
  }
  const tab = fakeTab(new ChannelsMock({ homeId: "missing" }), { hooks: { maxWait: 12 } });
  await assert.rejects(adapter.check({ accountId: "acc_check", tab }), { code: "flaky_ui" });
  assert.equal((await qrLoginStatus({ accountId: "acc_check", windowTab: tab })).state, "pending");
});

test("ACC-shipinhao-06 10 分钟没人扫：会话作废，按过期处理", async () => {
  const page = new ChannelsMock({ loggedIn: false });
  await startQrLogin({ accountId: "acc_qr4", tabFor: async () => ({ tab: fakeTab(page), ownsBrowser: false }) });
  const real = Date.now;
  Date.now = () => real() + QR_SESSION_MS + 1000;
  try {
    assert.equal((await qrLoginStatus({ accountId: "acc_qr4" })).state, "expired");
  } finally {
    Date.now = real;
  }
});

for (const stage of ["beforePress", "afterPress"]) {
  test(`ACC-pubowner-02 视频号在 ${stage} 收回租约，旧任务最多点一次`, async () => {
    const publishId = `pub_owner_${stage}`;
    const accountId = `acc_owner_${stage}`;
    const at = Date.now();
    db().prepare("INSERT INTO account (id, platform, handle, created_at) VALUES (?, 'shipinhao', ?, ?)").run(accountId, accountId, at);
    db().prepare("INSERT INTO work (id, title, asset_path, created_at) VALUES (?, ?, ?, ?)").run(publishId, plan().shortTitle, VIDEO, at);
    db().prepare("INSERT INTO publish (id, work_id, account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(publishId, publishId, accountId, at, at);
    attachVersion(db(), publishId);
    const runId = core.enqueue({ kind: "publish", targetType: "publish", targetId: publishId, lane: accountId });
    let now = at;
    const first = new ChannelsMock();
    const tab = fakeTab(first);
    const nextTab = fakeTab(new ChannelsMock());
    const fixtureBrowser = await loadAdapterWithPublishBrowser(new URL("../src/index.mjs", import.meta.url), [tab, nextTab]);
    const click = tab.click;
    let replacement;
    let oldAdapter;
    let calls = 0;
    const handlers = buildHandlers([{
      ...validateAdapter(adapter),
      adapter: { ...fixtureBrowser.adapter, publish(input) {
        calls++;
        assert.equal(calls, 1, "已有点击记录时重领不能进入浏览器");
        oldAdapter = fixtureBrowser.adapter.publish({
          ...input, copy: { title: plan().shortTitle, body: "正文" }, fillOptions: { listTimeoutMs: 35 },
        });
        return oldAdapter;
      } },
    }]);
    const reclaimer = createRunner({ now: () => now, handlers });
    const reclaim = async () => {
      now = db().prepare("SELECT lease_until FROM run WHERE id=?").get(runId).lease_until;
      if (stage === "afterPress") assert.equal(adapter.publishClickError(publishId)?.code, "result_unconfirmed");
      await reclaimer.sweep();
      if (stage === "afterPress") assert.equal(await reclaimer.tick(), 1);
      else {
        replacement = reclaimer.claim();
        await fixtureBrowser.openTab({ accountId });
        await runner.sweep();
      }
    };
    tab.click = async (point, options) => {
      if (first.hitAt(...point)?.innerText.trim() === "发表") {
        if (stage === "beforePress") await reclaim();
        await click(point, options);
        if (stage === "afterPress") await reclaim();
      } else await click(point, options);
    };
    const runner = createRunner({ now: () => now, handlers });
    await runner.tick();
    assert.equal(calls, 1);
    assert.equal(first.log.filter((line) => line === "click:发表").length, Number(stage === "afterPress"),
      db().prepare("SELECT last_error FROM run WHERE id=?").get(runId).last_error ?? first.log.join("\n"));
    if (stage === "afterPress") assert.equal(core.open().prepare("SELECT error_code FROM publish WHERE id=?").get(publishId).error_code, "result_unconfirmed");
    else {
      assert.equal(replacement?.id, runId);
      await assert.rejects(oldAdapter, /发布任务已被收回/);
      assert.equal(adapter.publishClickError(publishId), null);
      assert.equal(fixtureBrowser.browser.accountCloses, 0);
      assert.equal(tab.closed, true);
      assert.equal(nextTab.closed, false);
      await nextTab.goto(CREATE);
      assert.match(await nextTab.url(), /\/platform\/post\/create/);
    }
  });
}

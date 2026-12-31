import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-ai-label-"));
const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { aiLabelOf } = await import("../src/plan-rules.mjs");
const { createRunner } = await import("../src/runner.mjs");

core.migrate();
const supported = ["youtube", "tiktok-api", "tiktok", "shipinhao"];
const unsupported = ["douyin", "xiaohongshu", "bilibili"];

test("ACC-aigc-06 只读逐条选择、视频号旧配置和作品缺省值", () => {
  for (const platform of supported) {
    assert.equal(aiLabelOf(platform), true);
    assert.equal(aiLabelOf(platform, { workMeta: '{"ai_generated":false}', versionMeta: { ai_generated: true }, overrides: { ai_generated: true } }), false);
    assert.equal(aiLabelOf(platform, { overrides: '{"ai_label":false}' }), false);
    assert.equal(aiLabelOf(platform, { overrides: { ai_label: true }, workMeta: { ai_generated: false } }), true);
  }
  for (const aiMark of [false, true, "", "含虚构内容"]) {
    assert.equal(aiLabelOf("shipinhao", { overrides: { shipinhao: { aiMark } }, workMeta: { ai_generated: false } }), Boolean(aiMark));
  }
  assert.equal(aiLabelOf("shipinhao", { overrides: { ai_label: false, shipinhao: { aiMark: "含虚构内容" } } }), false);
  assert.equal(aiLabelOf("shipinhao", { overrides: { ai_label: true, shipinhao: { aiMark: false } } }), true);
});

let n = 0;
function fixture(platforms, { relay, ai_generated } = {}) {
  const key = `ai-${++n}`;
  const groupId = store.addGroup({ name: key }).id;
  const accounts = Object.fromEntries(platforms.map((platform) => [platform, store.addAccount({ platform, handle: key, groupId }).id]));
  const manifest = (asset, generated) => ({
    title: "标注测试作品", source: key, ai_generated: generated,
    cuts: [{ title: "标注测试成片", versions: [{ language: "zh", asset, meta: { deliveryPlatforms: platforms } }] }],
  });
  const relayOptions = relay ? { relay: true, deliveryKey: key, relayScope: "test", relayTargetIds: () => new Set(Object.values(accounts)) } : undefined;
  const receive = (asset, generated) => store.upsertWork(manifest(asset, generated), relayOptions);
  const { id: workId, cutIds: [cutId] } = receive(`/tmp/${key}.mp4`, ai_generated);
  const at = Date.now() + 3600e3;
  const ids = Object.fromEntries(platforms.map((platform) => [
    platform, store.createPublish({ workId, cutId, accountId: accounts[platform], scheduledAt: at, timeSource: "user" }).id,
  ]));
  const cut = () => store.showWork(workId).cuts[0];
  const draft = (platform) => cut().publishes.find((p) => p.id === ids[platform]);
  const args = (platform, ai_label) => ({ cutId, rev: cut().rev, platforms: { [ids[platform]]: { ai_label } } });
  return { key, workId, cutId, ids, cut, draft, args, receive };
}

test("ACC-aigc-06 开关往返、回执丢失重放和重交保留逐条选择", () => {
  const f = fixture(["youtube", "shipinhao"], { relay: true });
  assert.equal(f.draft("youtube").aiLabel, true);
  for (const aiLabel of [true, false, true]) {
    const request = f.args("youtube", aiLabel);
    const result = store.editCut(request);
    assert.equal(result.rev, request.rev + 1);
    assert.deepEqual(store.editCut(request), result, "相同的请求重新拿到原回执");
    assert.throws(() => store.editCut({ ...request, platforms: { [f.ids.youtube]: { ai_label: !aiLabel } } }), { code: "E_REV_CONFLICT" });
    assert.equal(f.cut().rev, result.rev);
    assert.equal(f.draft("youtube").aiLabel, aiLabel);
  }
  const { id } = f.receive(`/tmp/${f.key}-replacement.mp4`, false);
  assert.equal(id, f.workId);
  assert.equal(f.draft("youtube").aiLabel, true);
  assert.equal(f.draft("shipinhao").aiLabel, false, "没选过的稿跟随重交后的作品缺省");
  assert.equal(JSON.parse(store.getPublish(f.ids.youtube).overrides_json).ai_label, true);
});

test("ACC-aigc-06 不支持的三种平台返回 null，混合提交整次拒绝", () => {
  const f = fixture(["youtube", ...unsupported]);
  for (const platform of unsupported) {
    assert.equal(f.draft(platform).aiLabel, null);
    assert.equal(f.draft(platform).aiLabelEditable, false);
    const request = f.args(platform, false);
    request.platforms[f.ids.youtube] = { ai_label: false };
    assert.throws(() => store.editCut(request), { code: "ai_label_unsupported", message: /不支持标注/ });
    assert.equal(f.cut().rev, request.rev);
    assert.equal(f.draft("youtube").aiLabel, true);
  }
  assert.throws(() => store.editCut(f.args("youtube", "false")), { code: "invalid_ai_label" });
});

test("ACC-aigc-06 先读到已确认稿，领取后回写时整次拒绝", () => {
  const f = fixture(["youtube", "tiktok", "shipinhao"]);
  for (const platform of ["youtube", "tiktok"]) {
    const id = f.ids[platform];
    store.approvePublishes({ publishId: id });
    const before = store.getPublish(id);
    const result = store.editCut(f.args(platform, false));
    const after = store.getPublish(id);
    assert.equal(result.publishes[0].aiLabel, false);
    assert.deepEqual([after.state, after.scheduled_at], [before.state, before.scheduled_at]);
    const request = f.args(platform, true);
    request.platforms[f.ids.shipinhao] = { ai_label: false };
    const lanes = core.open().prepare("SELECT id FROM account WHERE id <> ?").all(before.account_id).map(({ id }) => id);
    const claim = createRunner({ now: () => before.scheduled_at + 1, heldLanes: () => lanes }).claim();
    assert.equal(claim?.target_id, id);
    assert.equal(store.getPublish(id).state, "queued", "领取先改任务，平台稿仍在队列中");
    assert.throws(() => store.editCut(request), { code: "publish_started" });
    assert.equal(f.cut().rev, request.rev);
    assert.equal(f.draft(platform).aiLabel, false);
    assert.equal(f.draft("shipinhao").aiLabel, true);
    core.transitionPublish(id, "auto_running");
    assert.throws(() => store.editCut(request), { code: "ai_label_not_editable" });
    core.transitionPublish(id, "published");
    assert.throws(() => store.editCut(request), { code: "ai_label_not_editable" });
  }
});

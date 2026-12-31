// 改时间按平台规则校验（#151，ACC-v2-confirm-06）。只用 fixture，不碰任何真实账号或平台。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HIFABU_HOME = mkdtempSync(join(tmpdir(), "vk-plan-rules-"));

const core = await import("../src/index.mjs");
const store = await import("../src/store.mjs");
const { createCoreHandlers } = await import("../src/handlers.mjs");
const { planRules, DEFAULT_PLAN_RULES, violationAt, nearestAvailable } = await import("../src/schedule-rules.mjs");
const { updateConfig } = await import("../src/config.mjs");
const enforceTenMinuteGap = (t) => {
  updateConfig({ plan: { rules: { default: { min_gap_minutes: 10 } } } });
  t.after(() => updateConfig({ plan: { rules: { default: { min_gap_minutes: null } } } }));
};

const enforceTenItemCap = (t) => {
  updateConfig({ plan: { rules: { default: { daily_cap: 10 } } } });
  t.after(() => updateConfig({ plan: { rules: { default: { daily_cap: null } } } }));
};

const h = createCoreHandlers({ adapters: [{ platform: "tiktok" }, { platform: "bilibili" }], log: () => {} });
const MIN = 60e3;
const H = 3600e3;
let seq = 0;

before(() => core.migrate());

/** 一个账号 + 若干已排好时间的平台稿 + 一条待改的平台稿。 */
function account(platform = "tiktok") {
  const groupId = store.addGroup({ name: `规则组 ${++seq}` }).id;
  return { platform, accountId: store.addAccount({ platform, handle: `@r${seq}`, groupId }).id };
}
function pub(accountId, scheduledAt) {
  const work = store.createWork({ title: `作品 ${++seq}`, assetPath: "/tmp/a.mp4" });
  return store.createPublish({ timeSource: "user", workId: work.id, accountId, scheduledAt }).id;
}
/** 明天 00:00 本地时间，用来让「一天」的边界可控。 */
const tomorrow = () => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
};
const rulesOf = (platform) => planRules(platform);
const edit = (publishId, at) => h["publish.edit"]({ publishId, at });

test("ACC-limit-01 默认每日不限、强制间隔不限、系统建议错开 10 分钟", () => {
  assert.deepEqual({ ...DEFAULT_PLAN_RULES }, { daily_cap: null, min_gap_minutes: 10 });
  for (const p of ["tiktok", "bilibili", "xiaohongshu"]) {
    const r = rulesOf(p);
    assert.equal(r.dailyCap, null);
    assert.equal(r.minGapMs, 0);
    assert.equal(planRules(p, undefined, { suggested: true }).minGapMs, 10 * MIN);
  }
});

test("ACC-user-time-05 间隔按平台、别名、默认依次读取，显式 0 生效，每日上限仍拒绝 0", () => {
  const rules = { default: { daily_cap: 4, min_gap_minutes: 10 }, platforms: {
    tiktok: { daily_cap: 3, min_gap_minutes: 20 },
    "tiktok-api": { daily_cap: 0, min_gap_minutes: 0 },
  } };
  const config = { plan: { rules } };
  for (const suggested of [false, true]) {
    assert.deepEqual(planRules("tiktok-api", config, { suggested }), { dailyCap: 3, minGapMinutes: 0, minGapMs: 0 });
    assert.equal(planRules("tiktok", config, { suggested }).minGapMinutes, 20);
    assert.equal(planRules("bilibili", config, { suggested }).minGapMinutes, 10);
  }
  rules.platforms["tiktok-api"].min_gap_minutes = -1;
  assert.equal(planRules("tiktok-api", config).minGapMinutes, 20);
  rules.platforms.tiktok.min_gap_minutes = "20";
  assert.equal(planRules("tiktok-api", config).minGapMinutes, 10);
});

test("ACC-limit-01 只拦配置了 3 条上限的平台，第 4 条有原因和建议", (t) => {
  const now = new Date(2030, 0, 20, 9).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  updateConfig({ plan: { rules: { platforms: { bilibili: { daily_cap: 3 }, tiktok: { daily_cap: 0 } } } } });
  t.after(() => updateConfig({ plan: { rules: { platforms: { bilibili: null, tiktok: null } } } }));
  for (const platform of ["bilibili", "tiktok"]) {
    const { accountId } = account(platform);
    const ids = Array.from({ length: 4 }, () => pub(accountId, now + H));
    for (const id of ids.slice(0, 3)) h["publish.approve"]({ publishId: id });
    if (platform === "bilibili") {
      assert.throws(() => h["publish.approve"]({ publishId: ids[3] }), {
        code: "plan_daily_cap",
        message: /每日上限 3 条.*最早/,
        suggestedAt: new Date(2030, 0, 21).getTime(),
      });
      assert.equal(store.getPublish(ids[3]).state, "pending_confirm");
    } else {
      assert.equal(h["publish.approve"]({ publishId: ids[3] }).approved[0].scheduledAt, now + H);
    }
  }
});

test("ACC-confirm-fb-11：现在发和预约发都忽略待确认稿，确认后才占最小间隔", (t) => {
  enforceTenMinuteGap(t);
  const now = new Date(2026, 10, 29, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [when, at] of [["now", now], ["scheduled", now + H]]) {
    const { accountId } = account("bilibili");
    const first = pub(accountId, at + MIN);
    const second = pub(accountId, at + 5 * MIN);

    const approved = h["publish.approve"]({ publishId: first, when }).approved[0];
    assert.equal(approved.state, "queued");
    assert.ok(approved.runId);
    assert.equal(approved.scheduledAt, when === "now" ? now : at + MIN);
    const nextAt = approved.scheduledAt + 10 * MIN;
    assert.throws(() => h["publish.approve"]({ publishId: second, when }), {
      code: "plan_min_gap",
      message: /要隔 10 分钟。最早/,
      suggestedAt: nextAt,
    });
    const pending = store.getPublish(second);
    assert.equal(pending.state, "pending_confirm");
    assert.equal(pending.scheduled_at, at + 5 * MIN);

    const batch = h["publish.approve"]({ cutId: pending.cut_id, when });
    assert.equal(batch.approved.length, 0);
    assert.equal(batch.held[0].publishId, second);
    assert.equal(batch.held[0].code, "plan_min_gap");
    assert.equal(batch.held[0].nextAt, nextAt);
  }
});

test("ACC-confirm-fb-11：现在发和预约发的每日上限只统计已确认的时段", (t) => {
  const now = new Date(2026, 10, 29, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now });
  updateConfig({ plan: { rules: { platforms: { bilibili: { daily_cap: 1 } } } } });
  try {
    for (const [when, at] of [["now", now], ["scheduled", now + H]]) {
      const { accountId } = account("bilibili");
      const first = pub(accountId, at);
      const second = pub(accountId, at + H);
      assert.equal(h["publish.approve"]({ publishId: first, when }).approved[0].state, "queued");

      if (when === "now") t.mock.timers.setTime(now + H);
      assert.throws(() => h["publish.approve"]({ publishId: second, when }), {
        code: "plan_daily_cap",
        message: /每日上限 1 条.*最早/,
        suggestedAt: new Date(2026, 10, 30).getTime(),
      });
      assert.equal(store.getPublish(second).state, "pending_confirm");
    }
  } finally {
    updateConfig({ plan: { rules: { platforms: { bilibili: null } } } });
  }
});

test("间隔不足被拒，建议时间满足两条规则", (t) => {
  enforceTenMinuteGap(t);
  const { accountId } = account();
  const base = tomorrow() + 12 * H;
  pub(accountId, base);
  const mine = pub(accountId, base + 5 * H);
  const want = base + 3 * MIN;
  let err;
  try {
    edit(mine, want);
  } catch (e) {
    err = e;
  }
  assert.ok(err, "应该拒绝");
  assert.match(err.message, /最小间隔 10 分钟/);
  assert.match(err.message, /最近的可用时间/);
  assert.equal(err.code, "plan_min_gap");
  assert.equal(err.suggestedAt, base + 10 * MIN, "离想要的时间最近的合规点");
  assert.equal(violationAt(err.suggestedAt, [base], rulesOf("tiktok")), null);
  assert.equal(store.getPublish(mine).scheduled_at, base + 5 * H, "被拒就不改");
  // 建议时间本身能改成功。
  assert.equal(edit(mine, err.suggestedAt).scheduledAt, err.suggestedAt);
  // 刚好 10 分钟算合规。
  const other = pub(accountId, base + 8 * H);
  assert.equal(edit(other, base + 20 * MIN).scheduledAt, base + 20 * MIN);
});

test("超每日上限被拒，建议时间满足两条规则（且不在已满的那天）", (t) => {
  enforceTenItemCap(t);
  const { accountId } = account();
  const day = tomorrow() + 24 * H; // 后天
  const dayStart = new Date(day).setHours(0, 0, 0, 0);
  const taken = [];
  for (let i = 0; i < 10; i++) {
    taken.push(dayStart + (8 + i) * H); // 8:00…17:00，每小时一条，共 10 条
    pub(accountId, taken.at(-1));
  }
  const mine = pub(accountId, dayStart + 3 * 24 * H);
  const want = dayStart + 20 * H; // 当天 20:00：间隔没问题，但第 11 条
  let err;
  try {
    edit(mine, want);
  } catch (e) {
    err = e;
  }
  assert.ok(err, "第 11 条应该被拒");
  assert.match(err.message, /每日上限 10 条/);
  assert.equal(err.code, "plan_daily_cap");
  const s = err.suggestedAt;
  assert.ok(s > Date.now());
  assert.equal(violationAt(s, taken, rulesOf("tiktok")), null, "建议时间同时满足两条规则");
  assert.ok(s < dayStart || s >= dayStart + 24 * H, "不在已满的那天");
  // 最近：前一天最后一刻(23:59:59.999)离 20:00 是 4 小时，后一天 00:00 也是 4 小时，取晚的。
  assert.equal(s, dayStart + 24 * H);
  assert.equal(edit(mine, s).scheduledAt, s);
});

test("自己不占名额：已满的一天里，把自己挪到同一天合规的位置没问题", (t) => {
  enforceTenItemCap(t);
  const { accountId } = account();
  const dayStart = tomorrow() + 3 * 24 * H;
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(pub(accountId, dayStart + (8 + i) * H));
  assert.equal(edit(ids[0], dayStart + 20 * H).scheduledAt, dayStart + 20 * H);
});

test("先不发、已取消的不占名额；不同账号互不影响", (t) => {
  enforceTenMinuteGap(t);
  const a = account();
  const b = account();
  const base = tomorrow() + 14 * H;
  const skipped = pub(a.accountId, base);
  core.transitionPublish(skipped, "skipped", { reason: "test" });
  const mine = pub(a.accountId, base + 3 * H);
  assert.equal(edit(mine, base + MIN).scheduledAt, base + MIN, "先不发那条不占名额");
  const mate = pub(a.accountId, base + 5 * H);
  assert.throws(() => edit(mate, base + 2 * MIN), /最小间隔/, "待确认的占名额");
  pub(b.accountId, base);
  const bMine = pub(b.accountId, base + 4 * H);
  assert.throws(() => edit(bMine, base + MIN), /最小间隔/);
  assert.equal(edit(pub(account().accountId, base + 6 * H), base).scheduledAt, base, "换一个账号不受影响");
});

test("按平台覆盖：config 里改了就用改后的数，没改的平台仍是默认", () => {
  updateConfig({ plan: { rules: { platforms: { bilibili: { min_gap_minutes: 60, daily_cap: 2 } } } } });
  try {
    assert.equal(rulesOf("bilibili").minGapMs, 60 * MIN);
    assert.equal(rulesOf("bilibili").dailyCap, 2);
    assert.equal(rulesOf("tiktok").dailyCap, null);
    const { accountId } = account("bilibili");
    const base = tomorrow() + 10 * H;
    pub(accountId, base);
    const mine = pub(accountId, base + 6 * H);
    let err;
    try {
      edit(mine, base + 30 * MIN);
    } catch (e) {
      err = e;
    }
    assert.equal(err.suggestedAt, base + 60 * MIN);
    // 间隔的 0 生效；每日上限的非法值仍回退。
    updateConfig({ plan: { rules: { platforms: { bilibili: { min_gap_minutes: 0, daily_cap: "x" } } } } });
    assert.equal(rulesOf("bilibili").minGapMs, 0);
    assert.equal(planRules("bilibili", undefined, { suggested: true }).minGapMs, 0);
    assert.equal(rulesOf("bilibili").dailyCap, null);
  } finally {
    updateConfig({ plan: { rules: { platforms: { bilibili: null } } } });
  }
});

test("只改标题、过去的时间、已确认的平台稿：原有行为不变", () => {
  const { accountId } = account();
  const id = pub(accountId, tomorrow() + 9 * H);
  assert.equal(h["publish.edit"]({ publishId: id, title: "新标题" }).title, "新标题");
  assert.throws(() => edit(id, Date.now() - 1000), /过去的时间/);
  h["publish.approve"]({ publishId: id });
  assert.throws(() => edit(id, tomorrow() + 11 * H), /不在等待确认/);
});

test("nearestAvailable：纯函数在多条夹击下找到合规点", (t) => {
  enforceTenMinuteGap(t);
  const rules = rulesOf("tiktok");
  const base = tomorrow() + 12 * H;
  const taken = [base, base + 15 * MIN, base + 30 * MIN]; // 每 15 分钟一条，中间只剩 5 分钟缝，放不下
  const s = nearestAvailable(base + 16 * MIN, taken, rules, Date.now());
  assert.equal(violationAt(s, taken, rules), null);
  assert.equal(s, base + 40 * MIN, "夹缝放不下，落到最后一条之后 10 分钟");
});

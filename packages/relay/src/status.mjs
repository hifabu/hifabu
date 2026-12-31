import { copyLabel, copyPlatformOf } from "../../core/src/plan-rules.mjs";
import { deliveryTitle } from "./delivery-v1.mjs";

export const MIN_FREE_BYTES = 2 * 1024 ** 3;
export const RETENTION_MS = 7 * 864e5;

// ADR-0003 §3 的实测基线（字节/秒）；有较新的上传或发布机下载样本时优先用实测样本。
export const BASELINE_TRANSFER = { uploadBytesPerSecond: 1.1e6, downloadBytesPerSecond: 0.11e6 };
const OFFLINE_AFTER_MS = 6 * 3600e3;
const PROGRESS_STALE_MS = 120e3;

export function transferSeconds(bytes, bytesPerSecond) {
  return Math.ceil(Math.max(0, bytes) / bytesPerSecond);
}

export const formatBytes = (bytes) => `${(bytes / 1024 ** 2).toFixed(1)}MB`;
export const formatDuration = (seconds) => seconds >= 3600
  ? `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分钟`
  : seconds >= 60 ? `${Math.ceil(seconds / 60)} 分钟` : `${seconds} 秒`;

export function deliveryProgress(bytes, totalBytes, bytesPerSecond) {
  return {
    bytes, totalBytes, bytesPerSecond,
    percent: totalBytes ? Math.floor(100 * bytes / totalBytes) : 0,
    etaSeconds: transferSeconds(totalBytes - bytes, bytesPerSecond),
  };
}

export const waitsForPublisherSetup = (code) =>
  ["delivery_group_missing", "delivery_group_empty", "delivery_plan_row_missing"].includes(code);

export const publisherSetupMessage = (reason) => `发布机上还差一步：${reason}，在发布机处理好后会自动收下`;

/** 这一期的作品在发布机上整个删过：投递留在发布机，定时拉取和手动重试都不会把它收下。 */
export const WORK_DELETED_DELIVERY = "delivery_work_deleted";
export const deletedDeliveryQuestion = "这一期你删过，要重新收下吗";
export const supersededDelivery = {
  state: "failed",
  errorCode: "delivery_superseded",
  reason: "这次投递已被同一期的新投递替代",
};
export const waitsOnPublisher = (code) => code === WORK_DELETED_DELIVERY || waitsForPublisherSetup(code);
export const publisherWaitingMessage = (code, reason) => code === WORK_DELETED_DELIVERY
  ? "这一期在发布机上删过，等发布机确认要不要重新收下" : publisherSetupMessage(reason);

export const publisherDeclined = {
  errorCode: "publisher_declined",
  reason: "发布机选了不收这一期",
  nextStep: "需要的话重新交一次",
};

export const deletedDeliveryDeclined = { ...publisherDeclined, reason: "发布机上已删除" };

export const deletedWorkMessage = "发布机上已删除，需要的话重新交一次";
export const deletedDraftMessage = "这条平台稿已在发布机删除，重新交付不会恢复";
export const deletedPublishedMessage = "已发布，发布机上已删除";
const wasPublished = (state) => state === "published" || state === "published_limited";

export function deletedDeliveryReceipt(row) {
  const published = wasPublished(row.state);
  return { ...row, state: published ? row.state : "canceled", deleted: true,
    reason: published ? deletedPublishedMessage : deletedDraftMessage };
}

/** Keep the original delivery and project only irreversible deletions onto its receipt. */
export function withDeliveryDeletion(summary, { workDeleted, deletedStates }) {
  if (!workDeleted && !deletedStates.size) return summary;
  const deleted = new Map();
  const isDeleted = ({ publishId }) => deletedStates.has(publishId);
  const mark = (row) => {
    if (!isDeleted(row)) return row;
    const marked = deletedDeliveryReceipt({ ...row, state: deletedStates.get(row.publishId) });
    const { blockers, suggestedAt, timeSource, ...receipt } = marked;
    deleted.set(row.publishId, { ...deleted.get(row.publishId), ...receipt });
    return marked;
  };
  for (const row of summary.deleted ?? []) deleted.set(row.publishId, mark(row));
  const entries = {};
  for (const key of ["created", "updated", "kept", "drafts"]) {
    if (Array.isArray(summary[key])) entries[key] = summary[key].map(mark);
  }
  // Older makers treat every entry in drafts as still waiting, regardless of state.
  const drafts = workDeleted ? [] : (entries.drafts ?? []).filter((row) => !isDeleted(row));
  if (entries.drafts) entries.drafts = drafts;
  const removedAccounts = new Set([...deleted.values()].map(({ accountId }) => accountId).filter(Boolean));
  const activeAccounts = new Set(drafts.map(({ accountId }) => accountId));
  const problems = (summary.problems ?? []).filter(({ accountId }) =>
    !workDeleted && (!removedAccounts.has(accountId) || activeAccounts.has(accountId)));
  const destination = ({ cut, platform }) => JSON.stringify([cut, copyPlatformOf(platform)]);
  const removedDestinations = new Set([...deleted.values()].map(destination));
  const activeDestinations = new Set(drafts.map(destination));
  const cuts = summary.cuts?.map((cut) => ({
    ...cut,
    ...(Array.isArray(cut.pending) && { pending: workDeleted ? [] : cut.pending.filter((platform) => {
      const key = destination({ cut: cut.title, platform });
      return !removedDestinations.has(key) || activeDestinations.has(key);
    }) }),
  }));
  const receipts = [...deleted.values()];
  const canceled = receipts.filter(({ state }) => !wasPublished(state)).length;
  const message = canceled === receipts.length
    ? `已交到发布机。已取消 ${canceled} 条平台稿，发布机上已删除。`
    : `已交到发布机。${receipts.length} 条平台稿已在发布机删除。`;
  return {
    ...summary, ...entries,
    ...(cuts && { cuts }),
    ...(workDeleted && { workDeleted: true }),
    deleted: receipts, problems,
    confirmBlocked: problems.filter(({ blocksConfirm }) => blocksConfirm).length,
    message: workDeleted ? deletedWorkMessage : message,
  };
}

export function deliveryStatusView(row, { lastPullAt = null, downloadBytesPerSecond, now = Date.now() } = {}) {
  const title = deliveryTitle(row.manifest);
  const totalBytes = row.blobs.reduce((n, blob) => n + blob.size, 0);
  const meta = { id: row.id, title, group: row.group, totalBytes, createdAt: row.created_at, updatedAt: row.updated_at, lastPullAt };
  if (row.state === "ingested") {
    const summary = row.summary ?? null;
    const drafts = summary?.drafts?.length;
    const receivedMessage = summary?.message ?? (drafts == null ? "到了。请在发布机的「今天」页或飞书确认。" : `到了。${drafts} 条等你确认。`);
    const deleted = (summary?.deleted ?? []).filter(({ deleted }) => deleted === true);
    const details = deleted.filter(({ state }) => !summary?.workDeleted || wasPublished(state)).map(({ cut, platform, account, state }) => {
      const target = [cut, platform && copyLabel(platform), account].filter(Boolean).join(" · ");
      const reason = wasPublished(state) ? deletedPublishedMessage : deletedDraftMessage;
      return target ? `${target}：${reason}` : reason;
    });
    const message = [summary?.workDeleted ? deletedWorkMessage : receivedMessage, ...details].join("\n");
    const label = summary?.workDeleted ? "已删除" : deleted.length && !drafts ? "已交到发布机" : "等你确认";
    return { ...meta, state: "awaiting_confirmation", label,
      summary, reason: row.reason ?? null, message };
  }
  if (row.state === "failed") {
    if (row.error_code === publisherDeclined.errorCode) {
      const decline = row.reason === deletedDeliveryDeclined.reason ? deletedDeliveryDeclined : publisherDeclined;
      return { ...meta, state: "failed", label: "没交成", ...decline, message: decline === deletedDeliveryDeclined ? deletedWorkMessage : decline.reason };
    }
    const reason = row.reason ?? "发布机没说原因";
    if (waitsOnPublisher(row.error_code)) {
      return { ...meta, state: "waiting_for_publisher_setup", label: "等发布机处理", reason,
        errorCode: row.error_code, message: publisherWaitingMessage(row.error_code, reason) };
    }
    const nextStep = row.next_step ?? "请在制作机上重新交一次。";
    return { ...meta, state: "failed", label: "没交成", reason,
      errorCode: row.error_code ?? "ingest_failed", nextStep,
      message: `没交成：${reason}` };
  }
  const current = row.progress && now - row.progress.at < PROGRESS_STALE_MS ? row.progress : null;
  if (current || row.state === "downloaded") {
    const progress = deliveryProgress(current?.received ?? totalBytes, totalBytes,
      current?.bytesPerSecond || downloadBytesPerSecond || BASELINE_TRANSFER.downloadBytesPerSecond);
    const message = row.state === "downloaded" ? "发布机已下载，正在处理作品。"
      : `发布机在下载：${progress.percent}%，还要约 ${formatDuration(progress.etaSeconds)}。`;
    return { ...meta, state: "downloading", label: "发布机在下载", progress, message };
  }
  const age = now - (lastPullAt ?? row.created_at);
  const offline = age >= OFFLINE_AFTER_MS;
  const message = offline ? "已交到 Hifabu，发布机 6 小时没来取。打开那台电脑上的 Hifabu 就会自动下载。"
    : lastPullAt == null ? "已交到 Hifabu，等发布机来取。"
      : `已交到 Hifabu，等发布机来取。发布机上次来取是 ${formatDuration(Math.max(0, Math.floor(age / 1000)))}前。`;
  return { ...meta, state: "waiting", label: "等发布机来取", offline, message };
}

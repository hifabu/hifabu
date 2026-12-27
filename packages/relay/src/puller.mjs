// 发布机一侧的一轮拉取：列出待投递 → 复用或下载文件 → 核对 sha256 → 入库 → 回报中转。
//
// 本文件不碰数据库：入库和「这个投递是否已入库」都由调用方注入（core 的 handlers 接 work.add + plan.apply，
// 状态记在 core 的 meta 表里），所以重复拉取、服务重启都不会重复入库。

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { constants } from "node:fs";
import { copyFile, link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { downloadBlob, getDeliveryStatus, hashFile, listDeliveries, reportState, RelayError } from "./client.mjs";
import { ACCEPTED_DELIVERY_SCHEMAS, DELIVERY_FEATURES, deliveryFileKey, deliveryFiles, deliveryTitle, isVersionedDelivery, validateDeliveryEnvelope } from "./delivery-v1.mjs";
import { publisherDeclined, publisherWaitingMessage, supersededDelivery, waitsOnPublisher, WORK_DELETED_DELIVERY } from "./status.mjs";

const safeName = (n) => String(n).replace(/[\\/]/g, "_").replace(/^\.+/, "_") || "file";
const PROGRESS_REPORT_MS = 5000;
const deliveryId = /^dl_[0-9a-f]{12,32}$/;
const wellFormed = (d) => deliveryId.test(d?.id ?? "") && Array.isArray(d.blobs) && !d.blobs.some((b) => !/^[0-9a-f]{64}$/.test(b?.sha256 ?? "") || !Number.isInteger(b?.size));

async function inspectDelivery({ url, token, id }, log) {
  try {
    const row = await getDeliveryStatus({ url, token, id });
    if (row?.id === id && ["pending", "downloaded", "ingested", "failed"].includes(row.state)) return row;
    log(`[relay] 无法核对投递 ${id}（invalid_delivery_status）：上游没有返回完整的投递状态`);
  } catch (err) {
    // Only the dedicated delivery endpoint returns this response for a missing delivery.
    if (err.status === 404 && err.code === "not_found" && err.data?.message === "没有这个投递") return { state: "missing" };
    log(`[relay] 无法核对投递 ${id}（${err.code ?? "relay_error"}）：${err.message}`);
  }
  return null;
}

function declineSettled(row) {
  return row?.state === "missing" || row?.state === "ingested"
    || (row?.state === "failed" && row.error_code === publisherDeclined.errorCode);
}

async function entries(dir) {
  return readdir(dir, { withFileTypes: true }).catch(() => []);
}

async function* inboxFiles(inboxDir, sha) {
  for (const entry of await entries(inboxDir)) {
    if (!entry.isDirectory() || !deliveryId.test(entry.name)) continue;
    // Legacy deliveries stored files below a 12-character hash prefix.
    for (const key of [sha, sha.slice(0, 12)]) {
      const dir = join(inboxDir, entry.name, key);
      for (const file of await entries(dir)) {
        if (file.isFile()) yield join(dir, file.name);
      }
    }
  }
}

async function isMatchingFile(path, size) {
  const info = await stat(path).catch(() => null);
  return info?.isFile() && info.size === size;
}

async function matchesBlob(path, sha, size) {
  return await isMatchingFile(path, size) && await hashFile(path).catch(() => null) === sha;
}

function deliveryEntries(delivery, inboxDir) {
  const versioned = isVersionedDelivery(delivery.manifest);
  if (versioned) validateDeliveryEnvelope(delivery);
  return (versioned ? deliveryFiles(delivery.manifest) : delivery.blobs).map((file) => {
    const sha = file.sha256.toLowerCase();
    const dest = join(inboxDir, delivery.id, versioned ? sha : sha.slice(0, 12), versioned ? file.name : safeName(file.name));
    return { file, sha, dest, key: versioned ? deliveryFileKey(file) : sha };
  });
}

export function deliveryInboxPaths(delivery, inboxDir) {
  return Object.fromEntries(deliveryEntries(delivery, inboxDir).map(({ key, dest }) => [key, dest]));
}

export async function verifyDeliveryInbox(delivery, inboxDir) {
  const paths = {};
  for (const { file, sha, dest, key } of deliveryEntries(delivery, inboxDir)) {
    if (!await matchesBlob(dest, sha, file.size)) {
      throw new RelayError(`本机留存的文件「${file.name}」不完整`, { code: "hash_mismatch" });
    }
    paths[key] = dest;
  }
  return paths;
}

async function reuseFile(dest, sha, size, candidates) {
  if (await matchesBlob(dest, sha, size)) return true;
  const tried = new Set([dest]);
  for await (const source of candidates) {
    if (tried.has(source)) continue;
    tried.add(source);
    if (!await isMatchingFile(source, size)) continue;
    const temporary = join(dirname(dest), `.reuse-${randomUUID()}`);
    try {
      await mkdir(dirname(dest), { recursive: true });
      // Verify the copy so the new delivery has its own verified snapshot of the source.
      await copyFile(source, temporary, constants.COPYFILE_FICLONE);
      if (!await isMatchingFile(temporary, size) || await hashFile(temporary) !== sha) continue;
      await rename(temporary, dest);
      return true;
    } catch {
      // A missing, changed or unreadable local file is a cache miss.
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  return false;
}

/**
 * deps:
 *   inboxDir                下载目录（每个投递一个子目录）
 *   localFiles(delivery)    当前作品使用的素材路径（由 core 查找）
 *   getRecord(id)           本机记着的这个投递的结果，或 null
 *   observe(delivery)       在等待文件前，登记发布机首次看见投递的顺序
 *   ingest(delivery, paths) 入库；paths = { <sha256>: 本地绝对路径 }；不合格就抛带人话的错
 *   record(id, rec, delivery?) 记下结果；带 delivery 时留在本机等补齐设置或补报终态
 *   localRetries            已经下载的投递及其回报是否送达
 *   localDeclines           本来源待补报拒收的投递号
 *   localRefused            旧版程序因为作品已删除而记成失败的投递号，重新取回来留住
 *   isDeclined(id)          本机是否已拒收，入库和记录前实时读取
 *   onResolved(id, state)   上游已收下或明确没有这条投递
 *   onDeclineReported(id)   已核实上游的拒收回报结果
 *   onReported(id, state)   本机重试的状态已送达，可更新或清理重试记录
 *   onProgress(p)           { id, name, title, received, total } 或 null（没有在下载的）
 *   onEvent(e)              这一轮的进展（ACC-relay-06）：round{total} / begin{index,total,id,title,size} / ingested / failed / pending
 */
export async function pullOnce({
  url, token, inboxDir, groupSnapshot, getRecord, record, ingest, sourceBlobPath,
  isCurrent = () => true, localFiles = () => [], localRetries = [], localDeclines = [], localRefused = [],
  observe = () => {}, isDeclined = () => false, declineResult = () => publisherDeclined,
  retryOnly = false, onReported = () => {}, onResolved = () => {},
  onDeclineReported = () => {}, onProgress = () => {}, onEvent = () => {}, log = () => {},
  retries = 3, backoffMs = 1000,
}) {
  const out = { seen: 0, ingested: [], failed: [], skipped: [], pending: [], waiting: [] };
  for (const id of localDeclines) {
    if (!isCurrent()) return out;
    const cfg = { url, token, id };
    let upstream = await inspectDelivery(cfg, log);
    if (!isCurrent()) return out;
    if (upstream && !declineSettled(upstream)) {
      try {
        await reportState({ ...cfg, state: "failed", ...declineResult(id) });
        if (!isCurrent()) return out;
        upstream = await inspectDelivery(cfg, log);
      } catch (err) {
        log(`[relay] 回报 ${id} 拒收失败（${err.code ?? "relay_error"}）：${err.message}`);
        upstream = null;
      }
    }
    if (!isCurrent()) return out;
    if (declineSettled(upstream)) onDeclineReported(id);
    else out.declinePending = true;
  }

  const excluded = new Set();
  // 升级前已经留在本机的投递比本轮新看到的更早。
  if (!isCurrent()) return out;
  for (const { delivery } of localRetries) {
    if (wellFormed(delivery) && !isDeclined(delivery.id) && getRecord(delivery.id)?.state === "waiting") observe(delivery);
  }
  for (const { delivery: { id } } of localRetries) {
    if (!isCurrent()) return out;
    if (isDeclined(id)) continue;
    const known = getRecord(id);
    if (known?.state === "resolved") {
      onReported(id, "resolved");
      continue;
    }
    if (known?.state !== "waiting") continue;
    const upstream = await inspectDelivery({ url, token, id }, log);
    if (!isCurrent()) return out;
    if (upstream?.state === "ingested" || upstream?.state === "missing") {
      excluded.add(id);
      onResolved(id, upstream.state);
    } else if (!upstream && !retryOnly) {
      // An unavailable or incomplete answer leaves the local waiting entry untouched.
      excluded.add(id);
    }
  }

  // 旧版不认识「作品已删除」，会把这一期记成失败。升级后从上游取回清单，按正常流程重新判断并留住。
  const reopened = new Map();
  for (const id of retryOnly ? [] : localRefused) {
    if (!isCurrent()) return out;
    if (isDeclined(id)) continue;
    const upstream = await inspectDelivery({ url, token, id }, log);
    if (!isCurrent()) return out;
    if (upstream?.state === "ingested" || upstream?.state === "missing") onResolved(id, upstream.state);
    else if (upstream) reopened.set(id, upstream);
  }
  const recordOf = (id) => {
    const known = getRecord(id);
    return reopened.has(id) && known?.state === "failed" && known.errorCode !== supersededDelivery.errorCode ? null : known;
  };

  let listError;
  const { deliveries: remote = [], waitingForPublisherUpdateCount, waitingForPublisherUpdateBatch } = retryOnly ? {} : await listDeliveries(
    { url, token, accepts: ACCEPTED_DELIVERY_SCHEMAS, features: DELIVERY_FEATURES, groupSnapshot },
    { includeMetadata: true },
  ).catch((err) => {
    if (!localRetries.length && !reopened.size) throw err;
    listError = err;
    return {};
  });
  const retained = new Map(localRetries.map((entry) => [entry.delivery.id, entry]));
  const combined = new Map(remote.map((d) => [d?.id, d]));
  for (const [id, delivery] of reopened) combined.set(id, delivery);
  for (const [id, { delivery }] of retained) combined.set(id, delivery);
  const deliveries = [...combined.values()].filter((d) => !excluded.has(d?.id) && !isDeclined(d?.id));
  out.seen = deliveries.length;

  if (!isCurrent()) return out;
  // 先登记整批，再开始下载。
  for (const d of deliveries) {
    if (wellFormed(d) && !isDeclined(d.id) && !["ingested", "failed", "resolved"].includes(recordOf(d.id)?.state)) observe(d);
  }
  const todo = deliveries.filter((d) => wellFormed(d) && !["ingested", "failed", "resolved"].includes(recordOf(d.id)?.state));
  const waiting = Number.isSafeInteger(waitingForPublisherUpdateCount) && waitingForPublisherUpdateCount > 0;
  const batch = waiting && typeof waitingForPublisherUpdateBatch === "string" && /^[0-9a-f]{64}$/.test(waitingForPublisherUpdateBatch)
    ? waitingForPublisherUpdateBatch : null;
  onEvent({
    type: "round", total: todo.length, ...(retryOnly || listError ? { localOnly: true } : {}),
    ...(waiting ? { waitingForPublisherUpdateCount, waitingForPublisherUpdateBatch: batch } : {}),
  });

  for (const d of deliveries) {
    if (!isCurrent()) return out;
    if (isDeclined(d?.id)) continue;
    // 中转是外部输入：id 和 sha 要长得对，才拿来拼本地路径。
    if (!wellFormed(d)) {
      log("[relay] 跳过一条格式不对的投递");
      continue;
    }
    const known = recordOf(d.id);
    const local = retained.get(d.id);
    const report = (fields) => reportState({ url, token, id: d.id, ...fields });
    const reportResult = async (fields, retryState) => {
      try {
        await report(fields);
        if (retryState) onReported(d.id, retryState);
      } catch (err) {
        log(`[relay] 回报 ${d.id} 没送到（下一轮补报）：${err.message}`);
      }
    };
    const reportKnown = async (saved) => {
      // 本机已经处理过；中转还显示待拉取，说明上次的回报没送到：补报，不再入库。
      out.skipped.push(d.id);
      const { state, reason, summary, errorCode, nextStep } = saved;
      if (errorCode === supersededDelivery.errorCode) {
        record(d.id, { ...saved, at: Date.now(), title: deliveryTitle(d.manifest) }, d);
      }
      await reportResult({ state, reason, summary, errorCode, nextStep }, (local || errorCode === supersededDelivery.errorCode) && state);
    };
    if (known?.state === "ingested" || known?.state === "failed") {
      await reportKnown(known);
      continue;
    }
    if (known?.state === "resolved") continue;
    if (local && known?.state === "waiting" && known.errorCode === WORK_DELETED_DELIVERY && known.action?.version) {
      const { errorCode, reason, nextStep } = known;
      out.waiting.push({ id: d.id, reason, errorCode });
      onEvent({ type: "waiting", index: todo.indexOf(d) + 1, total: todo.length, id: d.id, title: known.title, reason });
      if (!local.reported) await reportResult({ state: "failed", errorCode, reason, nextStep }, "waiting");
      continue;
    }

    const index = todo.indexOf(d) + 1;
    const title = deliveryTitle(d.manifest);
    const size = d.blobs.reduce((n, b) => n + b.size, 0);
    onEvent({ type: "begin", index, total: todo.length, id: d.id, title, size });
    const paths = {};
    let failure = null;
    let current = null;
    let completedBytes = 0;
    let measuredBytes = 0;
    let started;
    const speed = () => Math.round(measuredBytes * 1000 / Math.max(1, performance.now() - started));
    let lastProgressAt;
    let reporting = null;
    const progressReport = (received) => {
      if (reporting) return;
      lastProgressAt = performance.now();
      reporting = report({ state: "downloading", progress: { received, bytesPerSecond: speed() } })
        .catch((err) => {
          // 旧中转只接受终态回报，仍然可以下载和入库。
          if (err.status !== 400) log(`[relay] 回报 ${d.id} 下载进度失败：${err.message}`);
        })
        .finally(() => { reporting = null; });
    };
    try {
      const versioned = isVersionedDelivery(d.manifest);
      const workFiles = local ? [] : new Set(localFiles(d));
      async function* candidates(sha) {
        const source = sourceBlobPath?.(sha);
        if (source) yield source;
        if (sourceBlobPath) return;
        yield* workFiles;
        yield* inboxFiles(inboxDir, sha);
      }
      const downloads = new Map();
      for (const { file: b, sha, dest, key } of deliveryEntries(d, inboxDir)) {
        current = b;
        if (versioned) paths[key] = dest;
        if (local) {
          if (!await matchesBlob(dest, sha, b.size)) throw new RelayError("本机留存的文件不完整", { code: "hash_mismatch" });
          paths[sha] ??= dest;
          continue;
        }
        const prior = downloads.get(sha);
        if (prior) {
          prior.destinations.add(dest);
          continue;
        }
        const reused = await reuseFile(dest, sha, b.size, candidates(sha));
        if (reused) completedBytes += b.size;
        downloads.set(sha, { b, reused, destinations: new Set([dest]) });
      }
      for (const [sha, { b, reused, destinations }] of downloads) {
        current = b;
        const [dest, ...aliases] = destinations;
        let previous = null;
        if (!reused) await downloadBlob({
          url,
          token,
          sha256: sha,
          size: b.size,
          dest,
          retries,
          backoffMs,
          onProgress: (received, total) => {
            if (isDeclined(d.id)) return;
            if (started == null) started = performance.now();
            if (previous != null) measuredBytes += Math.max(0, received - previous);
            previous = received;
            onProgress({ id: d.id, name: b.name, title, received, total });
            if (lastProgressAt == null || performance.now() - lastProgressAt >= PROGRESS_REPORT_MS) progressReport(completedBytes + received);
          },
        });
        // Each declared basename is needed for extension inference.
        for (const alias of aliases) {
          const temporary = join(dirname(alias), `.reuse-${randomUUID()}`);
          try {
            await link(dest, temporary);
            await rename(temporary, alias);
          } finally {
            await rm(temporary, { force: true });
          }
        }
        paths[sha] = dest;
        if (!reused) completedBytes += b.size;
      }
    } catch (err) {
      onProgress(null);
      if (isDeclined(d.id)) continue;
      if (err instanceof RelayError && err.code === "hash_mismatch") {
        failure = { errorCode: err.code, reason: `发布机收到的文件「${current?.name ?? "成片"}」不完整，请在制作机上重新交一次。` };
      }
      else if (["invalid_manifest", "local_path_in_manifest", "schema_unsupported"].includes(err.code)) {
        failure = { errorCode: err.code, reason: err.message, nextStep: err.hint };
      }
      else {
        // 网络问题不是投递的错：留着，下一轮接着下。
        await reporting;
        if (isDeclined(d.id)) continue;
        if (started != null || d.progress) await report({ state: "downloading", progress: null }).catch((reportError) => {
          if (reportError.status !== 400) log(`[relay] 回报 ${d.id} 下载中断失败：${reportError.message}`);
        });
        if (isDeclined(d.id)) continue;
        log(`[relay] 投递 ${d.id} 这一轮没下完：${err.message}`);
        out.pending.push({ id: d.id, error: err.message });
        onEvent({ type: "pending", index, total: todo.length, id: d.id, title, reason: err.message });
        continue;
      }
    }
    onProgress(null);
    await reporting;
    if (!isCurrent()) return out;
    if (isDeclined(d.id)) continue;

    if (!failure) {
      if (started != null) {
        const downloadBytesPerSecond = performance.now() - started >= 100 ? speed() : undefined;
        await report({ state: "downloaded", downloadBytesPerSecond }).catch((err) => log(`[relay] 回报 ${d.id} 已下载失败：${err.message}`));
      } else if (!local && d.progress) {
        await report({ state: "downloading", progress: null }).catch((err) => log(`[relay] 清除 ${d.id} 上次下载进度失败：${err.message}`));
      }
      if (!isCurrent()) return out;
      if (isDeclined(d.id)) continue;
      // The local inbox and the relay may finish downloading the same delivery concurrently.
      const accepted = recordOf(d.id);
      if (["ingested", "failed"].includes(accepted?.state)) {
        await reportKnown(accepted);
        continue;
      }
      if (accepted?.state === "resolved") continue;
      let res;
      try {
        const result = ingest(d, paths);
        // A synchronous publisher commits and records acceptance in the same turn.
        res = typeof result?.then === "function" ? await result : result;
      } catch (err) {
        failure = { errorCode: err.code ?? "ingest_failed", reason: err.message, nextStep: err.hint, action: err.action };
      }
      if (!isCurrent()) return out;
      if (isDeclined(d.id)) continue;
      if (!failure) {
        if (getRecord(d.id)?.state !== "ingested") record(d.id, { state: "ingested", at: Date.now(), title, ...(res ?? {}) }, local && d);
        out.ingested.push(d.id);
        onEvent({ type: "ingested", index, total: todo.length, id: d.id, title, drafts: res?.drafts ?? 0 });
        await reportResult({ state: "ingested", reason: res?.reason, summary: res?.summary }, "ingested");
        continue;
      }
    }
    if (isDeclined(d.id)) continue;
    const accepted = recordOf(d.id);
    if (["ingested", "failed"].includes(accepted?.state)) {
      await reportKnown(accepted);
      continue;
    }
    if (accepted?.state === "resolved") continue;
    const { errorCode, reason, action } = failure;
    if (waitsOnPublisher(errorCode)) {
      const nextStep = publisherWaitingMessage(errorCode, reason);
      const unchanged = local && known?.state === "waiting" && known.errorCode === errorCode && known.reason === reason
        && JSON.stringify(known.action) === JSON.stringify(action);
      if (!unchanged) record(d.id, { state: "waiting", at: Date.now(), title, reason, errorCode, action, nextStep }, d);
      out.waiting.push({ id: d.id, reason, errorCode });
      onEvent({ type: "waiting", index, total: todo.length, id: d.id, title, reason });
      // 现有中转只有 failed 回报能保存原因；本机留着投递，收下后补报 ingested。
      if (!unchanged || !local?.reported) await reportResult({ state: "failed", reason, errorCode, nextStep }, "waiting");
      continue;
    }
    const nextStep = failure.nextStep ?? "请在制作机上重新交一次。";
    record(d.id, { state: "failed", at: Date.now(), title, reason, errorCode, nextStep }, local && d);
    out.failed.push({ id: d.id, reason: failure.reason });
    onEvent({ type: "failed", index, total: todo.length, id: d.id, title, reason: failure.reason });
    await reportResult({ state: "failed", reason, errorCode, nextStep }, local && "failed");
  }
  if (listError) throw listError;
  return out;
}

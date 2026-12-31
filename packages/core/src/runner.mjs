// The runner: one loop that takes queued work off the `run` table and drives it to a terminal
// state. Everything that talks to a platform goes through an adapter handler, so the loop stays
// testable without a browser.
//
// Two invariants decide whether this is safe in production:
//   · a run holds a lease; if the process dies, the lease expires and the work is requeued
//     instead of being lost or done twice
//   · a lane (usually account_id) runs only one job at a time — two publishes on one account is
//     the fastest way to get rate-limited or flagged

import { enqueue, emit, open, newId, transitionPublish, verifyEgressDeferral, EGRESS_PASS_ENDED, WAITING_FOR_QUOTA_RESET } from "./index.mjs";
import { AdapterError, ERROR_CODES } from "./errors.mjs";
import { checkSelectedPassRoute, pausedAccountIds, publishPassIds, refreshPublishPassRoutes } from "./egress.mjs";
import { collectionQuotaKey, waitingForCollectionQuota, recordCollectPages, collectBudgetDay, isPublishDeleted, matchesInternationalExecution, recordInternationalExecution, pauseForPlatformError, pendingAccountList, postStorageReady, expireAccountLogin, getAccount, hasAccountLoginEvidence, recordCollectSession, inTransaction, reserveCollectDetail, reserveCollectPage, refundCollectSession, releaseListPage } from "./store.mjs";
import { dailyCollectDetails, dailyCollectPages, isListKind, isScheduledList, LIST_INTERVAL_MS, LIST_MANUAL } from "./collect-plan.mjs";
import { nextPtMidnight } from "../../adapter-youtube/src/quota.mjs";
import { deletedListCheckpoint, listCheckedToday } from "./scheduler.mjs";
import { applyPublishError, getPublishRow, ownsPublishLease, INTERNATIONAL_SUBMISSION_PLATFORMS, publishSubmissionLedger, submissionTransaction, usesSubmissionLedger } from "./publish-flow.mjs";

export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000];
export const MAX_ATTEMPTS = 3;

const BUDGETED_KINDS = new Set(["list", "list_head", "check", "collect"]);
const isCollection = (kind) => isListKind(kind) || kind === "collect";
const managedList = (run) => isScheduledList(run.target_type) || run.target_type === LIST_MANUAL;
const collectionBackoff = (attempts) => BACKOFF_MS[attempts - 1] ?? 2 * 3600e3;

function isCollectionRetryable(error, platform) {
  if (/^douyin_work_list_-?\d+$/.test(error?.platformCode ?? "")) return platform === "douyin" && error.code === "platform_reject";
  if (["network_unreachable", "timeout", "platform_reject"].includes(error?.code)) return true;
  // Web list adapters wrap some Chrome errors in flaky_ui, including parse errors. Only
  // recognise explicit driver failures rather than treating every flaky_ui as transient.
  const seen = new Set();
  for (let cause = error; cause && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (cause instanceof DOMException && cause.name === "TimeoutError") return true;
    if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH"].includes(cause.code)) return true;
    if (platform === "youtube" && /^YouTube 服务端出错（HTTP 5\d{2}\b/.test(cause.message)) return true;
    if (/\bnet::ERR_(?:NETWORK_CHANGED|INTERNET_DISCONNECTED|TIMED_OUT|CONNECTION_[A-Z_]+|PROXY_[A-Z_]+|TUNNEL_CONNECTION_FAILED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE)\b/.test(cause.message) ||
        /Chrome (?:启动失败：|启动即退出|没有在端口 \d+ 上启动|启动期间调试端口持续被占用)/.test(cause.message)) return true;
  }
  return false;
}

export function createRunner({
  handlers = {},
  concurrency = 2,
  leaseMs = 5 * 60_000,
  uploadLeaseMs = 30 * 60_000,
  heartbeatMs = 30_000,
  maxAttempts = MAX_ATTEMPTS,
  now = Date.now,
  // 出口位置变了的账号（#310）：它们的任务留在队列里，不烧重试次数。
  heldLanes = pausedAccountIds,
  readPassSystem,
  heldCollectionLanes = () => [],
  // 正在登录的账号：不领它的采集任务，领到后访问列表前还要再问一次。发布不受影响。
  loginBusyLanes = () => [],
  canClaimPublish = () => true,
  canClaimInternationalPublish = () => true,
  onRunFailed = null,
  onCollectionFinished = null,
  log = () => {},
} = {}) {
  handlers.setCollectionHoldLookup?.((accountId) => {
    if (new Set(heldLanes()).has(accountId)) return "网络出口的位置变了，恢复后再采集";
    if (new Set(heldCollectionLanes()).has(accountId)) return "由其他发布机负责采集，当前发布机暂不采集";
    if (loginBusyLanes().includes(accountId)) return "账号正在登录，登录完成后再采集";
    return null;
  });
  const db = () => open();
  const active = new Map(); // runId -> {beat}
  let stopping = false;

  const leaseFor = (kind) => (kind === "publish" ? uploadLeaseMs : leaseMs);

  /** Requeue or fail runs whose owner stopped answering. */
  async function sweep() {
    for (const entry of active.values()) {
      if (entry.owned && !entry.owned()) entry.revoke();
    }
    const at = now();
    const stale = db().prepare(`SELECT * FROM run WHERE state='running'
      AND (lease_until < ? OR (kind='publish' AND lease_until = ?))`).all(at, at);
    for (const r of stale) {
      if (active.has(r.id)) continue;
      const publish = r.kind === "publish" ? getPublishRow(r.target_id) : null;
      const runnable = publish && ["queued", "auto_running", "draft_running"].includes(publish.state);
      const stillCurrent = () => Boolean(db().prepare(
        "SELECT 1 FROM run WHERE id=? AND state='running' AND attempts=? AND heartbeat_at IS ? AND lease_until=?",
      ).get(r.id, r.attempts, r.heartbeat_at, r.lease_until));
      const recoverRun = (state, attemptCount, errorMessage = null, retryAt = null) => {
        const next = db().prepare(
          `UPDATE run SET state=?, attempts=?, lease_until=NULL, last_error=?, run_after=?
            WHERE id=? AND state='running' AND attempts=? AND heartbeat_at IS ? AND lease_until=? RETURNING *`,
        ).get(state, attemptCount, errorMessage, retryAt, r.id, r.attempts, r.heartbeat_at, r.lease_until);
        if (!next) return false;
        if (runnable && matchesInternationalExecution(r)) recordInternationalExecution(next);
        emit({
          type: "run.interrupted", severity: "warn",
          payload: { runId: r.id, kind: r.kind, target: r.target_id, attempts: attemptCount, error_code: "interrupted", message: "租约过期（进程中断）" },
          dedupeKey: `run:${r.id}:interrupted:${attemptCount}`,
        });
        log(`[runner] 租约过期 ${r.kind} ${r.target_id} → ${state}`);
        return true;
      };
      if (runnable) {
        const recovered = await handlers.recoverRecordedPublish?.(publish, stillCurrent, () => recoverRun("done", r.attempts));
        if (recovered) continue;
      }
      submissionTransaction(() => {
        if (!stillCurrent()) return;
        if (isCollection(r.kind)) {
          const attempts = r.attempts + 1;
          recoverRun("queued", attempts, "租约过期（进程中断）", at + collectionBackoff(attempts));
          return;
        }
        const alreadyUnconfirmed = !runnable && publish?.error_code === "result_unconfirmed";
        const checkSubmission = runnable || alreadyUnconfirmed;
        const current = checkSubmission ? getPublishRow(r.target_id) : null;
        if (checkSubmission && (current?.state !== publish.state || current.updated_at !== publish.updated_at ||
            current.error_code !== publish.error_code)) return;
        const submission = current && usesSubmissionLedger(current.platform) && publishSubmissionLedger(current.platform).read(current.id);
        if (submission && alreadyUnconfirmed) {
          recoverRun("done", r.attempts);
          return;
        }
        if (submission?.recoveryUntil > Date.now()) return;
        const attemptCount = submission ? r.attempts : r.attempts + 1;
        const terminal = attemptCount >= maxAttempts;
        const recorded = runnable && (submission || terminal) ? handlers.recordedPublishError?.(current) : null;
        const unconfirmed = submission || recorded?.code === "result_unconfirmed";
        const state = unconfirmed ? "done" : terminal ? "failed" : "queued";
        if (recoverRun(state, attemptCount, unconfirmed ? null : "租约过期（进程中断）") && unconfirmed) {
          applyPublishError(r.target_id, recorded?.code === "result_unconfirmed" ? recorded
            : new AdapterError("result_unconfirmed", "平台可能已收到发布请求，请核对发布结果。"));
        }
      });
    }
  }

  /**
   * 领取和会话统计一起提交。
   */
  function duePasses() {
    const passes = publishPassIds();
    if (!passes.size) return new Map();
    const at = now();
    const due = db().prepare(`
      SELECT DISTINCT p.account_id FROM run r JOIN publish p ON r.target_id=p.id
      JOIN account a ON a.id=p.account_id
      WHERE r.kind='publish' AND r.target_type='publish' AND r.state='queued'
        AND (r.run_after IS NULL OR r.run_after <= ?) AND (p.scheduled_at IS NULL OR p.scheduled_at <= ?)
        AND p.state='queued' AND p.error_code IS NOT 'result_unconfirmed' AND p.mode IN ('auto','draft')
        AND a.removed_at IS NULL AND a.is_manual=0 AND a.state IN ('ok','expiring')
        AND (a.paused_until IS NULL OR a.paused_until <= ?)
        AND p.account_id IN (SELECT value FROM json_each(?))
    `).all(at, at, at, JSON.stringify([...passes.keys()]));
    return new Map(due.map(({ account_id }) => [account_id, passes.get(account_id)]));
  }

  function claim(verifiedRoutes = new Map()) {
    const conn = db();
    const due = duePasses();
    refreshPublishPassRoutes({ accountIds: due.keys(), readSystem: readPassSystem });
    conn.exec("BEGIN IMMEDIATE");
    try {
      const at = now();
      conn.prepare("UPDATE account SET paused_until=NULL, pause_reason=NULL WHERE paused_until <= ?").run(at);
      const next = conn.prepare(
        `SELECT r.id, r.kind, r.target_type, r.target_id, r.run_after, r.created_at, a.id AS account_id, a.platform,
                a.last_checked_at, a.last_collected_at, a.removed_at, a.is_manual
         FROM run r
         LEFT JOIN publish p ON p.id=r.target_id AND r.target_type='publish'
         LEFT JOIN account a ON a.id=COALESCE(r.lane, p.account_id, CASE WHEN r.target_type='account' THEN r.target_id END)
         WHERE r.state='queued'
           AND (r.run_after IS NULL OR r.run_after <= ?)
           AND (r.kind <> 'publish' OR ?)
           AND (r.kind <> 'publish' OR ? OR NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=a.platform))
           AND NOT EXISTS (SELECT 1 FROM run busy WHERE busy.state='running' AND busy.lane=COALESCE(r.lane, a.id))
           AND (r.kind NOT IN ('list','list_head') OR NOT EXISTS (
             SELECT 1 FROM run busy WHERE busy.state='running' AND busy.kind IN ('list','list_head')
           ))
           AND (NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=COALESCE(r.lane, a.id))
             OR (r.kind='publish' AND p.state='queued' AND p.error_code IS NOT 'result_unconfirmed'
               AND p.mode IN ('auto','draft') AND (p.scheduled_at IS NULL OR p.scheduled_at <= ?)
               AND a.removed_at IS NULL AND a.is_manual=0 AND a.state IN ('ok','expiring')
               AND EXISTS (SELECT 1 FROM json_each(?) WHERE value=p.account_id AND value=a.id)))
           AND (r.kind NOT IN ('list','list_head','collect') OR NOT EXISTS (
             SELECT 1 FROM json_each(?) WHERE value=COALESCE(r.lane, a.id)
           ))
           AND a.paused_until IS NULL
           AND NOT (r.kind='publish' AND p.state IS 'queued' AND a.state IS 'expired')
           AND NOT (r.kind IN ('list','list_head','collect') AND a.state IS 'expired')
           AND NOT (r.kind IN ('list','list_head') AND a.state IS 'banned')
         ORDER BY r.priority ASC, r.created_at ASC
         LIMIT 1`,
      );
      const held = new Set(heldLanes());
      const passes = publishPassIds();
      for (const [accountId, passId] of passes) {
        if (due.get(accountId) !== passId || (handlers.publishPassRouteFingerprint &&
            usesSubmissionLedger(getAccount(accountId)?.platform) && verifiedRoutes.get(accountId) !== passId)) {
          passes.delete(accountId);
        }
      }
      const args = [at, Number(canClaimPublish()), Number(canClaimInternationalPublish()),
        JSON.stringify(INTERNATIONAL_SUBMISSION_PLATFORMS), JSON.stringify([...held]), at,
        JSON.stringify([...passes.keys()]), JSON.stringify([...heldCollectionLanes(), ...loginBusyLanes()])];
      let run;
      for (let candidate = next.get(...args); candidate; candidate = next.get(...args)) {
        const { id, kind, account_id: accountId, platform, target_type: targetType } = candidate;
        if (isListKind(kind) && accountId) {
          const pending = pendingAccountList(accountId);
          if (pending && pending.id !== id) continue;
        }
        let skip;
        if (targetType === "publish" && isPublishDeleted(candidate.target_id)) skip = "这条平台稿已经删除";
        else if (deletedListCheckpoint({ ...candidate, lane: accountId }, handlers.listPlatforms?.[platform], at)) skip = "检查点对应的作品已经删除";
        else if (managedList(candidate) && (!accountId || candidate.removed_at != null || candidate.is_manual)) skip = "账号已移除或停止自动操作";
        else if (isScheduledList(targetType) && !hasAccountLoginEvidence(getAccount(accountId))) skip = "账号还没有登录";
        else if (kind === "collect" && Object.hasOwn(handlers.listPlatforms ?? {}, platform) && postStorageReady(conn)) skip = "账号已改用作品列表采集";
        else if (kind === "check" && Object.hasOwn(handlers.listPlatforms ?? {}, platform) && listCheckedToday(candidate, at)) skip = "今天已通过采集检查登录";
        if (skip) {
          conn.prepare("UPDATE run SET state='canceled', last_error=? WHERE id=?").run(skip, id);
          continue;
        }
        if (accountId && BUDGETED_KINDS.has(kind)) recordCollectSession(accountId, collectBudgetDay(platform, at));
        const claimedAt = kind === "publish" ? now() : at;
        run = conn.prepare(
          "UPDATE run SET state='running', lane=COALESCE(lane, ?), lease_until=?, heartbeat_at=? WHERE id=? RETURNING *",
        ).get(accountId, claimedAt + leaseMs, claimedAt, id);
        if (kind === "publish" && INTERNATIONAL_SUBMISSION_PLATFORMS.includes(platform)) {
          recordInternationalExecution(run, { claim: true });
        }
        if (kind === "publish" && held.has(accountId)) run.egressPassId = passes.get(accountId);
        break;
      }
      conn.exec("COMMIT");
      return run;
    } catch (err) {
      conn.exec("ROLLBACK");
      throw err;
    }
  }

  function collectionBudget(run) {
    if (!run.lane || !BUDGETED_KINDS.has(run.kind)) return undefined;
    const account = db().prepare("SELECT platform FROM account WHERE id=?").get(run.lane);
    if (!account) return undefined;
    const { platform } = account;
    const limit = dailyCollectPages(platform);
    const detailLimit = isListKind(run.kind) ? dailyCollectDetails(platform) : 0;
    let pages = 0;
    let lastDay = null;
    return {
      pagesLeft: () => limit - pages,
      beforePage: () => {
        if (pages >= limit) return false;
        const day = collectBudgetDay(platform, now());
        reserveCollectPage(run.lane, day);
        lastDay = day;
        pages++;
        return true;
      },
      cancelPage: () => {
        if (lastDay == null) return;
        releaseListPage(run.lane, lastDay);
        lastDay = null;
        pages--;
      },
      loginBusy: () => loginBusyLanes().includes(run.lane),
      ...(detailLimit && {
        beforeDetail: () => {
          if (pages >= limit || !reserveCollectDetail(run.lane, collectBudgetDay(platform, now()), Number.MAX_SAFE_INTEGER, detailLimit)) return false;
          pages++;
          return true;
        },
      }),
      holdPages: (count) => {
        const day = collectBudgetDay(platform, now());
        recordCollectPages(run.lane, day, count);
        pages += count;
        return (unused) => {
          if (!unused) return;
          releaseListPage(run.lane, day, unused);
          pages -= unused;
        };
      },
      publishDue: () => Boolean(db().prepare(
        `SELECT 1 FROM run r JOIN publish p ON p.id=r.target_id
           WHERE r.kind='publish' AND r.state='queued' AND p.state='queued' AND p.account_id=?
             AND (r.run_after IS NULL OR r.run_after<=?) LIMIT 1`,
      ).get(run.lane, now())),
      deferredError: () => new AdapterError("unknown", "本次采集已用完翻页额度"),
    };
  }

  function beat(run, tracked, lease, revoke) {
    const beatTimer = setInterval(() => {
      try {
        const renew = () => {
          const at = now();
          const refreshed = lease
            ? db().prepare(`UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=? AND state='running'
                AND attempts=? AND heartbeat_at IS ? AND lease_until IS ? AND lease_until > ? RETURNING *`)
              .get(at, at + leaseFor(run.kind), run.id, run.attempts, lease.heartbeat_at, lease.lease_until, at)
            : db().prepare("UPDATE run SET heartbeat_at=?, lease_until=? WHERE id=? AND state='running' AND attempts=? RETURNING *")
              .get(at, at + leaseFor(run.kind), run.id, run.attempts);
          if (tracked && refreshed) recordInternationalExecution(refreshed);
          return refreshed;
        };
        const refreshed = lease ? submissionTransaction(renew) : renew();
        if (lease) {
          if (refreshed) Object.assign(lease, refreshed);
          else revoke();
        }
      } catch (err) {
        log(`[runner] 心跳失败 ${run.id}: ${err.message}`);
      }
    }, heartbeatMs);
    beatTimer.unref?.();
    return beatTimer;
  }

  function giveUp(run, error, message, attempts, paused = null, runAfter = run.run_after) {
    db().prepare("UPDATE run SET state='failed', attempts=?, lease_until=NULL, last_error=?, run_after=? WHERE id=?").run(attempts, message.slice(0, 500), runAfter, run.id);
    emit({
      type: "run.failed",
      severity: "critical",
      payload: {
        runId: run.id, kind: run.kind, target: run.target_id, attempts, error: message,
        error_code: error?.code ?? "unknown", message,
        ...(error?.platformCode && { platform_error: error.platformCode }),
        ...(paused ? { accountId: paused.accountId, pausedUntil: paused.until, platform_error: paused.code } : {}),
        ...(error?.evidence ? { evidence: error.evidence } : {}),
      },
      dedupeKey: `run:${run.id}:failed`,
    });
    log(`[runner] ✗ ${run.kind} ${run.target_id}: ${message}`);
    // The queue is transport; the publish row still has to end somewhere a person can see.
    try {
      onRunFailed?.(run, error);
    } catch (hookError) {
      log(`[runner] onRunFailed 出错 ${run.id}: ${hookError.message}`);
    }
  }

  function finish(run, error) {
    if ((run.target_type === "publish" && isPublishDeleted(run.target_id)) ||
        (error && deletedListCheckpoint(run, handlers.listPlatforms?.[getAccount(run.lane)?.platform], now()))) {
      db().prepare("UPDATE run SET state='canceled', lease_until=NULL, last_error=? WHERE id=?")
        .run("检查的作品已经删除", run.id);
      return;
    }
    if (!error) {
      db().prepare("UPDATE run SET state='done', lease_until=NULL, last_error=NULL, attempts=? WHERE id=?")
        .run(isCollection(run.kind) ? 0 : run.attempts, run.id);
      log(`[runner] ✓ ${run.kind} ${run.target_id}`);
      return;
    }
    const policy = ERROR_CODES[error?.code] ?? null;
    const message = error instanceof Error ? error.message : String(error);
    if (isCollection(run.kind)) {
      const at = now();
      const deferred = (attempts, retryAt, { type, dedupeKey } = {}) => {
        inTransaction(() => {
          db().prepare("UPDATE run SET state='queued', attempts=?, lease_until=NULL, last_error=?, run_after=? WHERE id=?")
            .run(attempts, message.slice(0, 500), retryAt, run.id);
          if (type) emit({
            type, severity: "warn", dedupeKey,
            payload: { component: "collect", runId: run.id, accountId: run.lane, error_code: error?.code ?? "unknown",
              message, retryAt, attempts, ...(error?.platformCode != null && { platform_error: error.platformCode }) },
          });
        }, { immediate: true });
        log(`[runner] ↻ ${run.kind} ${run.target_id}：${message}`);
      };
      if (error?.collectionYield) {
        const account = error.beforeRequest && getAccount(run.lane);
        if (account) refundCollectSession(run.lane, collectBudgetDay(account.platform, run.heartbeat_at));
        deferred(run.attempts, at + BACKOFF_MS[0]);
      } else if (policy?.countsAttempt === false || error?.platformCode === "quotaExceeded" && getAccount(run.lane)?.platform === "youtube") {
        const retryAt = error.retryAt ?? error.pause?.until ?? (policy?.countsAttempt === false ? at + policy.delayMs : nextPtMidnight(at));
        deferred(run.attempts, retryAt, { type: "component.failed", dedupeKey: collectionQuotaKey(run.id, retryAt) });
      } else if (isCollectionRetryable(error, getAccount(run.lane)?.platform)) {
        const attempts = run.attempts + 1;
        const type = /^douyin_work_list_-?\d+$/.test(error.platformCode ?? "") ? "collect.list_rejected" : "component.failed";
        deferred(attempts, at + collectionBackoff(attempts), { type, dedupeKey: `run:${run.id}:collect_retry:${attempts}` });
      } else if (error?.code !== "auth" && run.kind === "collect") {
        deferred(0, Math.max(at, run.heartbeat_at + LIST_INTERVAL_MS), { type: "component.failed" });
      } else {
        const cooldown = error?.code === "auth" ? null : run.heartbeat_at + LIST_INTERVAL_MS;
        giveUp(run, error, message, run.attempts + 1, null, cooldown);
      }
      return;
    }

    // Quota is not the publish's fault: wait it out without spending the retry budget, otherwise
    // three rate limits in one evening would silently turn a publish into a failure.
    if (policy && policy.countsAttempt === false) {
      // A quota reset has a known deadline. Return the publish and its existing run to the queue
      // together so a restart can pick it up without an account check or a new publish request.
      if (run.kind === "publish" && Number.isSafeInteger(error.retryAt)) {
        transitionPublish(run.target_id, "queued", { reason: WAITING_FOR_QUOTA_RESET });
        db().prepare("UPDATE run SET state='queued', lease_until=NULL, last_error=?, run_after=? WHERE id=?")
          .run(message.slice(0, 500), error.retryAt, run.id);
        log(`[runner] ⏸ ${run.kind} ${run.target_id} 等配额重置：${message}`);
        return;
      }
      const at = now();
      const retryAt = Number.isSafeInteger(error.retryAt) ? error.retryAt : at + (policy.delayMs ?? BACKOFF_MS[0]);
      db()
        .prepare("UPDATE run SET state='queued', lease_until=NULL, last_error=?, run_after=? WHERE id=?")
        .run(message.slice(0, 500), retryAt, run.id);
      log(`[runner] ⏸ ${run.kind} ${run.target_id} 配额限制，${Math.round((retryAt - at) / 1000)}s 后再试（不计次数）`);
      return;
    }

    const attempts = run.attempts + 1;
    // A coded non-retryable failure (auth, asset_invalid …) is terminal on the first try. Retrying
    // it would just make the person wait three backoff rounds for the same answer.
    if ((policy && !policy.retryable) || attempts >= maxAttempts) {
      giveUp(run, error, message, attempts);
      return;
    }
    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    db()
      .prepare("UPDATE run SET state='queued', attempts=?, lease_until=NULL, last_error=?, run_after=? WHERE id=?")
      .run(attempts, message.slice(0, 500), now() + delay, run.id);
    log(`[runner] ↻ ${run.kind} ${run.target_id} 第 ${attempts} 次失败，${Math.round(delay / 1000)}s 后重试`);
  }

  async function execute(run) {
    const handler = handlers[run.kind];
    if (!handler) {
      // 缺处理器是配置错误，不是瞬时故障：重试三次也一样，直接失败并告警。
      const message = `没有注册 ${run.kind} 处理器`;
      const fail = () => {
        if (run.kind === "publish" && !ownsPublishLease(run, now())) return;
        db().prepare("UPDATE run SET state='failed', attempts=?, lease_until=NULL, last_error=? WHERE id=?").run(MAX_ATTEMPTS, message, run.id);
        emit({ type: "run.failed", severity: "critical", payload: { runId: run.id, kind: run.kind, target: run.target_id, error: message }, dedupeKey: `run:${run.id}:failed` });
        log(`[runner] ✗ ${run.kind}: ${message}`);
      };
      if (run.kind === "publish") submissionTransaction(fail);
      else fail();
      return;
    }
    const platform = run.kind === "publish" ? getPublishRow(run.target_id)?.platform : null;
    const tracked = INTERNATIONAL_SUBMISSION_PLATFORMS.includes(platform);
    const hasLedger = usesSubmissionLedger(platform);
    const lease = run.kind === "publish" ? { ...run } : null;
    const ownership = lease && new AbortController();
    const lost = lease && Promise.withResolvers();
    const owned = () => !ownership.signal.aborted && ownsPublishLease(lease, now());
    const entry = {
      collecting: isCollection(run.kind),
      owned: lease ? owned : null,
      revoke() {
        if (active.get(run.id) !== entry) return;
        clearInterval(entry.beat);
        active.delete(run.id);
        ownership.abort(new AdapterError("timeout", "发布任务已被收回"));
        lost.resolve();
      },
    };
    const finishRecorded = () => {
      if (!owned()) return;
      finish(run, null);
      if (tracked) recordInternationalExecution(db().prepare("SELECT * FROM run WHERE id=?").get(run.id));
    };
    const finishOwned = (error) => {
      if (!lease) return finish(run, error);
      submissionTransaction(() => {
        if (!owned()) return;
        if (isPublishDeleted(run.target_id)) return finish(run, error);
        if (ERROR_CODES[error?.code]?.countsAttempt === false && Number.isSafeInteger(error.retryAt) &&
            (!hasLedger || !publishSubmissionLedger(platform).hasPublishClick(run.target_id))) {
          finish(run, error);
          return;
        }
        const publish = error && getPublishRow(run.target_id);
        if (hasLedger && publish && publishSubmissionLedger(platform).hasPublishClick(publish.id)) {
          if (publish.error_code === "result_unconfirmed") return finishRecorded();
          if (["queued", "auto_running", "draft_running"].includes(publish.state)) {
            // The submit may already have succeeded. Give the sweeper the run
            // even when there are no publish attempts left.
            const message = "发布结果尚未确认，等待核对平台记录";
            db().prepare("UPDATE run SET lease_until=0, last_error=? WHERE id=?").run(message, run.id);
            emit({
              type: "publish.attempt_failed", severity: "warn", publishId: publish.id,
              payload: { runId: run.id, error_code: "result_unconfirmed", message },
              dedupeKey: `run:${run.id}:recovery_pending`,
            });
            return;
          }
        }
        finish(run, error);
        if (tracked) recordInternationalExecution(db().prepare("SELECT * FROM run WHERE id=?").get(run.id));
      });
    };
    const listAccount = run.lane && isListKind(run.kind) ? getAccount(run.lane) : null;
    const passEnded = run.egressPassId && Object.assign(
      new AdapterError("timeout", "临时发布放行已失效，这条稿留在队列等待。"), { egressPassEnded: true },
    );
    entry.beat = beat(run, tracked, lease, entry.revoke);
    active.set(run.id, entry);
    try {
      let freshRouteCheck;
      const beforeSubmit = run.egressPassId && ((route) => {
        if (db().isTransaction) {
          if (!freshRouteCheck) throw passEnded;
        } else {
          refreshPublishPassRoutes({ accountIds: [run.lane], readSystem: readPassSystem });
          // A reservation may re-enter this guard synchronously. Never carry that
          // route reading across an await or spawn a system command with a write lock.
          const check = {};
          freshRouteCheck = check;
          queueMicrotask(() => { if (freshRouteCheck === check) freshRouteCheck = null; });
        }
        const account = getAccount(run.lane);
        if (publishPassIds().get(run.lane) !== run.egressPassId || !account || account.is_manual ||
            account.paused_until > now() || !["ok", "expiring"].includes(account.state) ||
            (route !== undefined && !checkSelectedPassRoute(run.lane, run.egressPassId, route?.fingerprint ?? null))) {
          throw passEnded;
        }
      });
      const handling = handler(run, collectionBudget(run), lease
        ? { stillCurrent: owned, finishRecorded, beforeSubmit, signal: ownership.signal }
        : undefined);
      if (lease) await Promise.race([handling, lost.promise]);
      else await handling;
      finishOwned(null);
    } catch (err) {
      if ((run.target_type === "publish" && isPublishDeleted(run.target_id)) ||
          deletedListCheckpoint(run, handlers.listPlatforms?.[listAccount?.platform], now())) {
        finishOwned(err);
        return;
      }
      if (passEnded && err === passEnded) {
        try {
          submissionTransaction(() => {
            if (!owned()) return;
            const row = getPublishRow(run.target_id);
            if (row.state === "queued") verifyEgressDeferral(row, lease);
            else transitionPublish(row.id, "queued", { reason: EGRESS_PASS_ENDED, egressLease: lease });
            db().prepare("UPDATE run SET state='queued', lease_until=NULL WHERE id=?").run(run.id);
            if (tracked) recordInternationalExecution(db().prepare("SELECT * FROM run WHERE id=?").get(run.id));
            emit({ type: "publish.attempt_failed", severity: "warn", publishId: row.id,
              payload: { error_code: EGRESS_PASS_ENDED, message: err.message, runId: run.id } });
          });
        } catch (error) {
          finishOwned(new AdapterError("result_unconfirmed", "发布任务的投稿状态已变化，请核对发布结果。", { cause: error }));
        }
        return;
      }
      if (run.lane && isCollection(run.kind)) {
        const account = listAccount ?? (run.kind === "collect" ? getAccount(run.lane) : null);
        const platformError = run.kind === "collect" ? err?.cause ?? err : err;
        const paused = account && err?.code !== "quota" &&
          pauseForPlatformError(run.lane, account.platform, platformError, run.kind, now());
        if (paused) {
          giveUp(run, new AdapterError("platform_reject", paused.reason, { cause: err, evidence: err.evidence }), paused.reason, run.attempts + 1, paused);
          return;
        }
        if (listAccount && err?.code === "auth") {
          expireAccountLogin(run.lane, { source: "list", at: now(), checked: true, expected: account, error: err });
        }
      }
      finishOwned(err);
    } finally {
      clearInterval(entry.beat);
      if (active.get(run.id) === entry) active.delete(run.id);
      if (isCollection(run.kind)) onCollectionFinished?.();
      if (passEnded) publishPassIds();
    }
  }

  /** One pass: recover interrupted work, then fill free slots. Returns how many started. */
  async function tick() {
    if (stopping) return 0;
    await sweep();
    const started = [];
    while (active.size < concurrency) {
      const verifiedRoutes = new Map();
      if (handlers.publishPassRouteFingerprint) {
        for (const [accountId, passId] of duePasses()) {
          const account = getAccount(accountId);
          if (!usesSubmissionLedger(account?.platform)) continue;
          const fingerprint = await handlers.publishPassRouteFingerprint(account);
          if (checkSelectedPassRoute(accountId, passId, fingerprint)) verifiedRoutes.set(accountId, passId);
        }
        if (stopping) break;
      }
      const run = claim(verifiedRoutes);
      if (!run) break;
      started.push(execute(run));
      if (!handlers[run.kind]) break; // unknown kind: fail fast instead of spinning
    }
    await Promise.all(started);
    return started.length;
  }

  async function loop({ every = 1000 } = {}) {
    for (;;) {
      if (stopping) break;
      try {
        await tick();
      } catch (err) {
        log(`[runner] tick 出错：${err.message}`);
      }
      await new Promise((r) => setTimeout(r, every));
    }
  }

  return {
    tick,
    loop,
    sweep,
    claim,
    get activeCount() {
      return active.size;
    },
    get collecting() {
      return [...active.values()].some(({ collecting }) => collecting);
    },
    stop() {
      stopping = true;
    },
    state() {
      const d = db();
      return {
        queued: d.prepare("SELECT COUNT(*) n FROM run WHERE state='queued'").get().n,
        running: d.prepare("SELECT COUNT(*) n FROM run WHERE state='running'").get().n,
        failed: d.prepare("SELECT COUNT(*) n FROM run WHERE state='failed'").get().n,
        active: active.size,
      };
    },
  };
}

/** Convenience: queue a publish for one row, with the account as its lane. */
export function queuePublish(publish, { priority = 100, runAfter = null } = {}) {
  return enqueue({
    kind: "publish",
    targetType: "publish",
    targetId: publish.id ?? publish,
    lane: publish.account_id ?? publish.accountId ?? null,
    priority,
    runAfter,
  });
}

export function queueCollect(publishId, accountId, { priority = 200, runAfter = null } = {}) {
  return enqueue({ kind: "collect", targetType: "publish", targetId: publishId, lane: accountId, priority, runAfter });
}

/** 手动刷新复用同账号的任务，保留已有的失败次数。 */
export function queueListNow(account, at = Date.now()) {
  const conn = open();
  conn.exec("BEGIN IMMEDIATE");
  try {
    const pending = pendingAccountList(account.id);
    let result;
    if (pending?.state === "running") {
      result = { runId: pending.id };
    } else if (waitingForCollectionQuota(pending, at)) {
      result = { message: pending.last_error };
    } else {
      const targetId = `list_manual:${account.id}:${at}`;
      if (pending) {
        conn.prepare("UPDATE run SET kind='list_head', target_id=?, target_type=?, run_after=?, priority=180 WHERE id=?")
          .run(targetId, LIST_MANUAL, at, pending.id);
      }
      result = { runId: pending?.id ?? enqueue({ kind: "list_head", targetType: LIST_MANUAL, targetId, lane: account.id, priority: 180, runAfter: at }) };
    }
    conn.exec("COMMIT");
    return result;
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

export { newId };

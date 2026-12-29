import { atomicWriteSync, isWindowsFileBusy, readStateFileSync, retryFileSync } from "../../core/src/atomic-file.mjs";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, futimesSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { DIRECT_RESCHEDULE, getGroupSnapshot, ping, requestDeliverySchedule } from "../../relay/src/client.mjs";
import { projectGroupSnapshot } from "../../relay/src/group-snapshot.mjs";

const leaseMs = 60_000;

export function statIfPresent(path) {
  return statSync(path, { throwIfNoEntry: false });
}

function sameFile(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    throw err;
  }
}

export function readLock(path) {
  return retryFileSync(() => readLockOnce(path));
}

function readLockOnce(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    const pid = Number(readFileSync(fd, "utf8").trim());
    return { stat, pid, live: Date.now() - stat.mtimeMs < (pid ? leaseMs : 500) && (!pid || pidAlive(pid)) };
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeLock(path, expected, { stale = false } = {}) {
  // Serialize removals so a second reaper cannot unlink a replacement lock.
  // Publish a nonempty guard directory atomically. Only its unique marker can
  // be removed on recovery, and rmdir cannot remove a replacement guard.
  const guard = path + ".remove";
  const marker = process.pid + "-" + randomUUID();
  const candidate = guard + "." + marker;
  mkdirSync(candidate, { mode: 0o700 });
  function clearGuard(owner) {
    rmSync(join(guard, owner), { force: true });
    try {
      rmdirSync(guard);
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
    }
  }
  try {
    writeFileSync(join(candidate, marker), "", { mode: 0o600, flag: "wx" });
    try {
      renameSync(candidate, guard);
    } catch (err) {
      if (!["ENOTEMPTY", "EEXIST"].includes(err.code) &&
          !(isWindowsFileBusy(err) && statIfPresent(guard)?.isDirectory())) throw err;
      try {
        for (const owner of readdirSync(guard)) {
          if (!pidAlive(Number(owner.split("-")[0]))) clearGuard(owner);
        }
      } catch (scanError) {
        if (scanError.code !== "ENOENT") throw scanError;
      }
      return false;
    }
    try {
      const current = readLock(path);
      if (sameFile(expected, current.stat) && (!stale || !current.live)) rmSync(path);
      return true;
    } finally {
      clearGuard(marker);
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
}

export async function acquireLock(path) {
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, String(process.pid) + "\n");
        const identity = fstatSync(fd);
        const owns = () => sameFile(identity, statIfPresent(path));
        return {
          owns,
          beat() {
            const now = new Date();
            futimesSync(fd, now, now);
          },
          async release() {
            try {
              while (owns() && !removeLock(path, identity)) await wait(25);
            } finally {
              closeSync(fd);
            }
          },
        };
      } catch (err) {
        closeSync(fd);
        throw err;
      }
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const observed = readLock(path);
      if (observed.live && observed.pid) return null;
      if (observed.live || (observed.stat && !removeLock(path, observed.stat, { stale: true }))) await wait(25);
    }
  }
}

const hour = 3600_000;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const keyEncoding = /^[A-Za-z0-9_-]{43}$/;
const delays = [30_000, 60_000, 120_000, 300_000, 900_000];
const mac = (key, message) => createHmac("sha256", key).update(message).digest();

export function directRetryDelay(attempts, random = Math.random) {
  return Math.round(delays[Math.min(attempts - 1, delays.length - 1)] * (0.8 + 0.4 * random()));
}

export const publisherQueued = (name) =>
  `${name || "发布机"}现在连不上，这一期先在这台电脑上排着。两台都开着、连得上时会自动交过去。`;
export const publisherUnreachable = "发布机现在连不上，连上后再看";

function validInbox(inbox) {
  return inbox?.v === 1 && Number.isInteger(inbox.port) && inbox.port >= 1 && inbox.port <= 65535 &&
    typeof inbox.kid === "string" && identifier.test(inbox.kid) &&
    typeof inbox.inboxKey === "string" && keyEncoding.test(inbox.inboxKey) &&
    Buffer.from(inbox.inboxKey, "base64url").toString("base64url") === inbox.inboxKey;
}

function privateJson(path) {
  return retryFileSync(() => readPrivateJson(path));
}

function readPrivateJson(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) || stat.size > 4 * 1024 ** 2) return null;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch (error) {
    if (isWindowsFileBusy(error)) throw error;
    if (["ENOENT", "ELOOP", "EACCES", "EPERM"].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function allowedRemoteAddress(address) {
  if (typeof address !== "string") return false;
  if (isIP(address) === 4) {
    const [first, second] = address.split(".").map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  return isIP(address) === 6 && /^fd7a:115c:a1e0:/i.test(address) && !address.includes("%");
}

const addressKey = (address) => isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address;

function registeredPublishers(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => identifier.test(row?.deviceId ?? "") && validInbox(row.inbox) &&
    Array.isArray(row.inbox.addresses) && Array.isArray(row.groupSnapshot?.groups))
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.deviceId.localeCompare(b.deviceId));
}

function mergePublisherSnapshots(cache, publishers, { live = new Map(), selected, allowRegistered, freshRegistered, relaySnapshot } = {}) {
  const snapshots = new Map();
  const keep = (deviceId, snapshot, source, viaRelay, replaceDirect, force) => {
    if (!snapshot) return;
    const previous = snapshots.get(deviceId);
    const direct = source === "direct";
    if (direct || force || !previous || (previous.source === "direct" ? replaceDirect :
      !Number.isSafeInteger(previous.snapshot.reportedAt) || snapshot.reportedAt >= previous.snapshot.reportedAt)) {
      snapshots.set(deviceId, { snapshot, source: direct ? "direct" : "registered", viaRelay });
    }
  };
  const previousId = cache.groupSnapshot?.device?.id;
  for (const row of registeredPublishers(cache.publishers)) {
    keep(row.deviceId, row.groupSnapshot, row.groupSnapshotSource, row.groupSnapshotViaRelay);
  }
  keep(previousId, cache.groupSnapshot, cache.groupSnapshotSource, cache.groupSnapshotViaRelay || cache.groupSnapshotSource === "relay");
  for (const row of publishers) {
    keep(row.deviceId, row.groupSnapshot, row.groupSnapshotSource, row.groupSnapshotViaRelay, allowRegistered?.has(row.deviceId), freshRegistered);
  }
  keep(relaySnapshot?.device?.id, relaySnapshot, "registered", true);
  for (const [deviceId, snapshot] of live) keep(deviceId, snapshot, "direct");
  const chosen = snapshots.get(selected ?? previousId);
  return {
    ...cache,
    publishers: publishers.map((row) => {
      const { snapshot, source, viaRelay } = snapshots.get(row.deviceId);
      return { ...row, groupSnapshot: snapshot, groupSnapshotSource: source, groupSnapshotViaRelay: viaRelay || undefined };
    }),
    groupSnapshot: chosen?.snapshot,
    groupSnapshotSource: chosen?.source,
    groupSnapshotViaRelay: chosen?.viaRelay || undefined,
  };
}

export function createMakerInbox({ dataDir, pointerPath, offline, saveJson, remember = true, pidAlive, fetchImpl = fetch, interfaces = networkInterfaces, now = Date.now }) {
  const cachePath = (cfg, kind) => join(dataDir, `inbox-${cfg.accountId}-${kind}.json`);
  const onlinePublishers = (cache) => registeredPublishers(cache?.publishers);
  const matchesGroup = (snapshot, group) => !group || snapshot?.groups?.some((entry) => entry?.name === group);
  const readLocal = (cfg) => {
    const local = privateJson(pointerPath);
    return validInbox(local) && identifier.test(local.deviceId ?? "") && local.accountId === cfg.accountId &&
      Number.isSafeInteger(local.pid) && local.pid > 0 && pidAlive(local.pid) ? local : null;
  };
  const diagnose = (cfg, selected, attempts) => {
    if (remember) saveJson(cachePath(cfg, "details"), { at: now(), selected, attempts });
  };
  const publisherCache = (cfg) => {
    const saved = remember && privateJson(cachePath(cfg, "publishers"));
    return saved && mergePublisherSnapshots(saved, onlinePublishers(saved));
  };
  const writePublisherCache = (cfg, cache, publishers, options) => {
    const merged = mergePublisherSnapshots(cache, publishers, options);
    if (remember) saveJson(cachePath(cfg, "publishers"), merged);
    return merged;
  };

  async function probe(candidate, signal, attempts, group, freshGroups, readSnapshot) {
    const { deviceId, inbox, address, snapshot, kind } = candidate;
    const url = `http://${isIP(address) === 6 ? `[${address}]` : address}:${inbox.port}`;
    const start = performance.now();
    let result = "unreachable";
    let verifyAgain = false;
    try {
      const timeout = AbortSignal.timeout(kind === "local" ? 500 : 5000);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const nonce = randomBytes(24).toString("base64url");
      const path = `/v1/ping?nonce=${nonce}&kid=${inbox.kid}`;
      const res = await fetchImpl(url + path, { signal: deadline, redirect: "error" });
      if (!res.ok) {
        await res.body?.cancel();
        verifyAgain = res.status === 401;
        result = verifyAgain ? "inbox_unauthorized" : "inbox_unavailable";
        return { verifyAgain };
      }
      const proof = await res.json().catch(() => null);
      const key = Buffer.from(inbox.inboxKey, "base64url");
      const expected = mac(key, `hifabu-inbox-proof\n${nonce}`);
      if (proof?.deviceId !== deviceId || proof.kid !== inbox.kid || !Number.isSafeInteger(proof.now) ||
          !/^[0-9a-f]{64}$/.test(proof.proof ?? "") || !timingSafeEqual(Buffer.from(proof.proof, "hex"), expected)) {
        result = "inbox_identity_mismatch";
        return { verifyAgain: true };
      }
      const verifiedAt = performance.now();
      const token = ({ method, path }) => {
        const ts = proof.now + Math.round(performance.now() - verifiedAt);
        const sig = mac(key, `${method}\n${path}\n${ts}`).toString("hex");
        return { authorization: `Hifabu-Inbox v=1, device=${deviceId}, kid=${inbox.kid}, ts=${ts}, sig=${sig}` };
      };
      const connection = { url, token };
      const needsSnapshot = freshGroups || group || !snapshot;
      const groups = needsSnapshot ? await readSnapshot(deviceId, connection, deadline).catch((err) => {
        if (freshGroups || group || err.status === 401) throw err;
        return null;
      }) : snapshot;
      if (!groups && (freshGroups || group)) {
        result = "group_snapshot_unavailable";
        return {};
      }
      if (!matchesGroup(groups, group)) {
        result = "group_not_found";
        return {};
      }
      result = "connected";
      const name = candidate.name || (typeof groups?.device?.name === "string" ? groups.device.name : null);
      return { connection, snapshot: groups, deviceId, name, kind, address, kid: inbox.kid };
    } catch (err) {
      verifyAgain = err.status === 401;
      result = signal?.aborted ? "cancelled" : err.name === "TimeoutError" ? "timeout" : verifyAgain ? "inbox_unauthorized" : "unreachable";
      return { verifyAgain };
    } finally {
      attempts.push({ kind, deviceId, result, elapsedMs: Math.round(performance.now() - start) });
    }
  }

  async function select(cfg, { group, deviceId, signal, refresh = false, freshGroups = false } = {}) {
    const attempts = [];
    const local = readLocal(cfg);
    const cache = publisherCache(cfg);
    let publishers = onlinePublishers(cache);
    let hasPublisherDirectory = cache?.available === true;
    const routes = (remember && privateJson(cachePath(cfg, "routes"))) || {};
    const triedDevices = new Set();
    const snapshotReads = new Map();
    const live = new Map();
    let registrations;
    const readSnapshot = (deviceId, connection, deadline) => {
      if (!snapshotReads.has(deviceId)) {
        snapshotReads.set(deviceId, (async () => {
          const snapshot = await getGroupSnapshot({ ...connection, signal: deadline });
          if (snapshot?.device?.id !== deviceId) return null;
          const view = projectGroupSnapshot(snapshot);
          live.set(deviceId, view);
          return view;
        })());
      }
      return snapshotReads.get(deviceId);
    };
    const tried = new Set();
    let verifyAgain = refresh;
    let refreshed = false;
    const candidates = () => offline ? [] : publishers.filter((row) => !deviceId || deviceId === row.deviceId);
    const matches = (row) => matchesGroup(row.groupSnapshot, group);
    const ordered = () => {
      const [matching, remaining] = [[], []];
      for (const row of candidates()) (matches(row) ? matching : remaining).push(row);
      return matching.concat(remaining);
    };
    const cachedEligible = candidates().filter(matches);
    let localAddresses;
    const remoteAddresses = (publisher) => {
      localAddresses ??= new Set(Object.values(interfaces()).flatMap((entries) => entries ?? []).map(({ address }) => address)
        .filter(allowedRemoteAddress).map(addressKey));
      const addresses = [...new Set(publisher.inbox.addresses.filter(allowedRemoteAddress))];
      if (addresses.some((address) => localAddresses.has(addressKey(address)))) addresses.unshift("127.0.0.1");
      return addresses;
    };
    const tryOne = async (candidate, combined = signal) => {
      const { address, deviceId, inbox } = candidate;
      const identity = `${deviceId}/${address}/${inbox.port}/${inbox.kid}/${inbox.inboxKey}`;
      if (tried.has(identity)) return;
      tried.add(identity);
      triedDevices.add(deviceId);
      const reply = await probe(candidate, combined, attempts, group, freshGroups, readSnapshot);
      verifyAgain ||= reply.verifyAgain;
      return reply.connection && reply;
    };
    const tryLocal = () => local && !(offline && freshGroups) && (!deviceId || deviceId === local.deviceId)
      ? tryOne({ deviceId: local.deviceId, inbox: local, address: "127.0.0.1", kind: "local" })
      : null;
    const tryRemote = async (publisher) => {
      const addresses = remoteAddresses(publisher);
      const candidate = { ...publisher, kind: "remote", snapshot: publisher.groupSnapshot };
      const winner = new AbortController();
      const combined = signal ? AbortSignal.any([signal, winner.signal]) : winner.signal;
      const probes = addresses.map(async (address, index) => {
        if (index) await wait(index * 250, undefined, { signal: combined });
        const reply = await tryOne({ ...candidate, address }, combined);
        if (!reply) throw new Error("inbox_unavailable");
        return reply;
      });
      try {
        return await Promise.any(probes);
      } catch {
        return null;
      } finally {
        winner.abort();
        await Promise.allSettled(probes);
      }
    };
    const update = async () => {
      verifyAgain = false;
      refreshed = true;
      try {
        if (typeof cfg.listInboxes !== "function") return;
        registrations = registeredPublishers(await cfg.listInboxes()).map((row) => ({
          ...row, groupSnapshotSource: "registered", groupSnapshotViaRelay: undefined,
        }));
        if (freshGroups) registrations = registrations.flatMap((row) => {
          try {
            return [{ ...row, groupSnapshot: projectGroupSnapshot(row.groupSnapshot, row.deviceId) }];
          } catch (err) {
            if (err.code !== "invalid_group_snapshot") throw err;
            return [];
          }
        });
        const current = publisherCache(cfg) ?? {};
        hasPublisherDirectory = true;
        publishers = mergePublisherSnapshots(current, registrations).publishers;
      } catch (err) {
        if (err.status === 401) {
          registrations = publishers = [];
          hasPublisherDirectory = true;
        }
      }
    };
    const finish = (route) => {
      signal?.throwIfAborted();
      let current = publisherCache(cfg) ?? { at: 0, publishers: [] };
      const registered = freshGroups ? registrations?.[0] : undefined;
      if (live.size || registrations) {
        triedDevices.delete(route?.deviceId);
        if (registrations) current = { ...current, at: now(), available: hasPublisherDirectory };
        const selected = (route && live.has(route.deviceId) ? route.deviceId : undefined)
          ?? registered?.deviceId ?? current.groupSnapshot?.device?.id
          ?? live.keys().next().value ?? registrations?.[0]?.deviceId;
        current = writePublisherCache(cfg, current, registrations ?? current.publishers, {
          live, selected, allowRegistered: registrations && triedDevices, freshRegistered: freshGroups && registrations,
        });
      }
      const cachedRelaySnapshot = current.groupSnapshotViaRelay ? current.groupSnapshot : undefined;
      const cachedSnapshot = (cachedRelaySnapshot ? undefined : current.groupSnapshot)
        ?? current.publishers.find((row) => !row.groupSnapshotViaRelay)?.groupSnapshot;
      const snapshots = freshGroups ? { registeredSnapshot: registered?.groupSnapshot, cachedSnapshot, cachedRelaySnapshot } : {};
      if (route && remember) {
        const { address, kid, kind, deviceId, name } = route;
        const remembered = { address, kid, kind, port: Number(new URL(route.connection.url).port) || 80, name, at: now() };
        const current = privateJson(cachePath(cfg, "routes")) ?? {};
        saveJson(cachePath(cfg, "routes"), { ...current, [deviceId]: remembered });
        diagnose(cfg, { kind, deviceId, name }, attempts);
      }
      if (route) return { route, name: route.name, refreshed, hasPublisherDirectory, directSnapshot: live.get(route.deviceId), ...snapshots };
      diagnose(cfg, null, attempts);
      const publisher = candidates().find(matches) ?? cachedEligible[0];
      return { name: routes[deviceId ?? local?.deviceId]?.name ?? publisher?.name, refreshed, hasPublisherDirectory, ...snapshots };
    };

    let route;
    const lastRemote = cachedEligible.filter(({ deviceId }) => routes[deviceId]?.kind === "remote")
      .sort((a, b) => routes[b.deviceId].at - routes[a.deviceId].at)[0];
    const lastLocal = routes[local?.deviceId];
    if (!(offline && freshGroups) && local && lastLocal?.kind === "local" && lastLocal.kid === local.kid && lastLocal.port === local.port &&
        (!lastRemote || lastLocal.at >= routes[lastRemote.deviceId].at)) route = await tryLocal();
    if (!route && lastRemote && !refresh) {
      const { deviceId, inbox } = lastRemote;
      const last = routes[deviceId];
      const addresses = remoteAddresses(lastRemote);
      if (last.kid === inbox.kid && last.port === inbox.port && addresses.includes(last.address)) {
        const candidate = { ...lastRemote, kind: "remote", snapshot: lastRemote.groupSnapshot };
        if (addresses[0] === "127.0.0.1") route = await tryOne({ ...candidate, address: addresses[0] });
        route ??= await tryOne({ ...candidate, address: last.address });
      }
    }
    route ??= await tryLocal();
    if (route || offline) return finish(route);
    if (freshGroups) {
      for (const publisher of cachedEligible) {
        route = await tryRemote(publisher);
        if (route) return finish(route);
      }
      await update();
    } else if (verifyAgain || !cache || now() - cache.at >= hour || !cachedEligible.length) await update();
    for (;;) {
      for (const publisher of ordered()) {
        route = await tryRemote(publisher);
        if (route) return finish(route);
        if (verifyAgain && !refreshed) break;
      }
      if (!verifyAgain || refreshed) return finish(null);
      await update();
    }
  }

  return {
    select,
    async publishers(cfg) {
      const local = readLocal(cfg);
      const directory = offline ? [] : await cfg.listInboxes?.().then(registeredPublishers)
        .catch(() => onlinePublishers(publisherCache(cfg))) ?? [];
      const choices = new Map(directory.map(({ deviceId, name, groupSnapshot }) =>
        [deviceId, { id: deviceId, name: groupSnapshot?.device?.name ?? name ?? "发布机" }]));
      if (local && !choices.has(local.deviceId)) choices.set(local.deviceId, { id: local.deviceId, name: "这台电脑上的发布机" });
      return [...choices.values()];
    },
    rememberGroupSnapshot(cfg, snapshot, source = "direct") {
      const current = publisherCache(cfg) ?? { at: 0, publishers: [] };
      const selected = snapshot.device.id;
      const options = source === "direct" ? { live: new Map([[selected, snapshot]]) } : { relaySnapshot: snapshot };
      return writePublisherCache(cfg, current, current.publishers, { selected, ...options }).groupSnapshot;
    },
    details: (cfg) => privateJson(cachePath(cfg, "details")),
    recordRelay(cfg) {
      const { attempts = [] } = privateJson(cachePath(cfg, "details")) ?? {};
      diagnose(cfg, { kind: "relay" }, attempts);
    },
    clear(cfg, remove) {
      for (const kind of ["publishers", "routes", "details"]) remove(cachePath(cfg, kind));
    },
  };
}

const notConnected = "没有改，现在连不上发布机。";
const uncertain = "这次有没有存上还不确定。";
const notSupported = "发布机还不支持直接改期，请到发布机系统页点「现在更新」，或者在发布机上改。";
const scheduleError = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });

function readPending(path) {
  let text;
  try {
    text = readStateFileSync(path);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const pending = JSON.parse(text);
  if (!Array.isArray(pending)) throw scheduleError("delivery_reschedule_state", "无法核对本机的改期记录，请先查清之前的改期结果。");
  return pending;
}

/** A saved intent is only used by an explicit retry. Nothing scans or sends it in the background. */
export function createMakerReschedule({ inbox, dataDir, connection, log = () => {} }) {
  const fail = (code, message, detail) => {
    log(`[delivery.reschedule] ${code} ${message}`);
    throw scheduleError(code, message, detail);
  };
  return async ({ id, publisher, requestId, items }) => {
    if (!/^dl_[0-9a-f]{12,32}$/.test(id) || (publisher != null && !identifier.test(publisher)) ||
        (items === undefined) !== (requestId === undefined) ||
        (items !== undefined && (!publisher || !items.length || items.length > 500 || !requestId.trim() || requestId.length > 200))) {
      throw scheduleError("E_BAD_REQUEST", "查询请指定投递和发布机，保存时还要给请求编号和逐条的新时间。");
    }
    const cfg = await connection();
    if (cfg?.role !== "maker" || typeof cfg.accountId !== "string" || !identifier.test(cfg.accountId)) {
      fail("cloud_login_required", "请先用制作机身份登录 Hifabu。");
    }
    if (!publisher) return { publishers: await inbox.publishers(cfg) };
    const select = () => inbox.select(cfg, { deviceId: publisher });
    const reachable = async () => {
      const route = (await select()).route;
      if (!route || route.deviceId !== publisher) return {};
      try {
        const info = await ping(route.connection);
        return info.features?.includes(DIRECT_RESCHEDULE) ? { direct: route.connection } : { outdated: true };
      } catch {
        return {};
      }
    };
    const read = async (direct) => {
      const view = await requestDeliverySchedule(direct, id);
      if (!Array.isArray(view?.drafts)) throw scheduleError("delivery_reschedule_reply", "没有收到发布机的改期列表。");
      return view;
    };
    const remoteFailure = (err) => {
      const { conflicts, suggestion, suggestedAt } = err.data ?? {};
      fail(err.code, err.message, { conflicts, suggestion, suggestedAt });
    };
    if (items === undefined) {
      const { direct, outdated } = await reachable();
      if (outdated) fail("delivery_reschedule_unsupported", notSupported);
      if (!direct) fail("delivery_reschedule_unavailable", notConnected);
      try {
        return await read(direct);
      } catch (err) {
        return remoteFailure(err);
      }
    }

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const path = join(dataDir, `inbox-${cfg.accountId}-reschedule.json`);
    const lock = await acquireLock(path + ".lock");
    if (!lock) fail("delivery_reschedule_busy", "这台制作机正在核对另一笔改期，请稍后再试。");
    const heartbeat = setInterval(() => lock.beat(), 2000);
    try {
      const pending = readPending(path);
      const previous = pending.find((row) => row.body.requestId === requestId);
      const body = { requestId, items };
      if (previous && (previous.publisher !== publisher || previous.id !== id || JSON.stringify(previous.body) !== JSON.stringify(body))) {
        fail("E_REQUEST_REUSED", "这个请求编号已用于另一份改期内容，请用原来的内容查清结果。");
      }
      const ids = new Set(items.map((item) => item?.publishId));
      if (!previous && pending.some((row) =>
        row.publisher === publisher && row.body.items.some((item) => ids.has(item.publishId)))) {
        fail("delivery_reschedule_pending", "之前这批稿的改期结果还不确定，请先用原来的请求查清结果。");
      }
      const intent = previous ?? { publisher, id, body };
      const save = (rows) => atomicWriteSync(path, JSON.stringify(rows), { flush: true });
      const clear = () => save(pending.filter((row) => row !== previous));
      const { direct, outdated } = await reachable();
      if (!direct) {
        if (previous) return { status: "uncertain", requestId, message: uncertain };
        if (outdated) fail("delivery_reschedule_unsupported", notSupported);
        fail("delivery_reschedule_unavailable", notConnected);
      }
      if (!previous) save([...pending, intent]);
      let mayHaveSaved = Boolean(previous);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await requestDeliverySchedule(direct, id, intent.body);
          if (result?.requestId !== requestId || !Array.isArray(result.moved) || !Array.isArray(result.unchanged)) {
            throw scheduleError("delivery_reschedule_reply", "没有收到完整的改期结果。");
          }
          clear();
          return { ...result, message: "改期已核对，平台稿还要在 Hifabu 里确认才会发。" };
        } catch (err) {
          if (!mayHaveSaved && err.notSent) {
            clear();
            fail("delivery_reschedule_unavailable", notConnected);
          }
          // A conflict is computed after checking the saved request. Other 4xx replies
          // may come from a changed login or a server that can no longer find the receipt.
          const conflict = err.status === 409 && (Array.isArray(err.data?.conflicts) || err.data?.error === "E_REQUEST_REUSED");
          const rejected = conflict || (!mayHaveSaved && err.status >= 400 && err.status < 500);
          if (rejected) {
            clear();
            return remoteFailure(err);
          }
          mayHaveSaved = true;
        }
      }
      log("[delivery.reschedule] delivery_reschedule_uncertain " + uncertain);
      const drafts = await read(direct).then((view) => view.drafts.filter(({ publishId }) => ids.has(publishId))).catch(() => []);
      return {
        status: "uncertain", requestId, ...(drafts.length && { drafts }),
        message: drafts.length
          ? `当前时间是 ${drafts.map(({ cut, platform, account, at }) => `${cut} / ${platform} / ${account} ${at == null ? "无" : new Date(at).toISOString()}`).join("、")}，${uncertain}`
          : uncertain,
      };
    } finally {
      clearInterval(heartbeat);
      await lock.release();
    }
  };
}

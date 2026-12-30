import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LINES, probeEgress } from "../../core/src/egress.mjs";
import { accountProfile, closeAccount, openAccount, openProbeBrowser, sameProbeProcess } from "../src/index.mjs";

const home = mkdtempSync(join(tmpdir(), "vk-probe-test-"));
const chrome = fileURLToPath(new URL("./fixtures/fake-chrome.mjs", import.meta.url));
const probeLog = join(home, "probes.jsonl");
process.env.HIFABU_HOME = home;
process.env.HIFABU_CHROME_BIN = chrome;
process.env.FAKE_CHROME_PROBE_LOG = probeLog;
after(() => rmSync(home, { recursive: true, force: true }));

function launches() {
  return readFileSync(probeLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

const countries = new Map([["11.0.113.24", "US"], ["12.51.100.61", "US"], ["13.0.2.7", "JP"], ["14.64.1.9", "CN"]]);
const geo = { city: { lookup: (ip) => ({ country: { iso_code: countries.get(ip) } }) } };
const zone = (ip) => JSON.stringify({ code: 0, data: { addr: ip } });
const ipip = (ip) => JSON.stringify({ ret: "ok", data: { ip } });
const ipify = (ip) => JSON.stringify({ ip });

test("ACC-egress-probe-01/02 一轮只启动一个浏览器，忽略残留窗口，连续探测后退出并删除临时目录", async (t) => {
  const legacy = accountProfile("egress-probe");
  mkdirSync(legacy, { recursive: true });
  const lock = join(legacy, "SingletonLock");
  writeFileSync(lock, "legacy");
  const started = spawn(process.execPath, [chrome, `--user-data-dir=${legacy}`, "--fake-no-listener"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(async () => {
    const exited = once(started, "exit");
    started.kill();
    await exited;
  });
  await once(started, "message");
  const account = await openAccount({ accountId: "acc_regular", headless: false });
  t.after(() => closeAccount("acc_regular"));
  const marker = JSON.parse(readFileSync(join(accountProfile("acc_regular"), ".vk-driver.json"), "utf8"));

  const calls = [];
  const hung = Symbol("回显不结束");
  const disconnected = Promise.withResolvers();
  let requestArrived = false;
  let replies;
  const respond = (route, path, req, res) => {
    calls.push([route, path]);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    assert.ok(replies.has(path), path);
    const body = replies.get(path);
    if (body === hung) {
      requestArrived = true;
      res.once("close", disconnected.resolve);
      return;
    }
    res.statusCode = body === null ? 503 : 200;
    res.end(body);
  };
  const server = createServer((req, res) => respond("direct", req.url, req, res)).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const proxy = createServer((req, res) => respond("proxy", pathOf(req.url), req, res)).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => {
    proxy.close(resolve);
    proxy.closeAllConnections();
  }));
  await once(server, "listening");
  if (!proxy.listening) await once(proxy, "listening");
  process.env.FAKE_CHROME_ECHO_ORIGIN = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    delete process.env.FAKE_CHROME_ECHO_ORIGIN;
    delete process.env.HIFABU_TEST_CHROME_ARGS;
  });

  const [domestic, overseas] = LINES;
  const pathOf = (url) => {
    const parsed = new URL(url);
    return `/${parsed.hostname}${parsed.pathname}${parsed.search}`;
  };
  const cn = [domestic.echo, ...domestic.backups].map(pathOf);
  const intl = [overseas.echo, ...overseas.backups].map(pathOf);
  const baseline = [
    ...cn.map((path, index) => [path, [zone("14.64.1.9"), ipip("11.0.113.24"), "12.51.100.61"][index]]),
    ...intl.map((path, index) => [path, ["14.64.1.9", ipify("13.0.2.7"), "13.0.2.7"][index]]),
  ];
  const cases = [
    { changes: [], expected: ["CN", "CN"], order: [cn[0], intl[0]] },
    {
      proxy: true, changes: [[cn[0], zone("13.0.2.7")], [intl[0], "13.0.2.7"]],
      expected: ["JP", "JP"], order: [cn[0], intl[0]],
    },
    {
      proxy: true, bypass: "api.bilibili.com", changes: [[intl[0], "13.0.2.7"]],
      expected: ["CN", "JP"], order: [cn[0], intl[0]],
    },
    {
      proxy: true, bypass: "api.bilibili.com", changes: [[cn[0], null], [intl[0], "Chrome/131.0.1.1"]],
      expected: ["US", "JP"], order: [...cn, ...intl],
    },
    { changes: [[cn[0], null], [cn[1], ipip("10.0.0.1")], [intl[0], null], [intl[2], "14.64.1.9"]], expected: [null, null], order: [...cn, ...intl] },
  ];
  for (const [index, { changes, expected, order, proxy: viaProxy, bypass }] of cases.entries()) {
    const args = viaProxy ? [`--proxy-server=http://127.0.0.1:${proxy.address().port}`] : [];
    if (bypass) args.push(`--proxy-bypass-list=${bypass}`);
    process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify(args);
    replies = new Map([...baseline, ...changes]);
    calls.length = 0;
    const { lines } = await probeEgress({ geo, log: () => {} });
    assert.deepEqual(lines.map((line) => line.countryCode ?? null), expected);
    assert.deepEqual(calls, order.map((path) => [viaProxy && !path.startsWith(`/${bypass}/`) ? "proxy" : "direct", path]));
    const rounds = launches();
    assert.equal(rounds.length, index + 1);
    assert.equal(new Set(rounds.map(({ profile }) => profile)).size, rounds.length);
    const { pid, profile } = rounds.at(-1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(profile), false);
    assert.doesNotThrow(() => process.kill(started.pid, 0));
    assert.doesNotThrow(() => process.kill(marker.pid, 0));
    assert.equal(readFileSync(lock, "utf8"), "legacy");
    assert.equal(account.closed, false);
  }
  await t.test("回显超时会断开请求，下一地址仍用本轮浏览器", { timeout: 5000 }, async (t) => {
    replies = new Map([[cn[0], hung], [cn[1], ipip("11.0.113.24")]]);
    const browser = await openProbeBrowser();
    t.after(() => browser.close());
    assert.equal(await browser.getText(domestic.backups[0]), ipip("11.0.113.24"));
    // 系统计时器会比预定时刻早几毫秒触发。固定提前 20 毫秒，确认断开不靠对表。
    const { setTimeout: realSetTimeout } = globalThis;
    const early = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => realSetTimeout(fn, ms > 500 ? ms - 20 : ms, ...args));
    await assert.rejects(browser.getText(domestic.echo, 1000));
    early.mock.restore();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(requestArrived, "回显超时前请求没有到达本地服务端，无法验证超时断开（浏览器 1 秒内没把请求发出去）");
    await disconnected.promise;
    assert.equal(await browser.getText(domestic.backups[0]), ipip("11.0.113.24"));
    assert.equal(launches().length, cases.length + 1);
  });
});

test("ACC-egress-probe-01 临时目录被替换成账号目录的符号链接或联接时不清理", async (t) => {
  const account = accountProfile("acc_keep");
  mkdirSync(account, { recursive: true });
  const file = join(account, "Cookies");
  writeFileSync(file, "keep");
  const browser = await openProbeBrowser();
  const { pid, profile } = launches().at(-1);
  const moved = `${profile}-moved`;
  t.after(() => {
    process.kill(pid, "SIGKILL");
    unlinkSync(profile);
    rmSync(moved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  renameSync(profile, moved);
  symlinkSync(account, profile, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(browser.close(), /目录归属已变化/);
  assert.equal(readFileSync(file, "utf8"), "keep");
  assert.doesNotThrow(() => process.kill(pid, 0));
});

test("ACC-egress-probe-01 核对进程创建时间、可执行文件和完整目录，PID 被复用时跳过", () => {
  const saved = { pid: 123, created: "152123", executable: "/chrome", profile: "/tmp/vk-probe-a" };
  assert.equal(sameProbeProcess(saved, { ...saved }), true);
  for (const change of [
    { pid: 124 }, { created: "152124" }, { executable: "/other" }, { profile: "/tmp/vk-probe-ab" }, { profile: "/account" },
  ]) assert.equal(sameProbeProcess(saved, { ...saved, ...change }), false);
  assert.equal(sameProbeProcess(saved, null), false);
});

test("ACC-egress-probe-01 正常关闭失效时只结束本轮进程，标记被替换时跳过", async (t) => {
  process.env.HIFABU_TEST_CHROME_ARGS = JSON.stringify(["--fake-hang-close"]);
  t.after(() => { delete process.env.HIFABU_TEST_CHROME_ARGS; });
  const forced = await openProbeBrowser();
  const owned = launches().at(-1);
  await forced.close();
  assert.throws(() => process.kill(owned.pid, 0), { code: "ESRCH" });
  assert.equal(existsSync(owned.profile), false);

  const unowned = await openProbeBrowser();
  const { pid, profile } = launches().at(-1);
  t.after(() => {
    process.kill(pid, "SIGKILL");
    rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  writeFileSync(join(profile, ".vk-egress-owner"), "a different owner");
  await assert.rejects(unowned.close(), /目录归属已变化/);
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.equal(existsSync(profile), true);

  // The leftover process and directory cannot interfere with the next round.
  delete process.env.HIFABU_TEST_CHROME_ARGS;
  const next = await openProbeBrowser();
  const nextLaunch = launches().at(-1);
  await next.close();
  assert.notEqual(nextLaunch.profile, profile);
  assert.equal(existsSync(nextLaunch.profile), false);
  assert.doesNotThrow(() => process.kill(pid, 0));
});

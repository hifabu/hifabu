// Windows 关浏览器时查进程不能卡住发布机：在非 Windows 上通过注入查询函数覆盖异步路径。
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testHome = mkdtempSync(join(tmpdir(), "vk-windows-processes-"));
process.env.HIFABU_HOME = testHome;
after(() => rmSync(testHome, { recursive: true, force: true }));

const { reapWindowsDescendants, windowsDescendants, windowsProcesses } = await import("../src/index.mjs");

function substitutePowerShell(t, script) {
  const calls = [];
  const nativeSpawn = childProcess.spawn;
  const mock = t.mock.method(childProcess, "spawn", (file, args, options) => {
    calls.push({ file, args, options });
    return nativeSpawn(process.execPath, ["-e", script], options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

test("windowsProcesses 异步查进程，等待期间定时器照常触发，命令/超时/windowsHide 不变", async (t) => {
  const calls = substitutePowerShell(t, "setTimeout(() => process.stdout.write('100 1 1000\\r\\n200 100 2000\\r\\n'), 200)");
  let timerFired = false;
  let queryFinished = false;
  const pending = windowsProcesses().finally(() => { queryFinished = true; });
  assert.equal(calls.length, 1, "调用后应当立即发起异步查询");
  await new Promise((resolve) => setTimeout(() => {
    timerFired = true;
    resolve();
  }, 10));
  assert.equal(timerFired, true);
  assert.equal(queryFinished, false, "定时器应当在查询结束前触发");

  assert.deepEqual(await pending, [
    { pid: 100, parent: 1, created: "1000" },
    { pid: 200, parent: 100, created: "2000" },
  ]);

  const [{ file, args, options }] = calls;
  assert.match(file, /[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.equal(
    args[3],
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { @($_.ProcessId, $_.ParentProcessId, $_.CreationDate.Ticks) -join ' ' }",
  );
  assert.equal(options.encoding, "utf8");
  assert.equal(options.timeout, 5000);
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
  assert.equal(options.env, process.env);
});

test("windowsProcesses 查询子进程退出失败时拒绝", async (t) => {
  substitutePowerShell(t, "process.stdout.write('100 1 1000\\n'); process.exitCode = 1");
  await assert.rejects(windowsProcesses(), /退出码 1/);
});

test("windowsProcesses 超过 5 秒时终止查询并拒绝", async (t) => {
  substitutePowerShell(t, "setTimeout(() => process.stdout.write('100 1 1000\\n'), 10_000)");
  await assert.rejects(windowsProcesses(), /信号 SIGTERM/);
});

test("查询错误原样传递，复查失败时不结束任何进程", async () => {
  const failed = new Error("Access denied");
  const query = async () => { throw failed; };
  await assert.rejects(() => windowsDescendants(100, query), (error) => error === failed);
  await assert.rejects(
    () => reapWindowsDescendants([[200, "2000"]], {
      wait: async () => false,
      query,
      kill: () => assert.fail("查询失败时不应结束任何进程"),
    }),
    (error) => error === failed,
  );
});

test("windowsDescendants 等待注入的异步查询，期间定时器照常触发", async () => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const query = async () => {
    events.push("query-start");
    await gate;
    events.push("query-end");
    return "100 1 1000\n200 100 2000\n";
  };
  const pending = windowsDescendants(100, query);
  await new Promise((resolve) => setTimeout(() => {
    events.push("timer");
    resolve();
  }, 20));
  assert.deepEqual(events, ["query-start", "timer"]);
  release();
  assert.deepEqual(await pending, [[200, "2000"]]);
  assert.deepEqual(events, ["query-start", "timer", "query-end"]);
});

test("windowsDescendants 按创建时间排除被复用父进程的旧进程", async () => {
  const query = async () => [
    "100 1 1000",
    "200 100 2000",
    "300 200 3000",
    "400 100 500",
    "500 100 1000",
    "600 500 1500",
    "700 999 4000",
  ].join("\r\n");
  const found = await windowsDescendants(100, query);
  assert.deepEqual(found.sort((a, b) => a[0] - b[0]), [
    [200, "2000"],
    [300, "3000"],
    [500, "1000"],
    [600, "1500"],
  ]);
  assert.deepEqual(await windowsDescendants(999, query), []);
});

test("reapWindowsDescendants 子进程自行退出后不再查询或结束", async () => {
  const waits = [];
  let queried = false;
  await reapWindowsDescendants([[200, "2000"]], {
    wait: async (pid, timeout) => {
      waits.push([pid, timeout]);
      return true;
    },
    query: async () => {
      queried = true;
      return "";
    },
    kill: () => assert.fail("不应结束已经退出的子进程"),
  });
  assert.deepEqual(waits, [[200, 2000]]);
  assert.equal(queried, false);
});

test("reapWindowsDescendants 核对刚查到的创建时间，进程号被复用时绝不误关", async () => {
  const events = [];
  const killed = [];
  const waits = [];
  await reapWindowsDescendants([[200, "2000"], [300, "3000"]], {
    wait: async (pid, timeout) => {
      waits.push([pid, timeout]);
      events.push(`wait:${pid}:${timeout}`);
      return killed.includes(pid);
    },
    query: async () => {
      events.push("query");
      return "200 1 9999\r\n300 1 3000\r\n";
    },
    kill: (pid) => {
      killed.push(pid);
      events.push(`kill:${pid}`);
    },
  });
  assert.deepEqual(killed, [300], "只结束创建时间仍对得上的子进程");
  assert.deepEqual(waits, [[200, 2000], [300, 2000], [300, 2000]]);
  assert.deepEqual(events, [
    "wait:200:2000",
    "wait:300:2000",
    "query",
    "kill:300",
    "wait:300:2000",
  ], "核对和结束之间不插入等待");
});

test("reapWindowsDescendants 子进程结束失败时报错", async () => {
  const killed = [];
  await assert.rejects(
    () => reapWindowsDescendants([[200, "2000"]], {
      wait: async () => false,
      query: async () => "200 1 2000\n",
      kill: (pid) => killed.push(pid),
    }),
    /Chrome 子进程未能关闭/,
  );
  assert.deepEqual(killed, [200]);
});

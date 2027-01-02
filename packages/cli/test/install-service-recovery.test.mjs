import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { homePathLayouts, migrationDirectory } from "../../core/src/home-paths.mjs";
import { signalTestProcess, stopTestServices } from "../../../scripts/ci/test-service-processes.mjs";

const windows = process.platform === "win32";
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const pathsModule = new URL("../../core/src/home-paths.mjs", import.meta.url).href;
const sourceCli = join(repo, "packages/cli/src/hifabu.mjs");
const serviceModule = new URL("../src/service.mjs", import.meta.url).href;
const appEntry = (app) => join(app, "packages/cli/src/hifabu.mjs");
const privateNode = (dir) => join(dir, windows ? "node.exe" : "bin/node");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function start(t, args, env, trace) {
  const child = spawn(process.execPath, ["--no-warnings", ...args], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await done;
  });
  trace?.watch(args, child, () => ({ stdout, stderr }));
  return { child, done, output: () => stdout + stderr };
}

async function until(check, diagnostic) {
  const deadline = Date.now() + 7500;
  while (!check() && Date.now() < deadline) await sleep(25);
  assert.ok(check(), diagnostic());
}

async function reservePort() {
  const net = createServer();
  await new Promise((resolve) => net.listen(0, "127.0.0.1", resolve));
  const { port } = net.address();
  await new Promise((resolve) => net.close(resolve));
  return port;
}

function linkRuntime(source, target) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      if (!["test", "node_modules"].includes(entry.name)) linkRuntime(from, to);
    } else {
      try { linkSync(from, to); }
      catch { copyFileSync(from, to); }
    }
  }
}

function copyApp(app, version, runtime) {
  linkRuntime(runtime, join(app, "packages"));
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  put(join(app, "package.json"), JSON.stringify({ ...pkg, version }));
  put(join(app, ".hifabu-build.json"), JSON.stringify({ commit: sha(version).slice(0, 40), version }));
}

function prepareNode(dir) {
  const dest = privateNode(dir);
  mkdirSync(dirname(dest), { recursive: true });
  if (!windows) symlinkSync(process.execPath, dest);
  else copyFileSync(process.execPath, dest);
}

async function fixture(t, trace) {
  const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "hfr-"));
  const outputHolder = join(root, "installer-output");
  trace?.setRoot(root);
  t.after(async () => {
    try {
      if (existsSync(outputHolder + ".pid")) {
        signalTestProcess(Number(readFileSync(outputHolder + ".pid", "utf8")), "SIGKILL");
      }
      await stopTestServices([root]);
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    } catch (err) {
      trace?.report();
      throw err;
    }
  });
  const port = await reservePort();
  const { current, legacy } = homePathLayouts(root);
  const directory = migrationDirectory(root);
  const runtime = join(root, "runtime");
  linkRuntime(join(repo, "packages"), runtime);
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, HIFABU_HOME: root, HIFABU_PREFIX: current.program,
    HIFABU_OFFLINE: "1", HIFABU_SERVICE_MANAGER: "detach", HIFABU_PORT: String(port),
  };
  const hook = join(root, "checkpoint.mjs");
  const helper = join(root, "prepare.mjs");
  const holderScript = join(root, "hold-output.mjs");
  put(holderScript, `
    import assert from "node:assert/strict";
    import { fstatSync, statSync, writeFileSync } from "node:fs";
    import { dirname } from "node:path";
    const [script, ready] = process.argv.slice(2);
    for (const [index, suffix] of ["stdout", "stderr"].entries()) {
      assert.equal(fstatSync(index + 1, { bigint: true }).ino, statSync(script + "." + suffix, { bigint: true }).ino);
    }
    writeFileSync(ready, dirname(script));
    setInterval(() => {}, 1000);
  `);
  put(hook, `
    import fs from "node:fs";
    import cp from "node:child_process";
    import { basename } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const { HFR_POINT: point, HFR_CHECKPOINT: file, HFR_PREFIX: prefix, HFR_TRACE: trace,
      HFR_OUTPUT_HOLDER: outputHolder } = process.env;
    const role = process.argv.includes("update") ? "updater" : "helper";
    const mark = trace && ((step) => {
      fs.appendFileSync(trace + "." + role + "." + process.pid, Date.now() + " " + role + " " + step + "\\n");
    });
    let syncCalls = 0, syncMs = 0;
    if (mark) {
      mark("start");
      process.on("exit", (code) => mark("exit " + code));
      const sync = fs.fsyncSync;
      fs.fsyncSync = (fd) => {
        const start = performance.now();
        try { return sync(fd); }
        finally { syncCalls++; syncMs += performance.now() - start; }
      };
      const write = fs.writeFileSync;
      fs.writeFileSync = (path, ...args) => {
        const value = write(path, ...args);
        if (typeof path === "string" && /^(ready|use-(requested|granted|finished)|result\\.json)$/.test(basename(path))) {
          mark("write " + basename(path));
        }
        return value;
      };
    }
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    function pause() {
      fs.writeFileSync(file, JSON.stringify({
        helper: process.pid, shell: Number(process.argv[2]), updater: Number(process.env.HIFABU_INSTALL_UPDATE_PID),
      }));
      while (!fs.existsSync(file + ".resume")) Atomics.wait(sleeper, 0, 0, 20);
    }
    const spawn = cp.spawn;
    function holdInstallerOutput(script, stdio) {
      // Windows libuv ends non-detached children when the updater exits.
      const holder = spawn(process.execPath, [${JSON.stringify(holderScript)}, script, outputHolder + ".ready"],
        { stdio, detached: true, windowsHide: true });
      holder.on("error", (error) => mark?.("output holder error " + error.message));
      holder.unref();
      if (holder.pid) fs.writeFileSync(outputHolder + ".pid", String(holder.pid));
      // Launch the installer only once a real child holds both inherited files.
      const deadline = Date.now() + 2500;
      while (!fs.existsSync(outputHolder + ".ready") && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 20);
      if (!fs.existsSync(outputHolder + ".ready")) throw new Error("installer output holder did not start");
      mark?.("output holder ready pid=" + holder.pid);
    }
    cp.spawn = (cmd, args, opts) => {
      const action = args.includes("service") && args[args.indexOf("service") + 1];
      if (point === "before-" + action) pause();
      const script = args.at(-1);
      if (outputHolder && role === "updater" && /(?:^|[\\\\/])install\\.(?:sh|ps1)$/.test(script)) {
        holdInstallerOutput(script, opts.stdio);
      }
      const child = spawn(cmd, args, opts);
      if (mark) {
        const step = action ? "service " + action : args.includes("init") ? "init" : basename(cmd);
        mark("spawn " + step + " pid=" + child.pid);
        child.once("exit", (code, signal) => mark(step + " exit " + code + "/" + signal));
        child.once("close", (code, signal) => mark(step + " close " + code + "/" + signal));
        for (const stream of ["stdout", "stderr"]) {
          child[stream]?.on("data", (chunk) => mark(step + " " + stream + " " + JSON.stringify(String(chunk).trim().slice(0, 300))));
        }
      }
      if (point === "after-" + action) child.prependOnceListener("close", pause);
      if (point === "signal-during-restore" && action === "start") {
        child.prependOnceListener("close", () => {
          process.emit("SIGTERM");
          fs.writeFileSync(file, "repeated");
        });
      }
      return child;
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (point === "journal-full" && to.endsWith("install.recovery.json")) {
        throw Object.assign(new Error("模拟安装日志磁盘写满"), { code: "ENOSPC" });
      }
      rename(from, to);
      if (mark && to.endsWith("granted.json")) mark("grant installer");
      if (mark && to.endsWith("install.recovery.json")) {
        const { phase, servicePhase } = JSON.parse(fs.readFileSync(to, "utf8"));
        mark("journal " + phase + "/" + servicePhase + " fsync=" + syncCalls + " calls/" + Math.round(syncMs) + "ms");
      }
      if (to === prefix && (point === "after-publish" || (point === "after-restore" && from.includes("backup")))) pause();
    };
    const remove = fs.rmSync;
    fs.rmSync = (file, options) => {
      if (point === "busy-cleanup" && /[\\\\/]\\.install-[a-f\\d-]+$/i.test(file)) {
        mark?.("remove stage EBUSY");
        throw Object.assign(new Error("模拟备份中的 Node 正在运行"), { code: "EBUSY" });
      }
      if (outputHolder && role === "updater" && typeof file === "string" && basename(file).startsWith("hifabu-update-")) {
        const pid = Number(fs.readFileSync(outputHolder + ".pid", "utf8"));
        process.kill(pid, 0);
        mark?.("remove update directory with output holder alive pid=" + pid);
      }
      return remove(file, options);
    };
    syncBuiltinESMExports();
  `);
  put(helper, `
    import { readFileSync } from "node:fs";
    if (process.env.HFR_POINT) await import(${JSON.stringify(pathToFileURL(hook).href)});
    const { installPrepared } = await import(${JSON.stringify(serviceModule)});
    const inputs = JSON.parse(readFileSync(process.argv[3], "utf8"));
    try {
      await installPrepared({ ...inputs, shellPid: Number(process.argv[2]) });
    } catch (err) {
      console.error("原因：" + err.message);
      process.exitCode = 1;
    }
  `);
  const settings = (name, point) => {
    const checkpoint = join(root, name + ".checkpoint");
    return { ...env, HFR_POINT: point, HFR_CHECKPOINT: checkpoint, HFR_PREFIX: current.program };
  };
  return { env, directory, current, legacy, port, root, runtime, hook, helper, settings, trace, outputHolder,
    recovery: join(directory, "install.recovery.json") };
}

function inputs(f, name, version, { node = false, cancelFile } = {}) {
  const download = join(f.root, name);
  const app = join(download, "app");
  copyApp(app, version, f.runtime);
  const nodeDir = node ? join(download, "node") : null;
  if (node) prepareNode(nodeDir);
  const file = join(download, "inputs.json");
  put(file, JSON.stringify({ app, node: nodeDir, bin: {}, result: join(download, "result.json"), cancelFile }));
  return file;
}

function startHelper(t, f, action, input) {
  return start(t, [f.helper, String(process.pid), input], action);
}

async function cmd(t, f, ...args) {
  return start(t, [appEntry(join(f.current.program, "app")), ...args], f.env, f.trace).done;
}

async function initialService(t, f) {
  copyApp(join(f.current.program, "app"), "1.0.0", f.runtime);
  prepareNode(join(f.current.program, "node"));
  for (const args of [["init"], ["service", "install", "--port", String(f.port), "--offline"]]) {
    const setup = await cmd(t, f, ...args);
    assert.equal(setup.code, 0, setup.stderr + setup.stdout);
  }
}

async function assertService(t, f, version, metaFile = f.current.serviceMeta) {
  const result = await cmd(t, f, "service", "status");
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const status = JSON.parse(result.stdout);
  assert.ok(status.running && status.reachable, result.stdout);
  const meta = JSON.parse(readFileSync(metaFile, "utf8"));
  const build = JSON.parse(readFileSync(join(f.current.program, "app", "package.json"), "utf8"));
  assert.equal(meta.port, f.port);
  assert.equal(meta.offline, true);
  assert.equal(build.version, version);
  assert.equal((await fetch(`http://127.0.0.1:${f.port}/api/now`)).status, 200);
}

test("ACC-brand-24 停旧服务和注册新服务前后强制结束，且实际恢复过程再次中断", { timeout: 38000 }, async (t) => {
  const f = await fixture(t);
  await initialService(t, f);
  for (const point of ["before-stop", "after-stop", "before-install", "after-install"]) {
    await t.test(point, async (t) => {
      const env = f.settings(point, point);
      const helper = startHelper(t, f, env, inputs(f, point, "2.0.0"));
      await until(() => existsSync(env.HFR_CHECKPOINT), helper.output);
      helper.child.kill("SIGKILL");
      assert.equal((await helper.done).signal, "SIGKILL");
      assert.ok(existsSync(f.recovery));
      if (point === "after-install") {
        const recoveryEnv = f.settings("recover", "after-restore");
        recoveryEnv.HFR_PREFIX = join(f.current.program, "app");
        const recovery = start(t, ["--import", pathToFileURL(f.hook).href, sourceCli, "service", "start"], recoveryEnv);
        await until(() => existsSync(recoveryEnv.HFR_CHECKPOINT), recovery.output);
        recovery.child.kill("SIGKILL");
        assert.equal((await recovery.done).signal, "SIGKILL");
        assert.ok(existsSync(f.recovery));
      }
      const recovered = await start(t, [sourceCli, "service", "start"], f.env).done;
      assert.equal(recovered.code, 0, recovered.stderr + recovered.stdout);
      await assertService(t, f, "1.0.0");
      assert.ok(!existsSync(f.recovery));
    });
  }
});

test("ACC-brand-24 首次安装并发时两条真实安装链串行完成", { timeout: 16000 }, async (t) => {
  const f = await fixture(t);
  const firstEnv = f.settings("first", "after-publish");
  const secondEnv = f.settings("second", "after-publish");
  firstEnv.HFR_PREFIX = join(f.current.program, "app");
  secondEnv.HFR_PREFIX = firstEnv.HFR_PREFIX;
  const firstInput = inputs(f, "one", "1.0.0", { node: true });
  const secondInput = inputs(f, "two", "2.0.0", { node: true });
  assert.ok(!existsSync(f.directory));
  const first = startHelper(t, f, firstEnv, firstInput);
  const second = startHelper(t, f, secondEnv, secondInput);
  await until(() => existsSync(firstEnv.HFR_CHECKPOINT) || existsSync(secondEnv.HFR_CHECKPOINT), () => first.output() + second.output());
  const firstWon = existsSync(firstEnv.HFR_CHECKPOINT);
  const [winner, waiter] = firstWon ? [firstEnv, secondEnv] : [secondEnv, firstEnv];
  const waitingProcess = firstWon ? second : first;
  await until(() => /正在整理数据目录或变更安装，稍等/.test(waitingProcess.output()), waitingProcess.output);
  assert.ok(!existsSync(waiter.HFR_CHECKPOINT));
  const winnerRecord = JSON.parse(readFileSync(f.recovery, "utf8"));
  assert.equal(dirname(winnerRecord.stage), realpathSync.native(f.current.program));
  put(winner.HFR_CHECKPOINT + ".resume", "");
  await until(() => existsSync(waiter.HFR_CHECKPOINT), waitingProcess.output);
  assert.notEqual(JSON.parse(readFileSync(f.recovery, "utf8")).id, winnerRecord.id);
  put(waiter.HFR_CHECKPOINT + ".resume", "");
  const results = await Promise.all([first.done, second.done]);
  for (const result of results) assert.equal(result.code, 0, result.stderr + result.stdout);
  await assertService(t, f, firstWon ? "2.0.0" : "1.0.0");
  assert.ok(!existsSync(f.recovery));
});

test("ACC-brand-24 安装助手处理信号并恢复服务，恢复期间的再次信号不打断", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  put(f.legacy.configFile, "{}");
  await initialService(t, f);
  const user = start(t, ["--input-type=module", "-e", `
    import { acquireHomeUse } from ${JSON.stringify(pathsModule)};
    await acquireHomeUse();
    console.log("using legacy data");
    setInterval(() => {}, 1000);
  `], f.env);
  await until(() => /using legacy data/.test(user.output()), user.output);
  const env = f.settings("signal", "signal-during-restore");
  const cancelFile = env.HFR_CHECKPOINT + ".interrupt";
  const helper = startHelper(t, f, env, inputs(f, "signal-app", "2.0.0", { cancelFile }));
  await until(() => /有进程正在使用数据目录，稍等/.test(helper.output()), helper.output);
  if (windows) put(cancelFile, "SIGINT");
  else helper.child.kill("SIGTERM");
  const stopped = await helper.done;
  assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stderr, /安装已中断/);
  assert.equal(readFileSync(env.HFR_CHECKPOINT, "utf8"), "repeated");
  assert.ok(!existsSync(f.recovery));
  await assertService(t, f, "1.0.0", f.legacy.serviceMeta);
  user.child.kill("SIGKILL");
  await user.done;
});

async function localRelease(t) {
  const installer = updatesScript();
  const name = windows ? "install.ps1" : "install.sh";
  const version = "2.0.0";
  const manifest = JSON.stringify({ schema: "hifabu.release/1", version, commit: sha(version).slice(0, 40), notes: "offline" });
  const files = {
    "/latest.json": JSON.stringify({ version, manifest: version + "/manifest.json", sha256: sha(manifest) }),
    [`/${version}/manifest.json`]: manifest,
    [`/${version}/${name}`]: installer,
    [`/${version}/SHA256SUMS`]: `${sha(manifest)}  manifest.json\n${sha(installer)}  ${name}\n`,
  };
  const server = httpServer((req, res) => {
    res.statusCode = files[req.url] ? 200 : 404;
    res.end(files[req.url] ?? "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

function updatesScript() {
  if (windows) return [
    "# HIFABU_INSTALL_HANDOFF",
    "function Trace-Step($step) {",
    "  if ($env:HFR_TRACE) {",
    "    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
    '    [IO.File]::AppendAllText("$env:HFR_TRACE.installer.$PID", "$now installer $step`n")',
    "  }",
    "}",
    'Trace-Step "calling helper"',
    "& $env:HFR_NODE $env:HFR_HELPER $PID $env:HFR_INPUT",
    "$code = $LASTEXITCODE",
    'Trace-Step "helper returned $code"',
    "exit $code",
  ].join("\r\n");
  return [
    "#!/bin/bash", "# HIFABU_INSTALL_HANDOFF",
    '"$HFR_NODE" "$HFR_HELPER" "$$" "$HFR_INPUT"',
  ].join("\n");
}

async function updateScenario(t, point, run) {
  const wallStart = Date.now();
  const began = performance.now();
  const steps = [];
  const children = [];
  let reported = false;
  let traceRoot;
  const prefix = "update-trace";
  const trace = {
    setRoot(root) { traceRoot = root; },
    step(name) { steps.push({ name, ms: Math.round(performance.now() - began) }); },
    watch(args, child, output) { children.push({ args, child, output }); },
    report,
  };
  const stepTimes = () => steps.map(({ name, ms }) => `${ms} ms ${name}`).join(" → ");
  function reportTimeline() {
    if (!traceRoot || !existsSync(traceRoot)) return;
    const timeline = readdirSync(traceRoot)
      .filter((name) => name.startsWith(prefix + "."))
      .flatMap((name) => readFileSync(join(traceRoot, name), "utf8").trimEnd().split("\n"))
      .sort();
    if (timeline.length) {
      t.diagnostic("更新进程时间线：\n" + timeline.map((line) =>
        line.replace(/^\d+/, (epoch) => String(Number(epoch) - wallStart) + " ms")).join("\n"));
    }
  }
  function report() {
    if (reported) return;
    reported = true;
    t.diagnostic(`当前步骤：${steps.at(-1).name}（经过 ${Math.round(performance.now() - began)} ms）`);
    t.diagnostic(`已到达步骤：${stepTimes()}`);
    for (const { args, child, output } of children) {
      const { stdout, stderr } = output();
      t.diagnostic(`子进程 ${child.pid} ${args.join(" ")}（退出码 ${child.exitCode}，信号 ${child.signalCode}）\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    }
    reportTimeline();
  }

  trace.step("准备独立安装目录");
  t.signal.addEventListener("abort", report, { once: true });
  try {
    const f = await fixture(t, trace);
    trace.step("初始化并启动旧服务");
    await initialService(t, f);
    trace.step("准备离线发布源和更新输入");
    const env = {
      ...f.settings("update", point), HFR_PREFIX: join(f.current.program, "app"),
      HIFABU_UPDATE_API: await localRelease(t), HFR_NODE: process.execPath, HFR_HELPER: f.helper,
      HFR_INPUT: inputs(f, "update-app", "2.0.0"),
    };
    if (point === "busy-cleanup") env.HFR_TRACE = join(f.root, prefix);
    const updateArgs = [appEntry(join(f.current.program, "app")), "update", "--now"];
    await run(f, env, updateArgs, trace);
    trace.step("清理测试进程和目录");
    if (env.HFR_TRACE) {
      t.diagnostic(`已到达步骤：${stepTimes()}`);
      reportTimeline();
    }
  } catch (err) {
    report();
    throw err;
  } finally {
    t.after(() => { t.signal.removeEventListener("abort", report); });
  }
}

describe("ACC-brand-24 更新中断与清理", { timeout: 26000, concurrency: 3 }, () => {
  test("更新器、安装脚本和助手同时强制结束后恢复", async (t) => {
    await updateScenario(t, "after-publish", async (f, env, updateArgs, trace) => {
      trace.step("等待更新发布程序");
      const update = start(t, updateArgs, env, trace);
      await until(() => existsSync(env.HFR_CHECKPOINT), update.output);
      const { helper, shell, updater } = JSON.parse(readFileSync(env.HFR_CHECKPOINT, "utf8"));
      trace.step("强制结束三个进程并核对恢复记录");
      try {
        assert.equal(updater, update.child.pid);
        assert.equal(new Set([helper, shell, updater]).size, 3);
      } finally {
        update.child.kill("SIGKILL");
        for (const pid of new Set([shell, helper])) signalTestProcess(pid, "SIGKILL");
      }
      assert.equal((await update.done).signal, "SIGKILL");
      assert.ok(existsSync(f.recovery));

      trace.step("启动服务触发恢复");
      const recovered = await start(t, [sourceCli, "service", "start"], f.env, trace).done;
      assert.equal(recovered.code, 0, recovered.stderr + recovered.stdout);
      trace.step("核对恢复后的旧服务");
      await assertService(t, f, "1.0.0");
    });
  });

  test("写恢复记录时磁盘写满，升级失败并清除暂存", async (t) => {
    await updateScenario(t, "journal-full", async (f, env, updateArgs, trace) => {
      trace.step("更新时模拟恢复记录写入失败");
      const failed = await start(t, updateArgs, env, trace).done;
      assert.equal(failed.code, 1, failed.stderr + failed.stdout);
      assert.match(JSON.parse(failed.stdout).reason, /安装日志磁盘写满/);
      trace.step("核对暂存已清除且旧服务正常");
      assert.ok(!existsSync(f.recovery));
      assert.ok(!readdirSync(f.directory).some((name) => name.startsWith("install.cleanup-")));
      assert.ok(!readdirSync(f.current.program).some((name) => name.startsWith(".install-")));
      await assertService(t, f, "1.0.0");
    });
  });

  test("提交后清理被占用仍报成功，下次命令继续清理", async (t) => {
    await updateScenario(t, "busy-cleanup", async (f, env, updateArgs, trace) => {
      trace.step("等待更新提交并报告暂存被占用");
      const update = start(t, ["--import", pathToFileURL(f.hook).href, ...updateArgs],
        { ...env, HFR_OUTPUT_HOLDER: f.outputHolder }, trace);
      const successful = await update.done;
      assert.equal(successful.code, 0, successful.stderr + successful.stdout);
      assert.equal(JSON.parse(successful.stdout).updated, true);
      assert.match(successful.stderr, /暂存目录稍后清理/);
      assert.ok(!existsSync(f.recovery));
      assert.ok(readdirSync(f.directory).some((name) => name.startsWith("install.cleanup-")));
      const holderPid = Number(readFileSync(f.outputHolder + ".pid", "utf8"));
      assert.ok(process.kill(holderPid, 0), "子进程仍持有安装器输出");
      const work = readFileSync(f.outputHolder + ".ready", "utf8");
      assert.ok(!existsSync(work), `更新临时目录未清除：${work}`);

      trace.step("运行下一条服务命令完成清理");
      const cleaned = await start(t, [sourceCli, "service", "start"], f.env, trace).done;
      assert.equal(cleaned.code, 0, cleaned.stderr + cleaned.stdout);
      assert.ok(!readdirSync(f.directory).some((name) => name.startsWith("install.cleanup-")));
      trace.step("核对清理后的新服务");
      await assertService(t, f, "2.0.0");
    });
  });
});

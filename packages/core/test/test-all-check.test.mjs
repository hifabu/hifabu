// 全量测试后的残留检查本身要能抓到「躲在独占根目录之外」的残留（ACC-test-cleanup-01 口径 (c)）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stopTestServices, testServiceProcesses } from "../../../scripts/ci/test-service-processes.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const runner = join(repo, "scripts", "ci", "test-all.mjs");
const fixture = join(repo, "scripts", "ci", "fixtures", "leave-outside-tmp.test.mjs");
const serviceFixture = join(repo, "scripts", "ci", "fixtures", "install-service.test.mjs");
// NODE_TEST_CONTEXT 是外层 node --test 塞进来的；留着的话内层的 --test 会当成「递归」直接跳过。
const { NODE_TEST_CONTEXT: _skip, ...baseEnv } = process.env;
// 扫描目录换成本测试自己的沙盒：不在真 /tmp 里留 vk* 目录，别的并发全量测试撞不见。
const sandbox = mkdtempSync(join(tmpdir(), "chk-"));
const run = (leave, command = process.execPath, args = [runner]) =>
  spawnSync(command, [...args, "--test-reporter=tap"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...baseEnv, HIFABU_TEST_ALL_FILES: fixture, HIFABU_TEST_ALL_SCAN: sandbox, HIFABU_LEAVE_DIR: leave },
  });

test("扫描目录下留 vk* 目录：残留检查列出来、退出码非 0、并清掉", () => {
  const leave = join(sandbox, `vk-leave-${process.pid}`);
  const r = run(leave);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /测试残留检查失败/);
  assert.ok(r.stderr.includes(`临时目录 ${leave}`) || r.stderr.includes(leave.replace(/^\/var\//, "/private/var/")), r.stderr);
  assert.ok(!existsSync(leave), "检查失败的同时把残留收掉");
});

test("没有残留：检查通过、退出码 0", () => {
  const r = run(join(sandbox, "not-a-vk-dir"));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /测试残留检查：通过/);
});

test("ACC-brand-05 npm test 支持文件筛选变量", () => {
  const leave = join(sandbox, "not-a-vk-dir");
  const npm = process.env.npm_execpath;
  const r = process.platform === "win32"
    ? (npm ? run(leave, process.execPath, [npm, "test", "--"]) : run(leave, "cmd.exe", ["/d", "/c", "npm", "test", "--"]))
    : run(leave, "npm", ["test", "--"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^# tests 1$/m);
});

for (const [mode, entry] of [["leak", "hifabu.mjs"], ["leak", "vk.mjs"], ["timeout", "hifabu.mjs"], ["timeout", "vk.mjs"]]) {
  test(`ACC-testenv-04 ${entry}：${mode === "leak" ? "遗留服务即使 HOME 已删也会报出" : "安装器超时后清理临时 HOME 与后台服务"}`, (t) => {
    const pidFile = join(sandbox, `${mode}-${entry}.pid`);
    const home = mode === "leak" ? join(sandbox, "vk-service-leak") : "";
    const r = spawnSync(process.execPath, [runner, "--test-reporter=tap"], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...baseEnv,
        HIFABU_TEST_ALL_FILES: serviceFixture,
        HIFABU_TEST_ALL_SCAN: sandbox,
        HIFABU_LEAVE_DIR: home,
        HIFABU_FIXTURE_PIDFILE: pidFile,
        HIFABU_FIXTURE_ENTRY: entry,
      },
    });
    const { pid, home: serviceHome } = JSON.parse(readFileSync(pidFile, "utf8"));
    t.after(() => stopTestServices([serviceHome]));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    if (mode === "leak") {
      assert.match(r.stderr, /测试残留检查失败/);
      assert.ok(r.stderr.includes(`${entry} serve 进程 pid ${pid}（HOME=${home}）`), r.stderr);
    } else {
      assert.match(r.stdout, /testTimeoutFailure/);
      assert.match(r.stdout, /测试残留检查：通过.*Hifabu 服务 0/);
    }
    assert.ok(!existsSync(serviceHome));
    assert.deepEqual(testServiceProcesses([serviceHome]), []);
  });
}

const ciYaml = readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8");
const agentctlSource = readFileSync(join(repo, "bin", "agentctl.mjs"), "utf8");

function ciJobs(yaml) {
  const jobs = new Map();
  let inJobs = false;
  let current = null;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^\S/.test(line)) {
      inJobs = false;
      continue;
    }
    const start = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (start) {
      current = { id: start[1], lines: [] };
      jobs.set(current.id, current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return [...jobs.values()].map((job) => {
    const text = job.lines.join("\n");
    return {
      id: job.id,
      text,
      name: /^ {4}name:\s*(.+?)\s*$/m.exec(text)?.[1],
      needs: /^ {4}needs:\s*(.+?)\s*$/m.exec(text)?.[1],
      if: /^ {4}if:\s*(.+?)\s*$/m.exec(text)?.[1],
      timeout: Number(/^ {4}timeout-minutes:\s*(\d+)\s*$/m.exec(text)?.[1]),
      runsOn: /^ {4}runs-on:\s*(.+?)\s*$/m.exec(text)?.[1],
      runCommands: [...text.matchAll(/^ {8,}run:\s*(.+?)\s*$/gm)].map((m) => m[1]),
    };
  });
}

const requiredGates = [.../const REQUIRED_GATES = \[([\s\S]*?)\];/.exec(agentctlSource)[1].matchAll(/"([^"]+)"/g)]
  .map((match) => match[1]);

test("ACC-ci-windows-01：ci.yml 的 Windows 分片总数与份数一致，参数和时限都没放宽", () => {
  const jobs = ciJobs(ciYaml);
  const shards = jobs.flatMap((job) => job.runCommands.flatMap((command) => {
    const match = /--test-shard=(\d+)\/(\d+)/.exec(command);
    return match ? [{ job, index: Number(match[1]), total: Number(match[2]), command }] : [];
  }));
  assert.ok(shards.length > 0, "ci.yml 里应有带 --test-shard 的分片任务");
  const totals = [...new Set(shards.map(({ total }) => total))];
  assert.equal(totals.length, 1, "所有分片的总份数必须一致");
  const [total] = totals;
  assert.equal(shards.length, total, "分片任务数必须等于总份数");
  assert.deepEqual(shards.map(({ index }) => index).sort((a, b) => a - b),
    Array.from({ length: total }, (_, i) => i + 1), "分片编号必须正好覆盖 1..N，不漏不重");
  assert.equal(new Set(shards.map(({ job }) => job.id)).size, shards.length, "每份分片必须是独立 job");
  assert.equal(new Set(shards.map(({ job }) => job.name)).size, shards.length, "每份分片必须有自己的名字");
  for (const { job, command } of shards) {
    assert.match(command, /^npm test -- /, `${job.name} 必须经 npm test -- 传参`);
    assert.match(command, /--test-concurrency=3\b/, job.name);
    assert.match(command, /--test-timeout=120000\b/, job.name);
    assert.match(command, /--test-force-exit\b/, job.name);
    assert.equal(job.timeout, 15, job.name);
    assert.equal(job.runsOn, "windows-latest", job.name);
    assert.match(job.text, /GIT_CONFIG_KEY_0:\s*core\.autocrlf/, job.name);
    assert.match(job.text, /GIT_CONFIG_VALUE_0:\s*"false"/, job.name);
  }
});

test("ACC-ci-windows-01：Windows 汇总任务名字与必过名单一致，needs/always/逐项核对正确", () => {
  const jobs = ciJobs(ciYaml);
  const jobByName = new Map(jobs.map((job) => [job.name, job]));
  const shardJobs = jobs.filter((job) => /--test-shard=\d+\/\d+/.test(job.text));
  const aggregateName = "test / npm test (Windows)";
  const aggregate = jobByName.get(aggregateName);
  assert.ok(aggregate, "必须有名字仍为「test / npm test (Windows)」的汇总任务");
  assert.equal(jobs.filter((job) => job.name === aggregateName).length, 1, "汇总任务名字不能重复");
  assert.ok(requiredGates.includes(aggregateName), "必过名单仍写汇总任务名字");
  for (const job of shardJobs) assert.ok(!requiredGates.includes(job.name), `必过名单不应写分片 ${job.name}`);
  for (const gate of requiredGates) assert.ok(jobByName.has(gate), `必过名单 ${gate} 在 ci.yml 里找不到同名任务`);

  const needs = /^\[(.+)\]$/.exec(aggregate.needs ?? "")?.[1].split(",").map((s) => s.trim()).sort() ?? [];
  assert.deepEqual(needs, shardJobs.map((job) => job.id).sort(), "汇总任务 needs 必须正好是两份分片");
  assert.equal(aggregate.if, "always()", "汇总任务必须 if: always()，分片失败时不能变成 skipped");
  assert.doesNotMatch(aggregate.text, /continue-on-error/, "汇总任务不能用 continue-on-error");
  for (const job of shardJobs) {
    assert.ok(
      aggregate.text.includes(`needs['${job.id}'].result`) || aggregate.text.includes(`needs.${job.id}.result`),
      `汇总任务必须逐个读取 ${job.id} 的结果`,
    );
  }
  assert.match(aggregate.text, /!=\s*"success"[\s\S]*!=\s*"success"[\s\S]*exit 1/, "任一份不是 success 都要让汇总任务失败");
});

test("ACC-ci-windows-01：一小组夹具文件用两份 --test-shard 跑完不漏不重", () => {
  const dir = join(sandbox, "shard-fixtures");
  mkdirSync(dir, { recursive: true });
  const names = ["alpha", "beta", "gamma", "delta", "epsilon"];
  const files = names.map((_, index) => {
    const file = join(dir, `shard-fixture-${index + 1}.test.mjs`);
    writeFileSync(file, `import { test } from "node:test";\ntest("fixture ${index + 1}", () => {});\n`);
    return file;
  });
  const outputs = ["1/2", "2/2"].map((shard) => {
    const r = spawnSync(process.execPath, [runner, `--test-shard=${shard}`, "--test-reporter=tap"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, HIFABU_TEST_ALL_FILES: files.join(","), HIFABU_TEST_ALL_SCAN: sandbox },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return [...r.stdout.matchAll(/^ok \d+ - fixture (\d+)$/gm)].map((m) => `fixture ${m[1]}`);
  });
  const [first, second] = outputs;
  assert.ok(first.length > 0 && second.length > 0, "两份分片都应分到夹具");
  assert.deepEqual(first.filter((name) => second.includes(name)), [], "两份合起来不能重复");
  assert.deepEqual([...first, ...second].sort(),
    names.map((_, index) => `fixture ${index + 1}`).sort(), "两份合起来不能漏文件");
});

test("收尾", () => rmSync(sandbox, { recursive: true, force: true }));

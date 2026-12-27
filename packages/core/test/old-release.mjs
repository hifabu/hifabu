// 取出上一发布版的真实代码，在子进程里拿它操作同一个 HIFABU_HOME（ACC-delete-07 的退回测试）。
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const OLD_RELEASE = { tag: "app-v0.4.28", commit: "f23db1022b1d7a0af6e26981c5139ef432e3c968" };
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 ** 2 });

/** 浅克隆里没有这个提交时现取；取不到就让测试失败，不跳过。 */
export function extractOldRelease(dir) {
  const { tag, commit } = OLD_RELEASE;
  try {
    git("cat-file", "-e", `${commit}^{commit}`);
  } catch {
    try {
      git("fetch", "--no-tags", "--depth", "1", "origin", `refs/tags/${tag}`);
      git("cat-file", "-e", `${commit}^{commit}`);
    } catch (err) {
      throw new Error(`取不到上一发布版 ${tag}，退回测试没法跑：${err.stderr ?? err.message}`);
    }
  }
  mkdirSync(dir, { recursive: true });
  const archive = `${dir}.tar`;
  git("archive", "--format=tar", "-o", archive, commit, "package.json", "packages");
  // 在目标目录里用相对路径解包：Windows 的 tar 会把 C: 当成主机名。
  execFileSync("tar", ["-xf", "../" + archive.split(/[\\/]/).at(-1)], { cwd: dir });
  rmSync(archive);
  return dir;
}

/** 把 publish 换回带旧唯一约束的样子：新旧两版一打开都会重建它。 */
export function useLegacyPublishTable(conn) {
  const triggers = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'publish'").all();
  const { sql } = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'publish'").get();
  const cols = conn.prepare("PRAGMA table_info(publish)").all().map(({ name }) => name).join(", ");
  conn.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;");
  conn.exec(`BEGIN; ${sql.replace(/CREATE TABLE "?publish"? \(/, "CREATE TABLE publish_legacy (").replace(/\)\s*$/, ", UNIQUE (work_id, account_id))")};
    INSERT INTO publish_legacy (${cols}) SELECT ${cols} FROM publish;
    DROP TABLE publish; ALTER TABLE publish_legacy RENAME TO publish; ${triggers.map((t) => `${t.sql};`).join("\n")} COMMIT;`);
  conn.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;");
}

/**
 * 起一个新进程跑旧版代码。body 是异步函数体，能用 core / store / runner / handlers / args，返回值按 JSON 带回来。
 * 每次都是新进程，等于旧版重启一次。
 */
export async function runOld(root, home, body, args = {}) {
  const url = (path) => JSON.stringify(pathToFileURL(join(root, path)).href);
  const source = `
    const core = await import(${url("packages/core/src/index.mjs")});
    const store = await import(${url("packages/core/src/store.mjs")});
    const runner = await import(${url("packages/core/src/runner.mjs")});
    const { createCoreHandlers } = await import(${url("packages/core/src/handlers.mjs")});
    const args = JSON.parse(process.env.OLD_ARGS);
    core.migrate();
    const handlers = createCoreHandlers({ adapters: args.platforms.map((platform) => ({ platform, adapter: { ready: () => null } })), log: () => {} });
    const attempt = async (run) => { try { return { ok: await run() }; } catch (err) { return { error: err.message }; } };
    const result = await (async () => { ${body} })();
    core.close();
    process.stdout.write("\\n@@" + JSON.stringify(result ?? null));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], {
    cwd: root,
    env: { ...process.env, HIFABU_HOME: home, VK_HOME: "", HIFABU_OFFLINE: "1", OLD_ARGS: JSON.stringify({ platforms: ["bilibili", "xiaohongshu", "youtube"], ...args }) },
    maxBuffer: 16 * 1024 ** 2,
  });
  return JSON.parse(stdout.slice(stdout.lastIndexOf("\n@@") + 3));
}

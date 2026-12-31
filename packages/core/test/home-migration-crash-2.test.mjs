import { test } from "node:test";
import { testCrashSteps } from "./helpers/home-migration-fixture.mjs";

test("备份、搬迁、路径转换与飞书在四个边界强制结束子进程后可以恢复", (t) =>
  testCrashSteps(t, ["database", "move", "rewrite", "profile"]));

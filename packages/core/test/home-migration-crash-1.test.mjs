import { test } from "node:test";
import { testCrashSteps } from "./helpers/home-migration-fixture.mjs";

test("检查、恢复入口、停机与复制在四个边界强制结束子进程后可以恢复", (t) =>
  testCrashSteps(t, ["check", "recovery", "quiesce", "copy"]));

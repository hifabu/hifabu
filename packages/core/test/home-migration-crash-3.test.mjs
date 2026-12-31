import { test } from "node:test";
import { testCrashSteps } from "./helpers/home-migration-fixture.mjs";

test("自检、成功标记、开放与清理在四个边界强制结束子进程后可以恢复", (t) =>
  testCrashSteps(t, ["selfCheck", "commit", "open", "cleanup"]));

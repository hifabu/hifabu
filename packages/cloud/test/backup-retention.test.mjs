import { minute, scheduled, testRetention } from "./helpers/backup-fixture.mjs";

testRetention("首日单次备份", [
  { label: "首日准点", times: [scheduled], keepOnDay14: true },
  { label: "首日提前 35 秒", times: [scheduled - 35_000], keepOnDay14: true },
  { label: "首日延后 35 秒", times: [scheduled + 35_000], keepOnDay14: true },
  { label: "首日 05:00 补跑", times: [300 * minute] },
  { label: "首日 01:00 手动", times: [60 * minute], expireOnDay14: true },
]);

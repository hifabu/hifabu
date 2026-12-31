import { minute, scheduled, testRetention } from "./helpers/backup-fixture.mjs";

testRetention("多次备份或恢复", [
  { label: "中途第 6 天补跑", times: [300 * minute], captureDay: 5 },
  { label: "同日准点和手动备份", times: [scheduled, 14 * 60 * minute] },
  { label: "替换前另存的库", times: [scheduled, 300 * minute], saveBeforeRestore: true },
]);

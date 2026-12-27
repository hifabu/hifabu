import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import * as core from "../../src/index.mjs";
import * as egress from "../../src/egress.mjs";
import * as store from "../../src/store.mjs";
import { buildHandlers } from "../../src/adapters.mjs";
import { createRunner, queuePublish } from "../../src/runner.mjs";
import { readSystemProxySync } from "../../src/system-proxy.mjs";
import { proxyFor as youtubeProxyFor } from "../../../adapter-youtube/src/proxy.mjs";
import { proxyFor as tikTokProxyFor } from "../../../adapter-tiktok-api/src/proxy.mjs";

let home, db, group, now;
const view = () => egress.view({ groupId: group });
const notice = (line) => view().notices.find((item) => item.line === line);
const events = (type) => db.prepare("SELECT payload_json FROM event WHERE type=? ORDER BY rowid").all(type)
  .map(({ payload_json }) => JSON.parse(payload_json));
const add = (platform) => store.addAccount({ platform, groupId: group }).id;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vk-route-matrix-"));
  process.env.HIFABU_HOME = home;
  core.migrate();
  db = core.open();
  group = store.addGroup({ name: "演示组" }).id;
  now = Date.now();
});

afterEach(() => {
  egress.resetEgressPasses();
  core.close();
  rmSync(home, { recursive: true, force: true });
});

function queued(accountId) {
  const id = core.newId("pub");
  const assetPath = join(home, `${id}.mp4`);
  writeFileSync(assetPath, "离线测试");
  const work = store.createWork({ title: id, assetPath });
  const version = db.prepare("SELECT v.id, c.id AS cut FROM cut c JOIN cut_version v ON v.cut_id=c.id WHERE c.work_id=?").get(work.id);
  db.prepare("INSERT INTO publish (id,work_id,account_id,cut_id,version_id,mode,state,scheduled_at,error_code,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, work.id, accountId, version.cut, version.id, "auto", "queued", now, null, now, now);
  return { id, runId: queuePublish({ id, accountId }, { runAfter: now }) };
}

function fakeProxySettings(t) {
  // Run each case with only the proxy inputs supplied by its fixture.
  const keys = [
    ...["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((key) => [key, key.toLowerCase()]),
    "HIFABU_DOMESTIC_PROXY", "TIKTOK_API_BASE", "YOUTUBE_API_BASE", "GOOGLE_TOKEN_BASE",
  ];
  // Model distinct case variants even on Windows, where process.env aliases them.
  const previous = process.env;
  process.env = { ...previous };
  for (const key of keys) delete process.env[key];
  t.after(() => { process.env = previous; });
  let systemSettings;
  const readSystem = () => readSystemProxySync({
    platform: "darwin",
    run(command, args, options) {
      assert.equal(command, "/usr/sbin/scutil");
      assert.deepEqual(args, ["--proxy"]);
      assert.equal(db.isTransaction, false, "不得在投稿账本写事务内执行系统命令");
      assert.ok(options.timeout > 0 && options.timeout <= 2000);
      return `<dictionary> {\n${systemSettings ?? httpsSystemProxy(54321)}\n}\n`;
    },
  });
  return { readSystem, setSystem: (settings) => { systemSettings = settings; } };
}

export const httpsSystemProxy = (port) => `HTTPSEnable : 1\nHTTPSPort : ${port}\nHTTPSProxy : 127.0.0.1`;

const apiTargets = {
  youtube: ["https://www.googleapis.com", "https://oauth2.googleapis.com"],
  "tiktok-api": ["https://open.tiktokapis.com"],
};
const adapterProxyFor = { youtube: youtubeProxyFor, "tiktok-api": tikTokProxyFor };

export function runRoutePassMatrix(cases) {
  for (const { name, platform, env, system, changedEnv, changedSystem, unchangedEnv } of cases) {
    for (const phase of ["probeNow", "claim", "beforeSubmit"]) {
      for (const changed of [false, true]) {
        test(`ACC-egress-pass-01/02 ${name} ${phase} ${changed ? "变更" : "走法相同"}`, async (t) => {
          const proxy = fakeProxySettings(t);
          const accountId = add(platform);
          const line = egress.lineOf(platform);
          const initialCountry = line === "intl" ? "US" : "CN";
          const logs = [];
          const recheck = (country) => egress.probeNow({
            readSystem: proxy.readSystem, lines: egress.LINES.filter(({ key }) => key === line),
            getText: async () => line === "intl" ? "8.8.8.8" : '{"code":0,"data":{"addr":"8.8.8.8"}}',
            geo: { city: { lookup: () => country ? { country: { iso_code: country } } : null } },
            log: (message) => logs.push(message),
          });
          Object.assign(process.env, env);
          proxy.setSystem(system);
          await recheck(initialCountry);
          await recheck("JP");
          const before = (await recheck(null)).result.lines[0];
          assert.equal(before.ip, "8.8.8.8");
          egress.changePublishPass({
            groupId: group, line, action: "grant", confirmationCode: notice(line).publishPass.code, readSystem: proxy.readSystem,
          });
          const passId = egress.publishPassIds().get(accountId);
          assert.ok(passId);
          const row = queued(accountId);
          const applySettings = () => {
            Object.assign(process.env, changed ? changedEnv : unchangedEnv);
            proxy.setSystem(changed ? changedSystem ?? system : system);
          };
          let submissions = 0;
          const targets = apiTargets[platform];
          const liveProxyChoices = () => targets?.map((target) => adapterProxyFor[platform](target));
          const initialProxyChoices = liveProxyChoices();
          const handlers = buildHandlers([{
            platform, publish: targets ? "api" : "web", collect: "none", adapter: {
              publish({ beforeSubmit }) {
                if (phase === "beforeSubmit") applySettings();
                beforeSubmit();
                assert.deepEqual(liveProxyChoices(), initialProxyChoices);
                submissions++;
                return { id: "fake-submission", state: "published", visibility: "public", url: "https://example.test/one" };
              },
            },
          }]);
          const runner = createRunner({ handlers, readPassSystem: proxy.readSystem, now: () => now });
          if (phase !== "beforeSubmit") applySettings();
          if (phase === "probeNow") {
            const after = (await recheck(null)).result.lines[0];
            assert.equal(after.ip, before.ip);
            assert.equal(egress.publishPassIds().get(accountId), changed ? undefined : passId);
          }
          assert.equal(await runner.tick(), changed && phase !== "beforeSubmit" ? 0 : 1);
          assert.equal(submissions, changed ? 0 : 1);
          assert.equal(store.getPublish(row.id).state, changed ? "queued" : "published");
          assert.ok(egress.pausedAccountIds().includes(accountId));
          assert.equal(egress.publishPassIds().get(accountId), changed ? undefined : passId);
          const expired = events("egress.pass_expired");
          assert.equal(expired.length, changed ? 1 : 0);
          if (changed) {
            assert.equal(expired[0].reason, "route_changed");
            assert.ok(expired[0].accountIds.includes(accountId));
            assert.deepEqual({ ...db.prepare("SELECT state, attempts FROM run WHERE id=?").get(row.runId) }, { state: "queued", attempts: 0 });
            assert.equal(await runner.tick(), 0);
          }
          assert.doesNotMatch(JSON.stringify([view(), expired, logs]),
            /127\.0\.0\.1|(?<!\d)5432[123](?!\d)|ignored\.test|private-(?:operator|first|second|pac|socks)|broken-first|broken-second/);
        });
      }
    }
  }
}

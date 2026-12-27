import { runRoutePassMatrix } from "./fixtures/egress-route-matrix.mjs";

const localProxy = "http://127.0.0.1:54321";
const newLocalProxy = "http://127.0.0.1:54322";
const credentialProxy = "http://private-operator:private-first@127.0.0.1:54321";

runRoutePassMatrix([
  { name: "TikTok API 大写优先", platform: "tiktok-api",
    env: { HTTPS_PROXY: localProxy, https_proxy: "http://ignored.test:8080" }, changedEnv: { HTTPS_PROXY: newLocalProxy },
    unchangedEnv: { https_proxy: "http://ignored.test:8081" } },
  { name: "TikTok API 认证代理只改端口", platform: "tiktok-api",
    env: { HTTPS_PROXY: credentialProxy }, changedEnv: { HTTPS_PROXY: credentialProxy.replace("54321", "54322") } },
  { name: "TikTok API 认证代理只改密码", platform: "tiktok-api",
    env: { HTTPS_PROXY: credentialProxy }, changedEnv: { HTTPS_PROXY: credentialProxy.replace("private-first", "private-second") } },
  { name: "TikTok API 只配 ALL_PROXY", platform: "tiktok-api",
    env: { ALL_PROXY: localProxy }, changedEnv: { ALL_PROXY: newLocalProxy } },
  { name: "TikTok API 代理地址写坏", platform: "tiktok-api",
    env: { HTTPS_PROXY: "http://[broken-first" }, changedEnv: { HTTPS_PROXY: "http://[broken-second" } },
]);

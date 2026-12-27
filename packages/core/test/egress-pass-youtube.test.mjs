import { runRoutePassMatrix } from "./fixtures/egress-route-matrix.mjs";

const localProxy = "http://127.0.0.1:54321";
const newLocalProxy = "http://127.0.0.1:54322";

runRoutePassMatrix([
  { name: "YouTube OAuth 直连", platform: "youtube",
    env: { HTTPS_PROXY: localProxy, NO_PROXY: "oauth2.googleapis.com" }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "YouTube 两个目标都走代理", platform: "youtube",
    env: { HTTPS_PROXY: localProxy }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "YouTube 上传会话的 NO_PROXY", platform: "youtube",
    env: { HTTPS_PROXY: localProxy }, changedEnv: { NO_PROXY: "uploads.example.test" } },
  { name: "YouTube 损坏的接口地址", platform: "youtube",
    env: { YOUTUBE_API_BASE: "https://[invalid-before" }, changedEnv: { YOUTUBE_API_BASE: "https://[invalid-after" } },
]);

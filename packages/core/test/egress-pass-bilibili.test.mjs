import { httpsSystemProxy, runRoutePassMatrix } from "./fixtures/egress-route-matrix.mjs";

const partialSystemProxy = (port) => [
  httpsSystemProxy(port), "ExceptionsList : <array> {", "0 : passport.bilibili.com", "}",
].join("\n");
const localProxy = "http://127.0.0.1:54321";
const newLocalProxy = "http://127.0.0.1:54322";

runRoutePassMatrix([
  { name: "biliup 例外只命中登录主机", platform: "bilibili",
    system: partialSystemProxy(54321), changedSystem: partialSystemProxy(54322) },
  { name: "biliup 冲突只改环境变量", platform: "bilibili", system: httpsSystemProxy(54323),
    env: { HTTPS_PROXY: localProxy }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "biliup 冲突只改系统设置", platform: "bilibili", system: httpsSystemProxy(54323),
    env: { HTTPS_PROXY: localProxy }, changedSystem: httpsSystemProxy(54322) },
]);

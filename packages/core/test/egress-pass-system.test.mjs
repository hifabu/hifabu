import { httpsSystemProxy, runRoutePassMatrix } from "./fixtures/egress-route-matrix.mjs";

const pacSettings = (name) => `ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : https://private-pac.test/${name}`;
const socksSettings = (port) => `SOCKSEnable : 1\nSOCKSPort : ${port}\nSOCKSProxy : private-socks.test`;
const privateSystemProxy = (password) => [
  httpsSystemProxy(54321), "HTTPSUser : private-operator", `HTTPSPassword : ${password}`,
].join("\n");
const partialSystemProxy = (port) => [
  httpsSystemProxy(port), "ExceptionsList : <array> {", "0 : passport.bilibili.com", "}",
].join("\n");
const localProxy = "http://127.0.0.1:54321";
const newLocalProxy = "http://127.0.0.1:54322";

runRoutePassMatrix([
  { name: "TikTok 网页 PAC", platform: "tiktok", system: pacSettings("first"), changedSystem: pacSettings("second") },
  { name: "TikTok 网页 SOCKS", platform: "tiktok", system: socksSettings(54321), changedSystem: socksSettings(54322) },
  { name: "TikTok 网页自动检测", platform: "tiktok",
    system: "ProxyAutoDiscoveryEnable : 0", changedSystem: "ProxyAutoDiscoveryEnable : 1" },
  { name: "TikTok 网页系统代理带认证", platform: "tiktok",
    system: privateSystemProxy("private-first"), changedSystem: privateSystemProxy("private-second") },
  { name: "biliup 例外只命中登录主机", platform: "bilibili",
    system: partialSystemProxy(54321), changedSystem: partialSystemProxy(54322) },
  { name: "biliup 冲突只改环境变量", platform: "bilibili", system: httpsSystemProxy(54323),
    env: { HTTPS_PROXY: localProxy }, changedEnv: { HTTPS_PROXY: newLocalProxy } },
  { name: "biliup 冲突只改系统设置", platform: "bilibili", system: httpsSystemProxy(54323),
    env: { HTTPS_PROXY: localProxy }, changedSystem: httpsSystemProxy(54322) },
]);

import { httpsSystemProxy, runRoutePassMatrix } from "./fixtures/egress-route-matrix.mjs";

const pacSettings = (name) => `ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : https://private-pac.test/${name}`;
const socksSettings = (port) => `SOCKSEnable : 1\nSOCKSPort : ${port}\nSOCKSProxy : private-socks.test`;
const privateSystemProxy = (password) => [
  httpsSystemProxy(54321), "HTTPSUser : private-operator", `HTTPSPassword : ${password}`,
].join("\n");

runRoutePassMatrix([
  { name: "TikTok 网页 PAC", platform: "tiktok", system: pacSettings("first"), changedSystem: pacSettings("second") },
  { name: "TikTok 网页 SOCKS", platform: "tiktok", system: socksSettings(54321), changedSystem: socksSettings(54322) },
  { name: "TikTok 网页自动检测", platform: "tiktok",
    system: "ProxyAutoDiscoveryEnable : 0", changedSystem: "ProxyAutoDiscoveryEnable : 1" },
  { name: "TikTok 网页系统代理带认证", platform: "tiktok",
    system: privateSystemProxy("private-first"), changedSystem: privateSystemProxy("private-second") },
]);

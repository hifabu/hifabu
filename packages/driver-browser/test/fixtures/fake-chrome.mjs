#!/usr/bin/env node
// 假 Chrome：只实现驱动用到的 CDP HTTP 端点 + 最小 WebSocket 握手；收到 Browser.close 就退出。
// FAKE_CHROME_PAGES（JSON 数组，URL 列表）决定 /json/list 里有哪些页面。
// FAKE_CHROME_PAGE_ERROR 指定当前这页的 Chromium 网络错误码。
import { createServer, request } from "node:http";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
let port = Number(arg("remote-debugging-port"));
const probe = port === 0;
const echoOrigin = process.env.FAKE_CHROME_ECHO_ORIGIN;
const probeLog = process.env.FAKE_CHROME_PROBE_LOG;
const probeProxy = probe && arg("proxy-server");
const proxyBypass = (arg("proxy-bypass-list") ?? "").split(";");
async function echoResponse(url, signal) {
  if (probeProxy && !proxyBypass.includes(url.hostname)) {
    return new Promise((resolve, reject) => {
      const req = request(probeProxy, { path: url.href, signal }, async (res) => {
        try {
          const chunks = [];
          for await (const data of res) chunks.push(data);
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) });
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
      req.end();
    });
  }
  const endpoint = new URL(echoOrigin);
  endpoint.pathname = `/${url.hostname}${url.pathname}`;
  endpoint.search = url.search;
  const response = await fetch(endpoint, { redirect: "error", signal });
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
}
// Chrome's second launch exits successfully when it hands off to the profile's live process.
const existingPid = Number(process.env.FAKE_CHROME_EXISTING_PID);
if (existingPid) {
  let active = true;
  try { process.kill(existingPid, 0); }
  catch (err) { if (err.code === "ESRCH") active = false; else throw err; }
  if (active) process.exit(0);
}
const pages = JSON.parse(process.env.FAKE_CHROME_PAGES ?? '["about:blank"]');
const tabs = new Map(pages.map((url, i) => [String(i), url]));
const exitOnLastTab = process.env.FAKE_CHROME_EXIT_ON_LAST_TAB === "1";
let failNewTab = process.env.FAKE_CHROME_FAIL_FIRST_NEW_TAB === "1";
let nextTab = 1;
let exiting = false;
const streams = new Map();
let streamId = 0;
const target = (id, url) => ({ id, type: "page", url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}` });
const pageError = process.env.FAKE_CHROME_PAGE_ERROR;
const cdpLog = process.env.FAKE_CHROME_CDP_LOG;
const argsLog = process.env.FAKE_CHROME_ARGS_LOG;
if (argsLog) appendFileSync(argsLog, `${JSON.stringify(process.argv.slice(2))}\n`);
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.startsWith("/json/version")) return res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  if (req.url.startsWith("/json/new")) {
    if (exiting || failNewTab) {
      failNewTab = false;
      res.statusCode = 500;
      return res.end("{}");
    }
    const id = `t${nextTab++}`;
    tabs.set(id, "about:blank");
    return res.end(JSON.stringify(target(id, tabs.get(id))));
  }
  if (req.url.startsWith("/json/list")) return res.end(JSON.stringify([...tabs].map(([id, url]) => target(id, url))));
  if (req.url.startsWith("/json/close/")) {
    if (cdpLog) appendFileSync(cdpLog, `${JSON.stringify({ target: req.url })}\n`);
    const removed = tabs.delete(decodeURIComponent(req.url.slice("/json/close/".length)));
    if (removed && exitOnLastTab && !tabs.size) {
      exiting = true;
      return res.end("{}", () => process.exit(0));
    }
  }
  res.end("{}");
});
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const browser = req.url.includes("/browser/");
  const connection = new AbortController();
  socket.once("close", () => connection.abort());
  const writeMessage = (message) => {
    if (!socket.writable) return;
    const out = Buffer.from(JSON.stringify(message));
    const header = out.length < 126 ? Buffer.from([0x81, out.length]) : Buffer.from([0x81, 126, out.length >> 8, out.length & 0xff]);
    socket.write(Buffer.concat([header, out]));
  };
  const handle = async (msg) => {
    if (cdpLog) appendFileSync(cdpLog, `${JSON.stringify({ target: req.url, method: msg.method, params: msg.params })}\n`);
    if (browser && msg.method === "Browser.close" && !process.argv.includes("--fake-hang-close")) process.exit(0);
    // .invalid 像断网/DNS 失败；domReady 模拟 DOM 就绪、资源还在加载。
    const failNav = msg.method === "Page.navigate" && String(msg.params?.url).includes(".invalid");
    let result = {};
    if (browser && msg.method === "Target.createTarget") {
      tabs.set("background-tab", msg.params.url);
      result = { targetId: "background-tab" };
    }
    if (msg.method === "Page.navigate") {
      const query = new URL(msg.params.url).searchParams;
      const errorText = process.env.FAKE_CHROME_NAV_ERROR
        ?? query.get("navError")
        ?? (failNav ? "net::ERR_NAME_NOT_RESOLVED" : undefined);
      if (errorText) result = { errorText };
      else if (query.has("domReady")) writeMessage({ method: "Page.domContentEventFired", params: {} });
    }
    if (msg.method === "Storage.getCookies") result = { cookies: [] };
    if (msg.method === "Page.getFrameTree") {
      result = { frameTree: { frame: pageError ? { url: "chrome-error://chromewebdata/", unreachableUrl: pages[0] } : { id: "frame", url: pages[0] } } };
    }
    if (probe && msg.method === "Network.loadNetworkResource") {
      try {
        if (msg.params.options.includeCredentials !== false || msg.params.options.disableCache !== true || msg.params.frameId !== "frame") {
          throw new Error("probe did not disable credentials and cache");
        }
        const { status, body } = await echoResponse(new URL(msg.params.url), connection.signal);
        const resource = { success: status >= 200 && status < 300, httpStatusCode: status };
        if (resource.success) {
          resource.stream = String(++streamId);
          streams.set(resource.stream, body);
        }
        result = { resource };
      } catch (err) {
        result = { resource: { success: false, netErrorName: err.message } };
      }
    }
    if (msg.method === "IO.read") {
      const data = streams.get(msg.params.handle);
      const chunk = data.subarray(0, msg.params.size);
      streams.set(msg.params.handle, data.subarray(chunk.length));
      result = { data: chunk.toString("base64"), base64Encoded: true, eof: chunk.length === data.length };
    }
    if (msg.method === "IO.close") streams.delete(msg.params.handle);
    if (msg.method === "Runtime.evaluate") result = { result: { value: pageError ?? "loading" } };
    writeMessage({ id: msg.id, result });
  };
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    // A TCP chunk can contain part of a frame or more than one frame.
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const lengthField = pending[1] & 0x7f;
      const start = lengthField === 127 ? 10 : lengthField === 126 ? 4 : 2;
      if (pending.length < start + 4) return;
      const length = lengthField === 127 ? Number(pending.readBigUInt64BE(2)) : lengthField === 126 ? pending.readUInt16BE(2) : lengthField;
      const end = start + 4 + length;
      if (pending.length < end) return;
      const frame = pending.subarray(0, end);
      pending = pending.subarray(end);
      // 客户端帧一律带掩码。假 Chrome 的 CDP 消息都是单帧文本。
      const opcode = frame[0] & 0x0f;
      if (opcode === 8) {
        connection.abort();
        socket.end(Buffer.from([0x88, 0x00]));
        return;
      }
      if (opcode !== 1) continue;
      const mask = frame.subarray(start, start + 4);
      const message = frame.subarray(start + 4).map((byte, index) => byte ^ mask[index % 4]);
      void handle(JSON.parse(message.toString("utf8"))).catch((err) => socket.destroy(err));
    }
  });
  socket.on("error", () => {});
});
if (Number.isNaN(port) || process.argv.includes("--fake-no-listener")) {
  // A visible browser window can be running with debugging disabled.
  process.send?.("ready");
  setInterval(() => {}, 60_000);
} else {
  server.listen(port, "127.0.0.1", () => {
    port = server.address().port;
    if (probe) {
      if (probeLog) appendFileSync(probeLog, `${JSON.stringify({ pid: process.pid, profile: arg("user-data-dir") })}\n`);
      process.stderr.write(`DevTools listening on ws://127.0.0.1:${port}/devtools/browser/x\n`);
    }
    process.send?.(port);
  });
}
process.on("SIGTERM", () => process.exit(0));

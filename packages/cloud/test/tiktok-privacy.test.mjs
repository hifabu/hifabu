import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const policy = read("site/privacy/index.html");
const homeZh = read("site/index.html");
const homeEn = read("site/en/index.html");
const deployGuide = read("docs/deploy-cloud.md");

function part(html, from, to) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `Expected the part from ${from} to ${to}`);
  return html.slice(start, end);
}

test("ACC-tiktok-cloud-09: the privacy page says the TikTok section was updated, in both languages", () => {
  const header = part(policy, "<h1>Privacy Policy</h1>", "<h2>1.");
  assert.match(header, /Effective [\s\S]*Last updated: <time datetime="2027-01-02">January 2, 2027<\/time> \(TikTok authorization\)/);
  assert.match(header, /最近更新：<time datetime="2027-01-02">2027 年 1 月 2 日<\/time>（TikTok 授权）/);
});

test("ACC-tiktok-cloud-09: every corrected part explains built-in TikTok authorization in both languages", () => {
  const parts = {
    summary: part(policy, "<h2>1.", "<h2>2."),
    localData: part(policy, "<strong>Platform authorization</strong>", "<strong>Basic platform account information</strong>"),
    use: part(policy, "<h2>5.", "Google API Services User Data Policy"),
    recipients: part(policy, "<h2>7.", "<h2>8."),
  };
  for (const [name, html] of Object.entries(parts)) {
    // 功能还没开放，每处都要带这个前提。
    assert.match(html, /Once built-in TikTok authorization opens/, name);
    assert.match(html, /内置 TikTok 授权开放后/, name);
    assert.match(html, /authorization code, code verifier(?: \(a one-time check value\))?, refresh token and the tokens TikTok returns/, name);
    assert.match(html, /授权码、code_verifier(?:（一次性校验值）)?、续期令牌和 TikTok 返回的令牌/, name);
    assert.match(html, /only (?:during|while handling) (?:that|the) request/, name);
    assert.match(html, /does not (?:store|save) or log them/, name);
    assert.match(html, /只在当次请求内处理，不保存、不记日志/, name);
  }
  for (const name of ["summary", "localData", "recipients"]) {
    assert.match(parts[name], /Cloudflare and the Hifabu account service \(hifabu\.com\)/, name);
    assert.match(parts[name], /Cloudflare 和 Hifabu 账号服务（hifabu\.com）/, name);
  }
  for (const name of ["summary", "localData"]) {
    assert.match(parts[name], /your own TikTok app credentials.*other platforms.*not pass through hifabu\.com/, name);
    assert.match(parts[name], /自己的 TikTok 应用凭证.*其他平台.*不经过 hifabu\.com/, name);
  }
});

test("ACC-tiktok-cloud-09: the privacy page lists the authorization records and how long they are kept", () => {
  const account = part(policy, "<h2>3.", "<h2>4.");
  assert.match(account, /Once built-in TikTok authorization opens.*gets or renews.*Hifabu account ID, device ID and the result.*same time as server logs, up to 30 days/);
  assert.match(account, /内置 TikTok 授权开放后.*换取和续期.*Hifabu 账号 id、设备 id 和结果.*保留期同服务日志，最长 30 天/);
  assert.match(account, /If built-in TikTok authorization is turned off for an account because of misuse, we keep that blocked status until access is restored or the Hifabu account is deleted\./);
  assert.match(account, /如果某个账号因滥用被停用 TikTok 内置授权，这个停用状态会保存到恢复使用或 Hifabu 账号删除为止。/);
});

test("ACC-tiktok-cloud-09: both home pages state the TikTok exception", () => {
  const zh = part(homeZh, 'id="local"', "</section>");
  assert.ok(zh.includes("<p>你在自己的电脑上登录各个平台，登录信息只存在这台电脑上。TikTok 内置授权开放后，授权信息会经我们的服务器中转，我们不保存。做好的片子也存在本机，不用先传网盘。</p>"), "zh");
  const en = part(homeEn, 'id="local"', "</section>");
  assert.ok(en.includes("<p>You sign in to each platform on your own computer, and your logins are stored only there. Once built-in TikTok authorization opens, its authorization data will pass through our servers, and we won't store it. Finished videos stay on your computer too, with no cloud drive in between.</p>"), "en");
});

test("ACC-tiktok-cloud-09: the old unconditional promises are gone", () => {
  assert.doesNotMatch(policy, /We never receive them/);
  assert.doesNotMatch(policy, /sent only back to the platform that issued them/);
  assert.doesNotMatch(homeZh, /登录信息不会发给我们/);
  assert.doesNotMatch(homeEn, /logins are never sent to us/);
});

test("ACC-tiktok-cloud-09: the rollout guide checks the privacy page and both home pages", () => {
  const section = part(deployGuide, "### 上线并核对 TikTok 内置授权的说明", "### 分步开放用户反馈");
  for (const url of ["https://hifabu.com/privacy/", "https://hifabu.com/", "https://hifabu.com/en/"]) {
    assert.ok(section.includes(url), url);
  }
  for (const file of ["site/privacy/index.html", "site/index.html", "site/en/index.html"]) {
    assert.ok(section.includes(file), file);
  }
  assert.match(section, /Cache-Control: no-cache/);
  assert.match(section, /HIFABU_TIKTOK_CLIENT_SECRET/);
  assert.match(section, /停用状态保存到恢复使用或 Hifabu 账号删除为止/);
  assert.match(section, /授权信息经我们的服务器中转且我们不保存/);
});

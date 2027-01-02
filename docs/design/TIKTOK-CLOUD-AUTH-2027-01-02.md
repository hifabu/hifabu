# TikTok 内置授权（云端代办 OAuth）技术方案

- **日期**：2027-01-02（架构复核后修订）
- **状态**：草稿（已含所有者 2027-01-02 的各项决定与架构复核修订；本次不写产品代码）
- **目标**：用户不用在 TikTok 开发者后台建应用、不用手填 `client_key` / `client_secret`，点授权就能连接并发布 TikTok。
- **所有者已定边界（不再讨论）**：TikTok 应用的 `client_secret` 只放云端账号服务，不随安装包下发，不进仓库、日志、接口响应或错误信息；`client_key` 可以公开。
- **不在本次范围**：工单 #1376（取消 TikTok 网页版）不在本次实现范围内，两者关系见 §9.4。

---

## 0. 背景与现状依据

1. **现有 TikTok 官方接口实现**（`packages/adapter-tiktok-api/src/`）：
   - `settings.mjs:30-50`：目前只从环境变量（`TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET`）或本机 `config.json`（`tiktok.client_key` / `tiktok.client_secret`）读取应用凭证，没有内置来源。
   - `auth.mjs:15-134`：使用 Login Kit for Desktop（PKCE `hex(SHA256(verifier))`、`state`、本机 `127.0.0.1:<临时端口>/callback/tiktok/`），拿到 `code` 后由发布机直接 `POST https://open.tiktokapis.com/v2/oauth/token/` 换取并续期令牌；令牌以 `0600` 权限存本机凭证目录（`settings.mjs:135-146`）。
   - `packages/core/src/store.mjs:4037-4038, 4155-4210` 与 `packages/core/src/handlers.mjs:2005-2045`：已实现 `tiktok.app_credentials_revision` 与 `rotateTikTokCredentials()`，更换应用凭证时与领取/授权/续期互斥，并在同一事务内把排队中未发起的稿件经 `transitionPublish()` 退回待确认（`ACC-tiktok-api-11`）。
2. **为什么不能照搬 YouTube 内置凭证方案**：
   - YouTube 桌面端 OAuth 允许把 `builtin-app.json` 在发版时打进安装包（`packages/adapter-youtube/src/settings.mjs:40-60`、`ACC-ytapp-01`）。
   - TikTok 的 `/v2/oauth/token/` 要求同时携带 `client_key` 与 `client_secret`，且所有者已定 `client_secret` 只放云端账号服务、不随安装包下发。因此 TikTok 必须由云端账号服务代办换取与续期。

---

## 1. 换取令牌与续期架构（云端只代办 vs 云端保存令牌）

### 1.1 方案比较

| 维度 | **方案 A（推荐）：云端只代办，令牌仍只存用户发布机** | 方案 B：云端保存 TikTok 令牌 |
|---|---|---|
| 与现有架构文档的关系 | 保留 `docs/BLUEPRINT.md:492`（D6）的「不持久化在云端」边界；但与 `docs/adr-0005-saas-architecture.md:22, 245, 317`（「平台登录永远不离开用户的发布机」「官方接口的应用凭证……云端不存」「应用凭证不在云端」）存在明确变化，须按单 2 一并修订 ADR-0005 §1、§7、§12 并在隐私政策如实告知 | 彻底打破 `docs/BLUEPRINT.md:492`（D6）与 `docs/adr-0005-saas-architecture.md:22, 317`，云端持久化所有用户的 TikTok 长期令牌 |
| 泄露爆炸半径 | 落盘数据和备份泄露拿不到令牌；运行中的服务被控制时能截获这期间经过的令牌（处置：关闭功能、轮换 secret、通知用户在 TikTok 撤销授权） | 数据库或备份泄露即一次性暴露全部用户的 TikTok 长期 `refresh_token` |
| 复杂度与运维负担 | 云端**无新库、无新表、无密钥加密存储、无删号令牌清理**；仅新增无状态 HTTPS 代办路由 | 需引入令牌加密密钥管理、多账号映射表、删号/撤销同步、排除每日备份（`docs/deploy-cloud.md:73-77`） |
| 发布路径 | 发布机直接用本机 `access_token` 调 `open.tiktokapis.com`（`creator_info`、上传、发布、轮询），成片不经过云端 | 每次发布仍需从云端取令牌或由云端代发，增加故障点且违反 D10 |

**结论**：采用**方案 A（云端只代办、令牌仍只存用户电脑）**。没有任何必须把用户 TikTok 令牌落盘在云端的理由；同时在单 2 中同步修订 `docs/adr-0005-saas-architecture.md` §1（`:22`）、§7（`:245`）与 §12（`:317`），如实记录 TikTok 应用 `client_secret` 存放于账号服务、内置授权令牌在换取和续期时经过账号服务内存的边界及应急处置。

### 1.2 完整流程与 PKCE / 本机回调保留

PKCE（`packages/adapter-tiktok-api/src/pkce.mjs:1-22`，`code_challenge = hex(SHA256(verifier))`）和本机回环回调（`packages/adapter-tiktok-api/src/auth.mjs:33-74`，`http://127.0.0.1:<随机端口>/callback/tiktok/`，收到回调/错误/超时立即关端口）**完全保留**，不变。

```
[发布机]                                [云端账号服务 hifabu.com]              [TikTok]
  |                                               |                               |
  |-- 1. GET /api/tiktok/oauth/config ----------->| (先鉴权 executor，再看配置)    |
  |<--- { enabled, clientKey, auditPending } -----|                               |
  |                                               |                               |
  |-- 2. 生成 verifier/challenge/state，          |                               |
  |      监听 127.0.0.1:<port>/callback/tiktok/   |                               |
  |-- 3. 打开浏览器 -> www.tiktok.com/v2/auth/authorize/ ------------------------>|
  |<-- 4. 浏览器回调 127.0.0.1:<port>/callback/tiktok/?code&state ----------------|
  |      校验 state，立即关闭本地监听端口          |                               |
  |                                               |                               |
  |-- 5. POST /api/tiktok/oauth/exchange -------->| (鉴权 executor、校验参数)      |
  |      { code, redirect_uri, code_verifier }    |-- 注入 client_key/secret ---->| POST /v2/oauth/token/
  |                                               |<-- 返回 token JSON -----------|
  |<-- 6. 原样透传必要 token 字段 (no-store) -----| (不落盘、不写库、不打日志)     |
  |                                               |                               |
  |-- 7. 本机直连 GET /v2/user/info/ 取头像昵称 --------------------------------->|
  |-- 8. 原子写入本地 0600 凭证文件                                                |
  |      (记录 client_source:"cloud", client_key, app_revision)                   |
  |                                               |                               |
  | (续期：access_token 距过期 < 5min，持本地跨进程锁)                            |
  |-- 9. POST /api/tiktok/oauth/refresh --------->| (鉴权 executor，核对 client_key)
  |      { refresh_token, client_key }            |-- 注入 client_key/secret ---->| POST /v2/oauth/token/
  |<-- 10. 透传新 token 字段 (no-store) ----------| (不落盘、不写库、不打日志)     |
  |-- 11. 原子覆盖本地凭证文件，清 .refresh.json  |                               |
```

- **云端透传字段白名单**：只返回 `access_token`、`expires_in`、`refresh_token`、`refresh_expires_in`、`open_id`、`scope`、`token_type`，响应头固定 `Cache-Control: no-store`（`packages/cloud/src/server.mjs:210`）。
- **业务调用全直连**：`user.info.basic`、`creator_info/query`、`video/init`、`inbox/video/init`、分片 `PUT`、`status/fetch` 全部由发布机直接请求 `open.tiktokapis.com`（`packages/adapter-tiktok-api/src/index.mjs:159-340`），云端不接触视频和业务请求。
- **`client_key` 获取与缓存**：由云端 `tiktok.oauth.config` 下发并在发布机缓存，不硬编码进安装包；`ready()`、`credentialStatus()` 和 `account.list` 只读缓存，不阻塞于网络请求。

---

## 2. 鉴权、未登录用户与防滥用

### 2.1 发布机现有云端身份

发布机登录 Hifabu 账号后**已有持久云端身份**：
- 配对流程（`packages/cloud/src/device-flow.mjs:92-146`、`packages/cli/src/cloud.mjs:254-390`）签发 43 位 base64url 设备刷新凭据，发布机本地以 `0600` 权限保存（`packages/cli/src/cloud.mjs:46-66`），云端 `control.db` 只存 SHA-256 哈希（`packages/cloud/src/control-store.mjs:123-135, 228-241`），记录 `role = 'executor'`。
- 云端现有 `samples.push` 的 `samplePublisher`（`packages/cloud/src/server.mjs:237-243`）与 `device.inbox.register`（`packages/cloud/src/device-flow.mjs:59-72`）均通过 `Authorization: Bearer <refreshToken>` 经 `store.activeMachine()` 校验，且同时检查 `!isDeleting(machine.userId)` 与 `role === "executor"`。
- **选择 `device` 刷新凭据而非 1 小时 Ed25519 `machineToken`**（`packages/cloud/src/machine-token.mjs:8-53`）：`machineToken` 离线验签（受众 `versekit-relay`），撤销后最多延迟 1 小时失效（`docs/adr-0005-saas-architecture.md:383`）；而 `store.activeMachine()` 查 `control.db`，设备退出或删号后对云端三个接口**立即失效**。
- **边界说明**：撤销设备仅立即阻断云端三个接口（`config`/`exchange`/`refresh`），**不收回 TikTok 授权**；已签发的 `access_token` 在过期前（TikTok 官方文档 2026-11-30 标注为 2 小时，以 `expires_in` 为准）仍可用于直接发布，界面与文档不得把「退出设备」说成能立刻停掉发布。

### 2.2 谁能调用云端接口

校验顺序固定为：**先鉴权（Origin + 设备凭据 + 角色 + 非删号中），再检查云端 TikTok 密钥是否已配置**；因此未鉴权请求即使在功能关闭时也返回 `401 device_inactive`。

| 接口（`CLOUD_COMMANDS`） | 方法与路径 | 允许身份 | 拒绝对象 |
|---|---|---|---|
| `tiktok.oauth.config` | `GET /api/tiktok/oauth/config` | 有效 `executor` 设备凭据 | 未登录 `401 device_inactive`；`maker` 返回 `403 device_role_required`；删号中 `409 account_delete_in_progress` |
| `tiktok.oauth.exchange` | `POST /api/tiktok/oauth/exchange` | 同上 | 同上 |
| `tiktok.oauth.refresh` | `POST /api/tiktok/oauth/refresh` | 同上 | 同上 |

### 2.3 没登录 Hifabu 账号的用户怎么办（所有者 2027-01-02 定：选项 A）

现状单机默认不要求 Hifabu 账号（`docs/adr-0005-saas-architecture.md:380`、`site/privacy/index.html:34, 38`）。所有者已定采用选项 A：

- **选项 A（已定）：使用 Hifabu 内置 TikTok 授权须先登录 Hifabu 账号（`executor` 身份）；不登录 Hifabu 账号的用户仍可自填 TikTok 应用凭证（`env`/`config`）**。
  - **依据（对照 `docs/PRD.md` §5.3 不加自设限制原则）**：若接口对匿名公网开放，任何人都能借 `hifabu.com` 消耗 Hifabu 的 `client_secret` 调用 TikTok OAuth，刷爆 TikTok 应用级 QPS 或未过审阶段的 5 用户/24 小时配额（`reached_active_user_cap`），甚至触发 TikTok 吊销 Hifabu 应用。
  - **体验处理**：未登录 Hifabu、登录成制作机（`maker`）或处于离线模式且无自填凭证时，系统页 TikTok（官方接口）行清晰给出「登录 Hifabu 账号（发布机身份）」与「⋯ → 用我自己的 TikTok 应用」两条路。

### 2.4 防公开代理滥用措施（逐项写依据）

| 措施 | 具体做法 | 损害依据（`docs/PRD.md` §5.3） | 是否限制正常用户 |
|---|---|---|---|
| 1. 强身份与角色校验 | 仅接受已登录且未撤销的 `executor` 设备凭据（`server.mjs:237-243` 模式）+ `Origin` 同源校验（`server.mjs:547-549`） | 防止公网匿名盗用 `client_secret` 和跨站请求 | 否（正常使用内置授权的发布机已登录 Hifabu） |
| 2. 参数与目标写死白名单 | 云端写死目标 URL `https://open.tiktokapis.com/v2/oauth/token/` 与 `grant_type`；`exchange` 严格校验 `redirect_uri` 匹配 `^http://127\.0\.0\.1:\d{1,5}/callback/tiktok/$`、`code` 非空、`code_verifier` 符合 RFC 7636（43–128 位 `[A-Za-z0-9._~-]`）；`refresh` 校验 `refresh_token` 和 `client_key` 非空。**不对 `code`/`refresh_token` 单设 2048 字节上限**，由路由级请求体上限 **4 KiB** 防内存滥用（`server.mjs:58, 83` 默认 `readSmallBody` 为 2048 字节，TikTok 路由须显式传 4096） | 防止 SSRF、参数注入、任意回调域名钓鱼换码和大包打爆内存，同时避免 TikTok 令牌变长时误拒合法请求 | 否（完全匹配 `auth.mjs:64` 与 `pkce.mjs:10`） |
| 3. 不设调用次数限制（所有者 2027-01-02 定） | 云端不按账号、设备或 IP 限次数；TikTok 自己返回的 `429` 不做退避重试，直接透传并标 `token_unused: true` | 没有平台规定或滥用证据 | 否 |
| 4. 严禁泄露与缓存 | 响应固定 `Cache-Control: no-store`（`server.mjs:210`）；云端与 nginx 日志绝不记录请求体、响应体、`code`、`code_verifier`、`access_token`、`refresh_token`、`client_secret`（`nginx-account.conf.snippet:5` `access_log off`） | 防止凭据落盘泄露 | 否 |

**滥用止损方式（已定按账号停用，详见 §12.2）**：现状 `device.revoke` 仅允许当前会话撤销自己的设备（`packages/core/src/commands.mjs:1604-1609`、`server.mjs:399`），活动日志不记账号/设备（`packages/cloud/src/activity-log.mjs:120-130`），且任何 Google 账号均可自行注册并配对 `executor`（`packages/cloud/src/control-store.mjs:189-200`）。因此所有者目前无法「撤销别人设备」来止损，只能整体清空 secret 或删号（删号后对方仍可重注册）。所有者已定新增「按 Hifabu 账号停用和恢复内置 TikTok 授权」及最小活动日志定位，口径见 §12.2 与 `ACC-tiktok-cloud-03`、`ACC-tiktok-cloud-09`。

---

## 3. Refresh Token 轮换、异常恢复与 `ACC-net-route-10` 对齐

### 3.1 TikTok 轮换机制、令牌有效期与上传/轮询规定（2027-01-02 核对官方文档）

直接核对 TikTok 官方公开文档（[Manage OAuth Access Tokens](https://developers.tiktok.com/doc/oauth-user-access-token-management)，页面标注 Last updated November 30, 2026；及 Content Posting API 的 Direct Post / Media Transfer Guide / Send Video File / Get Video Status；核对日期：2027-01-02）：
- **有效期**：Access token 有效 **2 小时**（`expires_in`），Refresh token 有效 **180 天**（`refresh_expires_in`）。文档要求按返回字段计算过期时间，不要硬编码。
- **轮换规则（Refresh token rotation）**：每次刷新请求都会返回一个与发送值不同的新 `refresh_token`，必须立即替换已存储的值；如果继续使用已被替换的旧 `refresh_token`，后续刷新请求会失败，用户必须重新授权。旧 `access_token` 续期后是否立即失效，官方文档未写明。
- **上传与查询状态**：`upload_url` 有效 **1 小时**；分片 `PUT` 文档列出的必填头里没有 `Authorization`（未明说「不需要」）。`status/fetch` 要求带 `access_token`（文档写的是 `init` 时用的那个用户令牌），`401 access_token_invalid` 的官方处理建议是「续期后重试」（续期后的新令牌能否查询原 `publish_id` 未实测）。

### 3.2 四类异常与传输契约

1. **并发续期与重复请求**：
   - 发布机侧**完全沿用** `packages/core/src/credential-lock.mjs:35-51` 的跨进程文件锁 `<凭证>.lock` 与 `packages/adapter-tiktok-api/src/auth.mjs:189-247`：等待方拿到锁后先重读最新凭证与 `tiktokAppRevision()`，若已被前一个进程续好则直接复用，不再发请求。
   - 云端侧增加进程内按 `sha256(refresh_token)` 去重的在途互斥（仅在内存保存哈希，请求结束即删）：若同一份 `refresh_token` 正在向 TikTok 发起续期，并发到达的重复请求返回 `409 tiktok_refresh_in_progress`，**不带 `token_unused`**（因为同一旧令牌正在被 TikTok 消费，若带 `token_unused: true` 会让调用方清掉 `.refresh.json` 并再次使用旧令牌，违反 `ACC-net-route-10`）；发布机保留 `.refresh.json`，按结果不明处理。
2. **云端不可用、发前预检、`callCloud` 透传与超时预算**：
   - **发送续期前先做预检（防云端停机把内置账号打成过期）**：2 小时有效期内，若云端重启或短时停机返回 Cloudflare/nginx 502（无 `token_unused`），直接发续期会写入 `.refresh.json` 并在 2–3 次后触发 `auth.mjs:201`「上次续期结果不明」把账号标成过期。因此发布机在**写 `.refresh.json` 之前**，先调一次 `tiktok.oauth.config`：调不通、非 2xx、非 JSON 或 `enabled: false` 时不发续期请求、不写也不改 `.refresh.json`、不消耗恢复次数，账号保留原状态。
   - 现状 `packages/cloud/src/transport.mjs:39-67` 的 `callCloud` 会把所有 fetch 异常统一包成 `cloud_unavailable` 并丢弃 `cause`，非 2xx 也会丢弃 `token_unused`，且非 JSON 的 nginx 404 HTML 同样被抛成 `cloud_unavailable`。因此**不能直接复用 `auth.mjs:161-166` 的 `notSent(err)`**。
   - **必须修改 `callCloud`（单 3 涉及）**：把 `token_unused`、错误码、HTTP 状态码、以及建连阶段原因（DNS / TCP connect / TLS handshake 失败，与发出后超时/断连严格区分）透传给适配器；对非 JSON 响应（如旧云端静态站 HTML 404）保留 HTTP 状态码。
   - **云端拒绝响应的 `token_unused` 契约**：云端在**向 TikTok 发出请求之前的一切拒绝**（Origin、鉴权、角色、删号中、参数、未配置、应用已换），以及 TikTok 返回 `TOKEN_UNUSED_CODES`（`api.mjs:43`）时，都显式返回 `token_unused: true`，**唯独 `409 tiktok_refresh_in_progress` 不带**。
   - **「旧令牌确定未使用」严格限定为两种情况**：
     1. 云端 JSON 响应体显式带 `token_unused: true`；
     2. 发布机能证明请求在建连阶段失败、没有发出（DNS、TCP 连接、TLS 建连失败）。
     经云端通道的错误**只凭以上两条判断是否未使用，不因 `quota` 错误码（如 CDN 的 429）推定未使用**。
   - **其余一律按结果不明**：预检通过后发生的超时、连接中断、非 JSON 响应、缺少 `token_unused: true` 的任何 4xx/5xx（含 CDN / nginx 的 502/504）一律保留 `.refresh.json`，绝不清理。
   - **TikTok 明确拒绝令牌**：云端返回单独错误码并携带 TikTok 原始 `error` 值（不回显任何请求内容），发布机按 `DEAD_TOKEN_CODES`（`api.mjs:41`）写 `status: "rejected"` 并转重新授权。
   - **错误归类（以错误码优先，`ACC-login-alert-05`）**：配置类错误码（`tiktok_cloud_not_configured`、`tiktok_cloud_blocked`、`device_inactive`、`device_role_required`、`invalid_client`）优先按 `ACC-login-alert-05` 报错（即使 HTTP 状态是 503）；其余临时故障（不可达、超时、无配置错误码的 5xx、`409 tiktok_refresh_in_progress`）报可重试的 `network_unreachable`；两类均保留账号原状态，**绝不标为 `expired`**。
   - **超时预算与 429 关系（对照 `ACC-tiktok-api-04`）**：云端请求 TikTok 的超时必须短于发布机等云端的超时（现为 10 秒，`packages/cloud/src/transport.mjs:51`，例如云端设 7–8 秒）；云端收到 TikTok `429` **不做退避重试**（避免叠加 `api.mjs:93-108` 的 15 秒退避导致发布机先超时），直接带 `token_unused: true` 返回。发布机收到云端透传的 429 限流时直接归类为 `quota`（不标过期、交由调度器按配额退避重试，不在单次续期内叠加云端重试）；发布机直连 TikTok 的业务接口及自填凭证的 OAuth 仍沿用 `ACC-tiktok-api-04` 的指数退避不变。
3. **Refresh Token 轮换时响应丢失（TikTok 已换新，但发布机未收到或写盘前崩溃）**：
   - 预检通过后，发布机在发续期请求前已把 `<凭证>.refresh.json` 原子写成 `pending`（`auth.mjs:204`）。
   - 若请求发出后结果不明，`.refresh.json` 保持 `pending`：`auto` 模式下停止自动续期并提示重新授权；`legacy` 模式下最多再试一次（`recoveries < 1`，跨进程和重启有效，`auth.mjs:199-204`）。
   - **云端不做令牌缓存（协调器按隐私承诺定）**：坚持云端零留存；2 小时有效期下持续活跃账号的续期频次高于 24 小时口径，预检已消除停机类误判，余下仅请求途中断连场景。
4. **2 小时有效期带来的两项衍生处理**：
   - **发布与回读途中 `access_token` 到期（所有来源均有，单列前置单 0，不依赖云端）**：现状 `packages/adapter-tiktok-api/src/index.mjs:289` 仅在发布开头取一次令牌（只保证剩余 > 5 分钟），若上传（最长 1 小时）加处理超过剩余时间，`status/fetch` 报 `access_token_invalid` 经 `adapters.mjs:761` 误把好账号标成过期。改为每次 `status/fetch` 前重新调用 `ensureAccessToken`，查询报 `access_token_invalid` 时重读凭证，令牌没换过就在凭证锁内续期一次，再重查一次（只读查询，不重发 `init` 和上传）；续期暂时失败不标账号过期；续期后重查仍 `access_token_invalid` 时照 `ACC-tiktok-api-04` 标需要重新登录。两种情况稿件都按 `result_unconfirmed` 处理（`ACC-tiktok-cloud-14`）。续期后重查只用于发布中的轮询，回读仍只查一次。不建议放大 5 分钟续期余量，否则需剩一半寿命就续、过于频繁。
   - **云端短时故障保持排队（单列为单 3 之后的独立单 3b）**：现有 `packages/core/src/runner.mjs:20-21, 420-430` 对 `network_unreachable` 最多试 3 次（间隔 1 分钟、5 分钟），云端停机超约 6 分钟时需续期的定时稿会失败。在单 3 之后单列一单，复用 `runner.mjs:400-418` 不消耗重试次数的延后机制：内置授权续期因云端临时不可用（预检失败或明确未使用）而未发起发布的稿，保持排队、不消耗发布重试次数，云端恢复后自动继续（排除已发出且结果不明、在 `auto` 下已停续期的稿，`ACC-tiktok-cloud-15`）。

### 3.3 与 `ACC-net-route-10`、`ACC-tiktok-api-07` 及 `ADR-0008` 的关系（冲突点显式列出）

- **不冲突的部分**：`ACC-net-route-10`（`docs/design/ACCEPTANCE.md:1731`）规定的跨进程互斥、拿锁后重读凭证与应用版本、旧 refresh token 至多使用一次、以及响应丢失后 `auto` / `legacy` 的恢复规则，在云端代办下**100% 沿用**。
- **存在范围冲突/需明确边界的部分**：
  - `docs/adr-0008-net-route.md:54` 要求「一次尝试只选一次路……续期、建会话、上传……都用它」，`ACC-tiktok-api-07` 要求官方接口适配器的请求走环境代理；同时 `docs/adr-0008-net-route.md:102`（不做）明确「不改飞书、中转、云端、软件更新和位置库下载的网络」。
  - 当 TikTok 使用**自填凭证（`env`/`config`）**时，换取与续期直连 `open.tiktokapis.com`，完全按 `ACC-tiktok-api-07`、`ADR-0008` 与 `ACC-net-route-10` 走固定海外线路。
  - 当 TikTok 使用**云端内置授权（`cloud`）**时，预检（`config`）、换取（`exchange`）与续期（`refresh`）三个请求均发往 `hifabu.com`（走云端传输 `packages/cloud/src/transport.mjs:39-67`，不走海外发布代理），而 `user.info.basic`、`creator_info/query`、`video/init`、`inbox/video/init`、上传与 `status/fetch` 仍走 `ACC-tiktok-api-07` / `ADR-0008` 固定的海外发布线路。
  - **结论**：不修改已有 `ACC-net-route-10` 与 `ACC-tiktok-api-07` 条文；在 `ACC-tiktok-cloud-04` 中明确上述内置云端通道例外。

---

## 4. 已有用户自填 Key 保留与切换时的在途稿件处理

### 4.1 凭证来源优先级与令牌来源绑定（对齐 `ACC-ytapp-01`，并明确对 `ACC-tiktok-api-02` 的内置例外）

参考 `packages/adapter-youtube/src/settings.mjs:62-79`，`packages/adapter-tiktok-api/src/settings.mjs` 的来源解析顺序定为（说明：新增第三来源 `cloud` 是对 `ACC-tiktok-api-02`「`client_key`/`secret` 只从环境变量或本地配置读」一句的内置来源例外，不改原条目；内置来源下 `client_secret` 仅存云端环境文件、不到发布机，仓库里仍 grep 不到）：

1. **环境变量（`source: "env"`）**：`TIKTOK_CLIENT_KEY` + `TIKTOK_CLIENT_SECRET` 齐全。最高优先级，禁止在页面更换或切内置（沿用 `settings.mjs:52-55` 与 `ACC-tiktok-api-11` ④）。
2. **本机 `config.json`（`source: "config"`）**：用户自己填过的 `tiktok.client_key` + `tiktok.client_secret`。**升级后原样保留并永远优先于云端内置授权**，已有自填用户零感知、不掉登录；有自填凭证时对 `hifabu.com` 的 TikTok 请求数为 0（含账号列表、体检、发布）。
3. **云端内置授权（`source: "cloud"`）**：仅当以上两项均未配置，且发布机已登录 Hifabu、云端 `tiktok.oauth.config` 缓存返回 `enabled: true` 时自动生效。守护进程在启动、Hifabu 登录后、打开系统页时后台刷新 `config` 缓存，仅在没有自填凭证时请求；刷新完成后页面能看到结果。
4. **不可配对混用**：自填 key 与云端 secret 绝不混用；只配了一半环境变量或配置时，按配置不完整报错（`ACC-login-alert-05`），不悄悄回退云端。
5. **令牌分两类并绑定签发来源与 `client_key`（防止发错对象、兼容旧文件）**：
   - **自有应用类**：`client_source` 为 `env`/`config` 或缺失（旧版生成的凭证文件）。**内置类**：`client_source` 为 `cloud`。
   - 授权时记录 `client_source` 和 `client_key`，续期时 `tokenRecord()`（`auth.mjs:141`）原样保留这两个字段。
   - **自有应用类永远不发给 `hifabu.com`**：当前有自填凭证且（文件没记 `client_key` 或与当前一致）时照现有方式直连续期，`env` 与 `config` 互换不算不一致；否则不发续期请求。
   - **内置类永远不拿自填 secret 续期**：当前生效来源不是内置时不发续期请求。
   - 不发请求时账号保留原状态，按 `ACC-login-alert-05` 提示重新授权或恢复原配置。内置应用的 `client_key` 变化只按 `ACC-tiktok-cloud-12` 处理。

### 4.2 切换入口与在途稿件（严格沿用 `ACC-tiktok-api-11`）

与 YouTube 不同（`packages/core/src/handlers.mjs:2162-2190` 切内置时不回退排队稿），TikTok 的授权、隐私选项（`creator_info`）与审核状态强绑定应用本身。因此**「自填凭证 → 改用 Hifabu 内置授权」（`account.tiktok.use-builtin`）与「内置授权 → 用我自己的 TikTok 应用」（`account.credentials`）必须复用 `store.rotateTikTokCredentials()`（`packages/core/src/store.mjs:4161-4210`）并完整满足 `ACC-tiktok-api-11`（`docs/design/ACCEPTANCE.md:424`）**：

1. **切内置前实时校验云端可用**：`account.tiktok.use-builtin` 执行前先实时确认本机已登录发布机身份且 `tiktok.oauth.config` 返回 `enabled: true`；任一不满足则整次拒绝，凭证、账号、稿件零改动（避免删掉本机 secret 后既授权不了也回不去）。确认框写明本机保存的 `client_key` / `client_secret` 会被删除。
2. **切换前预览影响**：展示 `store.tiktokCredentialImpact()` 的受影响账号数、排队稿件数、结果不明稿件数，写明切换后需重新授权、重新选隐私并确认；请求带 `expectedImpact` 防并发变动（`store.mjs:4177-4179`）。
3. **有在途任务时整次拒绝**：存在 `running` 状态的 `publish`/`check` 任务、正在 `connect`/`refresh`/`creatorInfo`（`credentials.busy()`），或处于 `auto_running`/`draft_running` 的稿件时，整次拒绝（`tiktok_credentials_busy`），凭证、账号、稿件零改动（`store.mjs:4163-4175`）。
4. **排队中确定未发起的稿件**：在同一 `BEGIN IMMEDIATE` 事务内经 `transitionPublish()` 退回 `pending_confirm`（`reason: TIKTOK_APP_RECONFIRM`），取消待跑任务，清除 `overrides.tiktok.privacy_level`，保留原稿、原计划和原因；重新授权后由人重新选隐私并确认，不自动补发（`store.mjs:4183-4200`）。
5. **结果不明的稿件**：转 `notify_pending`（`result_unconfirmed`），提示先到 TikTok 核对作品和草稿箱，不自动重发（`store.mjs:4185-4190`）。已发布（`published`）与已送草稿箱（`draft_pending`）不回退。
6. **账号与版本推进**：仅当来源或凭证真的变化时，将共用它的 `tiktok-api` 账号置 `credential_ref = NULL`、`state = 'expired'`（保留 `banned` 与暂停状态；不影响网页版 `tiktok`、YouTube 等其他平台），推进 `tiktok.app_credentials_revision`（`store.mjs:4202-4207`），作废在途授权会话（`handlers.mjs:2024-2027`）。
7. **过渡配置必须整体替换（防递归合并污染）**：`packages/core/src/config.mjs:38-44` 的 `updateConfig` 会对普通对象递归合并；若上一次 `finish()` 失败残留了旧 `pending_credentials`（`handlers.mjs:2037-2040`），再写入新模式会带出旧字段。因此 `pending_credentials` 必须**每次整体替换**，不与上一次的过渡内容合并：内置模式过渡内容 `{ revision, mode: "cloud" }` 不含 `client_key`/`client_secret`，自填模式不含 `mode: "cloud"`。

---

## 5. 出口 IP 差异（云端换令牌 vs 发布机发视频）

1. **TikTok 官方规定核实结果（2027-01-02 核对）**：**查不到**任何 TikTok 官方文档规定 `/v2/oauth/token/` 的请求出口 IP 必须与用户浏览器授权 IP 或后续 `/v2/post/publish/*` 的出口 IP 一致。
   - 核对文档：[Manage OAuth Access Tokens](https://developers.tiktok.com/doc/oauth-user-access-token-management) 与 [Login Kit for Desktop](https://developers.tiktok.com/doc/login-kit-desktop) 只校验 `client_key`、`client_secret`、`code`、`redirect_uri`（逐字一致）和 `code_verifier`，且官方明确要求「Call the token endpoints from your server, not from client-side code」，本身就是「用户端授权/发业务请求、服务端换令牌」的双 IP 模式。
2. **已知实际风险与未核实项**：
   - **云端服务器地区限制**：账号服务部署在海外服务器（`docs/adr-0005-saas-architecture.md:366, 383`、`site/privacy/index.html:114`）。若服务器所在地区被 TikTok 限制访问 `open.tiktokapis.com`，换取与续期会失败；需在上线前由所有者在目标服务器确认 `open.tiktokapis.com` 连通性（**本次未实测**）。
   - **未公开风控策略**：多个用户共用同一台云端服务器出口 IP 频繁调用 `/v2/oauth/token/`，是否会触发 TikTok 未公开的风控或机房 IP 限频，**查不到官方说明**，需上线后通过云端脱敏错误码统计持续观察。
   - **对 Hifabu 自身出口位置保护无影响**：发布机的出口位置基线与发前国家核对（`docs/adr-0005-saas-architecture.md:248-262`、`ADR-0008`）针对的是发布机发往 TikTok 的发布线路，不因云端代办令牌而失效。

---

## 6. `client_secret` 部署与更换步骤（仅所有者在服务器输入）

完全沿用 `deploy/hifabu/deploy.sh:143-156` 管理 `HIFABU_GOOGLE_CLIENT_SECRET` 的成熟做法，不索要、不读取、不经聊天或工单传递任何真实 secret。

### 6.1 环境变量与文件权限

- 存放位置：账号服务所在服务器的 `/etc/hifabu-cloud/cloud.env`（`root:root`，权限 `0600`，普通文件非符号链接，`deploy/hifabu/deploy.sh:132-136`）。不进仓库、不进每日数据库备份（`docs/deploy-cloud.md:73`）。
- 新增字段（在 `deploy/hifabu/cloud.env.example` 仅留空键名与注释）：
  - `HIFABU_TIKTOK_CLIENT_KEY=`（留空表示关闭云端 TikTok 内置授权）
  - `HIFABU_TIKTOK_CLIENT_SECRET=`（仅由所有者在服务器终端交互录入）
  - `HIFABU_TIKTOK_AUDIT_PENDING=1`（默认 `1`，Content Posting API 过审后改 `0`）

### 6.2 首次录入步骤（所有者在服务器 root 终端执行）

1. 先按正常流程部署新版本云端代码（此时两项留空，功能处于关闭态，现有登录/统计/反馈零影响）；且确认单 3 的发布机回退实测已通过。
2. 所有者直接在服务器终端执行配置脚本（或在 `deploy.sh` 增加可选交互参数，如 `deploy.sh --set-tiktok-credentials`）：
   - 脚本以 `umask 077` 复制现有 `cloud.env` 到临时文件；
   - 通过 `read -r` 录入 `HIFABU_TIKTOK_CLIENT_KEY`，通过 `read -rs </dev/tty`（**不回显**）录入 `HIFABU_TIKTOK_CLIENT_SECRET`；
   - 校验非空且不含空白字符，清理旧行后原子 `mv` 回 `/etc/hifabu-cloud/cloud.env`，立即 `unset` 内存变量，确保 `root:root` 与 `0600`；
   - 重启 `hifabu-cloud.service`。
3. 运行 `deploy/hifabu/verify.mjs` 自检：确认未鉴权访问 `/api/tiktok/oauth/*` 返回 `401 device_inactive`，确认任何错误页/响应与日志均不含 secret。

### 6.3 更换与紧急关闭步骤

- **同应用轮换 `client_secret`**：所有者在 TikTok 开发者后台生成新 secret 后，在服务器终端执行同一交互脚本替换 `HIFABU_TIKTOK_CLIENT_SECRET` 并重启服务（中断 < 1 秒）。由于 `client_key` 未变，用户已有令牌继续有效；切换瞬间若偶发 `invalid_client`，云端返回 `token_unused: true`，发布机按 `ACC-login-alert-05` 不标过期、稍后重试即可恢复。（注：TikTok 开发者后台轮换 secret 时旧 secret 是否立即失效，**未核实**，建议在低峰期操作。）
- **更换为另一个 TikTok 应用（`client_key` 变化）**：
  - 所有者在服务器终端同时更新 `HIFABU_TIKTOK_CLIENT_KEY` 与 `HIFABU_TIKTOK_CLIENT_SECRET` 并重启。
  - `tiktok.oauth.refresh` 请求携带本地令牌签发时的 `client_key`；云端比对发现与当前 `HIFABU_TIKTOK_CLIENT_KEY` 不同时，**不请求 TikTok**，直接返回 `409 tiktok_client_changed`（`token_unused: true`）。
  - 适配器发现内置应用的 `client_key` 已变（续期收 `tiktok_client_changed`，或读到的 config 与内置类凭证记录的不同）时**只记录并返回错误**（不在 `withClientCredentials` 内直接调 `rotateTikTokCredentials()`，否则 `isBusy()` 恒为真，`auth.mjs:174-175`、`store.mjs:4172`）；守护进程在该适配器操作结束、没有在途任务后调用 `rotateTikTokCredentials()`，忙则在下一轮守护进程循环再试，直到成功。只在当前来源是内置时触发；云端关闭、不可达或返回空 `clientKey` 不算换应用，不触发。
- **紧急止损（关闭内置授权）**：清空 `HIFABU_TIKTOK_CLIENT_KEY` / `HIFABU_TIKTOK_CLIENT_SECRET` 并重启服务，接口立即返回 `503 tiktok_cloud_not_configured`（`token_unused: true`），不影响自填凭证用户及其他云端功能；但已签发的 `access_token` 在过期前（约 2 小时）仍可用于发布。

---

## 7. 隐私政策（`site/privacy/index.html`）必须修改

启用云端 TikTok 代办前，**必须先更新并核对线上 `site/privacy/index.html`**（遵循 `docs/adr-0006-user-feedback.md` §5.4 与 `docs/deploy-cloud.md:113-131` 的「隐私先行」流程）。

### 7.1 现有表述中不再准确的四处

| 位置（文件:行） | 现有原文 | 令牌经云端后为何不再准确 |
|---|---|---|
| `site/privacy/index.html:42`（§1 简版） | `Your logins to TikTok, YouTube and other platforms always stay on your own computer. We never receive them.` | 使用内置 TikTok 授权时，授权码、PKCE `code_verifier`、`refresh_token` 及返回的令牌会经 Cloudflare 与 `hifabu.com` 内存过路，「We never receive them」不再准确 |
| `site/privacy/index.html:50`（§2 留在电脑上的数据） | `...They are stored only on the computer that publishes for that account, and are sent only back to the platform that issued them.` | 内置 TikTok 授权续期时，`refresh_token` 先发给 `hifabu.com` 再由服务端转发给 TikTok，不再是「only back to the platform that issued them」 |
| `site/privacy/index.html:83`（§5 用途） | 列举了第 3、4 节数据的用途，未包含「代为完成 TikTok 授权换取与续期」 | 需补充该用途，并保持「仅当次请求内处理、不存储、不记录日志、不用于训练或共享」的承诺 |
| `site/privacy/index.html:109`（§7 接收方） | 已有 Cloudflare 与云主机说明，但未说明内置 TikTok 授权令牌会经此链路过路 | 需明确内置 TikTok 授权的授权码、verifier 与令牌经 Cloudflare 与 Hifabu 账号服务转发 |

注：`site/privacy/index.html:85-86` 仅针对 YouTube（YouTube 令牌不经 `hifabu.com`），保持准确无需改动。

### 7.2 修订规则与版本约束（不破坏反馈政策测试）

`packages/cloud/test/feedback-privacy.test.mjs:35-43` 断言 `Effective <time datetime="...">`（`site/privacy/index.html:31-32`）的日期必须等于 `<meta name="feedback-policy-version">` 的日期，且该版本串在 `packages/cloud/src/feedback-api.mjs:10, 212, 245` 精确匹配（已安装插件也携带同一版本）。因此：
- **不改现有 `Effective` 行和 `feedback-policy-version`**；在页首 `Effective` 行下方另加一行中英文「Last updated: `<date>` (TikTok authorization) / 最近更新：`<日期>`（TikTok 授权）」。
- **就地改正 §7.1 所列四处失实表述**（不得保留 `We never receive them` 与 `sent only back to the platform that issued them` 这两句旧的无条件说法，避免页面自相矛盾），中英文正文同步明确：
  - 所有平台授权令牌仍仅存储在用户发布机本地，不写入 `hifabu.com` 数据库、文件或日志。
  - 使用 Hifabu 内置 TikTok 授权（而非自备 TikTok 开发者凭证）时，授权码、`code_verifier`、续期令牌和 TikTok 返回的令牌经由 **Cloudflare 与 Hifabu 账号服务（`hifabu.com`）** 转发，服务端只在当次请求的内存中处理、不保存、不记录日志。不希望经过 `hifabu.com` 的用户可改用自己的 TikTok 应用凭证。
- 静态测试钉住中英文两段新增表述，**同时断言上述两句旧的无条件说法已不存在**；且 `packages/cloud/test/feedback-privacy.test.mjs` 原样通过。

---

## 8. 应用过审但 Content Posting API Audit 未通过时的表现与界面文案

### 8.1 官方文档核实（核对日期：2027-01-02）

直接核对 TikTok 官方公开文档：
- [Content Sharing Guidelines](https://developers.tiktok.com/doc/content-sharing-guidelines)（2027-01-02 核对）
- [Post Content Directly to TikTok (Content Posting API Get Started)](https://developers.tiktok.com/doc/content-posting-api-get-started)（2027-01-02 核对）
- [Direct Post API Reference](https://developers.tiktok.com/doc/content-posting-api-reference-direct-post)
- [Upload Video (Inbox) API Reference](https://developers.tiktok.com/doc/content-posting-api-reference-upload-video)

应用通过基础审核（Login Kit 可用），但 **Content Posting API 审核（Audit）尚未通过** 时的官方规定：

1. **Direct Post（`/v2/post/publish/video/init/`）受限**：
   - **私密可见（Private Viewership）**：`Unaudited API Clients can only post contents in SELF_ONLY viewership.`（仅能发布「仅自己可见」，无法直接公开发布）。
   - **账号须为私密（Private account）**：`All user accounts using the API client to post must be set to private at the time of posting.` 否则初始化发布返回 HTTP 403 `unaudited_client_can_only_post_to_private_accounts`（现有代码已处理：`packages/adapter-tiktok-api/src/api.mjs:63-65`、`ACC-tiktok-api-08`）。
   - **活跃用户数上限（User cap）**：`Unaudited API Clients can allow up to 5 users to post in a 24 hour window.` 超出返回 `reached_active_user_cap`（`packages/adapter-tiktok-api/src/api.mjs:26-29`）。
   - 连锁影响：按 `ACC-tiktok-api-10`，`SELF_ONLY` 不可与「付费合作（Branded content）」同选，未过审期间付费合作会自动禁用。
2. **送到 TikTok 草稿箱（`/v2/post/publish/inbox/video/init/`，`video.upload` 权限）**：
   - 将视频上传至创作者 TikTok 收件箱，由用户在 TikTok App 内完成编辑和发布；在公开账号上未过审应用的实际放行表现**未实测**，需上线后由所有者用测试号核对。

### 8.2 界面提示与 `reached_active_user_cap` 暂停规则（对 `ACC-tiktok-api-04` 的内置例外）

由云端 `tiktok.oauth.config` 返回 `auditPending: boolean`（源自服务器 `HIFABU_TIKTOK_AUDIT_PENDING`，过审后在服务器改 `0` 即全量消失，无需客户端发版）。**仅在 `source === "cloud"` 且 `auditPending === true` 时展示未过审说明**：

- **系统页（授权前与账号行说明）**：
  > 「Hifabu 的 TikTok 直接发布还在等 TikTok 审核：审核通过前，直接发布只支持私密账号且仅自己可见（全站每 24 小时最多 5 个账号）；也可以选「送到 TikTok 草稿箱」，再在 TikTok App 里发布。」
- **发布确认面板**：
  - 隐私级别下拉仍严格只显示 `creator_info/query` 返回的选项（`ACC-tiktok-api-03`）；当 `source === "cloud"` 且 `auditPending === true`、且仅返回 `SELF_ONLY` 时，补充一句：「审核通过前只能选仅自己可见；要公开发布可先「送到 TikTok 草稿箱」。」
- **报错人话与暂停时长**：
  - `unaudited_client_can_only_post_to_private_accounts`：沿用 `ACC-tiktok-api-08` 文案（`api.mjs:63`），补充可选「送到 TikTok 草稿箱」。
  - `reached_active_user_cap`：现状 `packages/core/src/store.mjs:476, 492-493` 对 TikTok 暂停设 `until = Infinity` 并置 `is_manual = 1`（须人手动恢复）。在全体内置用户共用 5 人名额时，把普通用户永久切手动不合理（24 小时上限是平台规定，无限期暂停和手动恢复不是）。因此对 `ACC-tiktok-api-04` 新增**内置来源例外**（不改原条目）：
    - `source === "cloud"` 且 `auditPending === true` 时撞 `reached_active_user_cap`：本条不重试，账号暂停到 **24 小时后自动解除**，不改账号的自动/手动设置，人话写明是 Hifabu 内置授权的审核前名额用完、何时恢复、也可改用自己的应用。
    - `source === "cloud"` 且 `auditPending === false` 时：用通用文案（不再说「审核前 5 人」）。
    - 自填应用（`env`/`config`）行为保持不变。

---

## 9. 兼容性、上线顺序、回退与工单 #1376 关系

### 9.1 新旧发布机 × 新旧云端兼容矩阵

| 发布机 \ 云端 | 旧云端（无 `/api/tiktok/oauth/*`，nginx 返静态 HTML 404） | 新云端（功能关：secret 留空） | 新云端（功能开：已录 key/secret） |
|---|---|---|---|
| **旧发布机** | 照旧（仅支持自填凭证） | 照旧（不调用新路由） | 照旧（不调用新路由） |
| **新发布机 + 自填凭证（`env`/`config`）** | 照旧（直连 TikTok，0 次云端请求） | 照旧（直连 TikTok，0 次云端请求） | 照旧（自填优先，0 次云端请求） |
| **新发布机 + 无自填凭证（期望内置）** | `config` 收 404（不论是否 JSON）或连不上 → 显示「内置授权暂不可用」和「用我自己的 TikTok 应用」，不崩溃 | `config` 返回 `{ enabled: false }` → 同左 | 走云端内置授权全流程 |
| **新发布机已用内置授权后，云端关闭或回退** | 预检收 404 → 不发续期请求，提示内置授权暂不可用，不标 `expired` | 预检收 `{ enabled: false }` 或续期收 `503 tiktok_cloud_not_configured`（`token_unused: true`）→ 不消耗恢复次数、提示「内置授权暂不可用」，不标 `expired` | 正常续期 |

### 9.2 上线顺序

1. **隐私政策和官网首页先上线并核对**（`site/index.html`、`site/en/index.html` 同步发布；`site/privacy/index.html` 发布到 `https://hifabu.com/privacy/`，按 `docs/deploy-cloud.md:113-131` 核对无缓存原文与中英文一致，且 `feedback-privacy.test.mjs` 通过）。
2. **部署新云端（功能关闭态）**：更新 `packages/cloud` 与 `nginx-account.conf.snippet`，保持 `HIFABU_TIKTOK_CLIENT_KEY` / `HIFABU_TIKTOK_CLIENT_SECRET` 为空；自检确认旧路由全绿、新路由未鉴权返回 `401 device_inactive`。
3. **完成单 3 的真实旧版发布机回退实测**（确认到期前/到期后/升回三步无损）。
4. **所有者在服务器录入 `client_key` 与 `client_secret`** 并重启 `hifabu-cloud.service`，运行 `verify.mjs` 核对。
5. **发布新发布机版本**：包含适配器、内核与系统页/确认面板改动；已有自填用户不受影响。
6. **后续过审切换**：Content Posting API 审核通过后，所有者将服务器 `HIFABU_TIKTOK_AUDIT_PENDING` 改为 `0` 并重启服务即可。

### 9.3 回退办法

- **最快止损**：清空服务器 `cloud.env` 中的 TikTok secret 并重启 `hifabu-cloud.service`，立即关闭云端代办（`503 tiktok_cloud_not_configured`）；自填凭证用户和其他功能零影响。注意：内置授权用户已签发的 `access_token` 在过期前（约 2 小时，以 `expires_in` 为准）仍可继续发布，到期后续期被拒。
- **云端代码回退**：因无任何数据库 schema 改动（按 §12.2 仅新增一张表，遵守先加后减），直接将 `/opt/hifabu-cloud/current` 切回上一版本并重启（`docs/deploy-cloud.md:26`），视需要还原 nginx 备份。
- **发布机回退**：旧版发布机不认识内置来源：未过期的 `access_token` 仍会被使用（含发布，最长约 2 小时，以 `expires_in` 为准，`auth.mjs:186`），到期后续期在 `requireClientCredentials()`（`auth.mjs:197`）报缺应用凭证，账号不因此标过期；因为抛错发生在写 `.refresh.json`（`auth.mjs:204`）之前，令牌文件和续期记录不受影响，升回新版即可续。例外：旧版上配有环境变量凭证时会用该应用续期而失败，需重新授权；切换时删掉的自填 secret 回退后不会回来。要立即停用内置授权的令牌，回退前在系统页退出这些账号。

### 9.4 与工单 #1376（取消网页版）的关系

- #1376 不在本次范围内。本方案实施期间，`packages/adapter-tiktok`（网页版）与 `packages/adapter-tiktok-api`（官方接口）继续并列独立（`packages/core/src/store.mjs:58-61`），切换官方接口凭证不影响网页版账号（`ACC-tiktok-api-11` ④）。
- 本方案落地后，TikTok 官方接口不再要求用户自建开发者应用，消除了取消网页版前最大的接入障碍；待 Content Posting API 审核通过（解除 `SELF_ONLY` 与 5 人上限）后，#1376 即可平滑下线网页版。

---

## 10. 架构验收六问（对照 `ADR-0005` §13）

1. **新的读写走的是 `ctx.db` 吗？有没有新开库的地方？**
   云端代办默认无状态，不新开库、不建表、不写磁盘；仅经 `control-store.mjs` 的 `store.activeMachine()` 只读校验设备身份（唯一例外是 §12.2 的停用记录，在现有 `control.db` 内加一张新表，不另开库）。发布机仍走现有 `packages/core/src/store.mjs`（`open()` + `inTransaction()`）与 `credentialPath()`。
2. **新命令的 `permission` 是什么？制作机和发布机各能不能调？**
   - 云端 `tiktok.oauth.config` / `tiktok.oauth.exchange` / `tiktok.oauth.refresh`：`permission: "device"`，`roles: ["executor"]`。发布机可调，制作机（`maker`）与未登录请求均拒绝。
   - 云端停用和恢复命令（§12.2）：`permission: "owner"`，只有所有者能在「管理」页调用，制作机和发布机都不能调。
   - 本机 `account.tiktok.use-builtin`：`localOnly: true, remote: false`（与 `account.credentials`、`account.youtube.use-builtin` 一致，制作机/飞书卡片/远端不可调）。
3. **表结构改动是「先加」吗？旧版本的发布机还能跑吗？**
   默认方案云端与发布机均**无数据库表结构改动**（§12.2 的新表除外，只加不减）。发布机仅在 `config.json` 的 `pending_credentials` 过渡结构和凭证 JSON 中增加向后兼容的可选字段（`mode` / `client_source` / `client_key`）。旧版发布机照常运行。
4. **新列是列还是 JSON？为什么？有没有该建没建的索引？**
   默认无新表新列；凭证文件内新增的 `client_source` 和 `client_key` 不参与数据库检索，放在凭证 JSON 中即可。
5. **失败留现场了吗（`error_code` + 人话 + 事件）？**
   云端每个错误均返回结构化 `error_code`、中文人话，并在确定未动用令牌时返回 `token_unused: true`，记入脱敏活动日志（不含 secret/token/code/verifier）；发布机按 `ACC-login-alert-05` 区分配置/云端故障与账号过期，失败写事件与人话，无静默失败。
6. **界面上的新按钮对应哪条命令？**
   全部在 `packages/core/src/commands.mjs` 定义一次，CLI / HTTP / 页面同源：
   - 「授权 TikTok」→ `account.connect`
   - 「用我自己的 TikTok 应用」→ `account.credentials`
   - 「改用 Hifabu 的 TikTok 授权」→ `account.tiktok.use-builtin`
   - 「管理」页的停用和恢复按钮 → §12.2 新增的 owner 命令

---

## 11. 拆单计划、涉及范围与不可动约束

### 11.1 拆单表

| 单号 | 主题 | 涉及 | 口径 | 依赖 | 建议模型 |
|---|---|---|---|---|---|
| **单 0（可先做）** | 修复发布与回读途中 TikTok `access_token` 到期误标过期（自填与内置共用） | `packages/adapter-tiktok-api/src/index.mjs`（`pollStatus`）、`packages/adapter-tiktok-api/src/auth.mjs`（含 `:13` 注释「365 天」改「180 天」）、对应单测 | `ACC-tiktok-cloud-14` | 无（不依赖云端，可先行合入） | 强推理模型 |
| **单 1** | 隐私政策更新与线上核对清单 | `site/privacy/index.html`、`site/index.html`、`site/en/index.html`、`docs/deploy-cloud.md`、静态隐私测试 | `ACC-tiktok-cloud-09` | 方案定稿 | 轻量/标准模型 |
| **单 2** | 云端 TikTok OAuth 代办接口、ADR-0005 修订与部署脚本 | `docs/adr-0005-saas-architecture.md`（修订 §1 `:22`、§7 `:245`、§12 `:317`）、`packages/core/src/commands.mjs`（`CLOUD_COMMANDS`）、`packages/core/src/routes.mjs`（如需）、`packages/cloud/src/tiktok-oauth.mjs`（新建）、`server.mjs`、`serve.mjs`、`activity-log.mjs`、`deploy/hifabu/nginx-account.conf.snippet`、`deploy.sh`、`cloud.env.example`、`verify.mjs`、`docs/deploy-cloud.md`、`packages/cloud/test/tiktok-oauth.test.mjs`、`packages/core/test/hifabu-deploy.test.mjs`，另加 §12.2 所列文件 | `ACC-tiktok-cloud-01`–`03`、`10` | 方案定稿（上线开放前需单 1 线上核对通过） | 强推理模型（鉴权、安全边界、部署回滚） |
| **单 3** | 发布机适配器、传输层透传、内核凭证切换与续期状态机 | `packages/cloud/src/transport.mjs`、`packages/adapter-tiktok-api/src/settings.mjs`、`auth.mjs`、`api.mjs`、`index.mjs`、`packages/core/src/commands.mjs`（`account.tiktok.use-builtin`）、`config.mjs`（或 `settings.mjs` 整体替换过渡配置）、`handlers.mjs`、`store.mjs`、`adapters.mjs`（M10 暂停时长）、`packages/cli/src/hifabu.mjs`、`cloud.mjs`、`service.mjs`（核对卸载/退出路径）、对应单测、mock 并发/崩溃测试与真实旧版回退测试 | `ACC-tiktok-cloud-02`、`03`（发布机对 `tiktok_cloud_blocked` 的归类）、`04`–`06`、`08`、`11`–`13` | 单 2 接口契约（可按契约并行开发，合入后联调） | 强推理模型（`ACC-tiktok-api-11` 事务、`ACC-net-route-10` 锁与恢复、`ACC-login-alert-05`） |
| **单 3b** | 内置授权续期遇云端短时故障保持排队、不消耗发布重试次数 | `packages/core/src/runner.mjs`、`packages/core/src/adapters.mjs`、`packages/adapter-tiktok-api/src/auth.mjs`、对应单测 | `ACC-tiktok-cloud-15` | 单 3 | 强推理模型 |
| **单 4** | 系统页与发布确认面板（无 key 授权、切换入口、未过审提示） | `docs/design/` 任务书、`packages/web/public/system.html`、`panel.js`、`work.html`、页面测试、`npm run design:check` | `ACC-tiktok-cloud-07`、`08` | 单 3 | 标准/前端模型（先任务书后代码） |
| **单 5** | 分步上线与真机验收（协调器 + 所有者） | 隐私页部署核对 → 云端部署（先关后开）→ 确认单 3 回退实测通过 → 所有者服务器录入 secret → 发布机发版 → 真机验证授权/续期/草稿箱/未过审提示 | `ACC-tiktok-cloud-09`、`10`、`13` | 单 0–4 全部合入 | 人工/协调器执行 |

### 11.2 不可动与实现约束

- **云端归档边界**：云端路由模块只依赖 `deploy/hifabu/deploy.sh:173` 归档清单里的文件；若需引用其他模块必须同步更新归档清单和 `--dry-run` 文本。
- **适配器零后门**：`packages/adapter-tiktok-api` 不 import `packages/cli`、不自己读 `hifabu-machine.json`；取 config / 换取 / 续期的云端调用由守护进程注入，设备刷新凭据只发给它保存的 `origin`，不进适配器返回值、日志或事件。
- **同步接口不阻塞网络**：`ready()` 与 `credentialStatus()`（`index.mjs`、`settings.mjs:42-50`）扩展识别内置来源时，必须保持同步、只读缓存，不发网络请求。
- **自填路径零回归**：自填凭证路径（授权、续期、发布）不依赖云端任何状态且云端请求数为 0；`ACC-tiktok-api-*`、`ACC-net-route-10`、`ACC-login-alert-05` 原测试全部通过。
- **零落盘与零日志**：云端不写库存令牌、不记请求/响应体；新增 nginx `location` 保持 `access_log off`。
- **唯一状态入口**：凭证切换只经 `rotateTikTokCredentials()`；稿件状态迁移只经 `transitionPublish()`。
- **反馈政策不动**：不改 `site/privacy/index.html` 的 `Effective` 行与 `<meta name="feedback-policy-version">`。
- **对用户的限制清单**：内置授权须先登录 Hifabu（所有者定）；审核前仅自己可见、私密账号、24 小时 5 账号上限（平台规定，2027-01-02 已核对官方文档）；云端不限调用次数（所有者定）；被所有者停用的账号不能用内置授权（所有者定，§12.2）。

---

## 12. 所有者决定

### 12.1 已定事项（2027-01-02）

1. 使用内置 TikTok 授权须先登录 Hifabu 账号，未登录仍可自填凭证（§2.3 选项 A）。
2. 云端不加调用次数限制（没有平台规定，也没有滥用证据，`docs/PRD.md` §5.3）。
3. 隐私政策按 §7.2 的方向修改，先上线再开放功能。
4. 协调器按隐私承诺定：云端不做令牌缓存，续期响应丢失时按 §3.2 处理。

### 12.2 滥用止损方式（所有者 2027-01-02 定：选项 A）

现状 `device.revoke` 只能撤销当前登录账号自己的设备（`packages/core/src/commands.mjs:1604-1609`），活动日志不记账号和设备（`packages/cloud/src/activity-log.mjs:120-130`），且任何 Google 账号可自行注册并配对 `executor`（`packages/cloud/src/control-store.mjs:189-200`）。有人滥用共用的 TikTok 应用时，所有者目前无法定位或单点撤销对方设备，只能清空 secret（停掉全体内置用户的续期）或删账号（对方可重新注册）。

所有者选定选项 A，口径已并入 `ACC-tiktok-cloud-03` 与 `ACC-tiktok-cloud-09`，随单 2 实现；隐私页说明随单 1。
- **选项 A（已选）**：不加次数限制不变；新增「所有者按 Hifabu 账号停用/恢复内置 TikTok 授权」和最小活动日志定位。**需如实说明：按账号停用挡不住对方换一个 Google 账号重新注册（没有邀请码），它解决的是「单独停掉一个账号而不影响其他人」。**
  - 最小口径（已写入）：
    - `ACC-03` 追加：所有者（`permission: "owner"`）可按 Hifabu 账号停用和恢复内置 TikTok 授权，命令在 `CLOUD_COMMANDS` 定义一次，「管理」页有对应按钮。停用后该账号任何 executor（含重新配对的）调用三个接口返回 `403 tiktok_cloud_blocked`（`token_unused: true`），发布机按配置类错误处理、账号不标过期；该账号其他功能和自填凭证不受影响；已签发的 `access_token` 到期前仍有效。活动日志为每次 `exchange`/`refresh` 记账号 id、设备 id、结果码，不记 `code`、`verifier`、令牌或 secret，保留期沿用现有日志设置。
    - `ACC-09` 追加：隐私页写明内置 TikTok 授权的换取和续期记录 Hifabu 账号 id、设备 id 和结果，保留期同服务日志。
  - 涉及文件（在单 2 原清单上加）：`packages/core/src/commands.mjs`（新增一条 owner 命令，仿 `relay.grant.set`，`:1620`）、`packages/cloud/src/control-store.mjs` 与 `schema.sql`（新表，用 `CREATE TABLE IF NOT EXISTS` 方式补建，同 `deviceInboxSchema`，`control-store.mjs:61-67`，**不升 `user_version`** 以保旧版云端可回退）、`server.mjs`、`account-page.mjs`（`adminPage`，改页面前先写任务书）、`activity-log.mjs`、`tiktok-oauth.mjs`、`deploy/hifabu/nginx-account.conf.snippet`（`admin/users/...` 正则增加新路径）、`packages/core/test/hifabu-deploy.test.mjs`、`packages/cloud/test/control-store.test.mjs`。
- **选项 B（未选）**：接受现状，不做按账号停用和审计定位，明确只靠整体关闭（清空 secret）或删账号止损（不扩大本次范围）。

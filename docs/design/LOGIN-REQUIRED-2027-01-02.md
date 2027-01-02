# 使用 Hifabu 必须先登录 Hifabu 账号：技术方案与验收口径

- **日期**：2027-01-02（架构复核后修订）
- **状态**：修订稿（已按架构复核逐条对照源码核实并修订；本次只写文档与验收口径，不写产品代码，不改官网与隐私页）
- **决定（所有者 2027-01-02 定）**：使用 Hifabu 的任何功能都必须先登录 Hifabu 账号，取代此前的「账号可选、单机免登录」；不做未登录过渡期。
- **已暂定且复核无异议**：官网下载页与安装脚本保持公开免登录下载；macOS / Windows 首次安装完成后仍打开 `http://127.0.0.1:<port>`，由控制台外壳展示全页登录门槛。
- **架构约束核对**：遵守 `AGENTS.md` 三条约束（CLI 完整律、三端一致律、零后门律）与 `docs/PRD.md` §5.3（不加自设限制）。涉及 `commands.mjs`、`daemon.mjs`、`handlers.mjs`、`store.mjs` 的实现单须单列 `ACC-arch-09` 并在 PR 中回答 ADR-0005 §13 六问。
- **安全边界说明**：本机同一系统用户的进程本就可以伪造凭据文件、把 `HIFABU_ORIGIN` 指向自建 HTTPS 服务、改程序或直接读 SQLite。登录门槛是产品要求，不是防本机同用户绕过的安全边界；IPC 与 HTTP 共用同一个分发器，不存在额外协议绕过。

---

## 0. 源码现状调查（附 `文件:行`）

### 0.1 各入口当前的登录判断位置

| 入口 | 现状（`文件:行`） | 当前是否拦截未登录 |
|---|---|---|
| **发布机网页** | `packages/web/public/system.html:447-522, 1138-1175` 仅在「系统 → 设备」读取 `/api/cloud/status` 并显示「没登录」「在这台电脑上做片、发布都不需要登录…」；`packages/web/public/shell.js:1-561` 与 `today.html` / `works.html` / `work.html` / `data.html` 无任何 Hifabu 登录判断；`packages/core/src/daemon.mjs:648-770` 的 `createDispatcher` 仅校验本机回环地址（`:654-657`），无登录校验 | **否** |
| **发布机 CLI** | `packages/cli/src/hifabu.mjs:3167-3210` 的 `dispatch()` 与 `packages/cli/src/client.mjs:79-105` 的 `call()`/`send()` 无登录校验。多数业务命令经本机 IPC 发给守护进程 `createDispatcher`；其中 `cmdNow`（`hifabu.mjs:151-162`）直接调 `statusSnapshot()` 读 SQLite、`cmdDemo`（`:1479-1488`）直接写演示数据，均绕过守护进程；`cmdInit`/`cmdDoctor`/`cmdSelfCheck`/`cmdServe`/`cmdService`/`cmdVersion`/`cmdCommands` 直接在本机执行。仅云端专用子路径检查登录：`uploadSample`（`packages/core/src/stats-push.mjs:27-30`）、`publisherInbox`（`packages/core/src/publisher-inbox.mjs:21, 309`）、`statsPush`（`stats-push.mjs:365-373`）、`relayConnection`（`packages/cli/src/cloud.mjs:430-462`） | **否**（仅云端传输/样本/统计子路径检查） |
| **制作机插件与 CLI** | `packages/cli/src/maker.mjs:1054-1057` 定义 `makerConnection()`，未登录抛 `cloud_login_required`，但分散在各 handler 内调用（`work.push`、`delivery.*`、`group.list`、`delivery.retarget`、`stats.feedback` 见 `packages/cli/src/maker-stats.mjs:68`、`user-feedback.send|list|show` 见 `packages/cli/src/maker-feedback.mjs`）。`scan`（`maker.mjs:1203`）、`project.prepare`（`:1214`）、`status`（`:1208`）、`user-feedback.preview`（`plugins/hifabu/skills/user-feedback/SKILL.md:19`）均不要求登录；`HIFABU_DEVICE_TOKEN` 只对少数命令做准备（`maker.mjs:1166-1167`） | **部分**（本地扫描/准备/状态/反馈预览未拦） |
| **飞书通道与手机审批页** | `packages/channel-feishu/src/index.mjs:1-627`、`packages/core/src/daemon.mjs:1320-1378`（`deliverAll`、`ensureChannels`）与 `packages/core/src/notify.mjs:420-505, 922`（`executeAction`、`handleCardEvent`，后者直接处理翻页/表单等视图动作并读 `work.show`）无 Hifabu 登录校验；手机审批页 `/a/<token>`（`packages/core/src/daemon.mjs:460-520`）同样无 Hifabu 登录校验 | **否** |
| **守护进程、定时发布与中转拉取** | `packages/core/src/daemon.mjs:1182-1380`（`runDaemon`，含 `:1310-1315` `startRelayPuller` 直接调 `handlers["relay.pull"]()`）、`packages/core/src/runner.mjs:43-74, 207, 433-630`（`createRunner`、`claim`、`execute`、`loop`）与 `packages/core/src/scheduler.mjs:75-115`（`startCheckSweeper`、`startLoginChecker`、`startEgressWatcher`）无 Hifabu 登录校验；非 `--offline` 模式下自动领取排期发布、体检、采集与中转拉取 | **否** |

### 0.2 登录凭据的存储、续期、失效与撤销

1. **存储位置**：
   - **发布机**：`<credentialsDir>/hifabu-machine.json`（`0600` 权限，含 `origin`、`refreshToken`（43 位 base64url）、`email`、`role`、`relayEnabled`、`relayUrl`、1 小时 Ed25519 `machineToken`、`expiresAt`、`checkedAt`；`packages/cli/src/cloud.mjs:31-40, 238, 297-311`）。
   - **制作机**：`<dataDir>/device.json`（`persistMachineToken: false`，`refreshToken` 优先存 macOS 钥匙串服务名 `hifabu` 或 Linux Secret Service，失败回退 `0600` 文件；支持环境变量 `HIFABU_DEVICE_TOKEN`；`packages/cli/src/cloud.mjs:118-228, 242`）。
   - **同机两份凭据**：同一台电脑同时装发布机与制作机插件时，两者使用各自独立的凭据文件（`hifabu-machine.json` 与 `device.json`），各登录一次、互不代替。
2. **续期机制与撤销发现延迟**：
   - 制作机或未启用 `publisherInbox` 时：`scheduleRefresh()` 在 `expiresAt - 60_000` 触发 `renew()`（`cloud.mjs:289-294, 364-396`），调云端 `device.refresh`（`packages/cloud/src/device-flow.mjs:45-57`、`packages/cloud/src/control-store.mjs:227-237`）换取新 `machineToken`。
   - 发布机（`publisherInbox && role === "executor"`）：`scheduleRefresh()` 直接返回（`cloud.mjs:290`），改由守护进程 30 秒心跳（`daemon.mjs:1294-1298`）触发 `inbox.beat()` → `register()`（`publisher-inbox.mjs:280-315`），但只在 `inboxHash` 变化或 `at >= device.refreshAt`（`expiresAt - 60_000`）时才调 `refresh()` → `renew()`。因此**未打开系统页时，网站撤销设备最迟约在一个令牌周期（1 小时）内发现**；打开系统页时由 `cloud.status` 每 60 秒（`statusCheckMs`，`cloud.mjs:13, 706`）触发核对，约 60 秒内发现。
   - 续期遇到非 `device_inactive` 错误（网络断、5xx、超时、429、非 JSON）：置 `reachable = false`，30 秒后重试（`cloud.mjs:389-393`），**不删除本地凭据**。
   - **时钟偏差限制**：`cloud.mjs:350, 369, 579` 均要求 `expiresAt > Date.now() + 60_000`（令牌 TTL 为 1 小时），电脑时间快 59 分钟以上会导致登录和续期失败且只报笼统错误；`packages/core/src/doctor.mjs` 当前既不探测 `hifabu.com` 也不检查时钟差。
3. **失效与撤销**：
   - 网站「退出这台」（`device.revoke`，`packages/cloud/src/server.mjs:399-403`、`control-store.mjs:257-259`）或本机注销（`device.revoke.self`，`server.mjs:405-410`）将 `device.revoked_at` 置非空；删除账号在 `isDeleting(userId)` 阶段即阻断（`device-flow.mjs:38`），随后 `finishAccountDeletion`（`server.mjs:421-438`、`control-store.mjs:291-296`）级联删除用户与设备。
   - 云端 `device.refresh` / `activeMachine` 对已撤销或删号中的设备统一返回 **`401 device_inactive`**（`device-flow.mjs:38, 46-48`）。
   - 本机 `renew()` 收到 `err.code === "device_inactive"` 时调用 `clearCredential(data)` 删除本地凭据并触发 `onSignOut()` / `onPublisherIdentityChange()`（`cloud.mjs:384-388`）；`statsAccess().query` 收到 `device_inactive` 同样清除凭据（`cloud.mjs:501`）；`packages/core/src/stats-push.mjs:208-216` 收到 401 已会先调 `connection.refresh()` 进而触发清凭据（**不需要额外改 `stats-push.mjs`**）。
   - **本地读取异常问题**：`cloud.mjs:67-73` 的 `readCredential` 将所有读取异常统一抛为 `cloud_credential_unreadable`，文件短暂占用、句柄耗尽或系统钥匙串锁定时不可直接按「已退出」处理。

### 0.3 退出登录（`cloud.logout`）当前会发生什么

- `packages/cli/src/cloud.mjs:632-662`：递增 `loginGeneration`，取消轮询/续期定时器，内存 `credential = null`，触发 `onPublisherIdentityChange()`（停直连收件服务并删 `inbox.json`，`publisher-inbox.mjs:323-333`），尝试调云端 `device.revoke.self`（失败仅记 `warning`），`finally` 中调用 `clearCredential()` 删除 `hifabu-machine.json`（或制作机钥匙串/`device.json`）并触发 `onSignOut()`（发布机 `resetStatsPush(null)`，`hifabu.mjs:1268`；制作机删 `stats/` 与 `inbox` 缓存，`maker.mjs:1049, 1221`）。
- 卸载流程（`packages/cli/src/service.mjs:1653-1666`）会先停守护进程再调 `cloud["cloud.logout"]()`。
- **当前不会发生的事**：不停止守护进程、不拦截网页/CLI/飞书/审批页、不暂停或处理已排期的 `publish` / `run`、不清除平台账号登录态与本地作品/数据库。

### 0.4 安装、首次打开、macOS 与 Windows 的登录流程

- **macOS**：`install.sh` → `deploy/hifabu/install-template.sh:380-446` → `service.mjs` 的 `installPrepared`（`:333-456`）→ `hifabu init` → 注册 LaunchAgent `com.hifabu.daemon` → 等待 `HEALTH_PATH`（**`/api/now`**，`packages/cli/src/service.mjs:1709, 1798`）与 `/today` 返回 200 → `open http://127.0.0.1:<port>`（`install-template.sh:424-431`）。
- **Windows**：`install.ps1` → `deploy/hifabu/install-template.ps1:280-343` → `installPrepared` → 注册当前用户任务计划程序 `com.hifabu.daemon` → 等待 `/api/now` 与 `/today` 返回 200 → `Start-Process http://127.0.0.1:<port>`（`install-template.ps1:309-317`）。
- **旧版更新器升级自检约束（关键）**：自动/手动升级后的 `waitHealthy` 由**旧版** `hifabu update` 进程执行（`service.mjs:1970`，已发布版本同样探 `/api/now` 与 `/today`），且 `core/src/update.mjs` 对同一目标版本失败一次不再自动重试；而 `/api/service` 会同步调用 `launchctl`/`systemctl`/PowerShell（`service.mjs:850, 1255-1271`），容易超出 1.5 秒探针超时（`:759`）。因此 **`HEALTH_PATH` 必须保持 `/api/now`**，具体兼容做法见 §1.3。

### 0.5 现有写着「账号可选 / 免登录」或受冲突影响的口径、文档、网站与测试清单

| 类别 | 位置（`文件:行`） | 现有表述 / 规则 | 处理方式 |
|---|---|---|---|
| **验收口径** | `docs/design/ACCEPTANCE.md:525`（`ACC-arch-04`） | 单机模式不登录、不带令牌，行为和现在一样 | 条目前加 `（01-02 改：……）`，由 `ACC-login-required-02` 至 `05` 取代 |
| **验收口径** | `docs/design/ACCEPTANCE.md:739`（`ACC-cloud-05`） | 我的 Hifabu `/account`：下载发布机程序**不用登录** | **不变**（下载仍公开，使用功能要求登录） |
| **验收口径** | `docs/design/ACCEPTANCE.md:741`（`ACC-cloud-07`） | 本机系统页「Hifabu 账号」：没登录（说明不登录也能用） | 条目前加 `（01-02 改：……）`，由 `ACC-login-required-07` 取代 |
| **验收口径** | `docs/design/ACCEPTANCE.md:1961`（`ACC-tiktok-cloud-05`） | 有自填凭证时对 `hifabu.com` 的 TikTok 请求数为 0 | **不变**（详见 §5） |
| **验收口径** | `docs/design/ACCEPTANCE.md:1963`（`ACC-tiktok-cloud-07`） | 未登录 Hifabu、登录成制作机或离线且无自填凭证时，系统页给两条路径 | 条目前加 `（01-02 改：……）`，未登录已被全局门槛拦截，该提示仅保留给制作机/离线/云端关闭场景 |
| **验收口径（复核补全）** | `ACC-relogin-03`（`packages/core/src/store.mjs:4248, 4291`） | 平台重登后过点 ≤ 24 小时自动补发，> 24 小时退回待确认 | **严格沿用**（Hifabu 重登同样按 24 小时规则，不新增全部退回的强制步骤，见 §4） |
| **验收口径（复核补全）** | `ACC-userfb-submit-05`（`ACCEPTANCE.md:1619`） | 没登录时说清原因和下一步，**用户写的文字不丢** | **兼容保留**：`user-feedback.preview` 未登录时先存本地草稿再返回 `cloud_login_required` 与草稿号（见 §1.4） |
| **验收口径（复核补全）** | `ACC-relay-03`、`docs/deploy-relay.md:116`（`handlers.mjs:916-927`、`hifabu.mjs:1276`） | 用户用 `relay connect` 配过的自建中转 | **兼容保留**：已登录但未开通官方传片时继续走自建中转（`ACC-login-required-06`） |
| **设计文档（复核补全）** | `docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md:98-100, 386` | 「不登录 Hifabu 账号的用户仍可自填 TikTok 应用凭证」 | 已过时，需在单 1 同步注明：仍可自填凭证且 TikTok 请求零访问 `hifabu.com`，但使用 Hifabu 须先登录 Hifabu 账号 |
| **架构与产品文档** | `docs/BLUEPRINT.md:497`（D11）、`docs/PRD.md:29, 295, 339, 367`、`PRODUCT.md:14, 36` | 单机模式默认、开源用户不必有服务器 | 单 1 同步注明：单机运行（成片与平台登录留本机）仍为默认，但使用功能须先登录 Hifabu 账号 |
| **ADR 与设计稿** | `docs/adr-0003-distributed.md:35, 87`、`docs/adr-0004-multi-user.md:38, 110`、`docs/adr-0005-saas-architecture.md:66, 82, 100, 208, 349, 380, 382, 419, 421`、`docs/design/account/BRIEF.md:12, 22, 77, 98`、`docs/design/account/proposals.html:111, 136, 273, 279`、`docs/design/download/DESIGN.md:36` | 单机隐含用户不登录、单机不需要账号 | 单 1 在 ADR-0005 补记 2027-01-02 决定；设计稿随单 3 更新 |
| **隐私政策** | `site/privacy/index.html:34, 38, 58` | `optional online service`、`without a Hifabu account. In that case nothing is sent to us.` | **单 1 先行修改并部署**：按首个强制版本号 `<V>` 区分新旧版本，§1 直说发布机登录后上报的数据项（详见 §6.1） |
| **服务条款** | `site/terms/index.html:32, 36, 45` | `optional Hifabu account service`、`off by default`、`You do not need a Hifabu account to use Hifabu on one computer.` | **单 1 先行修改并部署**：按 `<V>` 区分新旧版本，**保留 `off by default` 对中转服务器的说明** |
| **官网与安装说明** | `site/index.html:155`、`site/en/index.html:155`、`site/download/template.html:102, 113`、`README.md:134, 157` | 安装后在系统页登录 / 未写首次打开需先登录 | 单 1 同步更新为「装好打开后先登录 Hifabu 账号」 |
| **插件技能说明** | `plugins/hifabu/skills/user-feedback/SKILL.md:19` | 「预览前无需登录」 | 单 4 改为未登录先存本地草稿再提示登录 |
| **发布机页面文案** | `packages/web/public/system.html:452` | 「在这台电脑上做片、发布都不需要登录。登录后，这台电脑可以接收你另一台电脑送来的成片。」 | 单 3 替换 |
| **现有测试** | 显式断言：`packages/core/test/consistency.test.mjs:101`（断言 `system.html:452` 免登录文案，且紧随其后用 `cloudCopy` 做排除断言「其余页面不写『这台电脑』」）；隐式免登录：全仓 238 个 `*.test.mjs` 中约 **84 个**涉及 `startDaemon`/`createDispatcher`/`createHandlers`/`hifabu.mjs`/`maker.mjs` | 默认免登录运行 | 见 §7（测试夹具适配，保留「其余页面不写『这台电脑』」及原有全部业务断言） |

---

## 1. 统一拦截设计（覆盖网页、CLI、插件、飞书，不留后门）

### 1.1 唯一事实源：`commands.mjs` 声明 `auth` 白名单（默认全拦）

遵循「三端一致律」，不在每个 handler 里写重复判断，而是**默认拒绝 + 精确白名单**：

- `packages/core/src/commands.mjs` 中的 `COMMANDS` 与 `MAKER_COMMANDS` **默认隐含 `auth: "required"`**；
- 只有 §2 的最小集合才显式声明 **`auth: "public"`**；
- 以后新增任何命令，不显式标 `auth: "public"` 即自动拦截；
- 静态测试钉住 `auth: "public"` 的精确名单，防止随意扩大。

### 1.2 发布机统一闸门（覆盖 Web + CLI + 飞书 + 审批页 + 后台定时入口）

```
                  ┌──────────────────────────────────────────────────┐
                  │   packages/core/src/commands.mjs (auth 白名单)    │
                  └───────────────────────┬──────────────────────────┘
                                          │
          ┌───────────────────────────────┴───────────────────────────────┐
          ▼                                                               ▼
┌───────────────────────────────────────┐                     ┌──────────────────────────┐
│  发布机统一闸门 (daemon + notify +    │                     │ 制作机统一闸门 (maker.mjs) │
│  runner + relayPuller + inbox)        │                     │ 统一按 MAKER_COMMANDS 拦截 │
│  authGate.state() 三态纯本地查询       │                     │ 校验 role !== "executor" │
├───────────────────────────────────────┤                     ├──────────────────────────┤
│ 1. HTTP /api/* & IPC socket           │                     │ 1. 非 public 统一拦       │
│    (/api/now 特例 200+ok:false 保更新) │                     │    → cloud_login_required│
│ 2. /api/assets · /media/* · /a/<tok>  │                     │ 2. executor 角色拒收      │
│ 3. /api/stream 每帧判定(退出即降最小帧)│                     │    → cloud_role_invalid  │
│ 4. notify.mjs handleCardEvent 入口全拦 │                     │ 3. user-feedback.preview │
│    + deliverPending 仅发停发提示卡     │                     │    先存草稿再报未登录     │
│ 5. runner 独立停领参数(不动canClaimPub)│                     │ 4. _uploader 已有门禁     │
│ 6. startRelayPuller / inbox 停入库    │                     └──────────────────────────┘
└───────────────────────────────────────┘
```

1. **HTTP `/api/*` 与 IPC socket（`packages/core/src/daemon.mjs:648-770`）**：
   - `createDispatcher` 在匹配 `hit.command` 之后、调用 `handler` 之前统一查询纯本地 `authGate.state()`（不发同步网络请求，不向调用方抛异常）。
   - 若 `command.auth !== "public"` 且当前非 `logged_in`（即 `logged_out` 或 `unreadable`）：
     - 常规命令返回 HTTP **`401`** `{ ok: false, error: { code: "hifabu_login_required", message, ...(origin !== "web" && { hint: "hifabu cloud login" }) } }`；
     - `GET /api/now` 走 §1.3 兼容特例（HTTP 200 + `ok: false` 最小正文）。
   - **发布机机器角色**：发布机对任一已登录角色（`executor` 或 `maker`）都放行（不新增限制）；若为 `maker` 角色，系统页明确提示「收另一台电脑的片子、同步数据需要用发布机身份：退出后重新登录」。
2. **非命令 HTTP 端点（`daemon.mjs:660-704`）**：
   - `POST /api/assets`、`GET/HEAD /media/*`：未登录返回 `401 hifabu_login_required`；
   - `GET/POST /a/<token>`（手机审批页）：未登录返回 `401` 人话 HTML 页（「发布机还没登录 Hifabu 账号，请先在发布机登录」），不暴露作品标题、不执行 `applyApproval`；
   - `GET /api/stream`（SSE）：**在 `streamState` 推送每一帧时检查登录态**（不仅建连时查），未登录以及已建立连接在退出登录之后都立刻切换为只推 `{ loggedIn: false, build }` 最小帧，不推业务快照；
   - 静态资源（HTML/JS/CSS/图标）：放行，由 `shell.js` 渲染登录门槛。
3. **飞书通道（`packages/core/src/notify.mjs` + `daemon.mjs:1320-1378`）**：
   - 在 `handleCardEvent`（`notify.mjs:922`）**入口处**统一拦截（覆盖翻页、表单、旧卡刷新与 `executeAction`），未登录时不读作品（不调 `work.show`）、不改卡片内容，统一回复「发布机还没登录 Hifabu 账号，请先在发布机登录」；
   - `deliverPending()` 在未登录时暂停投递一切业务卡片（不丢弃待发事件），仅在「转为未登录」那一刻对已接飞书的发布机发一张**不含作品标题**的提示卡（见 §4）。
4. **后台拉取与直连收件（`daemon.mjs:1310-1315`、`publisher-inbox.mjs`）**：
   - `startRelayPuller` 在每轮拉取前检查 `authGate.isLoggedIn()`，未登录时跳过 `handlers["relay.pull"]()`，防止配过自建中转（`config.json` 令牌）的机器在退出账号后继续自动拉片入库；
   - 直连收件在未登录时保持关闭，不入库。
5. **消灭 CLI 绕过守护进程的后门**：
   - `cmdNow`（`packages/cli/src/hifabu.mjs:151-162`）改为走 `send("now")` 经守护进程统一拦截；
   - `cmdDemo`（`hifabu.mjs:1479-1488`）明确列为开发演示工具放行项（不作为用户业务功能）。

### 1.3 `/api/now` 兼容旧版更新器的专项核实

- **原因**：已发布的旧版更新器在升级后执行 `waitHealthy`（`packages/cli/src/service.mjs:1970, 1798`），探针地址写死为 `HEALTH_PATH = "/api/now"`（`:1709`）与 `/today`，只检查 `statusCode === 200`；且 `core/src/update.mjs` 对同一目标版本失败一次不再自动重试。若改用 `/api/service`，其内部同步执行 `launchctl`/`systemctl`/PowerShell（`service.mjs:850, 1255-1271`），在 Windows 上极易超过 1.5 秒探针超时（`:759`）。
- **方案**：`HEALTH_PATH` **保持 `/api/now`**。未登录时 `GET /api/now` 返回 **HTTP 200**，正文仅为：
  ```json
  {"ok":false,"loggedIn":false,"error":{"code":"hifabu_login_required","message":"请先登录 Hifabu 账号。"}}
  ```
  不含账号、队列、发布、通道等任何业务数据。
- **对四类调用方的逐项核实**：
  1. **旧版更新器 / 安装器**（`service.mjs:1709, 1798, 1970`）：`probe(port, "/api/now")` 只判断 `res.statusCode === 200`，配合 `/today` 返回 200 HTML 壳，未登录机器从旧版升级到新版自检通过、不会误回退；
  2. **发布机 CLI（`hifabu now` → `send("now")`）**：`packages/cli/src/client.mjs:67` 检查 `if (res.statusCode >= 400 || parsed.ok === false)`，因此在 HTTP 200 下仍会 reject 并抛出 `code: "hifabu_login_required"`，退出码非 0；
  3. **网页外壳（`packages/web/public/api.js`）**：全仓 `packages/web/public/` 无页面调用 `/api/now`；即使经 `VK.request("/api/now")` 调用，`api.js:57` 同样检查 `if (!res.ok || data.ok === false)`，会按错误处理；
  4. **其他调用方**：`daemon.mjs:1074` 是迁移用独立 `self-check` 只读服务（不走 `createDispatcher`），不受影响；外部脚本若只看 HTTP 状态码需同步检查 `ok` 字段（测试在 `ACC-login-required-03` 中显式断言正文无业务字段）。

### 1.4 制作机插件与 CLI 统一闸门（`packages/cli/src/maker.mjs`）

- 在 `maker.mjs:1158-1220` 匹配 `MAKER_COMMANDS` 之后、调用 `handlers[command.name](args)` 之前统一拦截：
  - `auth: "public"` 白名单仅放行：`cloud.login`、`cloud.status`、`cloud.logout`、`status`（`status` 现已只回「这台电脑还没登录 Hifabu」，保持放行）；
  - **角色错配不再死循环**：若本机 `device.json` 凭据角色是 `executor`（发布机），不返回「还没登录」（否则再跑 `cloud login` 又回「已登录」），而是返回 `cloud_role_invalid`，提示先 `hifabu cloud logout` 再 `hifabu cloud login`；
  - **`HIFABU_DEVICE_TOKEN` 离线兼容**：设置了格式合法（43 位 base64url）的 `HIFABU_DEVICE_TOKEN` 时，纯本地命令（如 `scan`、`project.prepare`）视为已登录，**不为拦截单独联网**；需要云端的命令照现有逻辑校验；
  - **反馈草稿不丢（兼容 `ACC-userfb-submit-05`）**：`user-feedback.preview` 未登录时先把草稿持久化存到本机，再返回 `cloud_login_required` 和草稿号，登录完成后可直接继续发送。

---

## 2. 未登录时仍必须可用的最小集合（逐项写理由）

> 按架构复核建议采纳：**不新增 `data.export` 命令**。本地数据本就在用户电脑上且卸载默认保留，账号删除后亦可重新注册；登录门槛页直接显示本机数据目录路径即可满足用户读取、备份与清理自己数据的权利，避免引入新命令、脱敏测试和额外的未登录读接口。

| 能力 / 命令 | 所在位置 | 放行方式 | 理由 |
|---|---|---|---|
| **登录、状态与退出** (`cloud.login`, `cloud.status`, `cloud.logout`) | `commands.mjs:1353-1388`、`maker.mjs` | `auth: "public"` | 不放行就无法登录、无法查看等待允许/失败原因、无法在凭据损坏时清理重登 |
| **制作机状态查看** (`status`) | `MAKER_COMMANDS`、`maker.mjs:1208` | `auth: "public"` | 未登录时只返回「这台电脑还没登录 Hifabu」，不含业务数据 |
| **初始化** (`init`) | `commands.mjs:19`、`hifabu.mjs:101` | `auth: "public"`（本机 CLI） | 安装脚本 `install.sh`/`install.ps1` 建库初始化必需 |
| **后台服务管理与卸载** (`service`：`status`/`start`/`stop`/`restart`/`install`/`uninstall [--purge]`) | `commands.mjs:35`、`hifabu.mjs:1353`、`service.mjs` | `auth: "public"` | 用户必须能在未登录时查看服务状态、启停、卸载或 `--purge` 清理本机数据 |
| **软件更新与更新状态** (`update`, `update.status`，含后台自动更新) | `commands.mjs:714, 726`、`hifabu.mjs:1433`、`daemon.mjs:1303` | `auth: "public"` | 登录流程有缺陷时必须能在未登录下升级修复；外壳与系统页需轮询 `GET /api/update` |
| **诊断与排障** (`doctor` 及 IPC `/internal/doctor/network`、`/internal/doctor/addresses`) | `commands.mjs:55`、`hifabu.mjs:203`、`daemon.mjs:1214` | `auth: "public"` | 登录失败常与网络、代理、时钟偏差或权限有关，未登录时必须可诊断 |
| **不经命令分发的 CLI 入口与开发演示** (`version`, `serve`, `commands`, `--help`, `--version`, `demo seed`) | `hifabu.mjs:3167-3210` | 不经命令分发 / 开发工具放行 | 查看版本、帮助、启动守护进程与离线演示数据必需 |
| **静态控制台外壳、最小 SSE 与 `/api/now` 兼容探针** | `daemon.mjs:682, 701` | 静态壳 / 最小帧 / 200+`ok:false` | 展示登录门槛页（含本机数据目录路径）、登录后自动刷新、保证旧版更新器不误回退 |

---

## 3. 三态登录判定、断网容错、撤销时效与时钟诊断

**推荐策略：已登录后断网、`hifabu.com` 故障或令牌临时续不上时，已确认和已排期稿件照常发布、本地业务照常使用。**

### 3.1 三态区分（已登录 / 未登录 / 读不到）

1. **已登录（`logged_in`）**：读到合法凭据；运行中已读到过的凭据继续使用内存副本。
   - **断网与云端故障一律保留凭据**：对照云端源码（`packages/cloud/src/server.mjs`、`device-flow.mjs`、`stats-api.mjs`、`transport.mjs`），除 JSON 里的 `error_code === "device_inactive"` 外，其他所有错误——DNS/TCP/TLS/超时、`cloud_unavailable`、HTTP 500/502/503/504（含 `503 device_signing_unavailable`）、429 限流、非 JSON 网关/WAF 页、`403 origin_forbidden`/`device_role_required`/`device_inbox_role_required`、`409 account_delete_in_progress`、`--offline`——均**保留本地凭据不删**，置 `reachable = false`，30 秒后重试。
   - **不设离线天数上限**（`docs/PRD.md` §5.3）；即使 1 小时 `machineToken` 过期也不影响本地登录态与定时发布。
2. **未登录（`logged_out`）**：仅以下三种明确情况：
   - 本地凭据文件不存在（`ENOENT`）；
   - 用户主动执行 `cloud.logout`（即使断网也立即清凭据）；
   - 云端返回结构化 JSON **`401` 且 `error_code === "device_inactive"`**（对应网站撤销设备、删号中或已删号）。
3. **读不到（`unreadable`）**：本地凭据文件存在，但读取或解析失败（文件暂时占用、句柄耗尽、权限异常、JSON 损坏、系统钥匙串锁定等）。
   - 暂停新操作并提示重新登录，但**不写退出/撤销事件、不修改任何稿件状态、不删除损坏文件**；
   - 每次检查重读，一旦读回合法凭据自动恢复为 `logged_in`；
   - `authGate` 绝不向 `runner` 抛异常。

### 3.2 撤销检测时效、开机续期与运维注意

- **撤销与删号生效时效**：发布机未开系统页时，最迟在一个令牌周期（**1 小时**）内生效；打开系统页时约 **60 秒**内生效。**不为此缩短令牌周期**。`stats-push.mjs` 已有 401 调 `refresh()` 逻辑（`:208-216`），不改 `stats-push.mjs`。
- **守护进程启动首检**：守护进程启动时，若本地凭据存在且 `machineToken` 已过期，先尝试向 `hifabu.com` 续期一次（沿用现有 10 秒超时），再开始领取任务；若连不上则按 `logged_in` 处理，若返回 `device_inactive` 则立即清凭据进入 `logged_out`（防止长期关机后已被撤销的机器开机瞬间先发出旧稿）。
- **运维注意（云端备份还原）**：若云端将 `control.db` 还原到旧备份，在备份时间点之后新接入的机器会收到 `401 device_inactive` 并全部自动登出；执行云端数据库还原前须评估此影响。

### 3.3 电脑时钟偏差诊断与提示

- **登录与续期提示**：`cloud.mjs:350, 369, 579` 在云端返回的 `expiresAt <= Date.now() + 60_000` 时，不再报笼统的登录失败，改为明确提示：「这台电脑的时间不对，请打开系统的自动对时后重试」；**续期遇到该情况时保留本地凭据**。
- **`doctor` 新增两项检查**（`packages/core/src/doctor.mjs`）：① 能否连通 `hifabu.com`；② 本机时间与 `hifabu.com` 响应 `Date` 头相差是否超过 5 分钟。

---

## 4. 主动退出、设备被撤销、账号被删除时，排期中稿件的处理

**核心红线：不静默丢稿、不静默取消、不强杀已发起的发布（防重复发布或结果不明），不中断后台自动更新。**

1. **停领机制不碰 `handlers.canClaimPublish`**：
   - `packages/cli/src/hifabu.mjs:1312` 的后台自动更新依赖 `handlers.canClaimPublish()`，且 `runner.mjs:207` 中 `canClaimPublish` 只覆盖 `publish`。
   - 改为给 `createRunner` 增加独立参数（如 `canClaimJobs: () => authGate.isLoggedIn()`），**同时覆盖 `publish`、`check`、`collect`、`list`**；不改 `handlers.canClaimPublish`，保证未登录时 `update --check`、手动更新、后台自动更新照常运行；同时 `sweep()` 租约回收、`sweepStuckPublishesWithBrowser` 超时扫描和已点发布的结果核对照常运行。
2. **在途发布自然完成**：
   - 已处于 `auto_running` / `draft_running` 或已持有租约的 `publish` 任务不被强杀，自然跑到终态并回写结果。
   - **TikTok 内置授权特例**：若某条 TikTok 内置授权的在途发布在中途触发令牌续期且此时本机已退出 Hifabu、拿不到设备凭据，无法继续续期，其结果应落在「结果待核对」（`result_unconfirmed`），绝不自动重发。
3. **排期中稿件暂停与留痕**：
   - 未开始的 `queued` 稿保留在数据库中（不删、不改 `canceled`、保留原排期时间）；
   - 在 `packages/core/src/events.mjs` 正式登记 `cloud.logged_out` 与 `cloud.device_revoked` 事件类型（避免 `emit` 抛未登记错误），转为未登录时写入事件并在 `meta` 记录「排期已暂停」标记及受影响条数；
   - **主动退出前确认框**：系统页点「退出这台」时，用**现有队列数据**计算受影响的已排期/在途条数（不新增接口），有排期或正在发时弹出一次确认框写明具体条数与后果；
   - **飞书停发提示卡**：转为未登录时，对已接飞书的发布机发一张**不含作品标题**的提示卡，写明暂停条数和处理办法（请到发布机重新登录 Hifabu 账号）；其余业务卡片暂停投递。
4. **重新登录后按既有 `ACC-relogin-03` 规则恢复（不新增强制步骤）**：
   - 下次变为已登录（含守护进程重启、重装保留数据后首次登录）且 `meta` 存在「排期已暂停」标记时，**先处理过点稿、处理完清除标记后再放开 runner 领取**：
     - 尚未到原定时间的稿：照原时间自动发；
     - 过点不超过 24 小时的稿：按 `ACC-relogin-03` 既有规则自动补发；
     - 过点超过 24 小时的稿：经 `transitionPublish()` 退回 `pending_confirm`，文案写明「原定 <时间> 发，因为没登录 Hifabu 账号错过了。还要发的话再确认一次」。
   - **换登另一个 Hifabu 账号的判定时机**：发布机在 `meta` 记录上次登录的账号号；换号判定必须在领任务、上报账号组（`cloud.mjs:586`）、登记收件（带组快照）、上传作品数据（`stats-push.mjs`）之前完成。具体处置方式待所有者决定（见 §10），定之前不开换号实现单。

---

## 5. 与 `ACC-tiktok-cloud-05`、自填凭证、自建中转等现有口径的关系

### 5.1 明确不变的口径与边界

1. **`ACC-tiktok-cloud-05` 与 `ACC-tiktok-cloud-11`（自填 TikTok 凭证零 TikTok 云端请求）——不变**：自填 `TIKTOK_CLIENT_KEY`/`SECRET`（`env`/`config`）仍永远优先于云端内置授权，有自填凭证时 TikTok 适配器对 `hifabu.com` 的请求数仍为 **0**，自有应用令牌绝不发给 `hifabu.com`。
2. **`ACC-relay-03` 与 `docs/deploy-relay.md`（自建中转）——不变**：用户用 `relay connect` 配过自建中转、且 Hifabu 账号未开通官方传片时，登录后继续使用 `config.json` 里的自建中转地址与令牌，不因已登录账号凭据而覆盖失效（需改 `handlers.mjs:916-927` 与 `hifabu.mjs:1276` 仅在账号开通官方传片或无自建配置时才优先官方中转）。
3. **`ACC-relogin-03`（24 小时补发规则）——不变**：Hifabu 重登后的过点稿沿用 24 小时界限。
4. **`ACC-userfb-submit-05`（未登录提反馈不丢文字）——不变**：`user-feedback.preview` 未登录时先落盘本机草稿再报 `cloud_login_required`。
5. **`ACC-cloud-05` / `ACC-win-08`（下载页公开）与 `ACC-harness-offline-01`（`--offline` 零公网）——不变**。

### 5.2 被取代或修订的既有口径（已在 `ACCEPTANCE.md` 条目前加 `01-02 改`）

1. **`ACC-arch-04`**（`ACCEPTANCE.md:525`）：单机同样必须先登录 Hifabu 账号，不再免登录，以 `ACC-login-required-02` 至 `05` 为准。
2. **`ACC-cloud-07`**（`ACCEPTANCE.md:741`）：系统页不再说明「不登录也能用」，未登录时整站进入登录门槛页，以 `ACC-login-required-07` 为准。
3. **`ACC-tiktok-cloud-07`**（`ACCEPTANCE.md:1963`）：未登录 Hifabu 时已被全局登录门槛拦截，该行「两条路径」提示仅保留给已登录成制作机、离线且无自填凭证或云端内置授权不可用的场景。
4. **`docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md:98-100, 386`** 与 **`plugins/hifabu/skills/user-feedback/SKILL.md:19`**：分别随单 1、单 4 同步更新。

---

## 6. 发版顺序、新旧版本搭配与回退办法

### 6.1 隐私政策、服务条款与官网文案先行（按版本号 `<V>` 区分新旧）

软件发版前及旧版本上「不登录也能用、什么都不发给我们」仍然成立，因此**不得直接删成「所有版本都必须登录」**，须确定首个带登录门槛的版本号 `<V>` 后，按以下口径先上线并无缓存核对，再发软件：

- **隐私政策（`site/privacy/index.html`）**：保留既有 `Effective` 行与 `feedback-policy-version`（保证 `packages/cloud/test/feedback-privacy.test.mjs` 原样通过），页首另加中英文「最近更新：`<日期>`（账号登录要求）」行：
  - 开头：
    > Starting with version `<V>`, Hifabu requires you to sign in to a Hifabu account. Earlier versions can be used on one computer without an account; in that case nothing is sent to us.
    >
    > 从 `<V>` 版起，使用 Hifabu 需要登录 Hifabu 账号。更早的版本在一台电脑上使用时可以不登录，这种情况下不会向我们发送任何数据。
  - §1 补明发布机登录后上报的数据项：
    > Once you sign in on your publishing computer, we receive its name, IP address and approximate location, your account group names and account display names, and your posts’ titles, performance data and comment text. Your videos and platform logins are not part of this.
    >
    > 在发布机登录后，我们会收到这台电脑的名字、IP 地址和大致位置、账号组名和账号显示名，以及作品标题、表现数据和评论文字。成片和各平台登录信息不在其中。
    （注：「成片不在其中」指数据同步；传片见 §4。若所有者在 §10 问题 2 选择新增关闭上传开关，再按决定补充说明。）
- **服务条款（`site/terms/index.html`）**：保留 `off by default` 对中转服务器的说明；§3 改为：
  > Starting with version `<V>`, you need a Hifabu account to use Hifabu. Transfer through our relay server remains off until it is turned on for your account.
  >
  > 从 `<V>` 版起，使用 Hifabu 需要 Hifabu 账号。经我们中转服务器传片仍需为账号开通后才启用。
- 待所有受支持版本均已强制登录后，再移除旧版本句子。

### 6.2 同一版本出厂约束与新旧版本搭配

- **同一版本出厂红线**：单 2（核心拦截+排期保护）、单 3（控制台登录门槛页）、单 4（制作机统一拦截）可分 PR 合入主干，但**必须在同一个发布版本 `<V>` 里一起出厂，缺任一项不得发版**（避免仅有拦截闸门而无登录页把用户锁死）。单 1 必须在 `<V>` 发版前完成线上部署与无缓存核对。
- **云端无需改代码**：复用现有 `device.link.*`、`device.refresh`、`device.revoke*` 接口。
- **新旧搭配矩阵**：
  - 旧云端 + 新发布机/新插件：完全兼容；
  - 新发布机 + 旧插件 / 旧发布机 + 新插件：直连收件、中转与改期协议零变化，完全兼容；
  - 旧发布机（无论已登录或未登录）经旧更新器升级到 `<V>`：`/api/now` 返回 200（未登录时为 `ok: false` 最小正文）且 `/today` 返回 200 HTML 壳，自检通过不回退。

### 6.3 回退办法

- 不改数据库 schema（仅在 `meta` 写入暂停/账号键值），发布机与制作机插件均可直接回退到上一版，数据库、排期、平台登录与设备凭据全部无损兼容；静态隐私页与条款页可直接回退并清缓存部署。

---

## 7. 测试与 CI 改造方式（不留后门、不削弱断言）

- **现状**：全仓 238 个 `*.test.mjs` 文件中约 84 个涉及 `startDaemon`/`createDispatcher`/`createHandlers`/`hifabu.mjs`/`maker.mjs`（注：该数字基于关键词匹配统计，单 2 实施时逐文件核清）。
- **严禁后门**：绝不增加 `HIFABU_SKIP_LOGIN=1` 类跳过登录的全局环境变量。
- **测试夹具与断言保护**：
  1. 提供写回环地址 `0600` 凭据的测试夹具（或直接给 `createDispatcher`/`runDaemon` 注入 `authGate`）；PR 正文逐个列出修改过的测试文件；除显式断言旧免登录文案外，不删、不改原有业务断言。
  2. 原先验证「无账号凭据时的行为」（自建中转、零 `hifabu.com` 请求、`config.json` 令牌）的测试**保留原场景**（改为在闸门之下直接测内部模块，或另加已登录版本，两者都要绿），防止测试夹具悄悄把被测路径切走。
  3. `packages/core/test/consistency.test.mjs:101` 更新免登录文案断言时，**必须保留紧随其后的「其余页面不写『这台电脑』」断言**。
  4. **`--offline` 验收方法**：在干净目录下对本机假账号服务走真实 `cloud.login` 流程拿到登录态（离线模式允许回环地址，`cloud.mjs:270` `checkOffline`），不手写凭据文件、也不加跳过开关。

---

## 8. 拆单计划、涉及文件、依赖与验收口径编号

> 原单 2 与单 3 已合并为新**单 2**；原单 4（`data.export`）已按建议删除；新增独立后续单**单 5**（账号服务代理支持）；换号与数据上传开关两项待所有者定，定之前不开实现单。

| 单号 | 名称 | 口径编号 | 涉及文件 | 不可动 | 依赖 | 出厂与 `ACC-arch-09` |
|---|---|---|---|---|---|---|
| **单 1** | 隐私政策、服务条款、官网与文档先行更新 | `ACC-login-required-01` | `site/privacy/index.html`、`site/terms/index.html`、`site/index.html`、`site/en/index.html`、`site/download/template.html`、`README.md`、`docs/BLUEPRINT.md`、`docs/PRD.md`、`docs/adr-0005-saas-architecture.md`、`docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md`、静态核对测试 | 不改 `feedback-policy-version` 与既有 `Effective` 行；保留 `off by default` 对传片的说明；不改产品代码 | 需先确定首个版本号 `<V>` | 先于 `<V>` 发版上线 · 无需 `ACC-arch-09` |
| **单 2** | 命令白名单、发布机统一拦截、三态容错、排期保护与自建中转兼容（原单 2+3 合并） | `ACC-login-required-02`, `03`, `04`, `05`, `06` | `packages/core/src/commands.mjs`、`daemon.mjs`、`notify.mjs`、`runner.mjs`、`scheduler.mjs`、`events.mjs`、`doctor.mjs`、`handlers.mjs`、`store.mjs`、`packages/cli/src/hifabu.mjs`、`cloud.mjs`、测试夹具与受影响测试 | 不改 `HEALTH_PATH`（保持 `/api/now`）；不改 `handlers.canClaimPublish`；不改 `stats-push.mjs`；不改表结构；不加跳过登录环境变量 | 无（发版等单 1） | **与单 3、单 4 同版出厂** · **需 `ACC-arch-09`** |
| **单 3** | 发布机控制台全页登录门槛、数据目录显示与退出提示 | `ACC-login-required-07` | `packages/web/public/shell.js`、`system.html`、`today.html`、`api.js`、`docs/design/` 任务书与设计页、`packages/core/test/consistency.test.mjs`、`scripts/design-accept.mjs` | 不新增接口算退出条数；界面不出现命令行；保留 `consistency.test.mjs`「其余页面不写『这台电脑』」断言；先写任务书过 `design:check` | 单 2 | **与单 2、单 4 同版出厂** · 无需 `ACC-arch-09` |
| **单 4** | 制作机插件与 CLI 统一登录拦截 | `ACC-login-required-08` | `packages/cli/src/maker.mjs`、`plugins/hifabu/skills/user-feedback/SKILL.md`、`plugins/hifabu/skills/handoff/`、`packages/cli/test/maker*.test.mjs` | 放行 `cloud.*` 与 `status`；`user-feedback.preview` 未登录先存草稿；不改直连与中转协议 | 单 2 | **与单 2、单 3 同版出厂** · 无需 `ACC-arch-09` |
| **单 5（后续单）** | 账号服务请求支持环境变量代理 | `ACC-login-required-09` | `packages/cloud/src/transport.mjs`（复用 `packages/adapter-tiktok-api/src/proxy.mjs`）、对应单测 | 回环地址直连不走代理；不改业务代理路由（`ADR-0008`） | **触发条件**：需支持仅靠 `HTTPS_PROXY`/`HTTP_PROXY` 上网且无系统透明代理的用户登录，或收到代理环境登录失败反馈时启动 | 独立发版 · 无需 `ACC-arch-09` |
| **待定单 A** | 同机换登另一个 Hifabu 账号 | `ACC-login-required-10` | 待定 | 定之前不开实现单 | 待所有者决定（§10 问题 1） | 视决定评估 `ACC-arch-09` |
| **待定单 B** | 作品数据自动上传开关（如选 B） | `ACC-login-required-11` | 待定 | 定之前不开实现单 | 待所有者决定（§10 问题 2） | 视决定评估 `ACC-arch-09` |

---

## 9. 对用户的限制

对照 `docs/PRD.md` §5.3 与 `ACC-harness-orca-33`，本方案**只新增 1 项对用户的限制**：

- **新增限制**：**使用 Hifabu 的业务功能前必须先登录 Hifabu 账号**（依据：所有者 2027-01-02 决定，取代「账号可选、单机免登录」）。
- **明确不夹带任何其他限制**：
  1. 不设断网/离线宽限天数上限（已登录设备断网或 `hifabu.com` 故障时照常使用、已排期稿照常发布）；
  2. 不禁止未登录时的安装、更新（含自动更新）、卸载（含 `--purge`）或诊断，登录页直接显示本机数据目录；
  3. 发布机对任一已登录角色都放行；不关闭用户已配过的自建中转；
  4. Hifabu 重新登录后沿用既有 24 小时补发规则（`ACC-relogin-03`），不新增过点一律退回确认的步骤；
  5. 不新增设备数上限或登录频率限制；不强制自填 TikTok 应用凭证的用户改用云端内置授权。

---

## 10. 待所有者决定的问题（定之前不开对应实现单）

| # | 问题 | 选项与后果 |
|---|---|---|
| **1** | **同一台发布机换了 Hifabu 账号，原来的内容怎么办？**（对应 `ACC-login-required-10`，定之前不开实现单） | - **选项 A（建议）**：内容和平台登录都留着，还没发的稿退回「等你确认」。不会自动发出去；以后的数据会进新账号，旧作品的数据也会传到新账号。<br>- **选项 B**：锁住，必须换回原账号；要用新账号只能清空这台电脑，排期和平台登录都会丢失。<br>- **选项 C**：直接接着用。原账号排好的稿会按原计划自动发出去。 |
| **2** | **强制登录后，作品标题、播放数据和评论文字会自动传到 `hifabu.com`，现在没有关闭开关。要保持这样吗？**（对应 `ACC-login-required-11`，定之前不开实现单） | - **选项 A**：保持自动上传。以前不想上传的人可以不登录，强制登录后不再有免登录选项；隐私页按 §6.1 直说。<br>- **选项 B**：加一个「不上传作品数据」开关。多做一个设置；关掉后在另一台电脑上看不到作品数据。 |

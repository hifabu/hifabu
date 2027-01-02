# 使用 Hifabu 必须先登录 Hifabu 账号：技术方案与验收口径

- **日期**：2027-01-02
- **状态**：草稿（本次只写方案与验收口径，不写产品代码，不改官网与隐私页）
- **决定（所有者 2027-01-02 定）**：使用 Hifabu 的任何功能都必须先登录 Hifabu 账号，取代此前的「账号可选、单机免登录」；不做未登录过渡期。
- **架构约束核对**：遵守 `AGENTS.md` 三条约束（CLI 完整律、三端一致律、零后门律）与 `docs/PRD.md` §5.3（不加自设限制）。涉及 `commands.mjs`、`daemon.mjs`、`handlers.mjs`、`store.mjs` 的实现单须单列 `ACC-arch-09` 并在 PR 中回答 ADR-0005 §13 六问。

---

## 0. 源码现状调查（附 `文件:行`）

### 0.1 各入口当前的登录判断位置

| 入口 | 现状（`文件:行`） | 当前是否拦截未登录 |
|---|---|---|
| **发布机网页** | `packages/web/public/system.html:447-522, 1138-1175` 仅在「系统 → 设备」读取 `/api/cloud/status` 并显示「没登录」「在这台电脑上做片、发布都不需要登录…」；`packages/web/public/shell.js:1-561` 与 `today.html` / `works.html` / `work.html` / `data.html` 无任何 Hifabu 登录判断；`packages/core/src/daemon.mjs:648-770` 的 `createDispatcher` 仅校验本机回环地址（`:654-657`），无登录校验 | **否** |
| **发布机 CLI** | `packages/cli/src/hifabu.mjs:3167-3210` 的 `dispatch()` 与 `packages/cli/src/client.mjs:79-105` 的 `call()`/`send()` 无登录校验。多数业务命令经本机 IPC 发给守护进程 `createDispatcher`；其中 `cmdNow`（`hifabu.mjs:151-162`）直接调 `statusSnapshot()` 读 SQLite、`cmdDemo`（`:1479-1488`）直接写演示数据，均绕过守护进程；`cmdInit`/`cmdDoctor`/`cmdSelfCheck`/`cmdServe`/`cmdService`/`cmdVersion`/`cmdCommands` 直接在本机执行。仅云端专用子路径检查登录：`uploadSample`（`packages/core/src/stats-push.mjs:27-30`）、`publisherInbox`（`packages/core/src/publisher-inbox.mjs:21, 309`）、`statsPush`（`stats-push.mjs:365-373`）、`relayConnection`（`packages/cli/src/cloud.mjs:430-462`） | **否**（仅云端传输/样本/统计子路径检查） |
| **制作机插件与 CLI** | `packages/cli/src/maker.mjs:1054-1057` 定义 `makerConnection()`，未登录抛 `cloud_login_required`，但分散在各 handler 内调用（`work.push`、`delivery.*`、`group.list`、`delivery.retarget`、`stats.feedback` 见 `packages/cli/src/maker-stats.mjs:68`、`user-feedback.send|list|show` 见 `packages/cli/src/maker-feedback.mjs`）。`scan`（`maker.mjs:1203`）、`project.prepare`（`:1214`）、`status`（`:1208`）、`user-feedback.preview`（`plugins/hifabu/skills/user-feedback/SKILL.md:19`）均不要求登录 | **部分**（本地扫描/准备/状态/反馈预览未拦） |
| **飞书通道与手机审批页** | `packages/channel-feishu/src/index.mjs:1-627`、`packages/core/src/daemon.mjs:1320-1378`（`deliverAll`、`ensureChannels`）与 `packages/core/src/notify.mjs:420-505`（`executeAction`、`handleCardEvent`）无 Hifabu 登录校验；手机审批页 `/a/<token>`（`packages/core/src/daemon.mjs:460-520`）同样无 Hifabu 登录校验 | **否** |
| **守护进程与定时发布** | `packages/core/src/daemon.mjs:1182-1380`（`runDaemon`）、`packages/core/src/runner.mjs:43-74, 433-630`（`createRunner`、`claim`、`execute`、`loop`）与 `packages/core/src/scheduler.mjs:75-115`（`startCheckSweeper`、`startLoginChecker`、`startEgressWatcher`）无 Hifabu 登录校验；非 `--offline` 模式下自动领取排期发布、体检、采集与中转拉取 | **否** |

### 0.2 登录凭据的存储、续期、失效与撤销

1. **存储位置**：
   - **发布机**：`<credentialsDir>/hifabu-machine.json`（`0600` 权限，含 `origin`、`refreshToken`（43 位 base64url）、`email`、`role`、`relayEnabled`、`relayUrl`、1 小时 Ed25519 `machineToken`、`expiresAt`、`checkedAt`；`packages/cli/src/cloud.mjs:31-40, 238, 297-311`）。
   - **制作机**：`<dataDir>/device.json`（`persistMachineToken: false`，`refreshToken` 优先存 macOS 钥匙串服务名 `hifabu` 或 Linux Secret Service，失败回退 `0600` 文件；支持环境变量 `HIFABU_DEVICE_TOKEN`；`packages/cli/src/cloud.mjs:118-228, 242`）。
2. **续期机制**：
   - 制作机或未启用 `publisherInbox` 时：`scheduleRefresh()` 在 `expiresAt - 60_000` 触发 `renew()`（`cloud.mjs:289-294, 364-396`），调云端 `device.refresh`（`packages/cloud/src/device-flow.mjs:45-57`、`packages/cloud/src/control-store.mjs:227-237`）换取新 `machineToken`。
   - 发布机（`publisherInbox && role === "executor"`）：`scheduleRefresh()` 直接返回（`cloud.mjs:290`），改由守护进程 30 秒心跳（`daemon.mjs:1294-1298`）触发 `inbox.beat()` → `register()`（`publisher-inbox.mjs:280-315`），在 `at >= device.refreshAt`（`expiresAt - 60_000`）或 `inboxHash` 变化时调用 `refresh()` → `renew()`。此外 `cloud.status` 每 60 秒（`statusCheckMs`，`cloud.mjs:13, 706`）也会调用 `refresh()`。
   - 续期遇到非 `device_inactive` 错误（如网络断、5xx、超时）：置 `reachable = false`，30 秒后重试（`cloud.mjs:389-393`），**不删除本地凭据**。
3. **失效与撤销**：
   - 网站「退出这台」（`device.revoke`，`packages/cloud/src/server.mjs:399-403`、`control-store.mjs:257-259`）或本机注销（`device.revoke.self`，`server.mjs:405-410`）将 `device.revoked_at` 置非空；删除账号在 `isDeleting(userId)` 阶段即阻断（`device-flow.mjs:38`），随后 `finishAccountDeletion`（`server.mjs:421-438`、`control-store.mjs:291-296`）级联删除用户与设备。
   - 云端 `device.refresh` / `activeMachine` 对已撤销或删号中的设备统一返回 **`401 device_inactive`**（`device-flow.mjs:38, 46-48`）。
   - 本机 `renew()` 收到 `err.code === "device_inactive"` 时调用 `clearCredential(data)` 删除本地凭据并触发 `onSignOut()` / `onPublisherIdentityChange()`（`cloud.mjs:384-388`）；`statsAccess().query` 收到 `device_inactive` 同样清除凭据（`cloud.mjs:501`）。
   - **现状缺口**：`packages/core/src/stats-push.mjs:384` 收到 401/403/409 仅设 `blocked: true`，不通知 `cloud` 清凭据；须等下一次 `inbox.beat()` 或 `cloud.status` 的 `renew()` 才会清除。

### 0.3 退出登录（`cloud.logout`）当前会发生什么

- `packages/cli/src/cloud.mjs:632-662`：递增 `loginGeneration`，取消轮询/续期定时器，内存 `credential = null`，触发 `onPublisherIdentityChange()`（停直连收件服务并删 `inbox.json`，`publisher-inbox.mjs:323-333`），尝试调云端 `device.revoke.self`（失败仅记 `warning`），`finally` 中调用 `clearCredential()` 删除 `hifabu-machine.json`（或制作机钥匙串/`device.json`）并触发 `onSignOut()`（发布机 `resetStatsPush(null)`，`hifabu.mjs:1268`；制作机删 `stats/` 与 `inbox` 缓存，`maker.mjs:1049, 1221`）。
- 卸载流程（`packages/cli/src/service.mjs:1653-1666`）会先停守护进程再调 `cloud["cloud.logout"]()`。
- **当前不会发生的事**：不停止守护进程、不拦截网页/CLI/飞书/审批页、不暂停或处理已排期的 `publish` / `run`、不清除平台账号登录态与本地作品/数据库。

### 0.4 安装、首次打开、macOS 与 Windows 的登录流程

- **macOS**：`install.sh` → `deploy/hifabu/install-template.sh:380-446` → `service.mjs` 的 `installPrepared`（`:333-456`）→ `hifabu init` → 注册 LaunchAgent `com.hifabu.daemon` → 等待 `HEALTH_PATH`（**当前为 `/api/now`**，`packages/cli/src/service.mjs:1709, 1798`）与 `/today` 返回 200 → `open http://127.0.0.1:<port>`（`install-template.sh:424-431`）。
- **Windows**：`install.ps1` → `deploy/hifabu/install-template.ps1:280-343` → `installPrepared` → 注册当前用户任务计划程序 `com.hifabu.daemon` → 等待 `/api/now` 与 `/today` 返回 200 → `Start-Process http://127.0.0.1:<port>`（`install-template.ps1:309-317`）。
- **登录后流转**：浏览器当前直接落入「今天」页，不要求登录；用户需自行进入「系统」页点「登录 Hifabu」触发 `POST /api/cloud/login` → 默认浏览器打开 `https://hifabu.com/link?code=...` → 未登录时跳转 `/login`（Google 或邮箱验证码）→ 回 `/link` 核对 6 位码点「允许」→ 本机轮询 `device.link.poll` 写盘完成登录。
- **关键隐患（安装与升级自检）**：`packages/cli/src/service.mjs:455, 1367, 1709, 1798, 1969` 将 `HEALTH_PATH` 写死为 `/api/now`。若未登录时拦截 `now`（`/api/now`），全新安装和未登录机器的自检与更新都会失败（详见 §2 与 §6）。

### 0.5 现有写着「账号可选 / 免登录」的口径、文档、网站与测试清单

| 类别 | 位置（`文件:行`） | 现有表述 | 处理方式 |
|---|---|---|---|
| **验收口径** | `docs/design/ACCEPTANCE.md:525`（`ACC-arch-04`） | 单机模式不登录、不带令牌，行为和现在一样 | 条目前加 `（01-02 改：……）`，由 `ACC-login-required-02` 至 `07` 取代 |
| **验收口径** | `docs/design/ACCEPTANCE.md:739`（`ACC-cloud-05`） | 我的 Hifabu `/account`：下载发布机程序**不用登录** | **不变**（下载仍公开，使用任何功能才要求登录；见 §10 待确认项 2） |
| **验收口径** | `docs/design/ACCEPTANCE.md:741`（`ACC-cloud-07`） | 本机系统页「Hifabu 账号」：没登录（说明不登录也能用） | 条目前加 `（01-02 改：……）`，由 `ACC-login-required-09` 取代 |
| **验收口径** | `docs/design/ACCEPTANCE.md:1961`（`ACC-tiktok-cloud-05`） | 有自填凭证时对 `hifabu.com` 的 TikTok 请求数为 0 | **不变**（详见 §5） |
| **验收口径** | `docs/design/ACCEPTANCE.md:1963`（`ACC-tiktok-cloud-07`） | 未登录 Hifabu、登录成制作机或离线且无自填凭证时，系统页给两条路径 | 条目前加 `（01-02 改：……）`，未登录已被全局门槛拦截，该提示仅保留给制作机/离线/云端关闭场景 |
| **架构与产品文档** | `docs/BLUEPRINT.md:497`（D11）、`docs/PRD.md:29, 295, 339, 367`、`PRODUCT.md:14, 36` | 单机模式默认、开源用户不必有服务器 | 单 1 同步注明：单机运行（成片与平台登录留本机）仍为默认，但使用功能须先登录 Hifabu 账号 |
| **ADR 与设计稿** | `docs/adr-0003-distributed.md:35, 87`、`docs/adr-0004-multi-user.md:38, 110`、`docs/adr-0005-saas-architecture.md:66, 82, 100, 208, 349, 380, 382, 419, 421`、`docs/design/account/BRIEF.md:12, 22, 77, 98`、`docs/design/account/proposals.html:111, 136, 273, 279`、`docs/design/download/DESIGN.md:36`、`docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md:§2.3, §4.1` | 单机隐含用户不登录、单机不需要账号 | 单 1 在 ADR-0005 补记 2027-01-02 决定（历史 ADR 不重写原文，在决定节注明取代）；设计稿随单 5 更新 |
| **隐私政策** | `site/privacy/index.html:34`、`site/privacy/index.html:38`、`site/privacy/index.html:58` | `optional online service`、`without a Hifabu account. In that case nothing is sent to us.`、`If you sign in at hifabu.com` | **单 1 必须先行修改并部署**（不改 `feedback-policy-version` 与既有 `Effective` 行，加「最近更新」行） |
| **服务条款** | `site/terms/index.html:32`、`site/terms/index.html:36`、`site/terms/index.html:45` | `optional Hifabu account service`、`off by default`、`You do not need a Hifabu account to use Hifabu on one computer.` | **单 1 必须先行修改并部署** |
| **官网与安装说明** | `site/index.html:155`、`site/en/index.html:155`（已写「要」但侧重多机）、`site/download/template.html:102, 113`（写去「系统」页登录）、`README.md:134, 157` | 安装后在系统页登录 / 未写首次打开需先登录 | 单 1 同步更新为「装好打开后先登录 Hifabu 账号」 |
| **插件技能说明** | `plugins/hifabu/skills/user-feedback/SKILL.md:19` | 「预览前无需登录」 | 单 6 改为全部技能命令均需先登录 Hifabu 账号 |
| **发布机页面文案** | `packages/web/public/system.html:452` | 「在这台电脑上做片、发布都不需要登录。登录后，这台电脑可以接收你另一台电脑送来的成片。」 | 单 5 替换 |
| **现有测试** | 显式断言：`packages/core/test/consistency.test.mjs:101`（断言 `system.html:452` 免登录文案）；隐式免登录：全仓 238 个 `*.test.mjs` 中约 **84 个**涉及 `startDaemon`/`createDispatcher`/`createHandlers`/`hifabu.mjs`/`maker.mjs`，在无登录凭据的临时目录运行 | 默认免登录运行 | 见 §7（测试夹具适配，不削弱原有业务断言） |

---

## 1. 统一拦截设计（覆盖网页、CLI、插件、飞书，不留后门）

### 1.1 唯一事实源：`commands.mjs` 声明 `auth` 白名单（默认全拦）

遵循「三端一致律」，不在每个 handler 里写重复的 `if (!loggedIn)`，而是**默认拒绝 + 白名单放行**：

- 在 `packages/core/src/commands.mjs` 中，所有 `COMMANDS` 与 `MAKER_COMMANDS` **默认隐含 `auth: "required"`**；
- 只有属于 §2「未登录最小集合」的命令才显式声明 **`auth: "public"`**；
- 以后新增任何命令，只要不显式标 `auth: "public"`，四端自动拦截，杜绝漏网。
- 静态一致性测试（`npm run check:parity` / `commands` 单测）钉住 `auth: "public"` 的精确集合，防止随意扩大白名单。

### 1.2 两道统一闸门 + 消灭直读后门

```
                  ┌──────────────────────────────────────────────────┐
                  │   packages/core/src/commands.mjs (auth 白名单)    │
                  └───────────────────────┬──────────────────────────┘
                                          │
          ┌───────────────────────────────┴───────────────────────────────┐
          ▼                                                               ▼
┌───────────────────────────────────────┐                     ┌──────────────────────────┐
│  发布机统一闸门 (daemon.mjs + notify)  │                     │ 制作机统一闸门 (maker.mjs) │
│  authGate.isLoggedIn() 纯本地内存/文件 │                     │ connection() 本地凭据检查 │
├───────────────────────────────────────┤                     ├──────────────────────────┤
│ 1. HTTP /api/* & IPC socket           │                     │ 1. 匹配 MAKER_COMMANDS 后 │
│    (覆盖发布机网页 + 发布机 CLI)       │                     │    非 public 统一拦       │
│ 2. /api/assets · /media/* · /a/<tok>  │                     │    → cloud_login_required│
│ 3. /api/stream 最小化帧(仅 loggedIn)  │                     │ 2. _uploader 已有门禁     │
│ 4. notify.mjs executeAction/deliver   │                     └──────────────────────────┘
│    (覆盖飞书卡片按钮与新卡片投递)       │
│ 5. runner.mjs + scheduler.mjs         │
│    (停止领取新发布/体检/采集)          │
└───────────────────────────────────────┘
```

1. **发布机统一闸门（`packages/core/src/daemon.mjs`）**：
   - `runDaemon` 接收只读 `authGate`（由 `packages/cli/src/hifabu.mjs:1263` 的 `cloud` 提供，`isLoggedIn()`、`accountId()`、`reason()`，**纯读内存/本地凭据状态，绝不发同步网络请求**）。
   - **所有命令（HTTP `/api/*` + IPC socket）**：`createDispatcher`（`daemon.mjs:706-722`）匹配 `hit.command` 之后、调用 `handler` 之前统一检查：若 `command.auth !== "public"` 且 `!authGate.isLoggedIn()`，立即返回 HTTP **`401`** `{ ok: false, error: { code: "hifabu_login_required", message: "请先登录 Hifabu 账号。", ...(origin !== "web" && { hint: "hifabu cloud login" }) } }`。一条规则同时拦截**发布机网页**和**所有经 IPC 的发布机 CLI 命令**。
   - **非命令 HTTP 端点**：
     - `POST /api/assets`（`daemon.mjs:698`）、`GET/HEAD /media/*`（`:665`）：未登录返回 `401 hifabu_login_required`；
     - `GET/POST /a/<token>`（手机审批页，`:660`）：未登录返回 `401` 人话 HTML 页（「发布机还没登录 Hifabu 账号，请先在发布机登录」），不暴露作品标题且不执行 `applyApproval`；
     - `GET /api/stream`（SSE，`:701`）：未登录允许连接，但**只推送 `{ loggedIn: false, build }`**，不推送账号/作品/发布/队列快照，供网页在登录完成或后台更新后自动刷新；
     - 静态资源（HTML/JS/CSS/图标，`:682`）：放行，由 `shell.js` 统一渲染全页登录门槛。
   - **飞书通道（`packages/core/src/notify.mjs` + `daemon.mjs:1320-1378`）**：
     - `executeAction()`（`notify.mjs:420`）在鉴权闸门中检查 `authGate.isLoggedIn()`，未登录时直接回复卡片提示「发布机还没登录 Hifabu 账号，请先在发布机登录」，不执行任何 handler；
     - `deliverPending()`（`daemon.mjs:1326`）在未登录时暂停投递新业务卡片（保留待发事件，不丢弃）。
   - **消灭 CLI 绕过守护进程的后门**：
     - `cmdNow`（`packages/cli/src/hifabu.mjs:151-162`）改为调用 `send("now")` 走守护进程统一拦截（`commands.mjs:46` 已有 `now` 定义与 `/api/now` 路由）；
     - `cmdDemo`（`hifabu.mjs:1479-1488`）归为仅测试/离线演示用途，正常未登录下不可替代业务功能（或要求已登录 / 显式测试夹具，见 §7）。
2. **制作机统一闸门（`packages/cli/src/maker.mjs`）**：
   - 在 `maker.mjs:1158-1220` 匹配 `MAKER_COMMANDS` 之后、`handlers[command.name](args)` 之前统一检查：若 `command.auth !== "public"` 且 `!connection()`，直接抛出 `cloud_login_required`（提示 `hifabu cloud login`）。
   - 原本未拦的 `scan`、`project.prepare`、`status`、`user-feedback.preview` 一并纳入拦截，不再靠各 handler 各自调用 `makerConnection()`。

---

## 2. 未登录时仍必须可用的最小集合（逐项写理由）

| 能力 / 命令 | 所在位置 | `auth: "public"` | 理由 |
|---|---|---|---|
| **登录、状态与退出** (`cloud.login`, `cloud.status`, `cloud.logout`，含制作机同名命令) | `commands.mjs:1353-1388`、`maker.mjs` | 是 | 不放行就无法登录、无法查看等待允许/失败原因、也无法在凭据损坏时清理重登 |
| **安装、初始化、启动、自检与帮助** (`init`, `serve`, `--self-check`, `version`, `--version`, `--help`, `commands`) | `hifabu.mjs:101, 1192, 1223, 1394, 1489` | 是（本机 CLI） | 安装脚本 `install.sh` / `install.ps1` 依赖 `init` 和启动 `serve`；用户随时需要看版本和帮助 |
| **后台服务管理与卸载** (`service`：`status` / `start` / `stop` / `restart` / `install` / `uninstall [--purge]`) | `commands.mjs:35`、`hifabu.mjs:1353`、`service.mjs` | 是 | 用户必须能在未登录时停止、卸载软件或用 `--purge` 清理本机数据；同时将 `service.mjs:1709` 的 `HEALTH_PATH` 改为 `/api/service`（见下） |
| **软件更新** (`update`：`--check` 与执行更新，含后台自动更新) | `commands.mjs`、`hifabu.mjs:1433`、`daemon.mjs:1303` | 是 | 若某版登录流程存在缺陷，用户必须能在未登录状态下升级修复 |
| **诊断与排障** (`doctor` 及 IPC `/internal/doctor/network`、`/internal/doctor/addresses`) | `commands.mjs:55`、`hifabu.mjs:203`、`daemon.mjs:1214` | 是 | 登录失败常由网络、代理、时钟或目录权限导致，未登录时必须能跑诊断 |
| **静态页面外壳与最小 SSE** (`GET /`, `/today`, `/system` 等静态文件 + 最小 `/api/stream`) | `daemon.mjs:682, 701` | 是 | 展示登录门槛页、安装后打开控制台不报 404/500、登录后页面自动进入控制台 |
| **导出自己的本地数据**（新增 `data.export`，`localOnly: true`） | 新增于 `commands.mjs`、`handlers.mjs`、`hifabu.mjs` | 是 | 数据归用户所有，不能因为退出账号或不再使用 Hifabu 而锁死用户本机已有的作品、文案、排期与发布历史。详见 §2.1 |

### 2.1 「读取和导出自己的本地数据」的设计边界

- **现状核查**：当前 `packages/core/src/commands.mjs` 中**没有**任何数据导出命令。
- **推荐方案**：新增只读、仅本机（`localOnly: true, auth: "public"`）命令 **`data.export`**（CLI：`hifabu data export [--out <路径>]`，网页登录门槛页底部提供次要入口「导出本机数据」）：
  - 导出本机 SQLite 中的账号组名、账号显示名（不含凭据）、作品、成片、版本文案、排期、发布记录、采集指标与脱敏事件为单一 JSON（或目录），并告知本地数据目录路径（`~/.local/state/hifabu/`）以便用户拷贝原始成片或自行备份/删除；
  - **严格脱敏**：绝不导出任何平台 cookie、OAuth token、应用 `client_secret` 或 Hifabu 设备刷新凭据；
  - **不放行日常业务读命令**（`today`、`work.list`、`work.show`、`bootstrap`、`now`、`stats.*`、`account.list` 等全部拦截）：避免把控制台变成未登录只读工具，同时完整保障用户的数据主权。
- **安装/升级健康检查同步调整**：将 `packages/cli/src/service.mjs:1709` 的 `HEALTH_PATH` 从 `/api/now` 改为 `/api/service`（`service` 为 `auth: "public"`，且只返回服务运行态不含业务数据），`/today` 继续返回 200 HTML 壳；确保未登录全新安装、升级与回退自检稳定通过。

---

## 3. 已登录后断网、`hifabu.com` 故障或令牌临时续不上时的行为

**推荐策略：照常发布、照常使用本地功能。只有明确被撤销、账号被删除、或主动退出才算未登录。**

### 3.1 「临时不可达」与「明确未登录」的严格区分标准

| 情形 | 判定依据 | 本地凭据处理 | `authGate.isLoggedIn()` | 已确认/排期稿与本地操作 |
|---|---|---|---|---|
| **断网、`hifabu.com` 5xx、Cloudflare 502/503/504、超时、DNS/TCP 失败、429、非 JSON 响应** | 存在格式合法且可读的 `hifabu-machine.json`（含 `refreshToken`），`device.refresh` 失败但错误码**不是** `device_inactive`（`cloud.mjs:389-393`） | **保留不删**，`reachable = false`，30 秒后自动重试；即使 1 小时 `machineToken` 过期也保留 | **`true`** | **照常发布、照常使用**；仅依赖 `hifabu.com` 的功能（传片中转、云端统计上传、内置 TikTok 续期）各自按现有断网降级处理；系统页提示「暂时连不上 hifabu.com，已登录功能照常使用（上次核对时间 …）」 |
| **主动退出（`cloud.logout`）** | 用户触发 `cloud.logout`（`cloud.mjs:632-662`），即使当时断网 | 立即清除本地凭据 | **`false`** | 立即拦截新操作、停领新任务（见 §4） |
| **网站撤销设备 / 删号中 / 已删号** | 任意云端请求（`device.refresh`、`stats.push`、`stats.query`、`device.inbox.register` 等）收到结构化 **`401` 且 `error.code === "device_inactive"`**（`device-flow.mjs:38, 46-48`） | 立即清除本地凭据、记事件并通知 `onSignOut` / `onPublisherIdentityChange` | **`false`** | 立即拦截新操作、停领新任务（见 §4） |
| **本地凭据缺失或损坏不可读** | 文件不存在，或 `readCredential` 抛 `cloud_credential_unreadable`（权限非 `0600`、JSON 损坏、字段不合法） | 不自动覆盖损坏文件（或等用户重新登录覆盖） | **`false`** | 拦截并提示「这台电脑上的 Hifabu 登录资料读不到了，请重新登录」 |

- **补齐现有缺口**：`packages/core/src/stats-push.mjs:384` 收到 `401 device_inactive` 时，不再只设 `blocked: true`，而是回调通知 `cloud` 执行一次 `refresh()` 核实并由 `cloud.mjs` 统一清凭据，消除状态不一致与文件删除竞态。
- **不设离线天数上限**：遵循 `docs/PRD.md` §5.3，不凭空规定「断网满 N 天强制踢下线」；一旦恢复联网，30–60 秒心跳会自动向 `hifabu.com` 核对，若已撤销则立即转未登录。

---

## 4. 主动退出、设备被撤销、账号被删除时，排期中稿件的处理

**核心红线：不静默丢稿、不静默取消、不中途强杀已发起的发布（防重复发布或结果不明）。**

### 4.1 按稿件所处阶段分类处理

1. **正在执行中的发布（`auto_running` / `draft_running` / 已有活跃租约的 `publish` run）**：
   - **不强杀、不中断**：让当前这一条自然执行到终态（`published` / `published_limited` / `draft_pending` / `result_unconfirmed` / `failed`）并完成结果回写与收尾。
   - **原因**：中断已进入上传/点击发布阶段的请求极易造成重复发布或丢失平台作品编号。
2. **已确认、尚未开始发布的排期稿（`state = 'queued'`）**：
   - **不删除、不改成 `canceled`、不丢原排期时间**：`runner.mjs` 的 `canClaimPublish` 与 `claim()` 接入 `authGate.isLoggedIn()`；变为未登录后停止领取任何新的 `publish`、`check`、`collect`、`list` 任务，同时 `scheduler.mjs` 停止新增定时体检/登录检查。
   - **留痕与可见提示**：退出或撤销时写入一条持久事件（`cloud.logged_out` 或 `cloud.device_revoked`），记录当时受影响的排队稿数和在途发布数。
   - **主动退出前提示**：在网页点「退出这台」时，若存在已排期未发稿或正在发的稿，弹出一次确认框写明具体数量（「当前有 N 条已排期稿件、M 条正在发布；退出后正在发的会完成，未开始的将暂停，重新登录后处理」）；CLI 执行 `cloud.logout` 在输出中如实报告同样的数量与说明。
3. **重新登录后如何恢复（防止过期稿件悄悄补发）**：
   - **未到原定发布时间的 `queued` 稿**：登回同一 Hifabu 账号后自动恢复正常领取，到点按原计划发布。
   - **在未登录期间已错过原定发布时间的 `queued` 稿**：**绝不未经确认自动补发**。复用既有「错过排期需重新确认」机制（参考 `packages/core/test/relogin.test.mjs:102` 的 `missed_while_logged_out`），在登录恢复时将这部分已过点的稿件经 `transitionPublish()` 退回 `pending_confirm`（保留原计划时间供参考），文案写明「原定 <时间> 发，因未登录 Hifabu 账号错过了。还要发的话再确认一次」。
4. **三种触发原因的差异与换号防串号**：
   - **主动退出**：本机立即可知，立刻停领新任务、停收件和飞书投递、清本机凭据。
   - **设备被撤销（网站「退出这台」）**：联网时在 30–60 秒心跳或下一次云端调用收到 `401 device_inactive` 后立刻清凭据、写 `cloud.device_revoked` 事件、停领新任务；用户打开控制台时登录门槛页提示「这台电脑已从 Hifabu 账号退出，请重新登录（有 N 条排期稿件已暂停）」。
   - **账号被删除**：云端在删号中即返回 `401 device_inactive`（`device-flow.mjs:38`），本机行为同「设备被撤销」，不自动销毁本机作品文件，用户可通过 `data.export` 导出或 `hifabu service uninstall --purge` 清理。
   - **换登另一个 Hifabu 账号（防串号）**：在 `meta` 表记录 `last_cloud_account_id`（首次登录或已有数据时写入）。若退出 A 账号后登录 B 账号且本机已有账号组/作品/排期，**不得自动恢复 A 的排期稿**，也不得把 A 的数据同步到 B 的云端统计；拦截并提示切换回原账号或导出后清空重来（列为 §10 待所有者确认项 1）。

---

## 5. 与 `ACC-tiktok-cloud-05` 及自填凭证「不请求 `hifabu.com`」等现有口径的关系

### 5.1 明确不变的口径与边界

1. **`ACC-tiktok-cloud-05` 与 `ACC-tiktok-cloud-11`（自填 TikTok 凭证零 TikTok 云端请求）——不变**：
   - 「使用 Hifabu 必须登录 Hifabu 账号」意味着 Hifabu 客户端本身会和 `hifabu.com` 完成设备配对与登录态核对；
   - 但用户自填 `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET`（`env` 或 `config.json`）仍**永远优先于云端内置 TikTok 授权**，有自填凭证时，TikTok 适配器的 `config`、`exchange`、`refresh` 请求发往 `hifabu.com` 的次数仍为 **0**，自有应用令牌绝不发给 `hifabu.com`。
2. **YouTube 凭证与各平台登录不出本机——不变**：
   - 除已明确告知的 TikTok 云端内置代办内存过路外，各平台 cookie 与 OAuth 令牌仍只存发布机本地，不上传 `hifabu.com`。
3. **`ACC-cloud-05` / `ACC-win-08`（下载页公开下载）——建议不变**：
   - 官网下载页和安装脚本仍免登录公开下载，装好后首次打开再要求登录（见 §10 待确认项 2）。
4. **`ACC-harness-offline-01`（`--offline` 离线验收不碰真实平台与公网）——不变**：
   - 离线模式仍零访问真实平台与公网，测试通过本地回环测试登录态运行（见 §7）。

### 5.2 需要取代或修订的口径（在 `ACCEPTANCE.md` 原条目前加 `（01-02 改：……）`）

1. **`ACC-arch-04`**（`ACCEPTANCE.md:525`）：原「单机模式不登录、不带令牌，行为和现在一样」被取代，改为单机同样必须先登录 Hifabu 账号（见 `ACC-login-required-02` 至 `07`）。
2. **`ACC-cloud-07`**（`ACCEPTANCE.md:741`）：原「没登录（说明不登录也能用）」被取代，不再存在免登录使用提示，未登录时整站进入登录门槛页（见 `ACC-login-required-09`）。
3. **`ACC-tiktok-cloud-07`**（`ACCEPTANCE.md:1963`）：原「未登录 Hifabu、登录成制作机或离线且无自填凭证时…」中「未登录 Hifabu」分支被全局登录门槛取代，该行提示仅保留给「已登录成制作机（`maker`）」「离线模式且无自填凭证」或「云端内置授权不可用」场景。
4. **`plugins/hifabu/skills/user-feedback/SKILL.md:19`**：原「预览前无需登录」改为所有制作机命令（含预览）均需先登录（见 `ACC-login-required-11`）。

---

## 6. 发版顺序、新旧版本搭配与回退办法

### 6.1 改动与发版先后顺序

1. **第 1 步（先上线并无缓存核对）：隐私政策、服务条款、官网与下载说明**
   - 先部署 `site/privacy/index.html`、`site/terms/index.html`、`site/index.html`、`site/en/index.html`、`site/download/template.html`（沿用 `docs/deploy-cloud.md` 隐私先行流程，无缓存核对线上页面后再发软件）；
   - `site/privacy/index.html` 保留既有 `Effective` 行与 `feedback-policy-version`（保证 `packages/cloud/test/feedback-privacy.test.mjs` 通过），在页首新增中英文「最近更新：`<日期>`（账号登录要求）」行，移除 `optional online service` 与 `without a Hifabu account. In that case nothing is sent to us.`；
   - `site/terms/index.html` 移除 `optional Hifabu account service`、`off by default` 与 `You do not need a Hifabu account to use Hifabu on one computer.`，如实说明使用 Hifabu 需登录 Hifabu 账号。
2. **第 2 步：云端账号服务**
   - 本方案复用现有 `device.link.*`、`device.refresh`、`device.revoke*` 协议，**云端无需改代码即可上线**。
3. **第 3 步：发布机与制作机插件发版**
   - 发布新版发布机（含单 2–5）与新版制作机插件（含单 6）；两者彼此独立，无强耦合先后要求。

### 6.2 发布机、制作机、云端新旧版本搭配矩阵

| 组合 | 表现与兼容性 |
|---|---|
| **旧云端 + 新发布机 / 新插件** | **完全兼容**：新客户端只调用现有云端设备配对与续期接口。 |
| **新发布机 + 旧插件** | **完全兼容**：旧插件交片、查数据本就要求登录 Hifabu；旧插件的 `scan`/`project.prepare` 仍未拦截，升级插件后统一拦截。直连收件与中转协议不变。 |
| **旧发布机 + 新插件** | **完全兼容**：新插件要求登录才能使用全部命令，登录后的交付、改期、查数据协议不变。 |
| **旧版发布机自动更新到新版** | 已登录用户的旧更新器探 `/api/now` 与 `/today` 均返回 200，平滑升级；全新安装运行新版 `install.sh` / `install.ps1`，其 `service.mjs` 使用新 `HEALTH_PATH`（`/api/service`）与 `/today`，未登录下自检同样通过。 |

### 6.3 回退办法

- **不改数据库 schema**（仅在现有 `meta` 键值表可选写入 `last_cloud_account_id`），因此发布机可直接回退到上一版：数据库、账号、排期、平台登录、Hifabu 设备凭据全部无损，旧版忽略未知 `meta` 键不报错。
- 制作机插件可直接回退到上一版（`device.json` 与钥匙串格式零变化）。
- 若需撤回隐私页与服务条款改动，直接回退 `site/` 静态页并清缓存部署。

---

## 7. 测试与 CI 的改造方式（不留后门、不削弱断言）

### 7.1 现状盘点

- 全仓共 **238** 个 `*.test.mjs` 文件，其中约 **84** 个涉及 `startDaemon`、`createDispatcher`、`createHandlers`、`hifabu.mjs` 或 `maker.mjs`，绝大多数在临时 `VK_HOME` 下未写入 `hifabu-machine.json` / `device.json`。
- 显式断言旧免登录文案的测试仅极少数（如 `packages/core/test/consistency.test.mjs:101`）。

### 7.2 改造原则

1. **严禁添加生产后门开关**：❌ 绝不允许增加类似 `HIFABU_SKIP_LOGIN=1` 的全局环境变量跳过登录检查（会成为真实环境里的免登录漏洞）。
2. **新增统一测试夹具（真实凭据格式，指向回环地址）**：
   - 在 `packages/core/test/helpers/cloud-auth.mjs`（或共用 helper）提供 `seedTestCloudLogin(homeDir, { role = "executor", email = "test@example.com", origin = "http://127.0.0.1:1" })`：以 `0600` 权限写入合法的 `hifabu-machine.json`（43 位随机 `refreshToken` + 远未来 `expiresAt` 的自签 Ed25519 `machineToken`）。
   - 直接调用 `createDispatcher` / `runDaemon` 的单元测试可传注入参数 `authGate`（如 `{ isLoggedIn: () => true }`）或调用 `seedTestCloudLogin`；跑真实 `hifabu.mjs` / `maker.mjs` 子进程的集成测试在 `setupHome` 中调用 `seedTestCloudLogin`（制作机复用 `device.json` 或 `HIFABU_DEVICE_TOKEN`）。
   - **零削弱原有业务断言**：除显式断言旧免登录文案的少数测试（如 `consistency.test.mjs:101`）更新为断言新登录引导文案外，其余所有业务测试的断言保持 100% 不变。
3. **新增专门的登录门槛回归套件**：
   - 自动遍历 `COMMANDS` 与 `MAKER_COMMANDS`：逐条验证非 `auth: "public"` 命令在未登录时全部返回 `hifabu_login_required` / `cloud_login_required`，所有 `auth: "public"` 命令在未登录时正常执行。
   - 覆盖非命令端点（`/api/assets`、`/media/*`、`/a/<token>`、`/api/stream`）、飞书按钮、runner 停领、离线照发、撤销/删号后拦截、退回重确认与换号保护。
4. **演示数据与 `design:accept`**：
   - `scripts/demo-seed.mjs`（或 `scripts/design-accept.mjs`）在离线演示目录里写入一份回环演示登录态，保证 `npm run design:accept` 能继续核验全部业务页面，同时增加未登录态的页面检查。

---

## 8. 拆单计划、涉及文件、依赖与验收口径编号

每单可独立提交、独立测试。涉及 `commands.mjs`、`daemon.mjs`、`handlers.mjs`、`store.mjs` 的单已标注需带 `ACC-arch-09`。

| 单号 | 名称 | 口径编号 | 涉及文件 | 不可动 | 依赖 | 是否需 `ACC-arch-09` |
|---|---|---|---|---|---|---|
| **单 1** | 隐私政策、服务条款、官网与文档先行更新 | `ACC-login-required-01` | `site/privacy/index.html`、`site/terms/index.html`、`site/index.html`、`site/en/index.html`、`site/download/template.html`、`README.md`、`docs/BLUEPRINT.md`、`docs/PRD.md`、`docs/adr-0005-saas-architecture.md`、静态核对测试 | 不改 `feedback-policy-version` 与既有 `Effective` 行；不改产品代码 | 无（上线先于单 2–6 发版） | 否 |
| **单 2** | 命令白名单、发布机统一拦截闸门与健康检查解耦 | `ACC-login-required-02`, `03`, `04` | `packages/core/src/commands.mjs`、`packages/core/src/daemon.mjs`、`packages/core/src/notify.mjs`、`packages/cli/src/hifabu.mjs`（含 `cmdNow` 改走守护进程）、`packages/cli/src/service.mjs`（`HEALTH_PATH` 改 `/api/service`）、测试夹具与受影响测试 | 不改表结构；不改云端接口；不加全局跳过登录环境变量 | 无（发版等单 1） | **是** |
| **单 3** | 守护进程排期保护、离线照发与撤销/退出/删号/换号处理 | `ACC-login-required-05`, `06`, `07` | `packages/core/src/runner.mjs`、`packages/core/src/scheduler.mjs`、`packages/core/src/stats-push.mjs`、`packages/core/src/store.mjs`、`packages/cli/src/cloud.mjs`、对应单测 | 不改表结构（仅用 `meta` 键）；不强杀在途发布；不静默删稿 | 单 2 | **是** |
| **单 4** | 未登录最小集合：本机数据导出（`data.export`） | `ACC-login-required-08` | `packages/core/src/commands.mjs`、`packages/core/src/handlers.mjs`、`packages/cli/src/hifabu.mjs`、对应单测 | `localOnly: true`，绝不导出任何凭据/cookie/token | 单 2 | **是** |
| **单 5** | 发布机控制台登录门槛页、退出提示与演示验收适配 | `ACC-login-required-09`, `10` | `packages/web/public/shell.js`、`system.html`、`today.html`、`api.js`、`docs/design/` 任务书与设计页、`packages/core/test/consistency.test.mjs`、`scripts/demo-seed.mjs`、`scripts/design-accept.mjs` | 界面不出现命令行；先写任务书过 `npm run design:check` | 单 2、单 3、单 4 | 否 |
| **单 6** | 制作机插件与 CLI 统一登录拦截 | `ACC-login-required-11` | `packages/cli/src/maker.mjs`、`plugins/hifabu/skills/user-feedback/SKILL.md`、`plugins/hifabu/skills/handoff/`、`packages/cli/test/maker*.test.mjs` | 不改中转与直连协议；保留 `cloud.login`/`status`/`logout` 可用 | 单 2 | 否 |

---

## 9. 对用户的限制

对照 `docs/PRD.md` §5.3 与 `ACC-harness-orca-33`，明确列出本方案引入的全部限制：

- **新增限制（仅 1 项）**：**使用 Hifabu 的业务功能前必须先登录 Hifabu 账号**（依据：所有者 2027-01-02 决定，取代「账号可选、单机免登录」）。
- **明确不夹带任何其他限制**：
  1. 不设断网/离线宽限天数上限（已登录设备断网或 `hifabu.com` 故障时照常使用、已排期稿照常发布）；
  2. 不禁止未登录时的安装、更新、卸载（含 `--purge`）、诊断或本机数据导出（`data.export`）；
  3. 不新增同一账号的设备数上限或登录频率限制；
  4. 不强制自填 TikTok 应用凭证的用户改用云端内置授权，其 TikTok OAuth 请求仍零访问 `hifabu.com`。

---

## 10. 待所有者决定的问题

仅列不能从既有规则推出的三项；未列事项均可直接由现有原则推出。

| # | 问题 | 建议选项 | 备选方案及后果对比 |
|---|---|---|---|
| **1** | 同一台发布机退出 A 账号后登录 B 账号，本机已有数据怎么处理？ | **推荐 A**：在 `meta` 记录 `last_cloud_account_id`；检测到换号且本机已有账号组/作品/排期时，不自动恢复旧排期、不上报旧数据到新账号，提示「换回原账号」或「导出后清空本机数据重新开始」。 | 选 B（直接按新账号继续用）：可能把 A 账号的排期稿自动发出去，并把 A 的历史数据同步到 B 的云端统计，造成串号。 |
| **2** | 官网下载页（`hifabu.com/download`）与安装脚本（`install.sh` / `install.ps1`）是否继续保持公开免登录下载？ | **推荐 A**：保持公开免登录下载，装好打开控制台再要求登录。 | 选 B（下载也要求先登录）：会破坏 `curl \| bash` / `irm \| iex` 公开安装和未登录自动更新链路，需改造下载鉴权，且未增加实际保护。 |
| **3** | macOS / Windows 首次安装完成后自动打开浏览器，落地页选哪一种？ | **推荐 A**：仍打开 `http://127.0.0.1:<port>`，控制台外壳检测未登录后直接展示全屏「登录 Hifabu 账号」门槛页（主按钮「登录 Hifabu」，底部次要入口「导出本机数据」「诊断」），登录成功后自动进入「今天」页。 | 选 B（安装脚本直接跑 `hifabu cloud login` 拉起 `hifabu.com/link`）：终端与浏览器来回切换，关闭终端易中断，且与后续退出/被撤销后的网页体验不统一。 |

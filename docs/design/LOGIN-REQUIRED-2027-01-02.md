# 使用 Hifabu 必须先登录 Hifabu 账号：技术方案与验收口径

- **日期**：2027-01-02（第二轮架构复核及评论同步决定后定稿）
- **状态**：定稿（所有者 2027-01-02 三项决定已全部落定，无待决事项；本次只写文档与验收口径，不写产品代码，不改官网与隐私页）
- **已定决策（所有者 2027-01-02 定）**：
  1. 使用 Hifabu 的任何功能都必须先登录 Hifabu 账号，取代此前的「账号可选、单机免登录」；不做未登录过渡期。
  2. 退出 Hifabu 账号后，原账号的内容在这台电脑上不再可见；换另一个账号登录，看不到、用不了、也不会发出原账号的任何内容；数据可以不真的删除，原账号重新登录后恢复。
  3. 账号名、账号组、标题、播放等作品数据登录后照常同步、不加开关；**评论文字默认不上传**，按 Hifabu 账号分别记录、默认关（升级上来也是关），用户可在发布机系统页自行打开，关闭时立即删除已上传评论。
- **核心架构方向（第二轮架构复核定）**：旧扁平目录**原地不动**，只用机器级 `accounts.json` 登记归属；第二个账号才建独立子目录；换账号靠**重启守护进程**（不做进程内热切换）；升级时认不出归属的数据直接**原地封存**，不靠历史线索推断。
- **已暂定且复核无异议**：官网下载页与安装脚本保持公开免登录下载；macOS / Windows 首次安装完成后仍打开 `http://127.0.0.1:<port>`，由控制台外壳展示全页登录门槛。
- **架构约束核对**：遵守 `AGENTS.md` 三条约束（CLI 完整律、三端一致律、零后门律）与 `docs/PRD.md` §5.3（不加自设限制）。涉及 `commands.mjs`、`daemon.mjs`、`handlers.mjs`、`store.mjs` 的实现单须单列 `ACC-arch-09` 并在 PR 中回答 ADR-0005 §13 六问。
- **安全边界说明**：登录门槛与按账号目录隔离均是**软件内隔离，不是磁盘加密**。能直接登录操作系统访问这台电脑文件目录的人（或同一系统用户下的其他进程）仍可读取本地文件、伪造凭据、改 `HIFABU_ORIGIN` 或直接读 SQLite；物理/文件系统级保密依赖操作系统用户隔离与全盘加密（FileVault / BitLocker）。IPC 与 HTTP 共用同一个分发器，不存在额外协议绕过。

---

## 0. 源码现状调查（附 `文件:行`）

### 0.1 各入口当前的登录判断位置

| 入口 | 现状（`文件:行`） | 当前是否拦截未登录 |
|---|---|---|
| **发布机网页** | `packages/web/public/system.html:447-522, 1138-1175` 仅在「系统 → 设备」读取 `/api/cloud/status` 并显示「没登录」「在这台电脑上做片、发布都不需要登录…」；`packages/web/public/shell.js:1-561` 与 `today.html` / `works.html` / `work.html` / `data.html` 无任何 Hifabu 登录判断；`packages/core/src/daemon.mjs:648-770` 的 `createDispatcher` 仅校验本机回环地址（`:654-657`），无登录校验 | **否** |
| **发布机 CLI** | `packages/cli/src/hifabu.mjs:3167-3210` 的 `dispatch()` 与 `packages/cli/src/client.mjs:79-105` 的 `call()`/`send()` 无登录校验。多数业务命令经本机 IPC 发给守护进程 `createDispatcher`；其中 `cmdNow`（`hifabu.mjs:151-162`）直接调 `statusSnapshot()` 读 SQLite、`cmdDemo`（`:1479-1488`）直接写演示数据，均绕过守护进程；`cmdInit`/`cmdDoctor`/`cmdSelfCheck`/`cmdServe`/`cmdService`/`cmdVersion`/`cmdCommands` 直接在本机执行。仅云端专用子路径检查登录：`uploadSample`（`packages/core/src/stats-push.mjs:27-30`）、`publisherInbox`（`packages/core/src/publisher-inbox.mjs:21, 309`）、`statsPush`（`stats-push.mjs:365-373`）、`relayConnection`（`packages/cli/src/cloud.mjs:430-462`） | **否**（仅云端传输/样本/统计子路径检查） |
| **制作机插件与 CLI** | `packages/cli/src/maker.mjs:1056-1060` 定义 `makerConnection()`，未登录抛 `cloud_login_required`，但分散在各 handler 内调用（`work.push`、`delivery.*`、`group.list`、`delivery.retarget`、`stats.feedback` 见 `packages/cli/src/maker-stats.mjs:68`、`user-feedback.send|list|show` 见 `packages/cli/src/maker-feedback.mjs`）。`scan`（`maker.mjs:1193`）、`project.prepare`（`:1206`）、`status`（`:1198`）、`user-feedback.preview`（`plugins/hifabu/skills/user-feedback/SKILL.md:19`）均不要求登录；`HIFABU_DEVICE_TOKEN` 只对少数命令做准备（`maker.mjs:1166-1167`） | **部分**（本地扫描/准备/状态/反馈预览未拦） |
| **飞书通道与手机审批页** | `packages/channel-feishu/src/index.mjs:1-627`、`packages/core/src/daemon.mjs:1320-1378`（`deliverAll`、`ensureChannels`）与 `packages/core/src/notify.mjs:420-505, 922`（`executeAction`、`handleCardEvent`，后者直接处理翻页/表单等视图动作并读 `work.show`）无 Hifabu 登录校验；手机审批页 `/a/<token>`（`packages/core/src/daemon.mjs:460-520`）同样无 Hifabu 登录校验 | **否** |
| **守护进程、定时发布与中转拉取** | `packages/core/src/daemon.mjs:1182-1380`（`runDaemon`，含 `:1310-1315` `startRelayPuller` 直接调 `handlers["relay.pull"]()`）、`packages/core/src/runner.mjs:43-74, 207, 433-630`（`createRunner`、`claim`、`execute`、`loop`）与 `packages/core/src/scheduler.mjs:75-115`（`startCheckSweeper`、`startLoginChecker`、`startEgressWatcher`）无 Hifabu 登录校验；非 `--offline` 模式下自动领取排期发布、体检、采集与中转拉取 | **否** |

### 0.2 登录凭据的存储、续期、失效与撤销

1. **存储位置**：
   - **发布机**：`<credentialsDir>/hifabu-machine.json`（`0600` 权限，含 `origin`、`refreshToken`（43 位 base64url）、`email`、`role`、`relayEnabled`、`relayUrl`、1 小时 Ed25519 `machineToken`（其 `sub` 为 26 位 ULID `accountId`，`cloud.mjs:18, 421`）、`expiresAt`、`checkedAt`；`packages/cli/src/cloud.mjs:31-40, 238, 297-311`）。
   - **制作机**：`<dataDir>/device.json`（`persistMachineToken: false`，`refreshToken` 优先存 macOS 钥匙串服务名 `hifabu` 或 Linux Secret Service，失败回退 `0600` 文件；支持环境变量 `HIFABU_DEVICE_TOKEN`；`packages/cli/src/cloud.mjs:118-228, 242`）。
   - **同机两份凭据**：同一台电脑同时装发布机与制作机插件时，两者使用各自独立的凭据文件（`hifabu-machine.json` 与 `device.json`），各登录一次、互不代替。
2. **续期机制与撤销发现延迟**：
   - 制作机或未启用 `publisherInbox` 时：`scheduleRefresh()` 在 `expiresAt - 60_000` 触发 `renew()`（`cloud.mjs:306-309, 363-396`），调云端 `device.refresh`（`packages/cloud/src/device-flow.mjs:45-57`、`packages/cloud/src/control-store.mjs:227-237`）换取新 `machineToken`。
   - 发布机（`publisherInbox && role === "executor"`）：`scheduleRefresh()` 直接返回（`cloud.mjs:309`），改由守护进程 30 秒心跳（`daemon.mjs:1294-1298`）触发 `inbox.beat()` → `register()`（`publisher-inbox.mjs:280-315`），但只在 `inboxHash` 变化或 `at >= device.refreshAt`（`expiresAt - 60_000`）时才调 `refresh()` → `renew()`。因此**未打开系统页时，网站撤销设备最迟约在一个令牌周期（1 小时）内发现**；打开系统页时由 `cloud.status` 每 60 秒（`statusCheckMs`，`cloud.mjs:13, 706`）触发核对，约 60 秒内发现。
   - 续期遇到非 `device_inactive` 错误（网络断、5xx、超时、429、非 JSON）：置 `reachable = false`，30 秒后重试（`cloud.mjs:389-393`），**不删除本地凭据**。
   - **时钟偏差限制**：`cloud.mjs:350, 369, 579` 均要求 `expiresAt > Date.now() + 60_000`（令牌 TTL 为 1 小时），电脑时间快 59 分钟以上会导致登录和续期失败且只报笼统错误；`packages/core/src/doctor.mjs` 当前既不探测 `hifabu.com` 也不检查时钟差。
3. **失效与撤销**：
   - 网站「退出这台」（`device.revoke`，`packages/cloud/src/server.mjs:399-403`、`control-store.mjs:257-259`）或本机注销（`device.revoke.self`，`server.mjs:405-410`）将 `device.revoked_at` 置非空；删除账号在 `isDeleting(userId)` 阶段即阻断（`device-flow.mjs:38`），随后 `finishAccountDeletion`（`server.mjs:421-438`、`control-store.mjs:291-296`）级联删除用户与设备。
   - 云端 `device.refresh` / `activeMachine` 对已撤销或删号中的设备统一返回 **`401 device_inactive`**（`device-flow.mjs:38, 46-48`）。
   - 本机 `renew()` 收到 `err.code === "device_inactive"` 时调用 `clearCredential(data)` 删除本地凭据并触发 `onSignOut()` / `onPublisherIdentityChange()`（`cloud.mjs:384-388`）；`statsAccess().query` 收到 `device_inactive` 同样清除凭据（`cloud.mjs:501`）；`packages/core/src/stats-push.mjs:208-216` 收到 401 已会先调 `connection.refresh()` 进而触发清凭据（撤销与续期处理不需要改 `stats-push.mjs`（评论开关对它的改动见 `ACC-login-required-11`））。
   - **本地读取异常问题**：`cloud.mjs:67-73` 的 `readCredential` 将所有读取异常统一抛为 `cloud_credential_unreadable`，且 `cloud.login`（`:675-678`）先调 `currentCredential()` 会在损坏文件上直接抛错。

### 0.3 退出登录（`cloud.logout`）当前会发生什么

- `packages/cli/src/cloud.mjs:632-662`：递增 `loginGeneration`，取消轮询/续期定时器，内存 `credential = null`，触发 `onPublisherIdentityChange()`（停直连收件服务并删 `inbox.json`，`publisher-inbox.mjs:323-333`），尝试调云端 `device.revoke.self`（失败仅记 `warning`），`finally` 中调用 `clearCredential()` 删除 `hifabu-machine.json`（或制作机钥匙串/`device.json`）并触发 `onSignOut()`（发布机 `resetStatsPush(null)`，`hifabu.mjs:1268`；制作机删 `stats/` 与 `inbox` 缓存，`maker.mjs:1049, 1221`）。
- 卸载流程（`packages/cli/src/service.mjs:1653-1666`）会先停守护进程再调 `cloud["cloud.logout"]()`。
- **当前不会发生的事**：不拦截网页/CLI/飞书/审批页、不暂停或处理已排期的 `publish` / `run`、不按账号隔离目录、不关闭账号浏览器。

### 0.4 安装、首次打开、macOS 与 Windows 的登录流程

- **macOS**：`install.sh` → `deploy/hifabu/install-template.sh:380-446` → `service.mjs` 的 `installPrepared`（`:333-456`）→ `hifabu init` → 注册 LaunchAgent `com.hifabu.daemon` → 等待 `HEALTH_PATH`（**`/api/now`**，`packages/cli/src/service.mjs:1709, 1798`）与 `/today` 返回 200 → `open http://127.0.0.1:<port>`（`install-template.sh:424-431`）。
- **Windows**：`install.ps1` → `deploy/hifabu/install-template.ps1:280-343` → `installPrepared` → 注册当前用户任务计划程序 `com.hifabu.daemon` → 等待 `/api/now` 与 `/today` 返回 200 → `Start-Process http://127.0.0.1:<port>`（`install-template.ps1:309-317`）。
- **旧版更新器升级自检约束**：升级后的 `waitHealthy` 由**旧版** `hifabu update` 进程执行（`service.mjs:1970`），探针写死 `HEALTH_PATH = "/api/now"`（`:1709`）与 `/today`，只检查 `statusCode === 200`；且 `core/src/update.mjs` 对同一目标版本失败一次不再自动重试；而 `/api/service` 会同步调 `launchctl`/`systemctl`/PowerShell（`service.mjs:850, 1255-1271`），容易超出 1.5 秒探针超时（`:759`）。因此 **`HEALTH_PATH` 必须保持 `/api/now`**（见 §1.3）。

### 0.5 现有写着「账号可选 / 免登录」或受冲突影响的口径、文档、网站与测试清单

| 类别 | 位置（`文件:行`） | 现有表述 / 规则 | 处理方式 |
|---|---|---|---|
| **验收口径** | `docs/design/ACCEPTANCE.md:525`（`ACC-arch-04`） | 单机模式不登录、不带令牌，行为和现在一样 | 条目前加 `（01-02 改：……）`，由 `ACC-login-required-02` 至 `05`、`10`、`12` 取代 |
| **验收口径** | `docs/design/ACCEPTANCE.md:739`（`ACC-cloud-05`） | 我的 Hifabu `/account`：下载发布机程序**不用登录** | **不变**（下载仍公开，使用功能要求登录） |
| **验收口径** | `docs/design/ACCEPTANCE.md:741`（`ACC-cloud-07`） | 本机系统页「Hifabu 账号」：没登录（说明不登录也能用） | 条目前加 `（01-02 改：……）`，由 `ACC-login-required-07` 取代 |
| **验收口径** | `docs/design/ACCEPTANCE.md:1961`（`ACC-tiktok-cloud-05`） | 有自填凭证时对 `hifabu.com` 的 TikTok 请求数为 0 | **不变**（详见 §5） |
| **验收口径** | `docs/design/ACCEPTANCE.md:1963`（`ACC-tiktok-cloud-07`） | 未登录 Hifabu、登录成制作机或离线且无自填凭证时，系统页给两条路径 | 条目前加 `（01-02 改：……）`，未登录已被全局门槛拦截，该提示仅保留给制作机/离线/云端关闭场景 |
| **验收口径** | `ACC-relogin-03`（`packages/core/src/store.mjs:4248, 4291`） | 平台重登后过点 ≤ 24 小时自动补发，> 24 小时退回待确认 | **严格沿用**（原账号重新登录后同样按 24 小时规则，见 §4） |
| **验收口径** | `ACC-userfb-submit-05`（`ACCEPTANCE.md:1619`） | 没登录时说清原因和下一步，**用户写的文字不丢** | **兼容保留**：`user-feedback.preview` 未登录时存机器级暂存区再报 `cloud_login_required` 与草稿号（见 §1.4、§4A.5） |
| **验收口径** | `ACC-relay-03`、`docs/deploy-relay.md:116`（`handlers.mjs:916-927`、`hifabu.mjs:1276`） | 用户用 `relay connect` 配过的自建中转 | **兼容保留**：已登录但未开通官方传片时继续走自建中转（`ACC-login-required-06`），配置随账号隔离 |
| **验收口径** | `ACC-data-06`、`ACC-data-06a`、`ACC-data-06b`（`ACCEPTANCE.md:1123-1125`） | 默认同步三种子记录（含评论）、90 天保留、插件 `--comments` 查评论 | 条目前加 `（01-02 改：……）`：评论默认不上传、由云端按账号开关控制、关闭立删、未开时插件明确提示并清旧缓存，以 `ACC-login-required-11` 为准 |
| **设计文档** | `docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md:98-100, 386` | 「不登录 Hifabu 账号的用户仍可自填 TikTok 应用凭证」 | 单 1 同步注明：仍可自填凭证且 TikTok 请求零访问 `hifabu.com`，但使用 Hifabu 须先登录 Hifabu 账号 |
| **架构与产品文档** | `docs/BLUEPRINT.md:497`（D11）、`docs/PRD.md:29, 295, 339, 367`、`PRODUCT.md:14, 36` | 单机模式默认、开源用户不必有服务器 | 单 1 同步注明：单机运行（成片与平台登录留本机）仍为默认，但使用功能须先登录 Hifabu 账号 |
| **ADR 与设计稿** | `docs/adr-0003-distributed.md:35, 87`、`docs/adr-0004-multi-user.md:38, 110`、`docs/adr-0005-saas-architecture.md:66, 82, 100, 208, 349, 380, 382, 419, 421`、`docs/design/account/BRIEF.md:12, 22, 77, 98`、`docs/design/account/proposals.html:111, 136, 273, 279`、`docs/design/download/DESIGN.md:36` | 单机隐含用户不登录、单机不需要账号 | 单 1 在 ADR-0005 补记 2027-01-02 决定；设计稿随单 3 更新 |
| **隐私政策** | `site/privacy/index.html:34, 38, 58` | `optional online service`、`without a Hifabu account. In that case nothing is sent to us.` | **单 1 先行修改并部署**：按首个强制版本号 `<V>` 区分新旧版本，§1 直说发布机登录后上报的数据项（见 §6.1） |
| **服务条款** | `site/terms/index.html:32, 36, 45` | `optional Hifabu account service`、`off by default`、`You do not need a Hifabu account to use Hifabu on one computer.` | **单 1 先行修改并部署**：按 `<V>` 区分新旧版本，**保留 `off by default` 对中转服务器的说明** |
| **官网与安装说明** | `site/index.html:155`、`site/en/index.html:155`、`site/download/template.html:102, 113`、`README.md:134, 157` | 安装后在系统页登录 / 未写首次打开需先登录 | 单 1 同步更新为「装好打开后先登录 Hifabu 账号」 |
| **插件技能说明** | `plugins/hifabu/skills/user-feedback/SKILL.md:19` | 「预览前无需登录」 | 单 4 改为未登录先存机器级暂存区再提示登录 |
| **发布机页面文案** | `packages/web/public/system.html:452` | 「在这台电脑上做片、发布都不需要登录。登录后，这台电脑可以接收你另一台电脑送来的成片。」 | 单 3 替换 |
| **现有测试** | `packages/core/test/consistency.test.mjs:101`（断言 `system.html:452` 免登录文案，且用 `cloudCopy` 做排除断言「其余页面不写『这台电脑』」）；全仓 238 个 `*.test.mjs` 中约 **84 个**涉及 `startDaemon`/`createDispatcher`/`createHandlers`/`hifabu.mjs`/`maker.mjs` | 默认免登录运行 | 见 §7（测试夹具适配，保留「其余页面不写『这台电脑』」及原有全部业务断言） |

---

## 1. 统一拦截设计（覆盖网页、CLI、插件、飞书，不留后门）

### 1.1 唯一事实源：`commands.mjs` 声明 `auth` 白名单（默认全拦）

- `packages/core/src/commands.mjs` 中的 `COMMANDS` 与 `MAKER_COMMANDS` **默认隐含 `auth: "required"`**；
- 只有 §2 的最小集合显式声明 **`auth: "public"`**；
- 静态测试钉住 `auth: "public"` 的精确名单，防止随意扩大。

### 1.2 发布机统一闸门（覆盖 Web + CLI + 飞书 + 审批页 + 后台定时入口）

1. **HTTP `/api/*` 与 IPC socket（`packages/core/src/daemon.mjs:648-770`）**：
   - `createDispatcher` 在匹配 `hit.command` 之后、调用 `handler` 之前统一查询纯本地 `authGate.state()`（不发同步网络请求，不向调用方抛异常）。
   - 若 `command.auth !== "public"` 且当前非 `logged_in`（含未登录、凭据读不到、或正在等待换号重启）：
     - 常规命令返回 HTTP **`401`** `{ ok: false, error: { code: "hifabu_login_required", message, ...(origin !== "web" && { hint: "hifabu cloud login" }) } }`；
     - `GET /api/now` 走 §1.3 兼容特例（HTTP 200 + `ok: false` 最小正文）。
   - **发布机机器角色**：发布机对任一已登录角色（`executor` 或 `maker`）都放行（不新增限制）；若为 `maker` 角色，系统页提示「收另一台电脑的片子、同步数据需要用发布机身份：退出后重新登录」。
2. **非命令 HTTP 端点（`daemon.mjs:660-704`）**：
   - `POST /api/assets`、`GET/HEAD /media/*`：未登录返回 `401 hifabu_login_required`；
   - `GET/POST /a/<token>`（手机审批页）：未登录返回 `401` 人话 HTML 页（「发布机还没登录 Hifabu 账号，请先在发布机登录」），不暴露作品标题、不执行 `applyApproval`；
   - `GET /api/stream`（SSE）：**在 `streamState` 推送每一帧时检查登录态**，未登录以及已建立连接在退出登录之后都立刻切换为只推 `{ loggedIn: false, build }` 最小帧；
   - 静态资源（HTML/JS/CSS/图标）：放行，由 `shell.js` 渲染登录门槛。
3. **飞书通道（`packages/core/src/notify.mjs` + `daemon.mjs:1320-1378`）**：
   - 在 `handleCardEvent`（`notify.mjs:922`）**入口处**统一拦截（覆盖翻页、表单、旧卡刷新与 `executeAction`），未登录时不读作品（不调 `work.show`）、不改卡片内容，统一回复「发布机还没登录 Hifabu 账号，请先在发布机登录」；
   - `deliverPending()` 在未登录时暂停投递一切业务卡片（不丢弃待发事件），仅在转为未登录那一刻对已接飞书的发布机发一张**不含作品标题和平台账号名**的提示卡（见 §4）。
4. **后台拉取与直连收件（`daemon.mjs:1310-1315`、`publisher-inbox.mjs`）**：
   - `startRelayPuller` 在每轮拉取前检查登录态，未登录时跳过 `handlers["relay.pull"]()`；直连收件在未登录时关闭、不入库。
5. **消灭 CLI 绕过守护进程的后门**：
   - `cmdNow`（`packages/cli/src/hifabu.mjs:151-162`）改为走 `send("now")` 经守护进程统一拦截；
   - `cmdDemo`（`hifabu.mjs:1479-1488`）明确列为开发演示工具放行项。

### 1.3 `/api/now` 兼容旧版更新器的专项核实

- **`HEALTH_PATH` 保持 `/api/now`**（`packages/cli/src/service.mjs:1709`）。未登录时 `GET /api/now` 返回 **HTTP 200**，正文仅为：
  ```json
  {"ok":false,"loggedIn":false,"error":{"code":"hifabu_login_required","message":"请先登录 Hifabu 账号。"}}
  ```
  不含账号、队列、发布、通道等任何业务数据。
- **四类调用方核实**：
  1. 旧版更新器 / 安装器（`service.mjs:1709, 1798, 1970`）：只检 `statusCode === 200` 与 `/today === 200`，未登录升级自检通过、不回退；
  2. 发布机 CLI（`hifabu now` → `send("now")`）：`packages/cli/src/client.mjs:67` 检 `res.statusCode >= 400 || parsed.ok === false`，按 `hifabu_login_required` 报错退出码 1；
  3. 网页外壳（`packages/web/public/api.js`）：全仓无页面调用 `/api/now`，且 `api.js:57` 同样检 `!res.ok || data.ok === false`；
  4. 其他调用方：`daemon.mjs:1074` 为迁移用独立 `self-check` 服务，不走 `createDispatcher`。

### 1.4 制作机插件与 CLI 统一闸门（`packages/cli/src/maker.mjs`）

- 在 `maker.mjs:1158-1220` 匹配 `MAKER_COMMANDS` 之后、调用 `handlers[command.name](args)` 之前统一拦截：
  - `auth: "public"` 白名单仅放行：`cloud.login`、`cloud.status`、`cloud.logout`、`status`；
  - 凭据角色为 `executor`（发布机）时返回 `cloud_role_invalid`，提示先 `hifabu cloud logout` 再 `hifabu cloud login`；
  - 设置了格式合法（43 位 base64url）的 `HIFABU_DEVICE_TOKEN` 时，纯本地命令（如 `scan`、`project.prepare`）视为已登录，不为拦截单独联网；需云端命令照现有校验；
  - `user-feedback.preview` 未登录时先把草稿存在机器级暂存区，再返回 `cloud_login_required` 和草稿号（只能凭当次草稿号发送，不自动归属给任何账号，不出现在任何列表里）。

---

## 2. 未登录时仍必须可用的最小集合（逐项写理由）

> 不新增 `data.export` 命令：本地数据本就在用户电脑上且卸载默认保留，登录门槛页直接显示本机根数据目录路径即可。

| 能力 / 命令 | 所在位置 | 放行方式 | 理由 |
|---|---|---|---|
| **登录、状态与退出** (`cloud.login`, `cloud.status`, `cloud.logout`) | `commands.mjs:1353-1388`、`maker.mjs` | `auth: "public"` | 不放行就无法登录、无法查看等待允许/失败原因、无法清理损坏凭据重登 |
| **制作机状态查看** (`status`) | `MAKER_COMMANDS`、`maker.mjs:1198` | `auth: "public"` | 未登录时只返回「这台电脑还没登录 Hifabu」，不含业务数据 |
| **初始化** (`init`) | `commands.mjs:19`、`hifabu.mjs:101` | `auth: "public"`（本机 CLI） | 安装脚本 `install.sh`/`install.ps1` 初始化必需 |
| **后台服务管理与卸载** (`service`：`status`/`start`/`stop`/`restart`/`install`/`uninstall [--purge]`) | `commands.mjs:35`、`hifabu.mjs:1353`、`service.mjs` | `auth: "public"` | 用户必须能在未登录时查看服务状态、启停、卸载或 `--purge` 清理本机数据 |
| **软件更新与更新状态** (`update`, `update.status`，含后台自动更新) | `commands.mjs:714, 726`、`hifabu.mjs:1433`、`daemon.mjs:1303` | `auth: "public"` | 登录流程有缺陷时必须能在未登录下升级修复；外壳与系统页需轮询 `GET /api/update` |
| **诊断与排障** (`doctor` 及 IPC `/internal/doctor/network`、`/internal/doctor/addresses`) | `commands.mjs:55`、`hifabu.mjs:203`、`daemon.mjs:1214` | `auth: "public"` | 登录失败常与网络、代理、时钟偏差或权限有关，未登录时不读任何账号数据 |
| **不经命令分发的 CLI 入口与开发演示** (`version`, `serve`, `commands`, `--help`, `--version`, `demo seed`) | `hifabu.mjs:3167-3210` | 不经命令分发 / 开发工具放行 | 查看版本、帮助、启动守护进程与离线演示必需 |
| **静态控制台外壳、最小 SSE 与 `/api/now` 兼容探针** | `daemon.mjs:682, 701` | 静态壳 / 最小帧 / 200+`ok:false` | 展示登录门槛页、登录后自动刷新、保证旧版更新器不误回退 |

---

## 3. 三态登录判定、断网容错、撤销时效与时钟诊断

**策略：已登录后断网、`hifabu.com` 故障或令牌临时续不上时，已确认和已排期稿件照常发布、本地业务照常使用。**

### 3.1 三态区分（已登录 / 未登录 / 读不到）

1. **已登录（`logged_in`）**：读到合法凭据；运行中已读到过的凭据继续使用内存副本。
   - 除 JSON 里的 `error_code === "device_inactive"` 外，其他所有错误（DNS/TCP/TLS/超时、`cloud_unavailable`、HTTP 500/502/503/504、429、非 JSON 网关/WAF 页、`403`、`409 account_delete_in_progress`、`--offline`）均**保留本地凭据不删**，置 `reachable = false`，30 秒后重试。
   - **不设离线天数上限**（`docs/PRD.md` §5.3）；即使 1 小时 `machineToken` 过期也不影响本地登录态与定时发布。
2. **未登录（`logged_out`）**：仅凭据文件不存在（`ENOENT`）、主动 `cloud.logout`、或云端返回结构化 JSON **`401` 且 `error_code === "device_inactive"`**。
3. **读不到（`unreadable`）**：凭据文件（或 `accounts.json`）存在但读取或解析失败（暂时占用、句柄耗尽、权限异常、JSON 损坏、钥匙串锁定等）。
   - 暂停新操作，**不写退出事件、不动任何稿件、不认领归属、不建新目录**；每次检查重读，读回后自动恢复；`authGate` 不向 runner 抛异常。
   - **登录页处理（修复 `cloud.login` 直接抛错）**：暂时性读取失败（文件占用、钥匙串锁定）先提示稍后重试；凭据损坏读不到时，登录页主按钮为「重新登录」，**先清除本机登录资料（`cloud.logout` 路径）再开始 `cloud.login`**，避免点「登录」卡死在 `cloud_credential_unreadable`。

### 3.2 撤销检测时效、开机续期与运维注意

- **撤销与删号生效时效**：发布机未开系统页时，最迟在一个令牌周期（**1 小时**）内生效；打开系统页时约 **60 秒**内生效。不为此缩短周期；撤销与续期处理不需要改 `stats-push.mjs`（评论开关对它的改动见 `ACC-login-required-11`）。
- **守护进程启动首检**：守护进程启动时，若本地凭据存在且 `machineToken` 已过期，先尝试向 `hifabu.com` 续期一次（10 秒超时）再开始领任务；连不上按 `logged_in` 处理，返回 `device_inactive` 则清凭据进入 `logged_out`。
- **运维注意（云端备份还原）**：若云端将 `control.db` 还原到旧备份，备份时间点之后接入的机器会收到 `device_inactive` 并自动登出；还原前须评估。

### 3.3 电脑时钟偏差诊断与提示

- `cloud.mjs:350, 369, 579` 在云端返回的 `expiresAt <= Date.now() + 60_000` 时，提示「这台电脑的时间不对，请打开系统的自动对时后重试」；续期遇到该情况保留凭据。
- `doctor` 增加两项检查（`packages/core/src/doctor.mjs`）：① 能否连通 `hifabu.com`；② 本机时间与 `hifabu.com` 响应时间是否相差超过 5 分钟。

---

## 4. 退出、撤销与删号时的排期保护与重登恢复

1. **停领机制不碰 `handlers.canClaimPublish`**：给 `createRunner` 增加独立参数（如 `canClaimJobs`），同时覆盖 `publish`、`check`、`collect`、`list`；不改 `handlers.canClaimPublish`，保证未登录时 `update --check`、手动更新、后台自动更新照常运行；租约回收、超时扫描和已点发布的结果核对照常运行。
2. **在途发布自然收尾**：已处于 `auto_running` / `draft_running` 或已持有租约的 `publish` 任务不被强杀，自然跑到终态并写回当前库；TikTok 内置授权在途续期若因退出或等待换号拿不到原账号设备凭据，结果落在「结果待核对」（`result_unconfirmed`）而非重发。
3. **排期中稿件暂停与留痕**：未开始的 `queued` 稿保留在原账号库中（不删、不改 `canceled`、保留原排期时间）；在 `packages/core/src/events.mjs` 登记并写入 `cloud.logged_out` 或 `cloud.device_revoked` 事件，在 `meta` 记下「排期已暂停」；主动退出前用现有队列数据算条数弹一次确认框（不新增接口）；对已接飞书的发一张**不含作品标题和平台账号名**的提示卡（写明暂停条数与处理办法），其余业务卡片暂停。
4. **原账号重新登录后按 `ACC-relogin-03` 恢复**：下次同一账号重新登录（含重启、重装保留数据后首次登录）时，先按 `ACC-relogin-03` 处理过点稿，处理完清除暂停标记再放开领取：未到点照原时间；过点 ≤ 24 小时按现有规则补发；过点 > 24 小时退回 `pending_confirm`，文案「原定 <时间> 发，因为没登录 Hifabu 账号错过了。还要发的话再确认一次」。

---

## 4A. 退出与换号隔离设计（所有者 2027-01-02 已定 · 第二轮复核修订）

**核心原则**：**旧扁平目录原地不动**（不搬移、不改写库内绝对路径），只登记归属；第二个账号才建独立子目录；换账号靠**重启守护进程**（不做进程内热切换）；升级时认不出归属的数据直接**原地封存**，不推断。

### 4A.1 方案比较：原地登记 + 独立子目录 vs 同库按账号过滤

| 维度 | **选定方案：原地登记归属 + 第二账号起用独立子目录 + 重启切换** | 否决方案 A：搬移旧目录 + 热切换 | 否决方案 B：同库按 `account_id` 过滤 |
|---|---|---|---|
| **排期与平台登录安全** | 旧目录内绝对路径（`work`/`cut_version.asset_path`、B 站 `credential_ref`，见 `path-migration.mjs:157-161`、`adapter-bilibili/src/login.mjs:40, 284`）原封不动，**零丢片、零掉登录** | 仅 `renameSync` 会导致到点找不到成片与 B 站失效；需复用千行路径重写迁移 | 需改造全部表结构、唯一约束与触发器 |
| **升级自动回退** | 升级当场健康检查失败时 `restorePrev`（`service.mjs:1805-1830`）换回旧程序，原位置文件完好，**自动回退完全不受影响** | 搬走后旧版在原位置找不到 `hifabu.db`，回退直接起不来 | 旧版打不开改过 schema 的库 |
| **隔离可靠性与实现复杂度** | 物理目录隔离，重启一次将 `HIFABU_FEISHU_PROFILE`（`hifabu.mjs:3170`）、`assetsDir`（`daemon.mjs:646`）、`inbox`/`browser`/内存缓存全部归零，**极简且无漏网** | 需维护进程内四态机与十几处模块级缓存清理，极易漏清导致串号 | 数百条 SQL 漏写一条 `WHERE` 即串号 |

### 4A.2 机器级与账号级路径分离（集中函数 + 静态检查）

使用一个集中路径解析函数区分**机器级**与**账号级**路径，并加静态检查：**业务模块不得自己拼 `paths().state` 下的账号内容**。

#### A. 机器级固定路径（整机共享，不随账号变化）

| 项目 | 位置（`文件:行`） | 说明 |
|---|---|---|
| **程序与运行时** | `~/.hifabu/`（旧 `~/.versekit/`，`home-paths.mjs:23-24, 487`）下的 `app/`、`node/`、`bin/`、`app.prev/` | 整机共享可执行程序 |
| **后台服务、安装与更新状态** | `<state>/service.json`（`home-paths.mjs:55`）、`service.pid`（`service.mjs:641`）、`tasks/`（`:835`）、`update.lock`（`:1714`）、`install.in-progress`（`:380`）、`~/.local/state/hifabu-migration/`（`home-paths.mjs:80`） | 后台服务与更新属于机器 |
| **套接字、就绪标记与机器级配置** | `<state>/hifabu.sock`、`daemon.json`、`hifabu.sock.lock`/`pid`（`home-paths.mjs:51, 56`）；机器级 `<config>/config.json`（`server.*`、`update.*`） | CLI 与控制台常驻入口 |
| **设备凭据与目录归属登记** | `<config>/credentials/hifabu-machine.json`（`hifabu.mjs:1264`、`cloud.mjs:238`）；`<config>/accounts.json`（新增，原子写不覆盖已有文件） | 决定当前登录账号与扁平目录归属 |
| **守护进程日志与公共只读资源** | `<state>/hifabu.log`（`service.mjs:731-732, 750-751` 服务重定向固定文件，**不做每账号日志**；页面、接口、`doctor` 不读取或回显日志内容）；`<state>/geo/`（`egress.mjs:208`）；`<state>/inbox.json` 指针（退出即删，`publisher-inbox.mjs:327`） | 固定日志文件与公共只读库 |
| **跨账号平台保护记录（沿用现有风控/配额）** | 平台风控暂停哈希记录（仅存「平台 + 平台账号标识哈希」与解除时间，不含名称、作品与原账号号）；YouTube 配额账本 `youtube/_quota.json`（`adapter-youtube/src/quota.mjs:30`） | 防止换号绕过平台风控暂停与共用 Google 项目配额（见 §4A.6） |

#### B. 账号级路径（归属账号用原扁平目录，其他账号用 `<state>/accounts/<accountId>/` 与 `<config>/accounts/<accountId>/`）

| 项目 | 现状位置（`文件:行`） | 归属账号 / 其他账号 |
|---|---|---|
| **数据库（作品、成片、平台稿、排期、数据、评论、账号组、事件、定时任务 `run`、本机样本 `samples.local.*`、上传状态）** | `<state>/hifabu.db`（旧 `vk.db`，`home-paths.mjs:50`、`index.mjs:62`、`samples.mjs:239, 313`） | 归属账号原地用 `<state>/hifabu.db`；其他账号用 `<state>/accounts/<accountId>/hifabu.db` |
| **素材与发布证据截图** | `<state>/assets/`（`daemon.mjs:646`）、`<state>/evidence/`（`driver-browser/src/index.mjs:73`） | 归属账号原地；其他账号在 `<state>/accounts/<accountId>/` 下 |
| **平台登录：浏览器资料目录** | `<state>/browser/<platformAccountId>/`（`home-paths.mjs:53`、`driver-browser/src/index.mjs:68-99, 270-294` 默认 `--use-mock-keychain`） | 归属账号原地；其他账号在 `<state>/accounts/<accountId>/browser/` |
| **平台登录：平台凭据与提交/点击账本** | `<config>/credentials/` 下 `bili-<id>.json`（`adapter-bilibili/src/login.mjs:40`）、YouTube/TikTok token（`settings.mjs:164, 106`）、`<platform>/_state.json`（`publish-flow.mjs:33`、`store.mjs:514`） | 归属账号原地；其他账号在 `<config>/accounts/<accountId>/credentials/` |
| **业务配置（自建中转、自填应用凭证、发布规则、飞书配置）** | `<config>/config.json`（`config.mjs:13, 28, 55-56`、`handlers.mjs:916, 1739`） | 归属账号原地；其他账号在 `<config>/accounts/<accountId>/config.json` |
| **飞书 `lark-cli` profile（钥匙串条目）** | `channel-feishu/src/index.mjs:31, 176, 216`、`config.mjs:55`（原默认回落 `versekit`） | 归属账号沿用原 `profile`；**非归属账号缺省一律 `hifabu-<accountId>`，任何情况不回落 `versekit`** |
| **直连收件、中转收件缓存与路由盐值** | `inbox-relay/<id>/`、`inbox-files/<scope>/`、`relay-inbox/<id>/`、`route-salt`（`publisher-inbox.mjs:217`、`store.mjs:1304, 1310, 1339`、`handlers.mjs:1295`、`route-salt.mjs:44`） | 归属账号原地；其他账号在 `<state>/accounts/<accountId>/` 下 |

- **未登录启动与新目录初始化**：未登录时守护进程照常启动（沿用上次选中的目录），由登录门槛挡住一切业务访问，`doctor` 未登录时不读账号数据；每次启动对选中的目录执行建库和表结构升级（`migrate()`），新账号目录同时写入默认配置。

### 4A.3 `accounts.json` 归属登记、封存与中断恢复

1. **归属确定时机与规则**（在守护进程读取任何业务数据之前完成）：
   - 读取机器级 `<config>/accounts.json`（一经写入不自动改变，退出、撤销、卸载不带 `--purge` 均保留）；若 `accounts.json` 存在但读不出，按「读不到」处理，**不认领、不建新目录**。升级时 `hifabu-machine.json` 存在但读不到，同样**不写归属、也不记封存**，读回后再定。
   - 若 `accounts.json` 尚不存在，原子写入且**不覆盖已有文件**（如 `linkSync`）：
     - **已登录的升级机器**：扁平目录归当前 `hifabu-machine.json` 的 `accountId`；
     - **扁平目录没有业务数据**（没有账号组、作品、平台账号、平台凭据和浏览器资料，空库算没有）：归第一个登录的账号；
     - **扁平目录有业务数据但升级时未登录**：记为「封存」，任何账号都不自动认领（不推断历史标识）。
   - **封存找回方式**：数据原地保留；`doctor` 和登录后的系统页只显示「这台电脑有一份升级前的数据没有归属」和目录路径（不显示任何内容）。帮助文档写明找回办法：停掉服务，手工把 `accounts.json` 的归属改成自己的账号号，再启动；**不做页面按钮和命令**（避免任意账号一键认领）。
2. **三步中断幂等性（登录成功 → 归属登记 → 重启）**：
   - **第 1 步（登录成功）前/中中断**：`hifabu-machine.json` 为原子替换，未完成不落盘，旧状态不变，重登即可。
   - **第 1 步完成、第 2 步（写 `accounts.json`）前/中中断**：下次守护进程启动读任何业务数据前，发现 `accounts.json` 不存在，按已落盘的 `hifabu-machine.json` 补写归属（原子写不覆盖已有文件），结果与未中断完全一致。
   - **第 2 步完成、第 3 步（重启守护进程）前/中中断**：`hifabu-machine.json` 已是新账号 B，`accounts.json` 已登记归属（如 A）。下次启动即按 B 挂载 `<state>/accounts/<B>/` 并建库初始化；A 若有在途发布被中断，在 A 下次挂载时按现有租约恢复与点击账本核对，不盲目重发。

### 4A.4 换号重启流程、在途等待与防反复重启

1. **退出、撤销、删号（不卸载目录、不重启）**：登录门槛关闭访问，停领任务、定时检查、收件、统计和飞书监听，关闭未被在途发布占用的浏览器。**同一账号重新登录，原地恢复，不重启**。
2. **不同账号登录成功（触发重启切换）**：
   - 在 `cloud.mjs:580-590` 保存凭据后、触发收件登记、账号组上报、数据上传**之前**判定新 `accountId` 与当前挂载目录是否一致；
   - 不一致时：**门槛保持关闭，上述云端动作一律不做**（保证 B 的云端收到 0 条 A 数据；A 退出时已清凭据，A 的云端也收到 0 条 B 数据）；
   - **只等正在执行的 `publish`**（不能用包含采集的 `runner.activeCount`，`runner.mjs:620`），不等采集和体检。等待上限就是现有发布时限（默认空闲 5 分钟、总长 60 分钟、上传阶段最长 4 小时，`config.mjs:65-67`、`adapters.mjs:284-289`），不另设强制结束；超时按现有规则落到失败或待核对。TikTok 内置授权在等待期间本机凭据已是 B 的，A 的在途发布不得用 B 的凭据续期，按「拿不到凭据」落到结果待核对；
   - 在途 `publish` 结束后，先 `await closeAllAccounts({ shutdown: true })`（`driver-browser/src/index.mjs:2367`）关闭全部 Chrome，再复用 `service.mjs:2022` `startDetachedUpdate` 的脱离进程做法执行 `service restart`（前台 `serve` 打印提示后退出）；
   - 只有不同账号登录成功才触发切换；断网、令牌续不上或 `device_inactive` 不触发切换。
3. **等待中、重启失败提示与防反复重启**：
   - 等待在途发布期间，页面与 `cloud status` 显示「上一账号还有 N 条在发，发完自动切换」；
   - 进程内存记单次切换状态，**同一次换号只尝试触发一次脱离重启，绝不在心跳或轮询里反复重启**；
   - 重启命令失败时门槛保持关闭，页面与 `cloud status` 提示「账号已登录，但没能自动重启服务，请重启 Hifabu 或稍后重试切换」，提供手动重试按钮（仅人点才再试一次）；前台 `serve` 退出后浏览器断连提示「账号已切换，请重新打开 Hifabu」。

### 4A.5 制作机插件本机目录原地登记与隔离

制作机 `<dataDir>` 同样采用**原地登记归属**（现有 `<dataDir>` 归第一个账号，其他账号用 `<dataDir>/accounts/<accountId>/`，不搬移既有 `queue/` 和回执）：

| 制作机本地存储 | 现有位置（`文件:行`） | 隔离方式 |
|---|---|---|
| 收件与改期缓存 | `inbox-<accountId>-*.json`（`maker-inbox.mjs:105, 456`） | 已按 `accountId` 隔离且退出清理，保持不变 |
| 队列与投递回执、交付历史、统计缓存 | `queue/`（`maker.mjs:31, 1068`）、`deliveries.json`（`:895`）、`stats/`（`:1044`） | 归属账号原地；其他账号在 `<dataDir>/accounts/<accountId>/`（统计缓存退出登录时照现状删除，重登后重新取） |
| 项目偏好、暂存素材、首帧目录 | `projects/<id>.json`（`maker.mjs:74, 891`）、`staging/`（`:127`）、`first-frame/<投递号>`（`:497`） | 归属账号原地；其他账号在 `<dataDir>/accounts/<accountId>/` |
| 上传错误日志 | `uploader-errors.jsonl`（`maker.mjs:727`） | 机器级，**只记错误码**，不记标题或账号名 |
| 用户反馈本地草稿 | `user-feedback/`（`maker-feedback.mjs:95, 102`） | 已登录草稿按账号隔离；**未登录草稿存机器级暂存区，只能凭当次返回的草稿号发送，不自动归给任何账号，不出现在任何列表里** |
| 工作区项目约定 | `<项目目录>/.hifabu/project.json`（`maker.mjs:95, 880`） | 保持项目级不拆（无凭据与作品数据） |

### 4A.6 跨账号平台风控暂停与 YouTube 配额账本（沿用现有保护）

- **平台风控暂停**：按「平台 + 平台账号标识的哈希」另存一份机器级记录，只存哈希和解除时间（不含账号名、作品和原 Hifabu 账号号）；任一 Hifabu 账号登录到同一平台账号时沿用。
- **YouTube 配额账本**：`youtube/_quota.json`（`packages/adapter-youtube/src/quota.mjs:30`）放机器级共享（同一 Google 项目配额）。
- 发布最小间隔、每日上限是用户各自配置，不跨账号；不做跨库重复发布去重（B 要发同一支片子需自己重新入库并确认）。

---

## 4B. 评论文字默认不上传与同步开关设计（所有者 2027-01-02 定，`ACC-login-required-11`）

### 4B.1 产品与数据边界

- **照常同步、不加开关**：账号名、账号组、作品标题、播放/点赞/收藏/分享/涨粉/留存/流量来源等作品表现数据（含评论**条数**），登录后照常同步到 `hifabu.com`。
- **评论文字默认不上传**：
  - 发布机本机照常采集（`ACC-data-10`）并在「数据」页单条作品显示评论（`ACC-bi-05`），发布机本机的 `stats feedback --comments` 也照常读本机库，均不受开关影响；
  - 评论同步开关**按 Hifabu 账号分别记录**，默认关闭，**升级上来的已有账号同样默认关闭**；
  - 用户可在发布机「系统」页（及等价 CLI 命令，走 `commands.mjs` 一次定义）主动打开或关闭。开关只对发布机身份（`executor`）开放。

### 4B.2 源码改动点（云端、发布机、制作机）

1. **云端是唯一事实源（`packages/cloud/src/`）**：
   - `stats.sql` 在 `-- Additive tables` 段新增 `stat_preference`（`user_id TEXT PRIMARY KEY, comments_sync INTEGER NOT NULL DEFAULT 0 CHECK (comments_sync IN (0, 1)), updated_at INTEGER NOT NULL` STRICT，不升 `user_version`，同 `stat_deletion` 模式）；缺行即关。
   - **`commentsSyncAt`**：即 `updated_at`，**只在开关值变化时**改写；缺行时为 `null`。发布机与插件比较 `(commentsSync, commentsSyncAt)` 这一对值，所以「两次回执之间关了又开」也能被发现（只比开关值会漏掉，云端已删的评论就不再补传）。
   - `CLOUD_COMMANDS` 新增 `stats.comments.set`（`POST /api/stats/comments-sync`，参数 `{ enabled: "boolean" }`）与只读的 `stats.comments.get`（`GET` 同一路径），均为 `roles: ["executor"]`、`permission: "machine"`。`server.mjs:557` 会把所有 `machine` 权限命令交给 `statsApi`，而 `statsApi` 按命令名查 `limits` 计次（`stats-store.mjs:16-19`），这两个命令**不计入也不新增限流**；设备撤销 `401`、删号中 `409`、角色不对 `403` 照现有规则。
   - **反向代理白名单**：`deploy/hifabu/nginx-account.conf.snippet` 现在只放行 `stats/(?:push|query)`，须加上 `comments-sync`，否则线上开关接口到不了服务；`deploy/hifabu/verify.mjs` 加一条核对。
   - `stats.push` 回执、`stats.query` 的**所有**响应（含 `notModified` 与每一页）都带 `commentsSync` 和 `commentsSyncAt`。
   - **开关写入**：`stats.comments.set` 只要改变了开关值（打开或关闭），就在同一事务内推进该账号的 `stat_version`；值没变不推、不改 `updated_at`。关闭时在同一事务内 `DELETE FROM stat_comment WHERE user_id = ?`。删除评论的连接开 `PRAGMA secure_delete = ON`（现在只有维护模式开，`stats-store.mjs:63`），删掉的文字不留在数据库空闲页里。
   - **关闭状态下的上传**：旧版发布机（`stats-push.mjs:114-117`）仍会携带 `comments`。照常校验字段，然后在写 `stat_comment`（`stats-store.mjs` 的 `writers.comments`）之前查开关：关时**不写入**、不推 `stat_version`，逐条返回 `"accepted"`（防止旧版反复重试）。删除记录照常处理。
   - **读取**：关时 `stats.query` 一律返回 `post.comments = null`。
   - **存量清理**：`openStatsStore` 建表后执行幂等清理，删除所有开关不为开的账号的 `stat_comment` 行，有删除的账号推进 `stat_version`。每次启动都可重复执行。
   - **删号**：`stat_preference` 列入 `userTables`（`stats-store.mjs` 里写死的名单），删号及恢复时重放删号记录后，该账号在此表没有行。
   - **备份恢复**（`backup.mjs` `restoreBackup`）：现在恢复时只重放删号记录（`replayDeletions`），用户关开关前的评论和「打开」状态会一起回来。改为：**从备份恢复后，先把所有账号的评论开关置为关、清空已存评论，再对外服务；用户需要重新打开。** 实现上在 `replacePair` 之前对待换入的 `stats.db` 做（没有删号记录时也要做）：所有账号 `comments_sync = 0`、`updated_at` = 恢复时刻，清空 `stat_comment`，并把每个有作品数据的账号的 `stat_version` 置为恢复时刻的毫秒时间戳（备份里的版本号是旧的，直接加一可能撞上插件缓存过的版本号而回 `notModified`）。恢复只走这条命令；手工拷库文件绕过了这一步，不是受支持的恢复方式。
   - **备份中何时消失**：每日备份保留期 `retentionMs = 13d + 5m`，加一天一次的清理，副本最长 **14 天**。**前提**：每日备份任务持续成功运行——`pruneBackups` 总会保留最新的一份 daily（超期后只重放删号记录，不删评论），备份停摆期间那一份会一直留着。运维手工拷贝或主机快照不在此承诺内。
   - **云端回退**：回退到不认 `stat_preference` 的旧版云端期间，评论会照旧被保存；重新升级后启动清理删掉未打开账号的行。
2. **发布机侧（`packages/core/src/`、`packages/cli/src/cloud.mjs`、`packages/web/public/system.html`）**：
   - `commands.mjs` 新增本机命令 `stats.comments.sync`（查看与开关，CLI 与 HTTP 派生）；`cloud.mjs` 的 `publisherStatsAccess()` 增加调云端两个接口的方法。
   - 本机只存缓存：记在现有 `meta` 的 `stats.push.state` 里（不改表结构）。该记录在账号或凭据变化时由 `resetStatsPush`（`store.mjs:6173`）整体清掉，所以不会把上一个账号的开关带给下一个账号（单 6 先于按账号分目录发版时也成立）。缺省为关。
   - **云端 `comments_sync` 是唯一事实源**：发布机每次收到 `stats.push` 回执（含空批次和只报删除的批次），先记完本次回执，再用其中的 `commentsSync`（缺这个字段按 `false`）覆盖本地缓存；系统页打开时向云端核对一次（`stats.comments.get`）。本地值只要发生变化（本机操作或另一台发布机操作；值指 `(commentsSync, commentsSyncAt)`），就删除 `meta` 里 `stats.push.record.comments.*` 记录（**只删这一类**，不调 `resetStatsPush`，本次回执刚记的账号、作品、明细记录保留）；变为打开时同时重新扫描并补传本机 90 天内的评论。断网或云端报错时不假装开关成功。
   - 重新扫描要置现有的 `scanNeeded` 并触发一次推送，否则指标没变时不会扫描（`stats-push.mjs` `synchronize`）。早于本机最近一次开关操作发出的请求，其回执里的开关值忽略。
   - `stats-push.mjs:114-117`：仅当缓存 `commentsSync === true` 时才生成 `comments` 候选项；作品指标照常上传。
   - 开关操作：先调云端成功后再落本地缓存；超时等结果不明时提示「没能确认」，下次向云端核对为准。离线或连不上时系统页显示上次核对到的值并注明未能核对。
3. **制作机插件侧（`packages/cli/src/maker-stats.mjs`、`packages/core/src/stats-feedback.mjs`、`plugins/hifabu/`）**：
   - `download()` 现在只保留 `version`、`posts`、`accounts`，须把 `commentsSync`、`commentsSyncAt` 存进缓存；`notModified` 响应里的这两个值也要写回缓存。分页中途任一页为 `false` 就按 `false`。
   - **带 `--comments` 的查询**联网时不走「缓存 1 小时内直接用」，总是带 `ifVersion` 向云端核对一次；连不上或被限流时照现有规则用缓存并说明截至时间。
   - **明确提示而非说成没有评论**：`commentsSync === false` 且带 `--comments` 时输出「评论没有同步，可在发布机系统页打开」。该提示只用于制作机；`stats-feedback.mjs` 是两端共用的，发布机本机查询不受影响。
   - **清理本机旧评论**：任意查询收到 `commentsSync === false`，或 `commentsSyncAt` 与缓存里的不同，立即清掉 `stats/` 下其他缓存文件里的评论字段；缺少 `commentsSync` 字段的旧格式缓存不直接展示评论（离线时提示连上 Hifabu 核对）。
   - **已知边界**：离线时插件无法得知开关后来被关掉，可能显示本机缓存里此前取到的评论（缓存截至时间照常注明）。
   - 现有缺陷须在同一单修掉：`maker-stats.mjs` 在删号中的分支调用了 `rmSync` 但没有导入（只导入了 `mkdirSync`），该分支清不掉缓存。
   - `plugins/hifabu/lib/maker-stats.mjs` 是生成文件，用 `scripts/build-maker-client.mjs` 重新生成；`skills/feedback/SKILL.md` 与插件 README 写明评论要先在发布机打开同步。

**评论数据的存放与读取清单**（实现时逐项核对）：

| 位置 | 内容 | 开关关闭时 |
|---|---|---|
| 云端 `stats.db` `stat_comment` | 评论文字 | 不写入、即时删除、查询不返回 |
| 云端备份（`daily`、`before-restore`、`damaged`） | 历史副本 | 随保留期消失（前提见上）；恢复时清空 |
| 云端日志与错误回执 | 只有错误码和字段名 | 不含评论文字 |
| 发布机 `hifabu.db` `post_comment` | 本机采集的评论 | 保留，本机页面和 CLI 照常读 |
| 发布机 `meta` `stats.push.record.comments.*` | 只有内容哈希 | 开关值变化时删除 |
| 发布机日志与失败事件 | 类别、平台、作品号、字段名 | 不含评论文字 |
| 诊断样本（`samples.mjs` `redact`） | `comment`/`text`/`content` 等字段的字符串一律掩码为长度；当前已不再新取样本 | 不受开关影响 |
| 制作机插件 `stats/` 缓存 | 查询到的评论 | 按上文清理；退出登录整个删除 |

### 4B.3 发版先后顺序、新旧组合与是否可独立先发版

- **严格发版顺序**：① **先上线云端（含反向代理配置）+ 同步更新隐私政策**（上线即默认关、清理存量、丢弃旧版发布机传来的评论）；② **再发发布机与制作机插件**（两者互不强依赖）。
- **新旧组合核对**：
  - 新云端 + 旧发布机：旧版发来的 `comments` 关时丢弃（回 `accepted`），开时照常保存；指标照常同步。旧版不能操作开关。
  - 一新一旧两台发布机：关闭期间旧版传过的评论已被它记为「已上传」，之后打开时，旧版负责的账号要等评论内容变化或该机升级后才补传。
  - 新云端 + 旧插件：旧插件在缓存满 1 小时并联网重查后不再显示旧评论；此前或离线时仍可能显示本机缓存里的旧评论。旧插件不会提示「评论没有同步」。
  - 旧云端 + 新发布机/新插件（不推荐顺序，仍须容错）：回执缺字段按关处理，不上传评论；点开开关时接口 404，明确报错，不假装成功。
- **能否不等「必须登录」先独立发版：可以，且建议允许独立先发**。
  - **依据**：① 评论同步本来就只发生在已登录 Hifabu 账号的发布机和制作机之间，不依赖「未登录门槛」「目录归属」「换号重启」；② 提前上线可更早实现默认不保存评论、清理服务端既有评论；③ 后续上线换号隔离时无需返工（云端按 `user_id`，本机缓存随账号库且换凭据即清）。

---

## 5. 与 `ACC-tiktok-cloud-05`、自填凭证、自建中转等现有口径的关系

### 5.1 明确不变的口径与边界

1. **`ACC-tiktok-cloud-05` 与 `ACC-tiktok-cloud-11`（自填 TikTok 凭证零 TikTok 云端请求）——不变**：自填 `TIKTOK_CLIENT_KEY`/`SECRET`（`env`/`config`）永远优先于云端内置授权，有自填凭证时 TikTok 适配器对 `hifabu.com` 的请求数仍为 **0**，自有应用令牌绝不发给 `hifabu.com`。
2. **`ACC-relay-03` 与 `docs/deploy-relay.md`（自建中转）——不变**：用户用 `relay connect` 配过自建中转、且账号未开通官方传片时，登录后继续使用账号 `config.json` 里的自建中转地址与令牌（改 `handlers.mjs:916-927` 与 `hifabu.mjs:1276`）。
3. **`ACC-relogin-03`（24 小时补发规则）——不变**：原账号重新登录后的过点稿沿用 24 小时界限。
4. **`ACC-userfb-submit-05`（未登录提反馈不丢文字）——不变**：`user-feedback.preview` 未登录时存机器级暂存区并返草稿号。
5. **`ACC-cloud-05` / `ACC-win-08`（下载页公开）与 `ACC-harness-offline-01`（`--offline` 零公网）——不变**。

### 5.2 被取代或修订的既有口径（已在 `ACCEPTANCE.md` 条目前加 `01-02 改`）

1. **`ACC-arch-04`**（`ACCEPTANCE.md:525`）：单机同样必须先登录 Hifabu 账号并按账号隔离本地数据，以 `ACC-login-required-02` 至 `05`、`10`、`12` 为准。
2. **`ACC-cloud-07`**（`ACCEPTANCE.md:741`）：系统页不再说明「不登录也能用」，未登录时整站进入登录门槛页，以 `ACC-login-required-07` 为准。
3. **`ACC-tiktok-cloud-07`**（`ACCEPTANCE.md:1963`）：未登录 Hifabu 时已被全局登录门槛拦截，该行「两条路径」提示仅保留给已登录成制作机、离线且无自填凭证或云端内置授权不可用的场景。
4. **`docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md:98-100, 386`** 与 **`plugins/hifabu/skills/user-feedback/SKILL.md:19`**：分别随单 1、单 4 同步更新。

---

## 6. 发版顺序、新旧版本搭配、已知限制与回退办法

### 6.1 隐私政策、服务条款与官网文案先行

两部分分开上线，页首都另加中英文「最近更新：`<日期>`」行；保留既有 `Effective` 行与 `feedback-policy-version`（`feedback-privacy.test.mjs` 原样通过）。

**A. 评论说明（不按 `<V>` 区分，随单 6 和单 1 中先上线的一个发布）**。单 6 先发时只改评论相关句子，不需要先定 `<V>`。现有 §4「along with comment text stripped of commenter information / 以及去掉评论者信息的评论文字」及「comments for 90 days / 评论自采集起保留 90 天」按下文改写（打开后保存的仍是去掉评论者信息的文字，保留 90 天）：

> Comment text is not stored on our servers by default. It is stored only if you turn it on in the publishing computer's System settings, and turning it off deletes stored comments immediately (backups expire within 14 days). Publishing computers that have not been updated may still send comment text; we discard it without storing it.
>
> 评论文字默认不保存到我们的服务器。只有你在发布机「系统」页主动打开后才会保存；关闭后已保存的评论会立即删除（备份中的副本最多保留 14 天）。尚未更新的发布机仍可能发来评论文字，我们收到后直接丢弃、不保存。

「14 天」的运维前提见 §4B.2：每日备份持续成功。

**B. 登录要求（按首个带登录门槛的版本号 `<V>` 区分新旧，确定 `<V>` 后先上线并无缓存核对，再发软件）**

- **隐私政策（`site/privacy/index.html`）**：
  - 开头：
    > Starting with version `<V>`, Hifabu requires you to sign in to a Hifabu account. Earlier versions can be used on one computer without an account; in that case nothing is sent to us.
    >
    > 从 `<V>` 版起，使用 Hifabu 需要登录 Hifabu 账号。更早的版本在一台电脑上使用时可以不登录，这种情况下不会向我们发送任何数据。
  - §1 补明发布机登录后上报的数据项（评论文字见 A）：
    > Once you sign in on your publishing computer, we receive its name, IP address and approximate location, your account group names and account display names, and your posts’ titles and performance data. Your videos and platform logins are not part of this.
    >
    > 在发布机登录后，我们会收到这台电脑的名字、IP 地址和大致位置、账号组名和账号显示名，以及作品标题和表现数据。成片和各平台登录信息不在其中。
- **服务条款（`site/terms/index.html`）**：保留 `off by default` 对中转服务器的说明；§3 改为：
  > Starting with version `<V>`, you need a Hifabu account to use Hifabu. Transfer through our relay server remains off until it is turned on for your account.
  >
  > 从 `<V>` 版起，使用 Hifabu 需要 Hifabu 账号。经我们中转服务器传片仍需为账号开通后才启用。

### 6.2 同一版本出厂约束、新旧搭配与已知限制

- **同一版本出厂红线**：单 2（核心拦截+三态容错+排期保护+原地目录归属+重启切换+跨号风控）、单 3（控制台登录门槛页）、单 4（制作机统一拦截与本机隔离）可分 PR 合入主干，但**必须在同一个发布版本 `<V>` 里一起出厂，缺任一项不得发版**。单 1 必须在 `<V>` 发版前完成线上部署与无缓存核对。
- **登录门槛部分云端无需改代码（评论开关的云端改动见 §4B）**：复用现有 `device.link.*`、`device.refresh`、`device.revoke*` 接口。
- **新旧搭配**：旧云端 + 新发布机/新插件、新发布机 + 旧插件、旧发布机 + 新插件、以及旧更新器升级到 `<V>`（`/api/now` 返回 200 + `ok: false` 最小正文）均兼容。
- **三条已知限制（须明确记录）**：
  1. **降级限制**：**升级当场的自动回退完全不受影响**（那时只有一个账号，扁平目录原地未动，`restorePrev` 换回旧版程序后可直接正常使用原数据）。但**第二个账号用过这台电脑后，不支持降级到 `<V>` 之前**：旧版没有登录门槛与 `accounts.json`，会直接读取扁平目录（原账号数据）并用当前登录的账号上报。
  2. **升级前的混用数据**：在 `<V>` 之前曾在一台电脑上切换过不同 Hifabu 账号的机器，旧版本来就共用一份库、无法拆分，升级后归属给升级时当前登录的账号。
  3. **删号后重新注册**：Hifabu 账号删除后即使用同一邮箱重新注册，也会得到新的 `accountId`，因此软件内看不到原账号目录里的本地数据（数据仍保留在本机磁盘上）。

---

## 7. 测试与 CI 改造方式（不留后门、不削弱断言）

- **严禁后门**：绝不增加 `HIFABU_SKIP_LOGIN=1` 类跳过登录的全局环境变量。
- **测试夹具与断言保护**：
  1. 提供写回环地址 `0600` 凭据的测试夹具（或直接给 `createDispatcher`/`runDaemon` 注入 `authGate`）；PR 逐个列出改过的测试文件；除显式断言旧免登录文案外不删、不改原有业务断言。
  - 单 6 另有一类：默认关会让现有默认上传、读取评论的测试变红（`stats-push.test.mjs` 约 101–142 行、`cloud/test/stats.test.mjs`、`maker-stats.test.mjs`）。处理办法：**夹具先打开评论开关，原断言不删不改；默认关另加用例**。精确比较整个回执或响应的断言（如 `{ notModified: true }`）只补上新字段 `commentsSync`、`commentsSyncAt`，PR 逐处列出。
  2. 原先验证「无账号凭据时的行为」（自建中转、零 `hifabu.com` 请求、`config.json` 令牌）的测试保留原场景（在闸门之下直接测内部模块，或另加已登录版本，两者均绿）。
  3. `packages/core/test/consistency.test.mjs:101` 更新免登录文案断言时，保留「其余页面不写『这台电脑』」断言。
  4. **`--offline` 验收**：在干净目录下对本机假账号服务走真实 `cloud.login` 流程（离线模式允许回环地址，`cloud.mjs:270`），不手写凭据、不加跳过开关。

---

## 8. 拆单计划、涉及文件、依赖与验收口径编号

> 原单 2b 已并入**单 2**，避免中间状态合入主干。

| 单号 | 名称 | 口径编号 | 涉及文件 | 不可动 | 依赖 | 出厂与 `ACC-arch-09` |
|---|---|---|---|---|---|---|
| **单 1** | 隐私政策、服务条款、官网与文档先行更新 | `ACC-login-required-01` | `site/privacy/index.html`、`site/terms/index.html`、`site/index.html`、`site/en/index.html`、`site/download/template.html`、`README.md`、`docs/BLUEPRINT.md`、`docs/PRD.md`、`docs/adr-0005-saas-architecture.md`、`docs/design/TIKTOK-CLOUD-AUTH-2027-01-02.md`、静态核对测试 | 不改 `feedback-policy-version` 与既有 `Effective` 行；保留 `off by default` 对传片的说明；不改产品代码 | 先定版本号 `<V>` | 先于 `<V>` 上线 · 无需 `ACC-arch-09` |
| **单 2** | 发布机统一拦截、三态容错、排期保护、原地归属与换号重启隔离、自建中转与跨号风控 | `ACC-login-required-02`, `03`, `04`, `05`, `06`, `10`, `12`, `13` | `packages/core/src/commands.mjs`、`home-paths.mjs`、`index.mjs`、`config.mjs`、`daemon.mjs`、`notify.mjs`、`runner.mjs`、`scheduler.mjs`、`events.mjs`、`doctor.mjs`、`handlers.mjs`、`store.mjs`、`route-salt.mjs`、`packages/adapter-youtube/src/quota.mjs`、`packages/channel-feishu/src/index.mjs`、`packages/cli/src/hifabu.mjs`、`cloud.mjs`、`service.mjs`、测试夹具与受影响测试 | 不改 `HEALTH_PATH`（保持 `/api/now`）；不改 `handlers.canClaimPublish`；撤销与续期处理不需要改 `stats-push.mjs`（评论开关对它的改动见 `ACC-login-required-11`）；不搬旧目录、不改库内路径、不改表结构；不加跳过登录环境变量 | 无（发版等单 1） | **与单 3、单 4 同版出厂** · **需 `ACC-arch-09`** |
| **单 3** | 发布机控制台全页登录门槛、数据目录显示、封存提示与退出提示 | `ACC-login-required-07` | `packages/web/public/shell.js`、`system.html`、`today.html`、`api.js`、`docs/design/` 任务书与设计页、`packages/core/test/consistency.test.mjs`、`scripts/design-accept.mjs` | 不新增接口算退出条数；不做封存认领按钮；登录页不露原账号标题/账号名/邮箱；界面不出现命令行；保留 `consistency.test.mjs`「其余页面不写『这台电脑』」断言；先写任务书过 `design:check` | 单 2 | **与单 2、单 4 同版出厂** · 无需 `ACC-arch-09` |
| **单 4** | 制作机插件与 CLI 统一登录拦截及本机原地登记隔离 | `ACC-login-required-08`, `14` | `packages/cli/src/maker.mjs`、`maker-feedback.mjs`、`maker-stats.mjs`、`plugins/hifabu/skills/user-feedback/SKILL.md`、`plugins/hifabu/skills/handoff/`、`packages/cli/test/maker*.test.mjs` | 放行 `cloud.*` 与 `status`；未登录草稿不自动认领；`.hifabu/project.json` 保持项目级；不搬既有 `queue/`；不改直连与中转协议 | 单 2 | **与单 2、单 3 同版出厂** · 无需 `ACC-arch-09` |
| **单 5（后续单）** | 账号服务请求支持环境变量代理 | `ACC-login-required-09` | `packages/cloud/src/transport.mjs`（复用 `packages/adapter-tiktok-api/src/proxy.mjs`）、对应单测 | 回环地址直连不走代理；不改 `ADR-0008` 平台发布代理路由 | **触发条件**：需支持仅靠 `HTTPS_PROXY`/`HTTP_PROXY` 上网且无系统透明代理的用户登录，或收到代理环境登录失败反馈时启动 | 独立发版 · 无需 `ACC-arch-09` |
| **单 6（可独立先发）** | 评论文字默认不上传、云端清理与发布机/插件同步开关 | `ACC-login-required-11` | `packages/core/src/commands.mjs`、`stats-push.mjs`、`stats-feedback.mjs`、`store.mjs`、`handlers.mjs`、`packages/cli/src/cloud.mjs`、`maker-stats.mjs`、`packages/cloud/src/stats.sql`、`stats-store.mjs`、`stats-api.mjs`、`server.mjs`、`backup.mjs`、`deploy/hifabu/nginx-account.conf.snippet`、`verify.mjs`、`packages/web/public/system.html`、`plugins/hifabu/lib/maker-stats.mjs`、`lib/hifabu.mjs`、`skills/feedback/SKILL.md`、`README.md`、`CHANGELOG.md`（生成文件按 `scripts/build-maker-client.mjs` 重新生成）、隐私政策评论段、官网与 `docs/BLUEPRINT.md` 中涉及评论回传的说法、对应单测 | 账号名/账号组/标题/播放等作品数据照常同步不加开关；发布机本机采集与显示评论不变；不升 `stats.db` 的 `user_version`；先上云端与隐私页再发客户端 | 无（可独立先于单 2–4 发版） | 独立发版（云端先行） · **需 `ACC-arch-09`** |

---

## 9. 对用户的限制

对照 `docs/PRD.md` §5.3 与 `ACC-harness-orca-33`：

- **新增限制（仅 1 项）**：**使用 Hifabu 的业务功能前必须先登录 Hifabu 账号**（依据：所有者 2027-01-02 决定，取代「账号可选、单机免登录」；退出或换号按账号隔离本地视图，数据不删除、原账号重登即恢复）。
- **沿用的既有平台保护（不算新限制）**：跨 Hifabu 账号沿用同一平台账号的风控暂停哈希记录与 YouTube 机器级配额账本（`ACC-login-required-13`）。
- **明确不夹带任何其他限制**：
  1. 不设断网/离线宽限天数上限（已登录设备断网或 `hifabu.com` 故障时照常使用、已排期稿照常发布）；
  2. 不禁止未登录时的安装、更新（含自动更新）、卸载（含 `--purge`）或诊断，登录页直接显示本机根数据目录；
  3. 发布机对任一已登录角色都放行；不关闭用户已配过的自建中转；
  4. 原账号重新登录后沿用既有 24 小时补发规则（`ACC-relogin-03`），不新增过点一律退回确认的步骤；
  5. 不新增设备数上限或登录频率限制；不强制自填 TikTok 应用凭证的用户改用云端内置授权；
  6. 评论同步默认为关是数据最小化保护，用户可在发布机系统页随时开启或关闭，不影响本机采集和查看评论。

---

## 10. 待所有者决定的问题

**无。** 所有者 2027-01-02 已对「必须登录」「退出/换号隔离」「作品数据与评论同步」全部拍板，当前方案无未决事项。

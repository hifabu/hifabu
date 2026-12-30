# Hifabu 交付接口 v1

制作机把一期的清单和素材交给中转，发布机下载、校验并入库。平台稿要等人在发布机或飞书确认。清单的机器可读约定见 [JSON Schema](../schemas/delivery-v1.json)。

## 清单

| 字段 | 含义 |
|---|---|
| `schema` | 固定为 `hifabu.delivery/1`。 |
| `work.key` | `<项目 id>/<期标识>`。项目 id 随项目约定保存，期标识在项目内保持稳定。 |
| `work.title`、`work.language` | 作品标题和可选的语言标记。省略语言时使用发布机的默认标记。 |
| `cuts[]` | 至少一支成片。每支有 `video`，可附 `cover`、`covers`、`tiktokApiVideo` 和 `copy`。新清单有多支成片时，各自的 `title` 必须填写且互不相同，复交时按标题识别同一支。单支成片省略标题时使用作品标题。 |
| `cuts[].language` | 可选的成片语言，省略时沿用 `work.language` 或发布机的默认语言。 |
| `cuts[].platforms` | 可选的发布平台列表，至少一项，不能重复。取值为 `bilibili`、`douyin`、`shipinhao`、`tiktok`、`xiaohongshu`、`youtube`。填写时对这支成片覆盖发布方案，在目标组的这些平台下为账号生成待确认稿。省略时沿用账号组的发布方案。 |
| `cuts[].video`、`cuts[].cover` | 每个文件包含 `name`、`sha256`、`size`，分别为文件名、64 位十六进制 SHA-256 和正整数文件字节数。 |
| `cuts[].covers` | 可选对象，至少一项。键为 `3:4`、`4:3`、`9:16`、`16:9` 或 `1:1`，值为与 `video` 同格式的文件对象。可同时提供 `cover` 作为通用封面。 |
| `cuts[].tiktokApiVideo` | 可选。给走 TikTok 官方接口的账号用的视频副本，第一帧就是封面。包含 `file`（与 `video` 同格式）、`firstFrameCover: true`、`sourceSha256` 和 `coverSha256`（原片和所用封面的摘要）。两项摘要须分别匹配同一支成片的 `video.sha256` 和 `cover` 或 `covers` 中的一张封面，否则拒收。原 `video` 不变，其他平台仍用原片。 |
| `cuts[].copy` | `default` 是通用文案。`bilibili`、`douyin`、`shipinhao`、`tiktok`、`xiaohongshu`、`youtube` 是平台覆盖，只写要替换的 `title`、`body` 或 `tags`。 |
| `target.group` | 发布机上的账号组名，必填。 |
| `from.client`、`from.device` | 客户端标识必填，制作机的公开设备标识可省略。 |

### 清单示例

```json
{
  "schema": "hifabu.delivery/1",
  "work": { "key": "p_7Q3M9X2K/17", "title": "AI 算法简史", "language": "zh" },
  "cuts": [
    {
      "title": "中文竖屏",
      "platforms": ["xiaohongshu", "douyin", "shipinhao", "tiktok"],
      "video": {
        "name": "17_AI算法简史_v3.mp4",
        "sha256": "cf5664a86426afa42799efd6c0e8b2e9df0ef34c9024dc89e132032872edf938",
        "size": 104857600
      },
      "cover": {
        "name": "17_AI算法简史_封面.png",
        "sha256": "60c65a30689df94fb07714beda0e0314ecb03a67906e24be94b1c87de322d7bf",
        "size": 812345
      },
      "covers": {
        "3:4": {
          "name": "17_封面_3x4.png",
          "sha256": "155e7a07501659173d42163b0d671b4c5ab1bb498289abd6baec91d8e3df59b2",
          "size": 523482
        },
        "9:16": {
          "name": "17_封面_9x16.png",
          "sha256": "5d41402abc4b2a76b9719d911017c592d92b1e2ac0954e9a3c64d6de9974ed51",
          "size": 631072
        }
      },
      "tiktokApiVideo": {
        "file": {
          "name": "17_tiktok.mp4",
          "sha256": "a2b198309288d7108d569814c4d161cd96a2293e1bff1337f53acbeb5ba423c7",
          "size": 105152512
        },
        "firstFrameCover": true,
        "sourceSha256": "cf5664a86426afa42799efd6c0e8b2e9df0ef34c9024dc89e132032872edf938",
        "coverSha256": "5d41402abc4b2a76b9719d911017c592d92b1e2ac0954e9a3c64d6de9974ed51"
      },
      "copy": {
        "default": { "title": "AI 算法简史", "body": "从感知机讲起。", "tags": ["AI", "算法"] },
        "xiaohongshu": { "title": "3 分钟看懂 AI 算法简史" }
      }
    },
    {
      "title": "英文横屏",
      "language": "en",
      "platforms": ["youtube"],
      "video": {
        "name": "17_en_16x9.mp4",
        "sha256": "ddb0e55b5ef55efb671a2f26d13e1b77d5225dc36593832c769c2ae1f6cf1cac",
        "size": 209715200
      },
      "copy": { "default": { "title": "A brief history of AI algorithms" } }
    }
  ],
  "target": { "group": "南竹" },
  "from": { "client": "hifabu-plugin/0.2.0", "device": "01ARZ3NDEKTSV4RRFFQ69G5FAV" }
}
```

```json
{
  "schema": "hifabu.delivery/1",
  "work": { "key": "p_7Q3M9X2K/18", "title": "注意力机制" },
  "cuts": [
    {
      "video": {
        "name": "18.mp4",
        "sha256": "ddb0e55b5ef55efb671a2f26d13e1b77d5225dc36593832c769c2ae1f6cf1cac",
        "size": 2048
      }
    }
  ],
  "target": { "group": "南竹" },
  "from": { "client": "hifabu-plugin/0.2.0" }
}
```

## 文件身份与更新

- 文件身份为 SHA-256 与大小。中转在同一账号内按 SHA-256 存一份。`name` 用于显示和判断扩展名。`hifabu work push` 读取与清单同目录的文件、核对哈希和大小，再沿用中转的断点续传。
- 制作机从 PNG、JPEG 或 WebP 文件头读取每张比例封面的宽高。比例相对误差超过 2% 或无法读出宽高时，交付在上传前以 `cover_ratio_mismatch` 结束。复交时，字节内容未变的每张封面和视频都可复用。
- 平台稿优先使用单独指定的封面，然后找对应比例，其次使用通用 `cover`，最后使用平台默认封面。`cover_missing_ratio`、`cover_unsupported`、`cover_too_large`、`cover_too_small` 按比例写入预览和交付回报的 `problems`。这些提醒带 `blocksConfirm: false`，并说明发布机将使用的封面。
- 清单各层都禁止本机路径。以 `/`、`\`、`~` 或盘符开头，以及含 `..` 的字符串，会在中转和发布机被拒收，错误码为 `local_path_in_manifest`。`work.key` 中的单个 `/` 是项目与期标识的分隔符。文件 `name` 只写文件名。
- 中转把 v1 清单原样保存在现有投递对象的 `manifest` 字段。`group` 要与 `target.group` 一致，`blobs` 只登记清单引用的文件身份。发布机验证后，在接口边界将 `video` 映射为 `versions[].asset` 的本地素材路径，并继续走现有的作品入库和平台稿生成流程。
- `tiktokApiVideo.file` 和其余素材一样登记、去重和校验。发布机把副本登记到同一个语言版本的元数据中，供 TikTok 官方接口稿预览、选帧和发布。确认会冻结当时选用的文件。复交省略副本时，待确认稿改用原片。已选帧按实际发出的视频内容校验。
- 同一中转账号再次交相同的 `work.key` 会更新作品。未发的平台稿跟随新的成片、封面和文案，同时保留人工编辑和原有排期。已发的平台稿沿用发布时的素材和文案，回报里会列出保留的稿件。不同项目、不同期或不同中转账号独立匹配。
- 复交时明确指定或修改去向，待确认稿按新的去向增删。已确认排期和已发稿保留原内容与状态。回报按成片列出平台稿的变化。
- 整部作品从发布机删除后，发布机清理该作品已收下且未被其他素材或投递引用的首帧封面副本，包括复交的旧副本。原片和封面保留。
- 插件 0.1.0 的清单没有 `schema`，仍按原有 `source` 路径匹配。旧记录无需迁移。

## 交付回报的账号字段

发布机回报的 `summary.drafts`、`summary.problems`、`summary.rejected` 每项都有 `account`（账号名，用于展示）和 `accountId`（发布机上的账号 ID，用于关联）。`handle` 已废弃，保留一个版本供旧插件读取，下个版本移除。

## 版本兼容

发布机的 `POST /v1/deliveries/pull` 携带 `accepts: ["hifabu.delivery/1"]`。`GET /v1/ping` 可读取同账号发布机最近一次声明的 `accepts`。制作机上传 v1 前先核对版本，发布机尚未声明支持时提示更新发布机。旧发布机仍能用原有拉取接口领取旧清单。

支持逐支指定语言或平台的发布机同时声明 `features: ["cut-targets"]`，中转通过 `GET /v1/ping` 的 `features` 和账号组快照转达。中转自身的能力由 `relay.features` 声明。清单使用成片级语言或平台时，制作机先检查中转的能力（缺失时报 `service_outdated`），再检查发布机的能力（缺失时报 `publisher_outdated`）。预览逐支检查要去的平台。显式平台在目标组中没有账号时，预览和正式交付都在上传前报 `platform_not_in_group`。旧清单不需要这项能力。

多封面由中转和发布机共同声明 `cut-covers`，可与 `cut-targets` 并存。使用 `covers` 的清单在上传前检查两端的功能。中转缺少声明时报 `service_outdated`，发布机缺少声明时报 `publisher_outdated`。未声明 `cut-covers` 的发布机仍可领取旧清单。

首帧封面副本要求收件服务的 `relay.features` 和发布机的 `features` 都声明 `tiktok-api-video`。任一端缺少声明时，制作机继续交付原片清单。携带副本的清单只分发给声明支持的发布机。

首帧封面的视频副本由收件服务和发布机共同声明 `tiktok-api-video`（待实现，#1390）。缺任何一边时，制作机只交原片，不报错。

读端忽略同一主版本的未知字段，中转仍原样保存，且检查所有字段中是否含本机路径。含不可识别主版本的清单会被中转拒绝。若发布机在已有投递中遇到该清单，会回报 `failed` 和 `schema_unsupported`。制作机可通过 `hifabu delivery show <投递号>` 读到失败原因和更新发布机的下一步。

## 账号组快照

发布机每轮拉取时在同一请求里发送 `groupSnapshot`。中转按 Hifabu 账号保存最后一次收到的快照。制作机使用自己的中转令牌调用 `GET /v1/group-snapshot`，返回 `{ "snapshot": null }` 或以下结构。对应的 JS 客户端方法为 `getGroupSnapshot`。

```json
{
  "snapshot": {
    "device": { "id": "01ARZ3NDEKTSV4RRFFQ69G5FAW", "name": "客厅的 Mac mini" },
    "reportedAt": 1795680000000,
    "features": ["cut-targets", "cut-covers"],
    "groups": [
      {
        "name": "南竹",
        "default": true,
        "accounts": [
          { "platform": "xiaohongshu", "name": "南竹笔记", "state": "needs_login" },
          { "platform": "bilibili", "name": "南竹", "state": "ok" }
        ]
      }
    ]
  }
}
```

`reportedAt` 是发布机生成快照的 Unix 时间戳（毫秒）。`default` 仅在发布机配置了默认组时填入。账号条目含平台键、账号显示名和可选的账号状态。TikTok 官方接口账号还带 `backend: "tiktok-api"`，供制作机区分封面能力。没有显示名的账号使用平台名称。`state` 只取 `ok` 和 `needs_login`，制作机预览对相关账号给出重新登录提示，仍可交付。旧快照省略状态时没有这项提醒。登录凭据、Cookie、令牌、账号 id、本机路径都不会传输。当前接口面向同一账号的一台发布机。
## 制作机给已交作品改期

`hifabu delivery reschedule <投递号>` 列出可选发布机。选定原来收下这期的机器，加 `--publisher <发布机编号>` 查询原入库回执里的平台稿。查询不依赖制作机的传片记录，原来经中转交付或已过本机回执保留期的也能查。结果的 `drafts[]` 按平台稿列成片、平台、账号显示名、当前时间 `at`（毫秒时间戳）、时间来源、状态 `state`、版本 `rev`、发布方式 `mode`（`auto`、`manual` 或 `draft`）和不能改的原因。符合发布机日历改期条件的已确认稿保留 `reschedulable: false` 和原来的原因，另给出 `confirmedReschedulable: true`。旧发布机未返回这个字段时，按原原因提示到发布机改。

列给用户核对并得到同意后，同时传 `--request-id <编号>` 和 `--items <JSON数组或文件>`。每条用读回来的 `publishId`、`at`、`state`、`rev`，给 `to` 填带偏移的绝对时间，如 `2027-01-06T20:00:00+08:00`。同平台有多个账号时用对应账号的稿编号。对批次里的已确认稿，先逐条说明改完到新时间会发生什么，得到明确同意后加 `--confirmed-ok`。整批核对时间、状态、版本、每日上限和配置的间隔。有冲突时整批拒绝，并返回原因及能找到的建议时间。

成功结果的 `outcomes[]` 逐条返回成片、平台、账号、原时间 `from`、保存后的时间 `to`、状态和发布方式，包含保留原时间的稿。待确认的还要在 Hifabu 里确认才会发。已确认的保留确认状态，到新时间自动发、提醒手动发或送进平台草稿箱，具体由发布方式决定。

直连收件服务通过已签名的 `GET /v1/ping` 声明 `direct-delivery-reschedule` 能力。支持的发布机用 `GET /v1/deliveries/:id/reschedule` 读，用 `POST /v1/deliveries/:id/reschedule?sha256=<小写十六进制摘要>` 写。请求体是 `{requestId, items}`，可以附上可选布尔字段 `confirmedOk`。查询串签名包含实际发送字节的 SHA-256。发布机按当前登录账号查原入库回执，在同一写事务内核对归属和真实状态，保存稿件时间及发布任务的开始时间。批次含符合改期条件的已确认稿时，缺少 `confirmedOk: true` 会返回带 `conflicts` 的 409（`E_CONFIRMED_OK_REQUIRED`）。发布机用独立的请求编号命名空间记录首次写入结果，`confirmedOk` 也算入请求内容。

连不上时不排队。回执不确定时，制作机仅记录未确认请求的原内容（含提交的 `confirmedOk`），允许原编号、原内容向原发布机重试。先查清这次是否保存，再改同一批稿。重新读取到当前时间只作参考。

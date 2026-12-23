# PRiSM Next API 参考手册

单店根 API、`/rpc/*` 与无版本 `/api/*` 转发已移除；业务请求使用 `/api/v1/shops/:shopCode/{player,staff,integration}/*`。

API 由 `packages/server` 提供实现，本文档和服务端路由是客户端集成的接口依据。

REST API 成功响应返回 JSON 格式的视图模型（View Model）。MCP 使用独立 JSON-RPC 协议，参见本文末尾的 MCP 接入说明。REST API 发生异常时，错误响应的格式如下：

```json
{
  "error": {
    "code": "INSUFFICIENT_BALANCE",
    "message": "余额不足，请充值后再结账，计费会继续",
    "reason": "Insufficient currency holdings for this operation.",
    "notice": {
      "code": "INSUFFICIENT_BALANCE",
      "level": "error",
      "display": "dialog",
      "flow": "none",
      "title": "余额不足",
      "body": "余额不足，请充值后再结账，计费会继续",
      "actions": [{ "kind": "dismiss", "label": "知道了" }]
    }
  }
}
```

### 给玩家看的提示（`notice`）

给玩家看什么、怎么展示，统一由服务端决定（`packages/server/src/notices.ts` 的一张按错误码索引的表），客户端只负责照着渲染。所以新增一种错误、改一句文案、给某个错误加「重试」，都只改服务端，App Clip 不用发版。

- **语言**：按请求头 `Accept-Language` 选中文或英文（第一语言是英文才用英文）。网页按自己的语言设置发送，App Clip 用系统语言。
- **`message`** 与 `notice.body` 相同，旧客户端原样显示它也能看到正确的提示。服务端原来的措辞（例如核心层的英文诊断）放在 **`reason`**，只给后台员工界面和排查用，玩家端不显示。
- `display` 选择是否中断。操作频繁、余额不足且计费继续、定位权限缺失、兑换业务无法完成（无效、过期、失效、未生效、领完或已领取）时使用 `dialog`。状态和结果使用 `inline`，再由 `presentation` 指定位置。流程切换使用 `none`。
- 可选的 `presentation` 区分 `status`（持续条件）、`field`（输入校验）、`control`（按钮或卡片自身结果）、`toast`（顶部短暂结果）。旧客户端可以继续把这些消息显示在原操作位置。等级与展示方式独立，`RATE_LIMITED` 是需要确认的普通提醒。
- `durationMs` 是服务端决定的普通展示时长，`null` 表示保留到被更新。`controlDurationMs` 是按钮反馈和短暂禁用的时长。卡片行分别保留各段的时长，包含常驻错误时整行结果保留。
- 页面可选的 `clientNotices` 预下发定位、网络、操作结果未知、余额不足、限流与会话失效等模板。客户端本地发现故障时按错误码使用这些模板，离线也能沿用同一套文案和分类。首次获取页面前或旧服务端没有这些字段时保留本地兜底。
- **`flow`**：客户端内置的几种后续动作。`expired`：会话失效，回到重新扫码；`refresh`：重新读取页面状态（如需要先入场、先绑定身份）；`signin`：重新登录；`none`：无。
- **`actions`**：只在 `dialog` 时出现，`dismiss`（关闭）和 `retry`（重试，客户端能重试时才显示）。客户端不认识的动作当作关闭处理。
- **`level`**：提示的性质，只有两种。**普通**（`info`；`success` 是带对勾的普通提示）说明当前状态或下一步该做什么，玩家没做错、系统也没出错，例如请先开机、请稍后再投币、请确认入场计费规则、请离开店铺范围后再结账、兑换码尚未生效 / 已被领完、已经领取过、没有需要结账的场次；成功的有已刷卡、已投币、已保存选项。**错误**（`error`）表示刚才的操作没完成，例如开门密码获取失败、兑换码无效 / 已过期 / 已失效、无权修改、卡片不可用、登录失败、投币失败、定位不准、不在店铺范围内。不再下发 `warning`（旧客户端收到未知等级时按错误显示）。
- 状态和输入提示保留到被更新、输入变化或再次操作。Toast 成功 3 秒、普通 4 秒、错误 5 秒后消失。投币按钮内的反馈优先于 Toast，在同样的显示时间内禁用，结束后恢复。卡片行继续分别显示刷卡和自动投币结果。
- 表里没有的错误码，中文 4xx 文案作为状态说明原样使用。开发者文本和服务器内部错误统一使用通用 Toast。操作结果待确认时由系统继续处理，不向玩家解释内部状态。
- 成功响应也可以带提示：扫码刷卡（`/machines/login`）返回 `notices` 数组，`CARD_NOT_READ` / `CARD_SENT` 和投币结果（含投币失败、未确认）全部是 `inline`：投币是刷卡的附带动作，不打断刷卡。客户端把每条提示按各自的 `level` 着色（success 蓝，info 正文色，error 红）、用「 · 」拼在卡片那一行的说明文字里，行尾图标取最差的一段（有错误就是红色感叹号）；不给整行染色，提示显示期间也不锁定任何操作。投币按钮的结果直接显示在按钮上（「已投币」「请稍后再投币」），反馈期间禁用，结束后恢复「投币」。iOS 沿用系统玻璃按钮外观。入场顺便开门时门锁失败，`door.notice` 为 `DOOR_CODE_FAILED`。
- 错误码与状态码由一个共享的处理函数映射（`http-errors.ts`），所有路由一致。封号为 `ACCOUNT_BANNED`，封禁表限制为 `ACCESS_RESTRICTED`，玩家资格停用统一为 403 `PLAYER_DISABLED`。

## 身份认证 (Authentication)

| 适用范围 | Token 形式 | 额外必需 Header |
| --- | --- | --- |
| 玩家 (Player) | `/rpc/player-auth/login/by-identity` 返回的玩家会话 Token | 无 |
| 员工 (Staff) | `/rpc/admin/login` 返回的管理员会话 Token | 无 |
| 机器人/店内入口 (Integration) | 生成的 Integration API Token | 无 |
| 机器软件接入 (Machine) | 生成的 Machine API Token | 无；连接后在 WebSocket `hello` 消息中声明 `machineId` |

员工角色划分为 `owner`、`manager` 和 `viewer`。员工写路径操作通常需要 `owner` 或 `manager` 角色；`viewer` 角色仅有权调用读路由。员工用户管理路由（例如员工增删和重置密码）需要 `owner` 角色。

系统初始化开箱即用向导（OOBE）需要通过数据库存储状态。首次启动时应依次调用 `/rpc/setup/status` 和 `/rpc/setup/install`。安装结果中的 `apiTokens` 与员工 API Token 视图保持同一字段语义，包含 ISO 8601 格式的 `createdAt`；完整 `token` 只在本次安装结果中返回一次。

员工可创建的 API Token 角色只有 `integration` 和 `machine`。`bot`、`agent` 和 `player` 不再是持久化 API Token 角色；已有开发库升级时，`bot` 会迁移为 `integration`，`agent` 会迁移为 `machine`，旧 `player` API Token 会被移除。浏览器玩家端不得再使用共享 Token 加 `X-PRiSM-Player-Id` 的方式指定玩家；玩家身份必须由会话 Token 解析得到。

## 外部身份格式

机器人、店内入口和未来玩家登录接口在按外部身份查找玩家时，统一使用结构化身份对象：

```json
{
  "identity": {
    "provider": "onebot",
    "subject": "123456"
  }
}
```

`provider` 会去掉首尾空白并转成小写，`subject` 会去掉首尾空白但保留原始内容。为了保留 prism-neo 时代机器人调用的便利性，需要输入单个字符串的地方也可以使用 `TYPE:subject` 简写，例如 `onebot:123456`、`aime:0111222333` 或 `telegram:abc:def`。解析时只按第一个冒号分隔，因此 subject 内部可以继续包含冒号。缺少冒号、provider 为空或 subject 为空时，接口应返回 `INVALID_EXTERNAL_IDENTITY`。

## 公共接口 (Public)

| 请求方法 | 路由路径 | 接口用途 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查。 |
| `GET` | `/version` | 查询正在应答的是哪次部署：`{ worker, revision }`，即 Worker 名称和构建所用的完整 Git 提交号，都由部署脚本写入；没有发布版本号。未经部署脚本启动的进程（如本地运行）返回 `local` 和 `dev`。无需认证。 |
| `GET` | `/admin` | 独立 API 的管理部署提示页；店铺管理 UI 由 `packages/prism-web` 构建，统一平台入口为 `/merchant`。 |
| `GET` | `/rpc/setup/status` | 查询系统是否已完成初始化开箱配置。 |
| `POST` | `/rpc/setup/install` | 初始化首个 owner 员工、店铺设置、本位余额资产和 API 密钥。 |
| `POST` | `/rpc/admin/login` | 管理员账号登录，创建管理员会话 Token。 |
| `POST` | `/rpc/admin/logout` | 验证当前管理员 Token 并撤销对应的服务端会话；成功返回 `204`。 |

## 玩家 RPC 接口 (Player RPC)

玩家端先通过已绑定外部身份登录：

| 请求方法 | 路由路径 | 接口用途 |
| --- | --- | --- |
| `POST` | `/rpc/player-auth/login/by-identity` | 通过已绑定的 聊天平台、Aime、扫码身份等创建玩家会话；返回 `session.token` 和玩家基本信息。 |

当前版本的登录接口是“可信入口第一版”：它只登录已经绑定的身份，不自动注册玩家。后续 OAuth、短信或扫码确认可以接到同一张 `player_sessions` 表，不需要改变 `/api/v1/shops/:shopCode/player/*` 的玩家自助接口。

| 请求方法 | 路由路径 | 接口用途 |
| --- | --- | --- |
| `GET` | `/api/v1/shops/:shopCode/player/me` | 查询玩家个人信息、可用钱包总览和当前的活跃场次。 |
| `GET` | `/api/v1/shops/:shopCode/player/assets` | 查询当前可用且可显示的资产持有及历史流水记录。 |
| `GET` | `/api/v1/shops/:shopCode/player/sessions/history` | 查询历史结账场次。 |
| `GET` | `/api/v1/shops/:shopCode/player/sessions/:sessionId/history` | 查询指定场次的收费明细项及折扣调整项。 |
| `POST` | `/api/v1/shops/:shopCode/player/session/start` | 确认使用扫码的资源：开始该资源的计费方案及其依赖的方案，结束与之互斥的方案。请求带扫码 `ticket`、`consent: true`，以及扫码页预览给出的 `expectedRevision`；状态已变化时返回 `PRICING_STATE_REVISION_MISMATCH`。响应为 `{session, billing: {changed, created, started, stopped, kept}}`，`billing` 里是方案名。带 `openDoor: true` 时同时为扫码设备获取开门密码，响应多一个 `door`；只有计费开始成功才返回密码，门锁失败时 `door.error` 说明原因、计费仍然有效。见 [资源与资源组](resources.md)。 |
| `POST` | `/api/v1/shops/:shopCode/player/device-commands` | 申请设备动作。动作使用明确类型：`door.open`、`power.on`、`power.off`、`ac.set_temperature`、`coin`、`aime.scan`，并通过 `target.kind` 区分设施设备和游戏机器。 |
| `POST` | `/api/v1/shops/:shopCode/player/checkout/preview` | 预览当前场次结账费用，不关单。 |
| `POST` | `/api/v1/shops/:shopCode/player/checkout/confirm` | 确认当前场次结账，扣减余额并关单。 |
| `POST` | `/api/v1/shops/:shopCode/player/redeem` | 输入 CDK 兑换码兑换礼物。 |
| `GET` | `/api/v1/shops/:shopCode/player/page` | 统一服务端驱动的店铺主页与玩家账号面板页（`?view=shop\|bill\|redeem\|history\|wallet\|bindings\|options[&item=][&cursor=]`），返回 `@prism/page-protocol` `Page`；实时账单通过 `billingInputs` 交由客户端算价；同时保留所有原有 `/api/v1/shops/:shopCode/player/*` 接口兼容已发布客户端。详见 [玩家扫码页](player-page.md)。 |
| `POST` | `/api/v1/shops/:shopCode/player/action` | 执行店铺主页或账号面板动作（`checkout.confirm`、`redeem.submit`、`options.save`、`page.refresh`），携带 `operationId` 与可选 `view`/`payload`/`location`，返回最新 `Page` 及 `celebration`/`receipt`。 |

### 玩家接口调用示例

启动计费场次：

```bash
PLAYER_TOKEN=$(
  curl -s -X POST http://localhost:8787/rpc/player-auth/login/by-identity \
    -H "Content-Type: application/json" \
    -d '{"identity":{"provider":"onebot","subject":"123456"}}' \
  | jq -r '.session.token'
)

curl -X POST http://localhost:8787/api/v1/shops/:shopCode/player/session/start \
  -H "Authorization: Bearer $PLAYER_TOKEN"
```

申请投币一次：

```bash
curl -X POST http://localhost:8787/api/v1/shops/:shopCode/player/device-commands \
  -H "Authorization: Bearer $PLAYER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"coin","target":{"kind":"game_machine","id":"mai-1"},"payload":{"count":1}}'
```

设备动作的目标分两类：

- `facility`：门禁、电源、空调等设施动作，执行器可以是 `home_assistant`、`ttlock` 或设施网关。
- `game_machine`：投币、Aime 扫描等游戏机动作，由设备的 HINATA IO 能力执行（外部中继或机台直连）。

`target` 只用于找到设备（ID、`public_id`、名称或别名）；设备能否执行某个动作由它绑定的能力决定，见 [集成与设备](integrations-and-machines.md)。

玩家发起的 `coin`、`aime.scan`、`power.on` 和 `power.off` 必须已有活跃计费 session；玩家的 `coin` 还会检查投币冷却时间，店员从后台投币不受冷却限制（投币上限照样检查）。店员按机台上店家命名的按键用 `key.press`（带 `keyId`），它不是投币。受信任的 Bot 集成可为 `power.on/off` 请求附加 `staffOverride: true`，该请求会记录为员工动作并不受玩家 session 限制。Koishi 的 `powerCommandsAdminOnly` 配置只限制 `/off`；`/on` 仍要求玩家已入场。

设施动作示例：

```bash
curl -X POST http://localhost:8787/api/v1/shops/:shopCode/player/device-commands \
  -H "Authorization: Bearer $PLAYER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"power.on","target":{"kind":"facility","ref":"舞萌一号机"}}'
```

设施动作的请求目标必须使用 `target.ref`，只接受后台设备 `name`、任意一个 `alias` 或批量目标 `all`，不接受 `target.id`、Home Assistant entity ID 或 TTLock `lockId`。后端会先解析设备引用再创建并保存命令：Home Assistant 命令的 `action.deviceId` 是规范 entity ID，TTLock 命令的 `action.deviceId` 是后台门锁映射的内部 ID；批量动作没有单一设备 ID，返回 `deviceId: null` 和 `target: { "kind": "facility", "all": true }`。

当后台设置中配置了 Home Assistant 连接时，`power.on`、`power.off` 和 `ac.set_temperature` 直接调用 Home Assistant；未被 TTLock 映射的 `door.open` 仍可调用 HA 的 `unlock`。匹配到 TTLock 门锁映射的 `door.open` 会调用 TTLock Cloud `/v3/keyboardPwd/add` 创建 8 位随机临时密码，默认有效期 3 分钟；TTLock 认证信息和门锁映射分别存于 `devices.ttlock_connection`、`devices.ttlock`。执行成功的 TTLock 动作会在本次响应的 `action.payload.temporaryPassword` 返回密码，不写入命令审计记录。`power.on/off` 会映射到实体所属 domain 的 `turn_on/turn_off`，`ac.set_temperature` 映射为 `climate.set_temperature` 并传递 `payload.temperature`。执行成功的设备动作会在 `action.payload.deviceLabel` 中返回后台设备 `name`；`all` 会对后台注册的所有 Home Assistant 设备逐个执行电源动作，并返回 `payload.deviceLabel: "所有设备"`。

兑换礼物 CDK：

```bash
curl -X POST http://localhost:8787/api/v1/shops/:shopCode/player/redeem \
  -H "Authorization: Bearer $PLAYER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"code":"PRISM-2026"}'
```

兑换响应中的 `grantedAssets` 只包含本次兑换实际增加且当前可向玩家展示的资产，使用 `assetName` 返回后台配置的展示名称，`quantity` 是本次增加量。兑换后的完整可用持有量放在 `currentHoldings`；响应不再提供含义重复的 `holdings` 别名。

公共码的并发兑换最多等待码锁 10 秒，期间不占用玩家资产锁；超过等待预算返回 `OPERATION_IN_PROGRESS`。礼物已领过返回 `PRESENT_ONCE_PER_PLAYER_REDEEMED`（「您已经领取过这份礼物」），公共码次数耗尽返回 `REDEEM_CODE_MAX_USE_REACHED`（「兑换码已被领完」），礼物内容限领达到上限返回 `PRESENT_GRANT_LIMIT_REACHED`；这些兑换结果均用简短 Alert 提示，不引导玩家反复重试。

所有玩家当前资产读取统一执行同一组规则：持有数量必须大于 0，持有记录和关联资产定义都必须已生效且未过期，资产定义必须存在且未归档，玩家视图还会排除 `hiddenFromPlayer` 项。钱包、资产列表、兑换与结账回执均使用该统一结果；员工审计接口仍可查看过期、归档和隐藏记录。

员工读取 `/api/v1/shops/:shopCode/staff/players/:playerId/assets` 时仍会得到全部当前持有记录，但每条 holding 由同一个统一入口附加 `availability`（`available` / `unavailable`）和 `unavailableReasons`。原因码覆盖数量非正、持有记录未生效或已过期、资产定义缺失、归档、未生效或已过期；Staff Web 只负责筛选和翻译原因，不自行按浏览器时间重新判断。该读取不会回写或清理数据库。

## 员工后台 RPC 接口 (Staff RPC)

| 请求方法 | 路由路径 | 接口用途 |
| --- | --- | --- |
| `GET` | `/api/v1/shops/:shopCode/staff/me` | 返回当前成员在本店的身份与权限视图 `{ staff: { id, displayName, role, isOwner, canWrite, permissions } }`；无任何细粒度权限的普通成员返回 `role: "none", canWrite: false, permissions: []` 而非 403，前端据此展示无权限空状态。 |
| `GET` | `/api/v1/shops/:shopCode/staff/players` | 获取玩家列表，附带钱包余额总额、活跃会话摘要和外部身份绑定摘要。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players` | 创建新玩家，支持在创建时直接给予初始化资产。 |
| `PATCH` | `/api/v1/shops/:shopCode/staff/players/:playerId/status` | 设置玩家状态（`active` / `disabled` / `banned`）。 |
| `DELETE` | `/api/v1/shops/:shopCode/staff/players/:playerId` | 删除玩家档案（仅限无入场/结账/桌位/计费历史/兑换/设备操作记录的档案）。需 `players.manage` 权限；若档案仍持有非零余额或资产，未传 `clearAssets: true` 时返回 `409 PLAYER_HAS_ASSETS`，传入 `{ clearAssets: true }` 则需同时具备 `players.balance` 权限并在同一 `player.deleted` 事件中原子清零与删除。存在关联业务记录或占位/占用时返回 `409`（`PLAYER_HAS_RECORDS` / `PLAYER_HAS_ACTIVE_SEAT` / `PLAYER_HAS_ACTIVE_OCCUPANCY`），删除后会解除该档案在本店绑定的全部身份。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/identities` | 绑定玩家外部物理卡或 平台身份。 |
| `DELETE` | `/api/v1/shops/:shopCode/staff/players/:playerId/identities/:provider/:subject` | 解除指定的档案身份，包括 PRiSM 账号和 `aime` 身份。店内加密卡片绑定由平台独立管理。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/session/preview` | 预览为玩家开始一个方案会新增、结束、保留哪些方案。请求 `{pricingConfigId}`，必须指定（没有默认方案，不传返回 `PRICING_TARGET_REQUIRED`）；响应 `{pricingConfigId, planName, revision, changed, started, stopped, kept, pricingTiers?}`。分档方案在 `pricingTiers` 中列出方案名、档位编号和可选的档位名称。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/session/start` | 店员为玩家开始一个方案的计费，请求 `{pricingConfigId?, expectedRevision?}`（旧的 `pricingConfigIds` 最多一个）；必须指定方案，不传返回 `PRICING_TARGET_REQUIRED`。带预览的 `expectedRevision` 时，状态已变化返回 `409 PRICING_STATE_REVISION_MISMATCH`。一条 session 只计一个方案；同一方案最多一条，再次开始已在计费的方案返回原 session（`billing.created: false`）。响应 `{session, billing}`，`billing` 同扫码确认。与扫码、前台收银、机器人走同一个入口，见 [计费状态编排](pricing-sessions.md)。 |
| `GET` | `/api/v1/shops/:shopCode/staff/players/:playerId/assets` | 检查并审计指定玩家的资产持有和变更流水。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/assets/grants` | 给玩家赠送/分发资产（货币、道具、月卡等）。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/assets/adjustments` | 按 `holdingId` 精确调整/扣减/ revoke 某条玩家持有记录，避免同类资产的不同有效期记录互相混淆。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/wallet/adjustment` | 按 `amount` 与 `reason` 调整玩家钱包；正数增加充值余额，负数执行余额冲正。 |
| `GET` | `/api/v1/shops/:shopCode/staff/players/:playerId/sessions/history` | 查询该玩家的历史场次。 |
| `GET` | `/api/v1/shops/:shopCode/staff/players/:playerId/checkouts` | 该玩家的全部结账单，含已归档（`archived: true`），按结账时间倒序；`limit`（默认 50，最多 200）/`offset` 分页，响应 `{records, page: {limit, offset, hasMore}}`，每条与 `/reports/checkouts` 相同。商户后台玩家面板的「消费记录」用它列出账单，点开读 `/reports/checkouts/:checkoutId` 显示完整时间轴。 |
| `GET` | `/api/v1/shops/:shopCode/staff/players/:playerId/sessions/:sessionId/history` | 查询玩家某次结算的账单明细。 |
| `GET` | `/api/v1/shops/:shopCode/staff/players/:playerId/redeem-records` | 查询该玩家的兑换记录，返回兑换码、礼物名称和兑换时间，用于玩家档案审计。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/checkout/preview` | 预览该玩家所有 active session 和未结 closed session 的统一结算结果；不关单、不扣款。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/checkout/confirm` | 关闭该玩家所有 active session，并统一结算所有未结 session。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/checkout/override` | 后台特权改单结算：指定最终金额与改单备注，存入审计项。 |
| `POST` | `/api/v1/shops/:shopCode/staff/players/:playerId/sessions/:sessionId/stop` | 停止指定 session 的计时，保留为待结算，不立即扣款；依赖该 session 方案的其他 active session 在同一时间点一并停止。 |
| `GET` | `/api/v1/shops/:shopCode/staff/live-players` | 获取在店玩家（含只剩未结账单的玩家）和 `billingSnapshot` 只读计费快照；浏览器后台线程复用引擎生成预估与时间轴。每条 session 带 `pricingConfigId`，响应带 `roster`（同 `staff/roster`），网页「在店」页的「按位置分组」使用它。默认 `estimatedTotal` 为 `null`；显式 `?playerId=...` 返回单玩家后端预估。 |
| `GET` | `/api/v1/shops/:shopCode/staff/roster` | 在店的人与人数（`total`），每人只列在一处。带 `?name=` 时按资源名、别名或方案名只列一项，找不到返回 404 `ROSTER_TARGET_NOT_FOUND`。见下文「在店的人」。 |
| `GET` | `/api/v1/shops/:shopCode/staff/sessions/active` | 获取全场当前的活跃场次。 |
| `POST` | `/api/v1/shops/:shopCode/staff/sessions/active/checkout` | 一键结账/清理全场所有活跃场次。 |
| `GET` | `/api/v1/shops/:shopCode/staff/pricing-effects` | 列出可绑定到资产的计费效果，如免时费、固定抵扣或比例折扣。 |
| `PUT` | `/api/v1/shops/:shopCode/staff/pricing-effects/:effectId` | 新增或编辑计费效果，可设置作用范围、每日次数、最低消费门槛（`minSubtotal`）、生效时间、过期时间，以及适用的计时名称、计费方案和计费时段规则。 |
| `POST` | `/api/v1/shops/:shopCode/staff/pricing-effects/:effectId/archive` | 软归档计费效果，历史资产引用保留但新配置不可继续使用。 |
| `POST` | `/api/v1/shops/:shopCode/staff/pricing-effects/:effectId/restore` | 恢复已归档计费效果。 |
| `GET` | `/api/v1/shops/:shopCode/staff/asset-definitions` | 列出资产定义的清单，含类型、编号、叠加方式、归档状态、定义有效期、关联优惠与 metadata。后台列表和只读详情展示这些已保存字段，见 [商户后台物品详情](merchant-asset-details.md)。 |
| `PUT` | `/api/v1/shops/:shopCode/staff/asset-definitions/:assetType/:assetCode` | 新增或编辑某项资产定义，可绑定计费效果并设置资产定义有效期。 |
| `POST` | `/api/v1/shops/:shopCode/staff/asset-definitions/:assetType/:assetCode/archive` | 软归档某项资产定义（保护历史引用不丢失）。 |
| `POST` | `/api/v1/shops/:shopCode/staff/asset-definitions/:assetType/:assetCode/restore` | 恢复已归档的资产定义，使其恢复可用。 |
| `GET` | `/api/v1/shops/:shopCode/staff/presents` | 查看所有礼物定义，包括已归档的定义和有效期。 |
| `POST` | `/api/v1/shops/:shopCode/staff/presents` | 创建一个礼物定义，可包含多项发放内容，每项内容可单独设置有效期和 `maxPerPlayer`（正整数，该内容每位玩家最多领取的次数，不填为不限）。 |
| `POST` | `/api/v1/shops/:shopCode/staff/presents/:presentId/archive` | 软归档礼物。 |
| `POST` | `/api/v1/shops/:shopCode/staff/presents/:presentId/restore` | 恢复已归档的礼物。 |
| `GET` | `/api/v1/shops/:shopCode/staff/redeem-codes` | 获取 CDK 码清单，返回每个码绑定的礼物、使用上限、已使用次数，以及已使用码的兑换人和兑换时间。已使用次数由 `present_claims` 里带这个兑换码的记录聚合而来；充值购买不产生兑换码，也不出现在兑换码清单和玩家的兑换记录里。支持可选分页与筛选查询参数（`limit` 默认 30、上限 100，`offset`、`presentId`、`usage`=`unused\|partial\|exhausted\|revoked`、`validity`=`valid\|pending\|expired`、`search`）：带任一查询参数时按最新创建倒序返回当前页的 `{ redeemCodes, page: { limit, offset, total, hasMore } }`，未传参数时仍返回全量 `{ redeemCodes }`。Staff Web「资产与兑换 → 兑换码」页仅在切换到该页签时才请求接口，并提供关键词、绑定礼物、使用状态、有效状态显示筛选与滚动懒加载（每次 30 条）；点击「导出兑换码」时才按需读取全量清单并在浏览器本地按筛选导出 CSV（带 UTF-8 BOM，礼物名防公式注入）或纯文本（每行一个码）。 |
| `POST` | `/api/v1/shops/:shopCode/staff/redeem-codes` | 创建单个自定义 CDK 兑换码（请求 `{ code, presentId, maxUseCount, activeAt, expiresAt }`）；`code` 去除首尾空白后须为 1–64 个非空字符且不能包含空格（`INVALID_REDEEM_CODE`），同店重复返回 `409 REDEEM_CODE_ALREADY_EXISTS`。 |
| `POST` | `/api/v1/shops/:shopCode/staff/redeem-codes/batch` | 批量随机生成 CDK 兑换码，接收 `{ prefix?, count, presentId, maxUseCount, activeAt, expiresAt }`；生成结果采用与内部主键解耦的大写去歧义分组编码（`XXXX-XXXX-XXXX`，不含 `0/O/1/I/L`），`prefix` 为可选项（留空时不带前导 `-`，末尾多余 `-` 自动清理，不能包含空格）。 |
| `POST` | `/api/v1/shops/:shopCode/staff/redeem-codes/:codeId/revoke` | 作废指定的 CDK 兑换码。 |
| `GET` | `/api/v1/shops/:shopCode/staff/pricing-configs` | 获取系统已创建的计费规则配置，包含按时计费和固定收费方案。 |
| `GET` | `/api/v1/shops/:shopCode/staff/pricing-extensions` | 获取已注册的运行时插件扩展（展示其需要资产的状态）。 |
| `POST` | `/api/v1/shops/:shopCode/staff/pricing-configs` | 创建新的计费方案规则；`time.priority` 使用多条 `provider.rules`，可加有序的 `provider.identityTiers: [{ id, name?, identityGroupIds, rules }]`，并可带 `relations: { requires, conflicts }`（方案 ID 列表）；`time.cap` 使用封顶 `provider.rules`（管店里所有按时计费的方案，请求里的 `provider.includedPricingConfigIds` 保存时清空），`charge.fixed` 使用 `provider.label` 和 `provider.amount`。关系无法满足（循环、矛盾、未知方案、非计时方案）时拒绝保存，错误码为 `PRICING_RELATION_*`。不带 `provider.id` 时取新规则的 ID：计费历史和封顶按它记账，缺了它结账会失败。 |
| `PATCH` | `/api/v1/shops/:shopCode/staff/pricing-configs/:pricingConfigId` | 修改现有计费方案；计费方案类型不可在更新时切换，后台会按原方案类型校验并提交完整 provider 内容。省略 `relations` 时保留原关系。管理视图对计时方案总是返回 `relations`。 |
| `POST` | `/api/v1/shops/:shopCode/staff/pricing-configs/:pricingConfigId/archive` | 软归档计费方案。 |
| `POST` | `/api/v1/shops/:shopCode/staff/pricing-configs/:pricingConfigId/restore` | 恢复已归档计费方案（默认处于禁用状态，需重新开启）。 |
| `GET` / `POST` / `PATCH` | `/api/v1/shops/:shopCode/staff/pricing-configs/changes[/:id]` | 价目修改记录与调价计划：时间轴、某时刻的预计价目（`/projected?at=`）、记录详情、恢复草稿（`/:id/restore-draft`）、新建 / 修改计划（`effectiveAt` 为空即立即生效）、取消（`/:id/cancel`）、立即生效（`/:id/apply-now`）。规则的新建、编辑、归档、恢复返回 `pendingConflicts`：会在到点时覆盖这次修改的待生效计划。详见 [价目修改记录与调价计划](pricing-changes.md)。 |
| `GET` | `/api/v1/shops/:shopCode/staff/pricing-configs/:pricingConfigId/timeline?date=YYYY-MM-DD` | 获取指定日期下该方案的可视化 24 小时时间轴分段明细。 |
| `POST` | `/api/v1/shops/:shopCode/staff/pricing-timeline/preview` | 发送未保存的计费规则草稿，计算并预览其 24 小时时间轴；普通计费草稿发送 `pricing`，全局封顶草稿发送 `priceCap` 与 `includedPricingConfigIds: []`。 |
| `GET` | `/api/v1/shops/:shopCode/staff/settings` | 读取店铺通用、营业模式、注册赠礼、定位与硬件设置（仅店主）。 |
| `PUT` | `/api/v1/shops/:shopCode/staff/settings` | 更改店铺配置、投币冷却时间、新用户注册礼物包、Home Assistant、TTLock（含区域预设与 `callbackSecret`）和 Hinata IO 设置（仅店主）；`registration.defaultPresentId` 填现有礼物 ID，填 `null` 表示关闭。 |
| `GET` / `PUT` | `/api/v1/shops/:shopCode/staff/device-settings` | 读取或修改设备与连接运行设置（`operations.coinCooldownMs` 与 `ttLockConnection`，需要 `resources.manage` 权限）。 |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/merchant/bots[/:id]` | 独立的店铺机器人（`shop_bots`）管理 API：`GET ?shopId=` 列出全店机器人（含 `adapter`、`config: BotConfigV2`、Koishi 在线状态与 QQ Webhook 地址）；`POST` 新建并可选签发 Koishi 密钥或加密保存 QQ AppSecret；`PATCH /:id` 更新配置/轮换密钥/无损切换适配器（经 `commitConfig` 记录 `bot.created` / `bot.updated` / `bot.deleted` 审计事件）；另提供 `POST /bots/:id/qq-bot/test`（验证 QQ 凭据连通性并返回耗时）、`POST /bots/:id/qq-bot/sync-commands`、`GET /bots/:id/export`、`POST /bots/:id/import` 与 `GET /bots/:id/chats`（按 `botId` 严格隔离 `qqbot:*` OpenID）。 |
| `GET` / `PUT` | `/api/v1/merchant/bot-chats?shopId=[&botId=]` | 读写全店共享 Bot 群聊备注通讯录（`app_settings` `"bot.chats"`），并合并 `shop_bot_state` 中的观测频道（传 `botId` 时按该机器人隔离 `qqbot:*` OpenID）。 |
| `GET` / `POST` / `DELETE` | `/api/v1/merchant/shop-members`、`PUT /api/v1/merchant/shop-members/:id/permissions` | 店铺成员与细粒度权限管理（仅店主）。成员分为 `owner`（天然拥有全部权限，不可降权为最后一位负责人）与 `staff`（按 18 项细粒度权限 `permissions` 控制各模块读写与操作，`POST /shop-members` 将 `owner` 降级为 `staff` 时自动清空全部权限并停用其 `staff_users` 行）。兼容路由 `GET/PUT /api/v1/shops/:shopCode/billing-members` 同步读写同一权限真源。 |
| `GET` | `/api/v1/merchant/ttlock/locks?shopId=` | 商家后台发现 TTLock 账号名下门锁列表并刷新各关联资源的 `door/summary` 缓存（需可配置资源权限）。 |
| `POST` | `/api/v1/merchant/ttlock/test?shopId=` | 测试 TTLock 连接凭据并预览可发现门锁数，不写入数据库配置。 |
| `GET` | `/api/v1/merchant/machines/:id/door` | 读取资源绑定门锁的缓存状态 `summary`；传 `?sync=cloud` 时按 15 分钟 TTL 同步云端详情、网关与常开配置（不轮询蓝牙）。 |
| `POST` | `/api/v1/merchant/machines/:id/door/refresh` | 显式刷新门锁：`mode` 支持 `"cloud"`（同步云端详情）、`"battery"`（实时电量，60 秒冷却返回 `429 TTLOCK_BATTERY_COOLDOWN`）、`"open_state"`（锁舌状态，15 秒冷却返回 `429 TTLOCK_OPEN_STATE_COOLDOWN`）。 |
| `GET` | `/api/v1/merchant/machines/:id/door/records` | 按需分页读取 TTLock 开锁记录（`pageNo`、`pageSize`、`days`），已剔除 `keyboardPwd` 明文，并回写更新的缓存电量。 |
| `POST` | `/api/v1/integrations/ttlock/callback/:shopPublicId` | TTLock 开放平台多租户回调入口（`?secret=` 或 `x-ttlock-secret` 匹配店铺 `callbackSecret`），返回纯文本 `"success"`，去重记录 `door.record` 事件（不存储 `keyboardPwd`）并更新缓存电量。 |
| `GET` | `/api/v1/shops/:shopCode/staff/device-states` | 获取设施设备上报状态，用于门禁、电源、空调、灯光等 Home Assistant 或设施网关视图。 |
| `GET` | `/api/v1/shops/:shopCode/staff/machine-connections` | 获取游戏机器软件的 WebSocket 在线状态、能力列表、连接时间、最后心跳和断开时间。 |
| `POST` | `/api/v1/shops/:shopCode/staff/device-actions` | 员工从后台直接发起设备动作。设备看板使用它与 `POST /api/v1/merchant/machines/:id/actions` 发送动作；其中门锁 `door.open` 生成 3 分钟临时密码，仅店员可用 `door.unlock` / `door.lock` / `door.passage_mode` 分别用于远程开锁、闭锁与配置常开模式（玩家扫码页与 `/api/v1/devices/session/actions` 仍只保留 `door.open`，提交后台专属动作返回 `403`）。 |
| `GET` | `/api/v1/shops/:shopCode/staff/device-commands?limit=50` | 审计近期所有硬件发送指令的流水。失败命令会在 `payload.executorFailure.message` 中返回执行器原因，设备看板会直接展示。 |
| `GET` / `POST` | `/api/v1/shops/:shopCode/staff/orders`、`/staff/orders/:orderId/void`、`/staff/orders/:orderId/restore` | 订单列表（充值购买、兑换码兑换、小卖铺兑换）以及否决、撤销否决，见 [orders.md](orders.md)。 |
| `POST` | `/api/v1/shops/:shopCode/staff/resources/:resourceId/stock` | 小卖铺补货（`add`）、盘点（`set`）或改为不限量（`set: null`），见 [player-page.md](player-page.md) 的「库存」。需要 `orders.manage` 或 `resources.manage` 权限。 |
| `GET` | `/api/v1/shops/:shopCode/staff/events`（以及平台路由 `GET /api/v1/merchant/events?shopId=`） | 查询全店操作记录（同时覆盖绑定资源的设备动作、入场/上机，以及不绑定单个资源的结账、结账失败、余额调整、兑换、订单与店铺设置变更，`device` 为 `null`）。支持 `scope=all\|non_resource\|resource`、`category=all\|checkout\|session\|wallet\|redeem\|device\|shop`、`resourceId`、`playerId`、`capability`、`limit`（1–200）及游标 `before` 分页；返回 `{ nextCursor, events }`，每条附带 `device`、`player`、`staff`、`via` 与按店铺时区格式化的 `at`。后台改资源、资源组、硬件节点、Home Assistant 连接、计费方案、计费效果和调价计划（含到点生效）、资产定义、礼物、兑换码和充值商店的事件能力为 `config`，不在 `device` 里；礼物、兑换码和充值商店归在 `category=redeem`，其余（含店铺资料、各项设置、身份组和启用计费）归在 `category=shop`；改了什么在 `effects` 里，见 [architecture.md](architecture.md) 的「事件与副作用」。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/summary?from=<iso>&to=<iso>` | 查询特定时段内未归档账单的收入；消费笔数、分发道具数和投币次数仍含归档账单。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/analytics?days=7\|14\|30` 或 `?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` | 商户「历史」页与首页「仪表板」共用的经营统计汇总：支持 `days=7\|14\|30` 预设或自定义本地日期区间（含首尾最多 366 天，非法范围返回 400 `INVALID_REPORT_RANGE`）。按店铺时区归属自然日与小时，返回今日/昨日、当前周期/上一周期对比（含按店铺「单次有效在店时长上限」（默认 12 小时）截断计算的 `medianDurationMinutes`、`avgDurationMinutes`、`totalEffectiveDurationMinutes`、`totalInactiveDurationMinutes`、`inactiveCheckoutCount` 与 `medianTicket`/`avgTicket`）、每日趋势（营收、结账笔数、到店人次、投币次数）、24 小时客流分布、收款方式分布（余额结算及前台微信/支付宝/现金/其他，均排除已归档账单），以及按综合热度降序的 `topDevicesByHeat`（`plays > 0`；同一玩家在同一资源 3 分钟内的投币/刷卡/访问/游玩操作合并为一次游玩 `plays`，平局依次比较参与玩家数 `players` 与原始信号总数）。为兼容已有调用方仍返回按投币降序的 `topDevices`（`coins > 0`）。每个资源条目均含 `operations`、`coins`、`swipes`、`visits`、`plays`、`players`。 |
| `GET` / `PUT` | `/api/v1/shops/:shopCode/staff/reports/settings` | 店铺统计设置 `{ settings: { stayCapHours } }`：每次计时从入场起最多计入多少小时有效在店时长，超出部分视为忘记结账（默认 12，整数 1–72，超出范围返回 422）。读取需要 `reports.read`，修改需要 `reports.manage`；保存在 `app_settings` 的 `reports.settings`，统计汇总与 `source=1` 事实批次（返回 `stayCapHours`）均使用该值。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/analytics?source=1&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` | 历史页批量事实模式，复用员工只读权限与 1–366 天校验，返回 `{ source: { range, asOf, checkoutRows, sessionRows, playerRows, operationRows, assetGrantCount } }`。`range` 为门店自然日对应的 UTC 左闭右开范围；结账数据包含所选区间及等长上期并排除归档，计时查询覆盖上期起点至期末的所有重叠计时或对应结账计时（含此前开始、未结束计时），新玩家/设备操作/资产入账限定所选区间，`operationRows` 同时并入实体读卡器 `card.consumed` 事件（仅 `operation_id IS NULL`，不与虚拟刷卡重复计数）及已登录有效访问事件 `resource.visited`。`checkoutRows.total` 明确为整数分，其余原汇总接口金额仍为元；计时包含 `player_id/started_at/ended_at/checkout_id`，并返回店铺的 `stayCapHours`。前端负责有效/无效在店时长截断与汇总、中位数/均值、按小时日均/中位数分布、综合热度排名与 Excel 生成。未支持此查询的适配器返回 503 `REPORT_SOURCE_UNAVAILABLE`。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/settlements?from=<iso>&to=<iso>&limit=50&offset=0` | 分页查询特定时段内结账流水；返回 `settlements` 和 `{ limit, offset, hasMore }`。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/checkouts?from=<iso>&to=<iso>&archive=active&limit=50&offset=0` | 整张账单分页，筛选 active / archived / all；返回 records 和 page。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/checkouts/:checkoutId` | 店铺范围完整历史账单，返回 record 与玩家同源的 receipt/时间轴。 |
| `POST` | `/api/v1/shops/:shopCode/staff/reports/checkouts/:checkoutId/archive` | 拥有 `reports.manage` 权限的成员输入 `archived` 布尔值归档或恢复；同步调整营业额，其他统计、玩家历史和余额不变。 |
| `GET` | `/api/v1/shops/:shopCode/staff/reports/players?from=<iso>&to=<iso>&limit=20&offset=0` | 分页查询特定时段内玩家消费贡献榜；返回 `players` 和 `{ limit, offset, hasMore }`。 |

已归档的资产定义、计费效果、礼物、商品项目和计费配置都会保留供历史账单与审计视图查阅。新员工赠送和新礼物不能使用已归档或不在有效期内的资产定义；已归档或过期的礼物不能被兑换；兑换码过期也会拒绝兑换。礼物过期但兑换码没过期、礼物没过期但兑换码过期，都会无法兑换；礼物和兑换码都有效但礼物内容过期时，兑换会成功记录，但过期内容不会到账。礼物可重复兑换（`oncePerPlayer` 为否）时，带 `maxPerPlayer` 的内容只在该玩家兑换此礼物的次数未超过上限时到账，超过后兑换仍然成功并记录，只是跳过该内容，可用于首充类优惠；如果所有有效内容都已达到上限，兑换会以 `PRESENT_GRANT_LIMIT_REACHED` 拒绝，不消耗兑换码次数。现有的兑换码、商品项目、插件和账本历史流水保持可读。已归档的资产定义、计费效果、礼物、商品项目和计费配置可以从 Staff Web 还原；已归档计费方案允许编辑并保存到原记录，但会继续保持归档和禁用，直到员工显式还原并开启。错误的草稿规则会从当前编辑列表中物理移除。导入的礼物授予日期会在仓储层恢复为 `Date | null`，避免旧 JSON 字符串破坏员工接口。导入的提供商有效负载可能仍包含退役的时间规则行或整段日期时间范围，以供迁移上下文使用；结算报价、会话启动营业时间验证、已启用配置验证和时间轴渲染会按领域规则处理这些历史行。

员工用户因审计需求而被保留。禁用员工用户可阻止登录，但会保留旧场次、指令和资产操作记录可读。PRiSM 会拒绝禁用或降权最后一名制造的所有者（owner）。

### 在店的人（查人）

在店的人是有任意进行中 session 的玩家，加上正在占用资源的人（包括本店不认识的卡）。每个人只列一次：列在他正在占用的资源，否则列在他最具体的计费方案。规则见 [卡片、占用与查人](occupancy.md#4-查人)。

`GET roster` 的响应：

```json
{
  "total": 3,
  "groups": [
    { "kind": "plan", "id": "rhythm", "name": "音游", "members": [{ "playerId": "p1", "displayName": "Bob", "identities": [{ "provider": "onebot", "subject": "202" }], "startedAt": "2026-10-24T18:00:00.000+08:00" }] },
    { "kind": "resource", "id": "cab", "name": "maimai", "capacity": 2, "members": [
      { "playerId": "p2", "displayName": "Dave", "identities": [], "startedAt": "2026-10-24T18:05:00.000+08:00" },
      { "playerId": null, "displayName": null, "identities": [], "startedAt": "2026-10-24T18:06:00.000+08:00" }
    ] }
  ]
}
```

已停止但未付款的 session 不算在店；`staff/live-players` 仍然列出这些玩家，方便结账。

现场运营页以玩家为一级对象。`/api/v1/shops/:shopCode/staff/live-players` 会把同一玩家名下的多个未结 session 聚合为一行，并把每个 session 作为平级明细返回；这里的未结 session 包括 active session，以及已停止但 `payment_status = unpaid` 的 closed session。active session 的 `endedAt` 为 `null`，closed/unpaid session 会返回停止时写入的 `endedAt`，并且 `elapsedMinutes` 按 `startedAt` 到 `endedAt` 计算而不是继续滚到当前时间。若 session 没有标签，明细中的可选 `label` 字段会省略，而不是返回 `null`。`stayDurationMinutes` 按该玩家当前最久的未结 session 计算。统一平台默认响应包含 `billingSnapshot`，浏览器据此生成预估、时间轴、`globalCapWindows`、`pricingSegments` 与 `pricingCharges`；详见[在店预估快照](live-billing-performance.md)。自定义运行时无快照能力和显式 `?playerId=...` 请求保留后端预估。计算完成后的 `pricingCharges` 字段包含 `pricingConfigId`、`planName`、`ruleLabel` 和 `amount`，用于紧凑地说明这一条计时实际用了哪些计费方案。

同一条 session 的 `pricingSegments` 是可展开的逐段计费解释；每段包含 `pricingConfigId`、`planName`、`providerId`、`ruleId`、`ruleLabel`、`actualStartedAt`、`actualEndedAt`、`ruleTimeRange`、`amount`、`intervalCap` 和 `intervalCapReached`。`actualStartedAt` 与 `actualEndedAt` 是后端以带明确偏移的 ISO 8601 时间戳（按店铺时区，UTC 可用 `Z`）返回的这次实际计费边界，不是仅有时钟的规则配置；`ruleTimeRange` 才是匹配规则的 `{ start, end }` 时钟范围。只有 `intervalCapReached = true` 时客户端才应显示该段的区间封顶状态，未达到时仍保留该段的真实金额而不显示封顶徽标。

玩家级 `globalCapWindows` 按全局封顶规则的锚定窗口分组，而不是按 session 或单次调整分组。每项包含稳定的 `key`、`capConfigId`、`capRuleId`、`ruleLabel`、窗口完整带偏移 ISO 8601 范围 `windowStartedAt` / `windowEndedAt`、`priceCap`、历史已计入金额 `paidBefore`、本次参与封顶前的 `currentAmount`、本次最终计入封顶的 `amountApplied`、`priceCapReached`、这个封顶对应的调整金额 `heldBack`（各封顶的调整相加等于报价减实收），以及按 session/计费方案列出的 `contributions`（`amount` 为所有封顶之后的实收）。所有封顶（含时段封顶）一起按实际收的钱结算，见 [计费流程](billing-flow.md)。历史结账会进入同一个窗口的 `paidBefore`，因此客户端必须用这些 history-aware 值解释窗口余量；达到封顶时应展示 `priceCap` 这个封顶后的最终金额，未达到时展示 `amountApplied` 这个当前计入金额，不应把封顶产生的调整差额当成应收金额。`stop` 是独立的现场动作，只结束某个 session 的计时并保留待结算状态；停止后的 session 仍应显示在现场账单中，状态为已停止，直到玩家级 `confirm-all` 执行统一扣款。这样可以支持“音游计时 + 麻将服务叠加”等门店自定义计费方式，同时不把某个 session 设定成业务上的主从关系。

资产计费效果的 `config` 可包含 `applicableSessionLabels`、`applicablePricingConfigIds`、`applicableRuleIds` 以及最低消费门槛 `minSubtotal`（消费未达门槛时不触发减免）。结算时只有当前计时名称、费用项所属计费方案和费用项所属规则匹配且达到最低消费门槛时，效果才会作用到费用；针对特定方案的多张卡券叠加时，系统会跟踪并限制在目标费用项的剩余额度内，不会超出目标方案费用穿透到其他费用。资产持有量在扣减为 0 后不会在多场次结账中重复享受优惠；多张相同卡券生成的调整明细会带有持有唯一标识避免主键冲突；比例折扣按分保留两位小数；卡券有效窗口在开台时间或当前结算时间任一处于有效期内均可生效。后台 UI 会用中文控件生成这些配置，员工不需要手写 JSON。

身份计费档位和默认价共用同一方案编号。直接编辑按时方案时，PATCH 省略 `provider.identityTiers` 会保留已有档位，传 `[]` 清空。通过 `/changes` 发布普通价或保存调价计划时，省略档位会沿用该计划基准价目中的档位。带 `restoredFrom` 创建恢复计划时，以提交的历史方案为准。开场预览返回所选档位。携带 `expectedRevision` 确认时，新开方案（包括普通价依赖方案）的版本或档位变化，或新开计时方案适用的跨方案封顶版本集合变化，都会返回 `409 PRICING_STATE_REVISION_MISMATCH`。请重新预览并确认。

身份档位规则中的 `timeRange.start` 和 `timeRange.end` 必须是 `HH:mm` 格式的字符串（`00:00` 到 `23:59`）。直接编辑方案或保存调价计划时，任一字段类型或格式错误都会返回 `400 INVALID_PRICING_TIER_RULES`。

员工计费时间轴预览使用与已保存计费配置相同的时间轴分段引擎。`time.priority` 草稿返回带 `pricing` 的收费时段，`time.cap` 草稿返回带 `priceCap` 的封顶时段；Staff Web 在保存前调用它来绘制草稿日时间轴，以便可视化预览与结账行为保持一致。预览圆环以接口返回的 `startMinute` / `endMinute` 为准，不在前端重新猜测跨日时段。未覆盖的时间轴段是非营业时间：玩家无法在其中启动计费场次，如果现有场次跨越这些分钟，结算将跳过这些分钟；全局封顶则只在覆盖到的分钟内限制选中方案合计。在可视化编辑器中，未保存的草稿规则可以直接移除；已保存规则会写回 `status: "archived"`，不再参与结算和时间轴，但保留规则 ID 供历史账单和计费封顶记录回查。迁移来的 `specificDates` 与 `dateTimeRange` 会随草稿预览和保存原样保留，避免节假日规则落到普通营业日；`dateTimeRange` 只能原样保留，新增或改动返回 `PRICING_RULE_DATE_TIME_RANGE_RETIRED`；当需要停用整个方案而不破坏历史数据时，已保存的计费方案应使用归档/还原逻辑。

`time.priority` 规则允许负数 `unitPrice`，用于“在另一条 active session 上叠加抵扣”的场景。例如麻将 B 桌可用独立计时 session 按每小时 `-2` 生成负费用项，最终和玩家的标准入场计时一起统一结算。每个 session 的 `subtotal` / `total` 保留其真实正负计费贡献；后端只在汇总本次统一结账覆盖的全部 session、session 调整、全局封顶和整单调整后，将玩家级最终 `total` 限制为不低于 `0`。统一结账会持久化一条 `player_checkouts` 记录，并通过 `settlements.checkout_id` 关联各 session；营业汇总直接使用该批次的最终金额，不会提前把负数 session 单独归零，也不再依赖玩家和结账时间推断批次。

计费支持两级封顶。`time.priority` 规则里的 `pricing.priceCap` 仍表示方案内封顶，按玩家、计费方案、provider、规则和规则锚点累计；不同计费方案不会再意外共享方案内封顶。`time.cap` 是全局封顶时间轴，不产生费用项，只在后置优惠前对店里所有普通按时计费方案的合计做二次封顶；时段封顶和跨方案封顶按单位开始时间一起结算，都按实际收的钱计数，方案内封顶的历史也记实收金额。全局封顶历史写入独立的 `pricing_cap_history_entries`，按玩家、cap 配置、cap 规则和 cap 锚点累计；月卡、优惠券和手动改单不减少该历史。

金额相关字段均按 JSON number 处理，可以传小数，不会按整数截断。包括资产发放 `amount`、资产调整 `quantityDelta`、固定收费 `provider.amount`、时间计费 `pricing.unitPrice` / `pricing.priceCap`、全局封顶 `time.cap` 规则的 `priceCap`、计费效果 `value`、服务项目 `price`、改单最终金额以及结算返回的 `subtotal` / `total` / `chargeItems.amount` / `adjustments.amount`。分页 `limit`、使用次数、计费单位分钟、宽限分钟、优先级等字段仍为整数。

时间计费规则中的 `roundGraceMinutes`（宽限分钟）具有设备操作联动机制：如果玩家入场后未进行任何设备操作并于宽限期内退场，系统视为进店后未游玩离场，计费金额为 `0`；若玩家在场次期间发起并成功执行了除 `door.open` 门禁外的有效设备操作（包括 `coin` 投币、`aime.scan` 刷卡、`power.on` / `power.off` 开关电源、空调调温等），场次元数据会被自动打上 `deviceOperated: true`（或在结算时通过命令流水回溯补齐），使场次的首次进店免单宽限立即失效，强制收取至少 1 个计费单位的基础费用（即使时长不足 1 分钟或立即登出）；后续尾数取整宽限（例如 30 分钟单位计费时游玩 32 分钟仍按 1 单位计费）继续正常生效。

员工发放资产时，`mergeStrategy` 可为 `stack`、`extend-time` 或 `replace`；普通余额、券和道具发放默认使用 `stack`。为了兼容旧客户端和简单发放入口，`/api/v1/shops/:shopCode/staff/players/:playerId/assets/grants` 在请求体没有传 `mergeStrategy` 时会按 `stack` 处理。`extend-time` 必须提供正数 `durationMs`，用于从当前到期时间或当前时间继续延长；顶层可选 `reason` 会记在事件上并显示在资产流水里，空值时每笔变化的 `reason` 回退为 `staff.asset.grant`。资产流水（玩家资产接口的 `ledgerEntries`）每一项是一笔资产变化：`id`、`assetType`、`assetCode`、`assetName`、`delta`、`reason`、`createdAt`，以及引起它的事件 `event: { id, name, summary, note }`；旧版的 `refId`、`transactionId` 字段已去掉。

报表汇总字段 `assetGrantTotal` 为兼容旧响应名称而保留，但当前语义是所选时间段内正向资产变化的笔数，不是把余额、券和时长等不同单位的 `delta` 相加。Dashboard 因此显示为“资产入账笔数”。报表日期范围由店铺配置的 `store.timeZone` 解释后转换为 UTC；结账和玩家排行列表通过 `offset` 继续读取，不能把首屏条数当成完整结果。

结账预览接口返回包裹结构，而不是裸结算对象。`/checkout/preview` 返回 `{ settlementPreview, sessionPreviews, chargeItems, adjustments, checkoutAdjustments, pricingCapAdjustments, wallet, globalCapWindows }`，其中 `settlementPreview.sessionIds` 是本次统一结算覆盖的所有未结 session。确认结账接口返回 `{ playerSettlement, settlements, chargeItems, adjustments, checkoutAdjustments, pricingCapAdjustments, globalCapWindows, assetLedgerEntries, wallet }`；每条确认结果的 `settlements[].settlement` 还包含 session 的 `label`、`startedAt`、`endedAt`。`wallet` 固定为 `{ balanceBefore, balanceAfter }`：预览中的 `balanceAfter` 是按本次账单推算的余额，确认结账中的 `balanceAfter` 是扣款后的实际余额；客户端必须直接使用这两个数显示余额，不能再从 holdings 推导，两个值即使为 `0` 也始终存在。玩家、员工和 integration 路由共用 application 的同一结果类型，以上数组字段始终存在，空结果使用 `[]`，并把时间序列化为 ISO 8601。`adjustments` 包含 session、整单与封顶调整的合集；客户端应使用 `sessionPreviews[].adjustments`（预览）或从 `settlements[].adjustments` 中排除新分组字段里的同 ID 项（确认结账）识别 session 调整，使用 `checkoutAdjustments` 展示整单优惠或人工调整，使用 `pricingCapAdjustments` 计算封顶后的计费总价。`globalCapWindows` 按全局封顶规则锚定窗口分组，每项包含 `key`、`capConfigId`、`capRuleId`、`ruleLabel`、完整窗口范围 `windowStartedAt` / `windowEndedAt`、封顶金额 `priceCap`、历史已计入金额 `paidBefore`、本次参与金额 `currentAmount`、本次最终计入金额 `amountApplied`、`priceCapReached` 以及 session/计费方案级 `contributions`；客户端用这些值说明剩余封顶额度，不能把封顶差额显示成折扣或归属到某个 session。方案内区间封顶已经反映在计费段与费用项金额中，同样不能由金额差倒推为优惠。客户端需要先读取这些包裹字段再渲染账单，不应把整段响应直接当作 `settlementPreview` 解析。确认结账会按可用赠送余额和充值余额扣款；余额不足时返回 JSON 错误 `{ code: "INSUFFICIENT_BALANCE" }`，不会关单也不会扣款。机器人或自助入口应提示玩家充值或找店员改单，不应直接展示英文领域错误。

### 员工接口调用示例

向玩家赠送游戏代币 (Paid Balance)：

```bash
curl -X POST http://localhost:8787/api/v1/shops/:shopCode/staff/players/player-1/assets/grants \
  -H "Authorization: Bearer <admin-session-token>" \
  -H "Content-Type: application/json" \
  -d '{"grants":[{"assetType":"currency","assetCode":"paid","amount":1000,"mergeStrategy":"stack","activeAt":null,"expiresAt":null}]}'
```

添加一条工作日时间计费规则：

```bash
curl -X POST http://localhost:8787/api/v1/shops/:shopCode/staff/pricing-configs \
  -H "Authorization: Bearer <admin-session-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "kind":"time.priority",
    "name":"平日营业价格方案",
    "enabled":true,
    "provider":{
      "id":"weekday-hours",
      "rules":[
        {
          "id":"normal-rule",
          "label":"平日早场",
          "priority":0,
          "timeRange":{"start":"10:00","end":"22:00"},
          "pricing":{"unitMinutes":30,"unitPrice":500,"roundGraceMinutes":5,"priceCap":3000}
        }
      ]
    }
  }'
```

## 机器人/店内入口 RPC 接口 (Integration RPC)

Integration RPC 面向聊天机器人、自助入口、扫码入口等可信外部入口。调用方只持有 `integration` API Token，可以通过 聊天平台、Aime、Telegram 等外部身份直接完成玩家动作；不需要再先调用员工接口拿玩家 ID，也不需要共享 Player Token。

所有 Integration 路由共用一道检查（`guardIntegration`）：

- 只校验 Bot 凭据。店铺没有整店计费开关，没有资源计费的店铺也能让玩家绑定身份、查询钱包；开始计费等动作是否可行由目标资源决定（免费资源返回 `RESOURCE_NOT_BILLED`）。

机器人已从 `machines` / `device_capabilities` 彻底独立为 `shop_bots` 表与规范化 `BotConfigV2`（四根正交支柱：`access` 将**群身份** `player | admin | disabled` 与**统一三态命令权限** `all | staff | disabled`、`commandPreset` `all | readonly`、`staffCommands`、隐私开关、单群 `/login` 计费覆盖与 `broadcastProfileIds` 绑定收拢于一处；`broadcasts` 不写死群号的解耦播报方案 `profiles[]` 与 `idleReminderMinutes`；`commands` 纯管理指令别名、受限提示文案与按作用域切换的默认/单群回复文案与按钮；`entryPricing` + `door` + `connection` 入场计费、门锁联动与无损适配器切换）。运行时由 `resolveBotV2ChatPolicy`、`resolveBotV2AnnouncementDeliveries`、`resolveBotEntryPlanId` 实时裁决（设为 `disabled` 的命令对所有人返回 `BOT_COMMAND_DISABLED_IN_CHAT`，设为 `staff` 的非店员写操作返回 `BOT_READ_ONLY` 或 `FORBIDDEN`），同时 `GET /integration/bot` 与 `/integration/ws` 保持向后兼容，旧版 `POST /api/v1/merchant/machines` 提交 `bot` 字段返回 `400 BOT_MOVED`。当机器人 `adapter === "qq_official"` 时，保留 Koishi `token_id` 但拦截 Koishi HTTP/WS（`409 BOT_ADAPTER_INACTIVE` / WS `4004`）。

| 请求方法 | 路由路径 | 接口用途 |
| --- | --- | --- |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/resolve` | 按外部身份查找已绑定玩家。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/register` | 按外部身份查找或注册玩家，并自动绑定该身份。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/session/start` | 按外部身份为玩家开始发请求的 Bot 资源的方案：Bot 的专属方案，否则它所属资源组的方案。旧版请求携带 `pricingConfigIds` 或 `label` 返回 `400 VALIDATION_FAILED`，已移除自行指定麻将方案的兼容路径；麻将改用统一上下桌接口；`entry` 被忽略；Bot 资源停用时返回 `403 BOT_DISABLED`。该方案已在计费时返回原 session（`created: false`）；方案依赖的其他方案会自动开始，互斥的方案会结束。响应 `{session, created, planName, billing}`，`billing` 同扫码确认。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/presence` | 一位玩家是否在店：`{inShop, plans, occupying}`，`plans` 为在计费的方案，`occupying` 为正在占用的资源。只剩未结账单的玩家 `inShop: false`。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/checkout/preview` | 按外部身份预览玩家当前 session 结算。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/checkout/confirm` | 按外部身份确认玩家当前 session 结算。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/sessions/:sessionId/stop` | 按外部身份停止这名玩家名下的单条 session，只结束计时并保留待结算，不立即扣款；依赖该方案的 session 一并停止。授权按玩家归属校验，不区分 session 由哪个渠道开启。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/wallet` | 按外部身份读取玩家钱包总览。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/assets` | 按外部身份读取玩家资产持有与流水。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/history` | 按外部身份读取玩家计时记录。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/redeem` | 按外部身份为玩家兑换礼物码。 |
| `POST` | `/api/v1/shops/:shopCode/integration/players/by-identity/device-actions` | 按外部身份申请设备动作，例如启机、投币或 Aime 扫卡；后端会先解析玩家并检查 active session、投币冷却等规则。 |
| `GET` | `/api/v1/shops/:shopCode/integration/bot` | Bot 自己的设置、店铺编号和店铺知识（店员、货币名称、门锁、麻将桌），只经连接可达。`shop: { code, name }` 让插件不必自己配置店铺编号。`settings` 是 Bot 资源上的店家设置。 |
| `GET` | `/api/v1/shops/:shopCode/integration/roster` | 同 `staff/roster`；Bot 的 `list` 使用它。 |
| `GET` | `/api/v1/shops/:shopCode/integration/sessions/active` | 机器人列出在场所有活跃 session，含玩家对外身份（聊天平台等）以便从聊天平台拉取昵称。每条 session 带 `pricingConfigId` 与 `planName`。 |
| `GET` | `/api/v1/shops/:shopCode/integration/device-states` | 机器人列出当前所有设备上报的电源/状态，供 `/show` 一类查询。`deviceStates[].state` 是普通字符串（如 `on`、`off`），不得再包装为 JSON 字符串。 |

Integration body 支持结构化身份和简写身份：

```json
{
  "identity": {
    "provider": "onebot",
    "subject": "123456"
  },
  "autoRegister": true,
  "displayName": "onebot:123456"
}
```

也可以写成：

```json
{
  "identityKey": "onebot:123456",
  "autoRegister": true,
  "displayName": "onebot:123456"
}
```

请求体里的 `autoRegister` 不再生效：每个按身份调用的 Integration 接口都以店铺设置的 `autoRegister` 为准（服务端统一覆盖，见 `routes/shops/integration.ts` 的 `botRequest`）。店铺不允许自动建档时，身份不存在会返回 `PLAYER_IDENTITY_NOT_FOUND` 和 HTTP 404；允许时会创建玩家并绑定外部身份，然后继续执行这次动作；如果后台配置了 `registration.defaultPresentId`，新玩家会按该礼物当前有效的内容自动获得资产。未配置、已归档、已过期或找不到的默认礼物只会跳过发放，不会阻断注册；后台手动创建玩家也使用同一规则。

机器人或自助入口请求机器动作时，不需要先查玩家 ID。以 平台用户触发 maimai 投币为例：

```bash
curl -X POST https://prism.example.com/api/v1/shops/:shopCode/integration/players/by-identity/device-actions \
  -H "Authorization: Bearer <integration-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "identity": {"provider":"onebot","subject":"123456"},
    "target": {"kind":"game_machine","ref":"舞萌左机"},
    "action": {
      "type": "coin",
      "payload": {"count":1}
    }
  }'
```

成功时返回：

```json
{
  "action": {
    "id": "command-1",
    "type": "coin",
    "status": "acked",
    "target": {"kind":"game_machine","id":"maimai-dx-1"},
    "executorKind": "hinata_io"
  }
}
```

`coin`、`aime.scan`、`power.on` 和 `power.off` 必须对应玩家已有至少一条 active session；没有入场会返回 `DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION`。Integration 的游戏机目标使用 `target.ref`，按设备 ID、`public_id`、名称或别名匹配，设备必须绑定可用的 HINATA IO 能力，否则返回 `DEVICE_ACTION_UNSUPPORTED`。`status` 为 `acked`（已执行）、`pending`（结果未知，例如网络超时）或 `expired`（执行失败，原因在 `payload.executorFailure.message`）。`aime.scan` 的 payload 只需提供 `provider`（默认 `aime`），后端取该玩家在本店最近用过的卡（加密存放，见 [卡片](occupancy.md#1-卡片)）；指明了 `subject` 时只有这张卡属于该玩家才会使用；没有卡时返回 `SCAN_IDENTITY_NOT_BOUND_TO_PLAYER`。身份不存在且未显式允许注册时仍返回 `PLAYER_IDENTITY_NOT_FOUND`。受信任集成可为开关机请求附加 `staffOverride: true`，后端会将其记录为员工动作；其他动作使用该字段会返回 `INTEGRATION_STAFF_OVERRIDE_ACTION_NOT_ALLOWED`。

## 实时活动推送 (Live Activity)

玩家 App / App Clip 创建实时活动后会拿到一个 per-activity APNs 令牌，并上报到这里，使任意渠道发起的入场或结账都能更新该手机的灵动岛（App 不需要在运行）。这两个接口由 `packages/platform` 直接处理，不进入核心计费域；完整设计与失败处理见 `live-activity-push.md`。

| 请求方法 | 路由路径 | 接口用途 |
| --- | --- | --- |
| `POST` | `/api/v1/shops/:shopCode/player/live-activity/register` | 上报实时活动推送令牌。幂等：令牌轮换后重复上报会就地更新。请求头 `x-prism-client-id` 记为这张卡所在的安装，用来判断入场的那部手机有没有自己建成活动。`bundleId` 仅接受 `moe.neri.hinatago` 与 `moe.neri.hinatago.prism`。 |
| `POST` | `/api/v1/shops/:shopCode/player/live-activity/start-failed` | iOS 拒绝在这部手机上创建这次在店的活动时，App 上报 `{ sessionId, error }`（错误描述最多 500 字）。只记日志，不改任何状态。 |
| `POST` | `/api/v1/shops/:shopCode/player/live-activity/unregister` | 活动结束或账号登出时注销，避免继续推送到已失效的活动。按当前账号隔离，无法操作他人活动。 |
| `GET` | `/api/v1/shops/:shopCode/player/live-activity/bill` | 当前玩家的实时活动摘要：`{ phase, bill, nextCheckAtUnix, startedAtUnix, endedAtUnix }`，无未结账会话时均为 null；全部会话关闭但未付款时 endedAtUnix 为实际结束时间。bill 包含整数分 `amountCents`、`planLabel`、`previousEvent`、`nextEvent`、`asOfUnix`，以及可选的 `billable` / `remainingToCapCents`。事件为 `{ atUnix, label }` 或 null，时间均为 Unix 秒；事件与账单时间轴的事件一致（开始计费、结束计费、切换计费规则、封顶结束、已封顶、新的一天），另加单位收费节点「计费」/「下次计费」；上一事件不随快照刷新改变，详见 live-activity-push.md。 |

注册请求体：

```json
{
  "activityId": "活动 id（iOS Activity.id）",
  "token": "APNs 实时活动令牌（十六进制）",
  "environment": "sandbox | production",
  "bundleId": "moe.neri.hinatago",
  "sessionId": "当前展示的场次 id，可选",
  "attributes": { "shopCode": "a", "shopName": "店铺名", "origin": "https://link.neri.moe" }
}
```

未配置 `APNS_KEY_ID` / `APNS_TEAM_ID` / `APNS_PRIVATE_KEY` 时推送整体退化为 no-op，但注册接口仍正常受理。

## 机台直连 (`/io/ws`)

HINATA IO 机台可以直接连到本平台：`GET /io/ws`，WebSocket 升级请求带 `Authorization: Bearer <deviceToken>`。令牌在设备看板把 HINATA IO 设为直连后签发、只显示一次；令牌无效或设备停用返回 401。平台通过这条连接下发 `SET_CARD`、`KEY_PRESS`，机台回报 `event.cardStateChanged`、`event.cardConsumed`、`event.ledSet`。扫码刷卡在直连机台上会等到游戏取走卡再返回（不等读卡器结果灯），响应的 `card` 字段为 `read`／`not_read`（外部中继为 `sent`）。协议、能力模型和设备日志见 [集成与设备](integrations-and-machines.md)。

机台回报的卡片事件不保存卡号：平台认出卡主人后记在事件的玩家上，日志里只留卡类型和来源。账号级卡片管理使用 `/api/v1/cards`（`GET` 列出卡片、`POST /api/v1/cards/sync` 同步 MuNET 卡片、`DELETE /api/v1/cards/:id` 删除卡片；手动输入卡号新增卡片的 `POST /api/v1/cards` 已关闭，返回 `410 MANUAL_CARD_ADD_DISABLED`，提示前往 MuNET（页面内附直达 `https://portal.mumur.net` 按钮）添加或使用店内读卡器添加）。扫码页可以在直连机台的读卡器上添加卡片：`POST /api/v1/devices/session/cards/capture`（`{ticket, location?}`）打开 60 秒的窗口，`GET /api/v1/devices/session/cards/capture/:id?ticket=` 读取结果（`waiting`、`added`、`bound`、`exists`、`taken`、`unsupported`、`expired`）。扫码确认页（`state.gate` 为 `entry`）的 `state.billing.rules.caps` 给出未结账账单到现在的金额 `unsettled`、每个方案当前时段的封顶（封顶为 0 的时段不封顶，不列出）和包含这些方案的跨方案封顶，各带 `priceCap` 与此前已计的 `paidBefore`，见 [资源与资源组](resources.md)。资源的 `capacity`（容量）与 `occupancyMinutes`（占用时长）在商户资源接口里读写；桌游桌的开桌人数就是 `capacity`（2–8，否则 `TABLE_CAPACITY_INVALID`；有人在座时修改返回 `TABLE_IN_USE`），`table` 能力的配置包含 `pricingConfigIds` 与 `startWhen`；当前占用 `GET /api/v1/merchant/machines/occupancy?shopId=`，占用记录 `GET /api/v1/merchant/machines/:id/occupancy`。见 [卡片、占用与查人](occupancy.md)。

原先只在本地 Bun 服务端提供的 `GET /rpc/machine/ws`（`hello`/`ack`/`ping` 协议、`machine_ws` 执行器）已移除。

### 店家手动绑定玩家账号

`POST /api/v1/shops/:shopCode/staff/platform-binding/confirm` 与 `integration/platform-binding/confirm` 接收 `{ code, provider, subject, displayName? }`，分别由拥有该店玩家管理权限的负责人/管理员或店铺 Bot 调用；Bot 命令 `/bind` 也会将发送者昵称（`displayName` / `nickname`）与当前群名片（`groupCard`）一并记录到对应身份的 `player_identities.names_json`（`players` 表不再保存静态 `display_name` 列，所有名称均按规则实时引用）。验证码通过 `POST /api/v1/shops/:shopCode/platform-binding` 生成，五分钟有效、按店铺隔离、成功绑定时在事务内单次消费；绑定冲突不会消费验证码。`GET` 同一路径返回 `{ bindings: [{ playerId, provider, subject, displayName?, names?, verifiedAt }] }`，按 `provider, subject` 排序；玩家端右上角账号菜单「身份」只读展示当前全部已绑定身份，玩家不能在此自行追加绑定；新增身份由店员在玩家资料「身份与状态」中处理。

同一网页账号在同店可绑定多个平台，也可在同一平台绑定多个身份（如多个 `onebot` 账号），均指向同一个玩家和钱包；不同平台的同名用户 ID 不合并。玩家档案的全部身份只保存在 `player_identities`：网页账号与档案的关联就是档案上的一条 `web-account` 身份（`subject` 为账号用户 ID；部分唯一索引 `player_identities_one_account` 保证一个档案最多一个账号，主键保证一个账号在同店只属于一个档案），档案上除 `web-account`、`aime` 与 `cashier`（前台卡片建档）以外的身份即该账号的平台身份（`GET platform-binding` 返回的列表与 `identityBindingRequired` 判断都由此推出）。迁移 `0063_identities_in_player_identities.sql` 把原 `shop_player_accounts`（以其为准）与 `shop_platform_bindings` 并入 `player_identities` 后删除这两张表；迁移期间临时移除并恢复 `player_identities` 的导出锁触发器，避免正在导出的店铺被跳过，并重建不再引用旧表的 `auth_identities` 导出锁触发器。同一 `(provider, subject)` 在同店只能属于一个玩家档案，已归属其他账号的档案不能被认领，已有不同玩家档案不自动合并；店员在玩家资料「身份与状态」中删除某个平台身份后，该身份立即从玩家账号移除，并可被其他账号重新绑定。管理员可创建新档案，Bot 自助绑定遵循 `autoRegister`。后台入口为「玩家 → 绑定账号」。

### 店铺绑定要求与身份转换

新店铺（无论是否启用计费）创建时写入 `identityBindingRequired: true`、`autoRegister: true`：要求绑定平台身份，第一次通过 Bot 绑定时自动建档。`autoRegister` 只影响 Bot 绑定（`/bind`）与非 QQ 官方机器人 Bot 命令的建档；**QQ 官方机器人（`qqbot`）收到未绑定玩家的日常命令时不会直接创建空档案**，而是返回网页自助绑定链接（`/t/:shopCode`）和 `/bind 绑定码` 引导，仅当玩家前往网页生成绑定码并在群内 `/bind` 且对应网页账号尚未在本店建档时才在 `autoRegister` 允许下创建新档案（若网页账号在本店已有档案则直接把 `qqbot` 挂回原档案）。不要求绑定时，网页账号第一次进店总会自动建档。

店铺负责人还可在「设置 → 玩家与身份」中配置**必绑平台身份规则**（存储在 `app_settings` 键 `player.binding_policy`，形状为 `{ providers: string[], mode: "any" | "all" }`，默认 `{ providers: [], mode: "any" }`）：
- `GET /api/v1/shops/:shopCode`（`shop.*`）与 `GET/PUT /api/v1/shops/:shopCode/settings` 返回 `requiredBindingProviders` 与 `requiredBindingMode`（`settings` 同时返回由店铺 Bot 配置和现有 `player_identities` 自动发现的 `availableBindingProviders`）；`PUT /settings` 接收并校验可选的 `requiredBindingProviders`（非系统平台标识数组，最多 20 项，包含 `web-account`/`aime`/`cashier` 或非法标识返回 `400 INVALID_BINDING_PROVIDER`）与 `requiredBindingMode`（`"any" | "all"`）。
- `requiredBindingProviders` 为空时与原逻辑一致（绑定任意非系统平台身份即可）；非空时仅在 `identityBindingRequired: true` 生效，`mode: "any"` 要求至少绑定其中之一，`mode: "all"` 要求全部绑定。修改规则不删除历史身份；未满足新规则的已有玩家在下次扫码、进入店铺主页或调取玩家/账号面板接口时触发 `PLATFORM_BINDING_REQUIRED`，沿用标准「绑定身份」页面并显示店铺当前 `botContact` 完成绑定。
- 启用 `identityBindingRequired` 且 `requiredBindingProviders` 非空时，Bot 确认接口（`integration/platform-binding/confirm` 与 Bot `/bind`）若收到不在 `requiredBindingProviders` 内的平台，返回 `403 BINDING_PROVIDER_NOT_ALLOWED` 且**不消费绑定码**；`mode: "all"` 下若玩家重复提交已绑定平台而仍缺少其他平台，返回 `409 BINDING_PROVIDER_ALREADY_BOUND`（同样不消费绑定码）。店员接口 `staff/platform-binding/confirm` 不受此限制。

`settings.botContact` 是玩家绑定身份时看到的**绑定提示**（最多 500 字）：逐行显示，包含 `{code}` 的那一行替换为绑定码并作为可复制的命令；为空时客户端显示「向店铺 Bot 发送 bind 绑定码」（Koishi 插件的绑定命令是 `bind`，旧命令 `prism.bind` 仍可用）。旧数据里不含 `{code}` 的联系文字照常保存与显示（客户端在其后补上标准命令）；修改为新的非空内容时必须包含 `{code}`，否则返回 `400 BINDING_PROMPT_CODE_REQUIRED`。`POST /api/v1/shops/:shopCode/platform-binding` 的响应除 `botContact`（供旧版 App Clip 自行渲染）外，同时返回服务端按请求语言渲染好的 `lines`（`[{ text, command }]`），网页和当前 App Clip 直接渲染 `lines`。

仅店主可以调用 `POST /api/v1/shops/:shopCode/identity-conversion/preview`，输入 `{ sourceProvider, targetProvider }`。返回玩家数、身份数、网页绑定数、样例、冲突和数据 `fingerprint`。`apply` 接收同样标识及预览的 `fingerprint`、UUID `operationId`，检查预览未过期且无冲突后，在一笔 D1 事务内转换身份表和绑定表，保留身份值、玩家 ID、余额、会话及账单。相同玩家已拥有相同目标身份时去重，同一用户在目标平台拥有其他身份不再视为冲突；其他玩家／账号占用同一目标 `(targetProvider, subject)` 的冲突阻止整批写入。重复操作编号返回原结果，数据变化必须重新预览。

`0030_platform_identity_bindings.sql` 只升级绑定结构，保留历史 `qq` 标识。需要适配 OneBot 的店家可以在「设置 → 玩家与身份 → 平台身份转换」主动执行 `qq → onebot`。升级不会自动改标识，也不会跨店合并。

### 实时活动按会话恢复

`GET /api/v1/shops/:shopCode/player/live-activity/bill?sessionId=...` 校验该会话属于当前店铺与玩家。未付款时返回当前统一账单，`phase: active`；已付款时只读取该会话关联的已保存 checkout，返回 `phase: ended`、最终金额及实际会话开始/结束时间，不会混入下一次入场。找不到会话返回 404，已付款但结算记录不完整返回 409，客户端应保留活动重试。省略 sessionId 时仍返回当前未结账摘要，无账单时各字段为 null。

结算单查询（latest 和按 checkoutId 查询）现在附带 `settlements: [{ settlement: { sessionId, startedAt, endedAt } }]`，与结账确认响应中的会话字段一致。客户端可复用已取得的结算单结束匹配的活动，只有缺少匹配且完整的数据时才调用按会话恢复接口。历史账单仍可解码，缺失结束时间时不猜测。

## React 前台收银

前台收银默认关闭，负责人通过店铺设置的 `cashierEnabled` 开关手动启用，启用后读卡与收款合并在 React「在店」页面。存在未付款前台计时时不能关闭。低安全模式卡片档案使用 `/api/v1/shops/:shopCode/cashier/*`，仅由店铺 owner/manager 操作，不要求玩家账号或平台身份，不保存资产。登记、入场与现场收款结账使用 UUID `operationId` 保证重试不重复处理。完整接口、预览时刻结账规则及权限见 [前台收银](cashier.md)。


## React 店铺计费初始化

默认资源组还没有方案的店铺可由 owner 调用 `POST /api/v1/shops/:shopCode/billing/setup`，提交一个 `billing.enabled` 事件，一次原子写入余额资产、标准入场方案和默认资源组的方案（快速创建计费）。请求带收费标准、可选的 `cashierEnabled` 和 UUID `operationId`，重试不会重复创建规则。新建店铺的 `billingSetup.createBotToken` 默认为 `false`，只有显式选择才创建 Bot 凭据；`billingSetup.cashierEnabled`（默认 `false`）为 `true` 时同时开启前台收银；`billingSetup.autoRegister` 默认 `true`；选定计费方案的校验不要求 Bot 凭据。向导操作、完整参数及数据保留策略见[店铺计费初始化](billing-setup.md)。

设备状态接口的身份门控统一为 `gate: "binding"`，业务错误为 `PLATFORM_BINDING_REQUIRED`。React 与 Koishi 已同步采用新契约；其他调用旧 `qq-binding` 或旧门控名的客户端需一起更新。

## 时间序列化与展示

店主或平台管理员通过 `PATCH /api/v1/merchant/shops/:id` 设置店铺时区。店铺列表、详情和更新结果的 `timeZone` 为生效时区，`timeZoneOverride` 为手动选择的时区，自动模式下为 `null`。新建店铺默认自动识别。

| 请求中的 `timeZoneOverride` | 保存结果 |
| --- | --- |
| 支持的 IANA 名称或 `UTC` | 开启手动模式。无效时区或纯数字偏移返回 422，整次更新不生效 |
| `null` | 关闭手动模式，按本次保存后的坐标重新计算 |
| 省略 | 保留原模式，只有自动模式随坐标更新。直接提交 `timeZone` 无效 |

同一店铺的资料更新和备份恢复共用一把店铺资料锁。更新请求取得锁后读取最新资料，再合并本次提交的字段。等待约 2 秒仍无法取得资料锁时，接口返回 HTTP 409 `OPERATION_IN_PROGRESS`，本次未写入，可稍后重试。

店铺事件时间使用带店铺偏移的 ISO 8601，例如 `2026-10-03T10:08:00.123+08:00`。内部存储及规则继续为 UTC，响应转换不重算账单。商户／Bot 显示店铺时间；玩家的个人事件显示设备时区，营业规则显示店铺时区。字段范围、兼容标签及夏令时约定见 [客户端时间约定](client-time-contract.md)。

### 平台管理员删除账号

React `/admin` 账号管理页提供删除入口。`DELETE /api/v1/admin/users/:userId` 仅接受平台管理员 Cookie 会话，成功返回 `{ data: { ok: true } }`。删除 PRiSM 登录账号及其凭据、卡片和网页店铺关联后，同一个 MuNET 身份再次登录会按新用户注册。店铺、店内玩家、余额和账单保留，必要时由当前管理员接管无人负责的店铺。不能删除当前登录账号，清理与负责人调整在同一笔 D1 事务内完成；详见 [删除测试账号](admin-account-deletion.md)。

### 店铺 JSON 数据备份与迁移

店主可以使用 `/api/v1/shops/:shopCode/data/export` 下载原始 JSON 文件，大文件通过 `data/exports` 任务分页下载，通过 `data/imports` 分片上传、检查并原子恢复。当前导出 v9 文件，导入支持 v1–v9。此附件保留数据库原始 UTC 时间、整数货币和历史计费版本，不进行展示时区转换。范围、权限、格式、限制及跨环境迁移注意事项见 [店铺数据导入导出](shop-data-transfer.md)。

### 店铺只读导出及月度额度

导出期间锁定该店铺业务写入，直接分页读取原表，不在 D1 保存导出内容。仅保存锁、游标和月度次数元数据；完成／取消解锁，断线至多 5 分钟解锁，任务最长 2 小时。每店按店铺时区自然月默认导出一次、导入一次，两个额度独立。v2 从开始导出／上传时扣除，任务内导入重试不重复计数；旧版下载和整文件导入亦受额度限制。

`GET /api/v1/shops/:shopCode/data/export-status` 返回 `{ month, timeZone, allowance, used, remaining, locked, importAllowance, importUsed, importRemaining }`。平台管理员可 `GET/PUT /api/v1/admin/shops/:shopCode/transfer-allowance`；PUT 以 `{ extra, importExtra }` 设置当月额外次数，范围均为整数 0–100，幂等设置。超额返回 429 `EXPORT_MONTHLY_LIMIT` / `IMPORT_MONTHLY_LIMIT`，锁店业务返回 423 `SHOP_EXPORT_LOCKED`。导出游标仅接受当前进度，无法反复读取已完成页面或跳页。完整策略见 [shop-data-transfer.md](shop-data-transfer.md)。

营业记录完整账单、归档元数据及恢复规则见 [营业记录归档与账单详情](./merchant-report-archive.md)。旧 `reports/settlements` 隐藏已归档账单，`reports/players` 营业额排除归档金额，其他活动统计不变。

## Web 只读计费输入

统一平台为玩家、员工与前台档案提供 `GET .../billing-inputs`，返回 `{ playerId, billingSnapshot }`。Web 用同一计费引擎在浏览器 Worker 内生成账单预览，最终确认仍由后端核算。玩家只能读取自己的输入；员工读取按店铺隔离；前台入口要求可写员工和前台模式。公共店铺元数据的 `?pricing=raw` 返回完整规则及 `pricingSchedule.clientCalculation: true`，供浏览器计算当天规则。旧预估 API 保持兼容；详情见[Web 计费计算与只读输入](browser-billing-previews.md)。

## 店铺位置校验设置保存

`PUT /api/v1/shops/:shopCode/settings` 中显式提供的 `locationEnabled` 优先于同时提交的旧字段 `checkinGeo` / `checkoutGeo` / `machineGeo`，统一更新三项存储值。前端读取设置后合并提交时，旧别名不会覆盖用户刚修改的总开关；响应返回解析后的开关值。省略总开关的旧客户端仍可提交旧字段。租户读取时继续将旧位置标志按 OR 归一化为统一策略。

仅修改位置或身份等设置，不要求已有计费配置重新通过校验；启用计费、启用收银或更改入场方案仍需配置有效，否则返回 `409 BILLING_CONFIGURATION_REQUIRED`。店主权限、未结账时禁止关闭计费／收银等限制继续生效。

历史页玩家筛选：`GET /api/v1/shops/:shopCode/staff/reports/player-options` 返回 `{ players: [{ id, displayName, isStaff }] }`，需员工只读权限。`reports/analytics?source=1`、`reports/checkouts` 接受 `excludePlayers=<JSON string array>`（最多 2000 个非空玩家编号）；过滤在分页前执行，缺省不排除，非法参数为 400 `INVALID_REPORT_FILTER`。事实结果返回 `source.excludedPlayerIds`，前端用来避免切换筛选期间展示旧数据。

持久统计排除：`GET/PUT staff/players/:playerId/report-settings` 读取/修改本店玩家 `{ excluded: boolean }`（PUT 需管理权限）；当前店主和店员自动排除。`GET staff/reports/exclusions` 返回 `{ excludedPlayerIds }`。`reports/analytics?source=1` 自动排除持久名单；`reports/checkouts?archive=active` 为默认（未归档且未被排除），`archive=all` 和 `archive=archived` 包含被排除玩家。

## 玩家选项与隐私模式

- **统一选项注册表（`@prism/core` `playerOptionsRegistry`）**：每个玩家选项声明 `playerVisible: boolean`：
  - `excludeFromReports`（「排除经营统计」，迁移 `0059`）：`playerVisible: false`，仅限店员端读取与修改；玩家接口读取或修改均返回 `403 PLAYER_OPTION_FORBIDDEN`。
  - `privacyMode`（「隐私模式」，迁移 `0066_player_privacy_mode.sql`）：`playerVisible: true`，仅在店铺设置开启 `privacyModeEnabled` 时对玩家可见并可编辑。
- **店铺开关**：`privacyModeEnabled` 默认 `false`（存储在 `app_settings` 键 `player.privacy`），通过 `GET /api/v1/shops/:shopCode` 公开返回 `shop.privacyModeEnabled`，并通过 `GET/PUT settings` 及 `staff/settings` 读写（需管理权限）。
- **玩家接口与服务端驱动面板**：
  - `GET /api/v1/shops/:shopCode/player/options`：仅返回当前对玩家可见的选项键值（`{ options }`）；店铺关闭隐私模式时返回 `{ options: {} }`。
  - `GET /api/v1/shops/:shopCode/player/options/:key`、`PUT/PATCH /api/v1/shops/:shopCode/player/options`：校验选项必须存在且 `playerVisible: true`，否则拒绝（`excludeFromReports` 返回 `403 PLAYER_OPTION_FORBIDDEN`；店铺关闭隐私模式时写 `privacyMode` 返回 `403 PRIVACY_MODE_DISABLED`；无效键名或非布尔值返回 `400`）。
  - 服务端驱动页 `GET /api/v1/shops/:shopCode/player/page` 在店铺关闭 `privacyModeEnabled`（即 0 个玩家可见选项）时不向 `accountMenu.tabs` 下发 `options` 页签，菜单隐藏「选项」入口；且 `view=options` 也不返回 `privacyMode` 开关块。店铺开启隐私模式时下发 `options` 页签与开关，并通过 `POST /player/action`（`action: "options.save"`）保存。
- **店员接口**：`GET/PUT /api/v1/shops/:shopCode/staff/players/:playerId/options` 统一返回和更新 `{ options: { excludeFromReports, privacyMode }, meta: { isStaff, privacyModeEnabled } }`（原 `staff/players/:playerId/report-settings` 兼容保留）。
- **数据备份**：v1 与当前版本备份导出与导入保留 `players.privacy_mode` 与 `app_settings` 中的 `player.privacy`；导入缺少 `privacy_mode` 的旧备份时默认回退为 `0`。

玩家提示扩展支持 `presentation=page` 替换操作区，`fieldId` 标识校验对应字段，Alert 的 `actions.kind` 支持 `refresh`（只读刷新）及 `settings`（平台支持时打开应用权限设置）。详见玩家扫码页文档。

内部的 `DEVICE_RESULT_UNKNOWN`、`OPERATION_PENDING`、`OPERATION_IN_PROGRESS` 和 `COIN_UNKNOWN` 保留错误码供重试与诊断，玩家提示为 `display=none`。兑换码格式校验的玩家文案统一为“兑换码无效”，不暴露接口格式约束。
## MCP

店家 MCP 使用统一入口 `/mcp` 与独立 OAuth 授权码、PKCE S256：用户在 OAuth 确认页可勾选 1 家或多家名下店铺并细粒度选择 10 项权限分类（基础入口 `list_authorized_shops` + 5 项只读/自管理权限覆盖 40 个基础工具，5 项写入/设备控制权限配合 `get_operation_status` 额外提供 52 个工具，共 92 个工具；单店会话可省略工具中的 `shopCode` 默认作用于该店，多店会话必须传入 `shopCode` 并由目标店铺实时核验员工角色），复用既有商家 API、角色和幂等记录。支持动态客户端注册、资源发现（`/.well-known/oauth-protected-resource/mcp` 与 `/.well-known/oauth-protected-resource`）、带风险提示与店铺/权限筛选的双语授权确认 UI、刷新令牌轮换及重放检测撤销；登录用户可在账号页（`/settings`）通过 `/api/v1/account/oauth-authorizations*` 管理活跃/历史 OAuth 会话、在线调整授权店铺或权限范围并随时撤销。接入流程、权限分类和有效期见 [MCP 接入](mcp.md)。

## TTLock 商户远程管理

`GET/POST /api/v1/merchant/machines/:id/door/management` 为当前门锁提供白名单操作目录和执行接口，详见 [TTLock 后台远程管理](ttlock-remote-management.md)。所有管理权限、凭据所属门锁、重试摘要和敏感参数处理均由服务端校验；不新增玩家页入口。

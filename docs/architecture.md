# PRiSM Next 系统架构设计

## 设计方向

PRiSM Next 是一款单店、可自托管的场馆运营核心系统。系统支持将 Cloudflare 部署与本地化部署作为一等公民，但领域模型必须保持纯粹，不依赖于任何特定的运行环境。

## 模块与包边界

- `packages/core`：纯粹的 TypeScript 领域逻辑。禁止在此引入 Hono、数据库客户端、Cloudflare 绑定、Koishi API、文件系统访问或网络请求。
  - `assets`：资产定义、计费效果、资产持有量、合并赠送策略，以及事件与其副作用（`shop-events.ts`）。
  - `session`：活跃/已关闭场次的生命周期。
  - `settlement`：费用项收集、资产效果调整、货币扣减和结算输出。
  - `pricing-config`：持久化计费配置模型、基本校验以及配置到计费提供商的构建器。
  - `pricing-time`：默认时间计费和优先级时间计费规则。
  - `redeem`：礼物兑换规则与礼物赠送。
  - `device-command`：设备动作授权、设施/游戏机器目标分类、执行器选择、投币冷却、响应确认（ACK）和过期状态流转。
  - `bot-message`：平台写给 Bot 说的话的格式（文字片段和玩家片段，玩家由 Bot 按聊天平台称呼），播报和各命令的回复（服务端 `resources/bot-replies.ts`，命令在 `resources/bot-commands.ts`）都用它。
  - `shop-announcements`：自描述的店内事件与 Bot 播报注册表（每个事件就地声明标签 `tags`、类型 `attempt`/`fact`/`notice`、可读名称 `label`、默认文案 `text`、参数定义与提取器 `params` 及事件匹配规则 `match`），自动派生模板列表 `botAnnouncementTemplates`、`announcementTags` 与操作记录兜底标签 `announcementEventLabels`，服务端、操作历史和 Bot 后台面板都直接消费这一处。分类只使用 `tags`，不再导出 `AnnouncementTopic` / `announcementTopics` 或在事件上保留 `topic`；预览样例 `announcementSamplesOf(key)` 只从该事件合并后的参数声明派生，未知事件返回空对象，不再维护全局 `announcementSamples` 字典。
  - `storage-ports`：场次、资产、礼物领取记录、结算、设备命令、玩家和计费配置的仓储契约（Repository Ports）。
- `packages/storage-sql`：兼容 SQLite/D1 的 DDL、写仓储和 SQL 读模型。需要聚合多张表的列表由这里用单条关联查询完成，再调用 core 的统一领域判断；运行时适配器仅提供 SQL 执行器。
- `packages/page-protocol`：扫码页的区块类型、容器遍历与表单规则，服务端与网页共用同一份定义，不依赖任何运行时。见 [扫码页](player-page.md)。
- `packages/adapter-sqlite`：本地部署下的 Bun SQLite 执行器包装。
- `packages/adapter-d1`：Cloudflare Worker 部署下的 D1 执行器包装。
- `packages/server`：统一合并的 PRiSM 服务端包，收拢原 `platform`、`runtime` 与 `server-hono` 的服务端能力。
  - `src/bindings.ts`：Hono 上下文核心类型定义（`AppBindings`、`Env`、`Variables`、`TenantShop`、`AuthUser`、`PrismAppDependencies`）。
  - `src/middleware`：核心中间件集合。
    - `auth.ts`：统一身份认证与会话中间件（Bearer token / Cookie 会话提取、`attachUser`、`requireUser`、`optionalUser`、`requireAdmin`、`staffPrincipal` 权限解析与店铺员工账户自举）。
    - `tenant.ts`：多租户店铺解析与依赖注入中间件（根据 `:shopCode` 从数据库解析店铺，自动组装并内存缓存店铺级应用依赖 `PrismAppDependencies`，注入 `c.set("shop", shop)` 和 `c.set("deps", deps)`，并注入时区 `responseTimeZone`）。
    - `cors.ts`：安全 CORS 中间件（严格校验 `APP_ORIGIN` 与 `EXTRA_ALLOWED_ORIGINS`，禁止在携带凭据时反射未受信任的任意 Origin，拦截未授权来源的状态变更请求）。
    - `rate-limit.ts`：限流中间件（优先调用 Cloudflare Worker 原生 `RATE_LIMIT_*` 绑定，本地或单机环境平滑降级至内存滑动窗口限流）。
    - `geo.ts`：地理围栏校验与店铺距离计算（基于 Haversine 公式与精度限制进行进出店及设备操作的围栏校验）。
    - `response-time.ts`：API 响应时间投影与格式包装中间件（拦截 `/api/v1/*` 响应，自动将 UTC 瞬时时间戳按店铺当地时区转换为带偏移量的时间字符串并包装统一 JSON 响应）。
  - `src/routes`：服务端 REST API 路由分层。
    - `platform/`：平台级路由（`auth.ts`, `passkeys.ts`, `user.ts`, `shops.ts`），处理平台登录、Passkey 凭据与店铺生命周期。
    - `system/`：系统探针路由（`health.ts`, `version.ts`）。
    - `web-assets.ts`：静态前端 SPA 资源代理与维护期拦截。
    - `shops/`：多租户店铺级业务路由（`player.ts`, `staff.ts`, `integration.ts`, `pricing.ts`, `assets.ts`, `cashier.ts`, `redeem.ts`）。依托 `tenantMiddleware` 依赖注入直接调用应用层服务，彻底废除了旧版的虚拟 HTTP 请求转发（`createPrismApp().fetch()`）。
  - `src/devices`：设备模型。`capabilities.ts` 是能力目录（电源、HINATA IO、门锁、麻将：配置校验、动作、设备回报、状态权威），`device.ts` 读取设备及其能力，`configure.ts` 写能力，`bus.ts` 是记录动作、回报与状态的唯一入口，`runtime.ts` 把动作接到硬件驱动，`actions.ts` 实现 Bot／员工／integration 的设备动作，`cabinet.ts` 从机台账本的两次快照推出投币、扣币与清零，并按账本判断投币上限，`legacy-registries.ts` 把旧版店铺设置里的设备注册表转成设备，`legacy-views.ts` 提供旧的设备状态与机台连接视图。详见 [集成与设备](integrations-and-machines.md)。
  - `src/events`：事件分发。设备 bus 写入的每条事件按事件名交给订阅者：`dispatcher.ts` 是分发器（`inline` 逐条听、在回答前跑完并可发出派生事件，`after` 在其后一起听），`subscribers.ts` 是写在代码里的订阅表：占用判定、Bot 播报、关机后通知 Hub、设备活动后重算闲置、账单变动后的页面与 Live Activity、店铺规则变动后的全店页面；`shop-facts.ts` 把入场、结账、调余额、订单、玩家资格和店铺规则的变动从店铺服务的返回值发布成事件，并记下来源。玩家的页面和手机只由这些事件通知。详见 [集成与设备](integrations-and-machines.md) 的「动作、副作用与事件」。
  - `src/hardware`：硬件驱动，只负责与设备通信：HINATA IO 外部中继（`hinata.ts`，PBKDF2/AES-GCM）、直连中继协议（`aimeio-relay.ts`）、TTLock 云 API（`ttlock.ts`）、Home Assistant（`home-assistant.ts`）。
  - `src/gateway` 与 `src/durable-objects/machine-relay.ts`：机台直连 `/io/ws`。网关在握手前按设备令牌鉴权并解析通道，`MachineRelay` Durable Object 持有机台连接并把回报交给设备 bus。
  - `src/app.ts` 与 `src/worker.ts`：顶层 Hono 应用装配工厂（`createApp()` / `app`）与 Cloudflare Worker 入口点。整合 CORS、响应耗时、静态资源兜底代理（`serveWebAssets`）、领域错误分发转换、多租户及遗留路由挂载；Worker 入口导出 `fetch`、`scheduled` 定时任务处理器与 `LiveBilling` Durable Object。
  - `src/durable-objects`：Apple Live Activity 实时活动与实时计费状态机。包含 `LiveBilling` Cloudflare Durable Object（支持闹钟定时唤醒与自适应指数退避重试）、实时账单增量计算（`live-activity-billing.ts`）以及 Apple APNs 推送协议与令牌校验实现（`live-activity-push.ts`）。
  - `src/deployment-gate.ts`：零停机部署栅栏门控。拦截 `/__prism_deploy` 部署动作与检查请求，执行维护窗口隔离、SQL schema 锁检查与 D1 状态围栏。
  - `src/tasks/cron-handlers.ts`：后台定时任务处理模块。实现 `purgeExpiredPlatformState`，按批次（每次最多 500 条）安全清理过期的临时验证凭据与已注销的平台状态，并删除保存满 30 天的失败购买凭证图片。
  - `src/migrations/shop-time-zone-migration.ts`：店铺位置 IANA 时区幂等迁移脚本，基于经纬度地理编码解析缺失的时区配置并批量入库。
  - `src/local-server.ts` 与 `src/serve.ts`：本地 Bun 原生运行入口与独立服务端运行时。实现 `createD1DatabaseFromSqlite` 将 `bun:sqlite` 封装为 `D1DatabaseLike` 适配器；实现 `initializeLocalDatabase` 自动初始化 `@prism/storage-sql` 与平台表结构并配置默认管理用户与店铺计费；通过 `createLocalServer` 启动 `Bun.serve`，支持离线单店开发调试与 HTTP 请求处理（机台直连 `/io/ws` 依赖 Durable Object，只在 Worker／`wrangler dev` 下可用）。
- `packages/application`：用例编排与跨适配器契约层。结合核心领域规则与仓储端口编排结算、员工现场操作和统一资产效果（设备动作的端口定义在这里，实现在 `packages/server/src/devices`）；查询 DTO 与插件目录契约也定义在这里，避免内层依赖 Hono。`available-assets` 和 SQL 读模型都必须调用 core 的 `evaluateAssetHoldingAvailability`，不得重复实现可用性判断。
- 架构统一注记：原 `packages/server-hono`、`packages/runtime` 与 `packages/platform` 已在 2026-10-08 架构重构中彻底合并为单一的 `packages/server`；原虚拟 HTTP 请求转发（`createPrismApp().fetch()`）已完全消除，由 `tenantMiddleware` 直接提供原生依赖注入。
- `packages/prism-web`：唯一的 React 管理与玩家客户端。管理入口为 `/merchant/:shopCode`，负责现场运营、计费、资产、报表、设备、成员和设置；玩家入口负责设备扫码与店铺账单。
- React 时间显示使用店铺的 IANA 时区（默认按位置识别，可手动指定），通过 `Intl`、`ui/bill-time.ts` 和计费时钟转换处理 UTC 时间戳及规则。报表查询把店铺日期范围转换为 UTC，不依赖浏览器自身时区。
- Staff Web 的权限门控与后端角色一致：viewer 保留查询、筛选、刷新、复制和审计详情能力，但现场结账、玩家修改、资产/计费配置和设备命令等写入口不可用；manager/owner 可以执行普通业务写入，员工账号与接入密钥管理仅 owner 可用，其他角色不会请求对应 owner-only 接口。退出登录会撤销持久化管理员会话，不只清理浏览器本地 Token。
- `packages/koishi-plugin`（git 子模块，独立仓库 `koishi-plugin-prism`）：直接调用 Integration HTTP API 的 Koishi 机器人插件。
- `clients/hinata_go`（git 子模块，独立仓库 `Project-HINATA/hinata_go`）：原生移动端与 iOS PRiSM Link App Clip 客户端（含 `ios/PrismClip` 与 `ios/PrismCore`）。
- `clients/hinata-io`（git 子模块，独立仓库 `nerimoe/hinata-io`）：机台 HINATA IO 客户端（读卡中继、按键投币、机台状态监控与 Home Assistant 监听）。

## 接入身份模型

当前持久化 API Token 只分为两类：

- `integration`：机器人、Koishi/AstrBot 或店内自有入口服务使用。它代表受信任的店内入口，后续通过结构化外部身份（如 `provider=onebot, subject=123456`）发起玩家相关动作。
- `machine`：旧版机器软件令牌。原来用于本地服务端的 `/rpc/machine/ws`，该通道已移除，此类令牌不再有用途；HINATA IO 机台改用设备看板签发的设备令牌连接 `/io/ws`。

员工后台不再创建 `player`、`bot` 或 `agent` API Token。玩家 Web 入口使用绑定到单个玩家的 player session；机器侧也使用 `machine` 语言，避免把 Home Assistant 设施控制和游戏机软件能力混在一个「Agent」概念里。

玩家与员工 Web 使用平台账号会话；玩家业务按 `/api/v1/shops/:shopCode/player/*` 隔离，员工按 `/api/v1/shops/:shopCode/staff/*` 隔离。单店自动租户回退、根路径 API 与 RPC 转发已移除。

## 核心原则

**插件只能提议领域事实，不能直接修改状态。**

当前实现：

- 计费插件返回 `ChargeItem[]`。
- 核心结算系统汇总费用项。
- 核心结算系统扣减货币类的 `AssetHolding` 记录。
- 核心结算系统输出 `AssetLedgerEntry[]`。

通过这种设计，时间计费、套餐计费、人工费用、优惠券、月卡以及未来非时间类的商品，都能统一通过一套资产持有与事件副作用机制进行集成结算。统一结账响应同时提供 `checkoutAdjustments` 和 `pricingCapAdjustments`：前者表示不属于单一 session 的整单优惠或人工调整，后者表示全局封顶的计价结果；兼容用的 `adjustments` 仍保留合集。展示层不得把两类调整附着到结账锚点 session，也不得把方案内封顶或全局封顶称为优惠。

**运输层关注点不得下沉到核心域。**

APNs 实时活动推送由 `@prism/server` 的 `durable-objects` 模块协调。玩家、员工、机器人操作经路由层处理后通知店铺／玩家对应的 `LiveBilling` Durable Object，麻将与设备操作也通知同一对象。核心域只提供与原计价一致的下一计费／规则边界计算，不依赖 APNs 或 Cloudflare。实时活动令牌与账单摘要接口由 `@prism/server` 处理，设计与失败处理见 `live-activity-push.md`。

## 资产模型

- `PricingEffect`：可复用的资产结算效果，如月卡免时费、固定抵扣券、按比例折扣券。它有自己的生效时间、过期时间、归档状态和可选扩展配置。资产定义通过 `pricingEffectId` 绑定它，而不是把正式结算规则写进资产定义 JSON。扩展配置可限定适用计时名称、计费方案和具体计费规则，使单个玩家的多条平级计时能各自套用正确的优惠或加减价。
- `AssetDefinition`：店铺管理的资产目录项。包含类型（`type`）、代号（`code`）、显示名称、是否可堆叠、可选计费效果绑定，以及资产定义自身的生效/过期时间。
- `AssetHolding`：玩家当前持有的资产。包含数量（`quantity`）及可选的激活时间/过期时间。这是快速查询用的当前状态投影，而非审计源。
- `ShopEvent` 与 `EventEffect`：改变店铺所存数据的一件事（入场、停止计费、上下桌、结账、兑换、充值、小卖铺兑换、员工调整、新玩家赠礼）就是一个事件，它引起的改动是它的副作用。见下文「事件与副作用」。

玩家可见或可消费的当前资产统一使用 `evaluateAssetHoldingAvailability` 解析。只有数量为正、持有记录已生效且未过期、关联资产定义存在且未归档、资产定义已生效且未过期的记录才属于可用资产（「数量为正」按 `money.ts` 的 `isPositiveQuantity` 判定，浮点残渣不算余额）；面向玩家的读取还会排除资产定义元数据中 `hiddenFromPlayer: true` 的项目。应用层的 `AvailableAssetReader` 用于结算、兑换和购买等已取得持有快照的流程；玩家摘要、员工玩家列表的钱包余额与资产列表由 `storage-sql` 用单条关联 SQL 同时读取持有和定义，再调用同一 evaluator。玩家钱包、资产接口和兑换回执默认只返回玩家可见资产；结算和人工扣款会显式请求内部可用资产，以便隐藏的后台计费资产仍能按定义参与结算。结账响应不再让客户端从资产列表推导余额，而是直接返回 `wallet.balanceBefore` 和 `wallet.balanceAfter`；两个值都是经过相同可用性规则后的结算余额，余额为 `0` 也会返回。员工资产审计和历史流水保留原始记录，以免归档或过期后丢失历史；当前 holdings 会附加可用状态和不可用原因，dashboard 默认显示可用记录并允许切换到无效或全部。所有读取均无副作用，不会顺便清理持有记录。
- `AssetLedgerEntry`：领域计算得出的一笔资产变化（资产、`delta`、`reason`）。它不单独存表，作为资产副作用记在事件上。
- `PlayerIdentity`：玩家的外部身份绑定。以 provider（如 聊天平台、Aime 卡）加 subject 唯一键标识，用于第三方登录与遗留数据映射。
- `PlayerSession`：玩家 Web 或自助前台登录后的短期会话。它绑定单个 `playerId`，只存储 token hash，不作为店内机器人或机器软件的长期接入凭证。

系统不单独设立“钱包账户”模型，货币只是一种特殊的资产类型（`type=currency`）。系统内建的账户本位币为 `(type=currency, code=paid)`（充值余额）和 `(type=currency, code=free)`（赠送余额）。OOBE 创建向导会首先初始化这两个资产；商家可以更改其显示文本（如“游戏点数”、“余额”），但底层关联键值保持不变。

金额、余额和资产数量都按 decimal-capable `number` 处理，不要求必须是整数。SQLite/D1 schema 中的资产持有量、结算金额、费用细项、计费历史、计费效果金额和服务项目价格均使用 `REAL` 列声明；API 层接收 JSON number，Staff Web 的金额输入支持小数。时间长度、次数上限、使用次数、优先级等仍保持整数语义。

因为 `REAL` 是二进制浮点，金额和数量**必须**通过 `packages/core/src/money.ts` 的统一入口比较与量化，不能直接写 `quantity > 0`、`amount === 0` 或 `available < amount`。入参在 API 和 application 边界量化到分，使存储里的值规范化。完整规则、已量化的边界、已知残留风险和后续收敛路径见 [money.md](money.md)。

所有资产定义、计费效果、礼物、商品项目及计费配置均采用**归档语义**，不作物理删除。归档可防止历史账单与审计引用失效。系统在写路径中会拒绝授予已归档或不在有效期内的资产定义、拒绝使用已归档资产创建/兑换礼物以及解析已归档配置，但支持在后台进行还原操作。计费配置内已保存的时间规则也按归档处理：员工移除它时会把规则状态改为 `archived`，结算和时间轴会忽略它，但配置 JSON 仍保留规则 ID、价格和日期范围，便于历史账单的 `pricing_history_entries.rule_id` 回查；未保存的草稿时间规则才会物理移除。导入的提供商有效负载可能仍包含退役的时间规则行，以供迁移上下文使用；结算报价、启用配置验证和时间轴渲染会忽略这些退役行。固定收费方案使用 `charge.fixed` 提供商，只参与一次性费用计算，不进入营业时间轴。

新版资产系统不再使用旧版的资产变更日志形状，采用：

- 资产当前持有表（`asset_holdings`），供前端快速读取。
- 事件日志（`shop_events`）：只追加。改变过数据的事件在 `effects_json` 里记下每项改动，没有单独的资产交易表或流水表。

每个资产写入先在 core 中比较变更前后的 holdings，得到只包含新增/变更记录的 `upserts` 和仅包含被移除 ID 的 `deleteIds`，因此一次结账、兑换或人工调整只触及实际变化的 holding。

### 事件与副作用

改动资产、计费场次、桌位和账单的唯一入口是 `ShopEventStore.commit(event, effects)`：事件和它的全部副作用在同一个原子单元里提交（SQLite 事务，D1 batch），要么全部生效要么全部不生效。一次操作牵涉几个玩家时（麻将桌开局会同时改整桌人的计费），SQL 仓储的 `commitAll` 把每人一个事件连同各自的副作用放进同一个原子单元。`AssetRepository`、`SessionRepository`、`SettlementRepository`、`PricingHistoryRepository` 与 `PricingCapHistoryRepository` 都只能读。备份导入和旧系统迁移不是店内发生的事，仍直接写表。

- **事件**说明原因：`name`、玩家、员工、资源、来源（`via`）和 `payload`（买了什么、兑了哪个码、账单、员工填写的原因）。同一件只能发生一次的事使用固定 ID（如 `asset-tx:session.settlement:<会话>`、`self:<请求编号>`、`shop:<请求编号>`；沿用旧资产交易 ID，迁移前后的防重复一致），重复提交会在事件主键上失败。
- **计费场次的事件**：开始了任何场次记 `session.started`，只停不开记 `session.stopped`，`payload.sessionId` 是这次操作针对的那条（开始时是目标方案的场次）；一次切换停掉和开始的全部场次都在同一事件的副作用里。上下桌记 `seat.changed`，结账记 `checkout.settled`。所以哪条场次因为什么开始、停止、付清，都能从事件查到。
- **副作用**是要做的改动，给出要执行的语句和记在事件上的结果（`effects_json`）。提交入口、事件表和历史查询对所有种类一样。每一种副作用在 `core/src/effects/` 里声明一次（见下面「副作用的声明」），缺了声明编译不过。事件上只记简短结果，账单明细、凭证图片等仍在各自的表里。现有这些：

  | 副作用 | 做什么 | 事件上记什么 |
  | --- | --- | --- |
  | `asset` | 改 `asset_holdings` | 每笔变化的资产、`delta`、`reason`（`reason` 只用来区分同一事件里的几笔，如优惠券抵扣与扣余额） |
  | `claim` | 写礼物领取记录（`present_claims`）：谁领了哪个礼物，每人限领按它计算；只有用兑换码领取时才记兑换码，购买等其他方式为空 | 礼物编号与兑换码编号（可空） |
  | `player` | 建玩家（含带赠礼建档与普通建档） | 仅类型 |
  | `player_update` | 改玩家状态、报表排除或隐私模式（`players`） | 实际改动的字段值 |
  | `player_identity` | 为玩家绑定、解绑外部身份，或更新该身份的扁平多作用域名称表（`player_identities.names_json`） | `bind`／`unbind`／`rename`、平台与主体编号（`namesJson` 不记进事件日志） |
  | `payment` | 用掉一笔转账：写入付款订单号查重表，同一笔不能付两次 | 平台与订单号 |
  | `visit` | 停止（只作用于仍在计费的）、开始、标记已付 `sessions`；唯一索引和版本触发器拒绝时整次提交失败 | 每条场次一条：`closed`／`opened`／`paid`、场次与方案编号 |
  | `seat` | 玩家现在坐在哪张桌（`table_seats`），或不再在座 | 现在的桌、离开的桌 |
  | `bill` | 写账单、结算明细、时间线、线下收款和价目与封顶的累计记录 | 账单编号 |
  | `proofs` | 保存一次购买的转账凭证图片 | 订单号与张数 |
  | `player_card` | 在本店绑定一张实体卡（`player_cards`，只存带密钥的哈希和加密后的卡号）。事件名：玩家在读卡器上添加为 `card.bound`（可播报），扫码刷卡时店铺记住卡主为 `card.linked`（只进记录）。店内没有移除卡片的入口，卡片由平台管理：删除账号卡片会撤销它在各店的绑定，一次跨多家店，不记事件。「最后使用时间」从刷卡推算，不记事件 | 卡的编号、类型与来源；不记卡号、哈希和密文 |
  | `cashier_card` | 前台建档时登记用来找到档案的卡（`cashier_profiles`），与建档同一个事件 | 卡类型，不记卡 UID |
  | `binding_code` | 用掉一个平台账号的绑定验证码（`platform_binding_codes`），它不能再绑定别的身份 | 不记验证码及其哈希 |
  | `identity_conversion` | 把一种身份类型整体改成另一种（`player_identities.provider`），归属和聊天昵称不变 | 原类型与新类型 |
  | `staff_access` | 同步一个成员的衍生店员记录（`staff_users`），第一次授予权限时连同账号关联（`shop_staff_accounts`）一起建；细粒度权限真源存放在 `shop_members.permissions_json` | 店员编号、成员名称、改前与改后的衍生角色 |
  | `stock` | 小卖铺计数商品的库存增减（兑换、补货），或设为盘点到的数量／改为不限量（`resource_shop_stock`）；数量不能为负 | 每件商品一条：资源编号、商品编号与名称、增减或设定值 |
  | `receipt_closed` | 账号看过一台小卖铺的兑换小票（`kiosk.receipt.closed` 事件；删除 `resource_shop_receipts` 里那一张） | 资源编号 |
  | `kiosk_cart` | 留下这台小卖铺屏幕上给该账号看的兑换回执 | 资源编号 |
  | `config` | 新增、修改或删除店铺配置的一行，见下面「店铺配置」 | 配置类型、行编号、名称、动作、改了哪些字段（密钥记成 `***`） |
  | `pricing_plan`、`pricing_effect`、`asset_definition`、`present`、`redeem_code` | 新增或修改一条计费方案／计费效果／资产定义／礼物／兑换码（给出改前和改后的对象，只归档或撤销，不删除） | 记成 `config` |
  | `redeem_codes` | 新增一批兑换码；已被占用的码让整次提交失败 | 礼物编号与名称、各兑换码编号，不记兑换码本身 |
  | `app_setting` | 写一项按键名存的店铺设置（`app_settings`） | 记成 `config` |
  | `pricing_schedule` | 调价计划走一步：排定、修改、跟随改动、取消、生效、未能生效（`pricing_changes`） | 计划编号、名称与动作 |

- **店铺配置**：员工在后台改配置也是事件。一次保存是一个事件，它改到的每一行是一个 `config` 副作用（给出改前和改后的行；计费方案和效果给领域对象，写入器转成行）。写入器只写真正变化的列（`storage-sql/src/config-writes.ts`）；比对规则和各类型要说的字段在 `core/src/config-changes.ts`。
  - **没变就没发生**：和库里一样的行不写、不记；整次保存什么都没变，就没有事件。重新提交同样的机台密码或 HA 令牌沿用原密文，也算没变。
  - **还没存过的设置按默认值比**：按键名存的设置在第一次写入前没有行，系统按默认值读它。写入时拿要存的值和这个默认值比（`settingEffect`／`appSettingEffects` 的 `unset`），一样、或只是空白，就不写行、不记事件。设置页整页提交时，没改过的项因此不会出现在记录里。默认值要和读取处一致。`store.proof_verification` 只在配置了大模型时有默认值「开」；没配模型时明确提交的开关照常写下，它决定以后配上模型时是否核验（网页上没配模型时开关不可用，保存收款关键词不提交这一项）。例外：移除大模型时，从没单独存过核验开关的店会写下 `true`，因为删掉模型后默认值会变。库存同理：盘点结果和已记的一样（含本来就不限量时再改为不限量）不记 `stock.adjusted`。
  - **字段名**：记录里显示的每个键都要在 `config-changes.ts` 的 `KEY_LABELS` 有中文名（`core/test/config-changes.test.ts` 按全部声明的键检查）；整项只是一个开关的设置显示为「开关」。
  - **比对以库里的原始行为准**，不用读取时整理过的视图：旧格式的行在下一次保存时改成现在的格式，这也是一次改动。
  - **密钥记成 `***`**：日志里只留有没有值：`空 → ***`（新设）、`*** → ***`（更换）、`*** → 空`（清空），原值写库时就不进事件。早先写下的记录没有这两侧，仍显示「改过」。哪些是密钥由声明决定，不按键名猜：数据库的列在 `core/src/config-changes.ts` 逐列写明 `show` 或 `mask`，JSON 列里的键见下面「副作用的声明」。
  - **值太大时只记字段名**：某个字段改前或改后的值序列化超过 32 000 字符时不存那一侧的值（记 `big`），保证事件行不超出数据库上限。
  - **已接入**（事件能力为 `config`，只进记录、不播报，操作记录里归在「店铺」，不算「设备」）：资源及其能力（含小卖铺商品、Bot 设置、门锁、启动器游戏），资源保存时一起建删的硬件节点、Bot 接入凭据、定位覆盖和 Home Assistant 连接（`resource.created`／`updated`／`deleted`，挂在该资源上；删除的事件不挂资源，只记名称）；资源组（`resource_group.*`）；硬件节点页（`node.*`）；Home Assistant 连接页（`ha_connection.updated`／`deleted`）；计费方案、计费效果与调价计划（`pricing_plan.*`、`pricing_effect.*`、`pricing_change.*`，见 [pricing-changes.md](pricing-changes.md)）；资产定义（`asset_definition.*`，首次安装建的两种余额也是）；礼物与兑换码（`present.*`、`redeem_code.created`／`revoked`；一批兑换码记个数，撤销记打了码的 `…后几位`，兑换码本身按密钥处理）；充值商店页（`gift_store.updated`：上架的商品逐个记增删改，购买渠道、收款码和凭证核验开关按项记）；店铺资料（`shop.updated`：名称、位置、允许距离、封面和随位置变的时区，封面只记改过）；店铺设置页与员工设置接口（`settings.updated`：营业设置、前台收银、定位验证、隐私模式、运营、注册赠礼、通通锁等逐项记）；大模型与付款凭证设置（`model_settings.updated`）、统计设置（`report_settings.updated`）、闲置自动关机（`idle.settings.changed`）、Home Assistant 监听数量（`ha_watchers.updated`）；身份组（`identity_group.*`）；快速启用计费（`billing.enabled`，余额资产、标准入场方案、营业设置、默认资源组和前台资源在一个事件里）；首次安装（`shop.installed`：两种余额和店铺档案、运营设置）；店铺成员（`member.added`／`updated`／`removed`／`permissions_updated`）与衍生店员权限（`member.billing_access_changed`）。「店里至少保留一位负责人」在改动成员的同一次提交里检查：改完没有负责人就整次失败（`LAST_OWNER_REQUIRED`），两个人同时互相撤销也不会都成功。店铺细粒度权限的唯一真源是 `shop_members.role`（`owner`｜`staff`）与 `shop_members.permissions_json`（`@prism/core` 定义的 7 大模块 18 项原子权限及依赖归一化）：`owner` 天然拥有全店权限（含店铺级核心设置与成员管理），`staff` 按所授权限访问对应模块接口；`staff_users` 仅作外键/审计经手人与兼容衍生记录，权限改动时在同一事务里同步更新。移除成员或将 `owner` 降级为 `staff` 时，同一次提交里自动清空其 `permissions_json` 并停用其 `staff_users` 行（`staff_access` 改为无，避免降级店主残留旧写权限）；重新添加的成员默认从「无权限」开始（除非添加时显式指定初始权限）。迁移 `20261201155026` 改正了此前用账号 ID 命名的记录并停用了已移除成员遗留的权限；迁移 `20261201171957` 新增 `shop_members.permissions_json`，清理历史上降级店主残留的 `staff_users.role='owner'`，并将原有活跃 `manager`/`viewer` 成员平滑迁移至对应细粒度权限集合。同一次保存的全部改动在一个事件里原子提交。经手人是保存者的店员身份；平台管理员不在本店任职时记 `user:<账号>`，名字取 `payload.operatorName`。
  - **删除资源**同样是事件：能力、资源行、自带节点逐行记录；随它一起删掉的上机票据、设备状态、库存和兑换小票不单独记。
  - **不记事件、直接写表的**：建店时铺下的初始配置（含首位负责人、首次安装的店员账号和密钥）、恢复备份、旧数据格式升级、注销平台账号，平台自己续期或回填的值（通通锁访问令牌、Home Assistant 只读账号的开通结果、接入密钥的首次使用时间），以及负责人第一次操作时补建的经手人店员行。

- **副作用的声明**（`core/src/effects/`，按领域分文件）：一种副作用的全部事情只在它的声明里说：收到什么、日志留什么、怎么写库、记录指向哪些名称、显示成什么话。提交、记录和显示的代码只照声明办事，不认任何一种副作用。接入新的改动就是在 `EventEffect` 里加一种类型并写它的声明；需要自定义 SQL 时再在存储层登记一处。
  - **传入字段**：每个字段（嵌套对象和列表里的也一样）都要写 `log`：`show` 记原值，`mask` 记 `***`，`omit` 不记，`count` 只记列表有几项。漏一个字段或多写一个不存在的字段都编译不过。
  - **记录分两步生成**：先按字段规则过滤，再由声明里的 `record` 整理成记录（一条、多条或没有）。`record` 只拿得到过滤后的数据：不记的字段在类型和运行时都不存在，打码的字段只是 `***`。记录的类型 `EventEffectRecord` 从这里推导。
  - **显示**：`label`、`describe` 和 `refs` 写在同一份声明里。`refs` 标明记录的哪个字段指向资产、礼物、方案或资源，服务端据此批量查名称。
  - **写库 `write` 三选一**：
    - 单行读写 `{ table, row: "insert" | "update" | "upsert" | "delete" }`：每个字段写明存到哪一列（`column: null` 表示不存），`key` 标出定位行的列，`event` 从事件取值（玩家、时间、事件编号、新编号）。语句由 `storage-sql/src/declared-writes.ts` 生成。`update` 只改传入了的字段，一个都没传就不写、不记。
    - 自定义 SQL `{ custom: 名字, tables }`：实现按领域放在 `storage-sql/src/effect-writes/`，缺了、多了或传入类型对不上都编译不过。实现只给语句，以及数据库拒绝写入时对应的业务错误（如库存约束对应 `SHOP_OUT_OF_STOCK`，重复兑换码对应 `REDEEM_CODE_ALREADY_EXISTS`），不能决定日志内容。运行时核对每条语句只写声明列出的表。
    - 改一行店铺配置（`config`、`pricing_plan`、`present`、`app_setting` 等）：声明里说是哪一行、日志里叫什么，存储层只给改前和改后的行（`effect-writes/setup.ts`）；日志记什么按 `config-changes.ts` 的列规则，记成 `config`。
  - **拒绝写入的含义**：提交失败时只匹配本次各副作用自己声明的规则；改配置通用的「刚刚有人改过」排在它们之后。
  - **JSON 列里的键**：`config-changes.ts` 里每个 JSON 列标明 `public`（不含密钥，整块记）或 `declared`（按 `core/src/config-shapes.ts` 的结构逐键记）。能力设置、硬件节点设置、各项店铺设置、Home Assistant 连接和定位设置都已声明；没声明的键，以及没有结构的能力或设置键名，一律记 `***`。`server/src/events/config-shape-checks.ts` 把这些结构对照服务端的校验定义和类型：按全部能力和全部设置列清单，校验定义新增键、新增能力或设置结构却没声明，都编译不过。
- 座位随它所在的场次失效：读取一律经过 `liveSeatsSql`，场次停止后座位自然不再算数，停止和结账不用另外删座位行。
- 不改变数据的写入（被拒绝的购买保存凭证备查）不走提交。
- **提交一个带副作用的事件就是一行**：`events.commit(event, effects)`。它在一个事务里写入事件和副作用，记下调用方的来源，然后交给订阅者（Bot 播报、页面刷新与实时活动等），提交返回时 `inline` 订阅者已经听完，`after` 订阅者交给请求的 `waitUntil`。`commitAll` 把多个事件一起提交、一起通知。调用方不需要建仓储、开监听或自己发布。
  - **只有一种仓储**：店铺的仓储只在 `events/shop-repositories.ts` 里创建（`shopRepositories`；只读或只拿锁的地方用没有 `events` 的 `shopReads`）。没有只写库、不通知的版本；唯一例外 `eventStoreForSubscriber` 给分发过程中的订阅者用，它写下的行随即用 `emit` 交回同一次分发。`server/test/event-heard.test.ts` 检查别处没有创建仓储、也没有别人用这个例外。
  - **来源在入口说一次**（`events/event-origin.ts`）：HTTP 请求在 `app.ts` 按路径声明（`/player`、扫码设备与机台接口为 `page`，`/integration` 为 `api`，其余为 `merchant`），所有 Bot 命令统一经过 `resources/bot-channel.ts` 的 `dispatchBotCommand` 入口（WS/Koishi `ShopHub`、QQ 官方机器人 Webhook、以及未来 Telegram/Discord 等适配器共用同一 `IncomingBotCommand` 与 `BotChannelAdapter` 契约），由该入口统一声明 `bot` 来源、绑定 `FactOrigin`、执行 `judgeBotCommand`、同步 `from`/`target` 的昵称与群名片、通过适配器发送回复并写入 `bot.command` 审计事件。提交时事件自己没写 `via` 就用它；定时任务等没有声明来源的，`via` 为空。桌游换桌按调用方指定的来源记录。
  - **经手员工写在事件上**：由提交事件的服务从调用参数里取（`staffId`，或开场时 `metadata.staffId`，见 `application/src/event-actor.ts`），不由外层猜。
- **守卫**：`server/test/state-ownership.test.ts` 列出只能由事件写入器写的表（资产持有、礼物领取、场次、桌位、账单、付款单号、凭证图片、小卖铺库存、资源、能力、资源组、硬件节点、店铺成员、店员与账号关联、接入密钥、计费方案、计费效果、调价计划、资产定义、礼物、兑换码、充值商品、店铺资料、营业设置、`app_settings`、身份组等），别处直接写这些表测试就失败；例外要在清单里写明为什么它不算发生的事（本地旧库升级、导入旧备份、清理过期凭证、建店和删店、整理已生效价目的列表）。配置写入器按类型拼语句，守卫按它声明的表名认。单行读写的表名写在副作用声明里，同样按声明认。另一条检查要求提交、记录和显示的框架文件里不得按名字区分副作用种类。清单只增不减：每改完一批，就把对应的表加进去。聊天昵称（`player_identity` 的 `rename`）只在实际改变时记事件：只记名字的是 `player.renamed`（不播报），连带把占位玩家名补上时用 `player_update`。撤销平台账号卡也是暂时例外：它一次性收回这张卡在所有店铺的绑定，全成或全不成。机台占用开始与结束都是事件（能力 `occupancy`）：读卡器等信号开始的是 `occupancy.started`（可播报），桌游入座带来的是 `occupancy.held`（上下桌由座位事件播报，它只进记录），超时、离开、被顶替、计费结束是 `occupancy.ended`（带 `reason`，时间是实际结束的时间）。占用状态在读取时才结算，两次读取可能同时发现同一段已结束，事件编号按这段占用固定，只记一次。续期（`last_seen_at`、`expires_at`）从看到玩家的信号推算，不记事件。用绑定验证码绑定时，网页账号与档案的关联、平台身份和用掉的验证码在同一个 `player.changed` 事件里提交；身份类型转换是一个 `identity.converted` 事件。平台账号注销暂时例外：它在一个事务里连账号带它在各店的关联一起删除，而事件按店记录。玩家仓储（`players`、`playerIdentities`）是只读的，玩家建档、状态、身份绑定解绑只能提交事件；身份已被别人绑定时，整次提交失败（`IDENTITY_ALREADY_BOUND`）。
- 不改变这些数据的业务事实（被拒绝的尝试等）仍由 `publishShopFacts` 事后写入。
- **读取**：玩家资产流水和报表的资产入账笔数直接从事件日志按副作用筛选（带 `effects_json` 的部分索引）；流水的原因取自事件本身（事件名、`payload.summary`／`presentName`、`payload.reason`）。当前持有量仍存于 `asset_holdings`，不靠重放事件计算。
- **订单**就是从事件日志里筛出的充值购买、兑换码兑换和小卖铺兑换，否决是另一个事件，见 [orders.md](orders.md)。
- 带副作用的事件不删除：删除资源时它们只清空 `device_id`（资源名称记在 `payload` 里），没有副作用的事件随资源删除，店铺删除时随店铺删除。
- 迁移 `20261130041402_asset_changes_into_events.sql` 把旧的资产交易与流水转成名为 `assets.recorded` 的事件（沿用交易 ID，原元数据进 `payload`；没有交易的流水各成一个事件），删除重复的 `gift.granted` 事件，再删掉两张旧表。`assets.recorded` 只用于解释资产来历，不出现在操作记录里。

这在保留完整审计能力的同时，避免了核心资产操作与遗留数据库行怪癖的深耦合。

## SQL 调用与批处理约束

- 一个 API 读模型能够由同一数据库快照表达时，优先使用单条 `JOIN`、CTE 或带行类型的 `UNION ALL`。玩家摘要、玩家/员工资产、玩家与身份列表、活动场次与身份、会话详情、结算详情及报表汇总都有查询次数测试，正常调用只执行一条 SQL。
- 当前持有与历史流水虽然来自不同表，但资产接口通过一条带 `row_kind` 的 `UNION ALL` 返回；运行时在 TypeScript 中按行类型还原结果，不再先执行旧 holdings 查询后丢弃其结果。
- 同表的重复写入使用多行 `VALUES`。为兼容 SQLite 与 D1，每条动态语句最多绑定 100 个参数，数据超过上限时才分块；计费历史、兑换码和迁移导入均遵循此规则。
- 跨表写入不会为了表面上的“一条 SQL”破坏数据边界。一次资产业务会把差异 holding、交易和流水放入一个原子批处理；结算账单仍需分别保存概要、费用项和调整项。此类流程按表批量执行，不再按记录 N 次执行；当前 holdings 不允许按玩家整表删除后重建。
- Home Assistant 状态同步要求仓储提供批量保存；统一结账要求仓储同时保存 `player_checkouts` 与关联 session 结算，不会回退为只写单个 session 结算。
- 带副作用的事件、结算明细和计费历史保留审计记录与顺序；SQL 精简不能删除它们、改变有效期边界或把读请求变成清理数据的写请求。

## 已实现的业务切片

通过 `settleSession()` 串联的业务链路：

1. 将场次数据传递给计费提供商。
2. 计费提供商返回具体的费用项。
3. 核心结算按“赠送余额优先于充值余额”的顺序进行扣减。
4. 返回结算结果、资产变化明细、费用细项以及更新后的持有量缓存。
5. 计费提供商只能读取资产快照，禁止擅自修改核心账户状态。

已实现的辅助业务切片：

- 场次启动/结束生命周期。同一玩家可同时拥有多个平级 active session；这些 session 不区分主次，现场页按玩家聚合展示，最终由玩家级统一结算处理未结 session。Integration 创建的 session 会带有来源 metadata，该 metadata 仅用于审计：停止 session 的授权边界是玩家归属，而非开启渠道，因此 Integration 可以停止当前外部身份玩家名下的任意一条 session（停止后仍保持未结算状态），但停不了别人的。
- 新玩家注册统一经过 Staff Player 应用服务；当 `player.registration.defaultPresentId` 指向有效礼物时，按礼物中当前有效的 grants 生成一个 `signup.granted` 事件（与建档同一次提交）。默认礼物未配置、已归档、过期或不存在时只跳过发放，不阻断玩家注册。
- 计费状态编排：`packages/application/src/pricing-session-orchestrator.ts` 是开始与结束计费会话的唯一入口。一条会话只计一个方案，方案间的 `requires` / `conflicts` 随计费版本发布，编排器据此在同一时间点原子地开始、保留或结束会话。见 [计费状态编排](pricing-sessions.md)。
- 资源与资源组：玩家扫码的对象统称资源（仍存于 `machines`），可以没有任何硬件能力。资源按「专属方案，否则资源组方案」决定计费方案，未分组的资源属于默认资源组（存储方式与其他资源组相同）；没有默认计费方案，前台收银也是一个资源。有方案的资源，使用时要求它的方案在计费中；没有方案的资源免费使用；扫码页先预览、确认后由编排器开始。见 [资源与资源组](resources.md)。
- 优先级计费引擎：支持星期、指定日期、绝对日期范围、跨天区间（按开始日匹配）、时间舍入单位、宽限期、方案内封顶、跨场次历史计费封顶，以及用于叠加抵扣 session 的负数单价规则。支持设备操作与首次宽限联动（操作设备即产生费用）：若玩家在计费场次时间窗内有未失败、且能力目录标记为「算作玩过」的设备操作（`device_operations.counts_as_play`，如 `coin` 投币、`aime.scan` 刷卡、`power.on`/`power.off`；门禁 `door.open` 不算），即视为已操作设备（结算时把它写成 `metadata.deviceOperated: true`，历史场次已有的该标记继续有效），并立即使首次进店免单宽限失效，收取至少 1 个计费单位基础费用（即使即时登出或游玩不足 1 分钟；后续尾数取整宽限保留不受影响）；未操作任何设备的玩家在宽限期内离场依然享受免费离场。每个 session 保留原始正负计费贡献，只在玩家级统一结账完成全部 session 汇总后将最终应付金额限制为不低于 `0`。每次统一结账会写入一条 `player_checkouts`，并以 `settlements.checkout_id` 关联其中全部 session；营业报表直接汇总这个持久化批次，不再用相同时间戳猜测哪些 session 属于同一单。全局封顶时间轴使用同一套时间匹配规则，但不产生费用项；它在资产和手动改单等后置优惠之前，对选中的按时计费方案合计做二次封顶，并把历史写入 `pricing_cap_history_entries`。员工展示按该规则锚定的封顶窗口聚合历史和本次参与金额；达到上限时显示封顶后的最终金额，而不是本次封顶调整的差额。
- `0013_player_checkouts.sql` 是报表读模型的必需迁移：它为历史 settlements 建立统一 checkout 并补齐 `checkout_id`，因此运行时报表不保留旧的按玩家和相同结算时间猜测批次的分支。
- 礼物兑换校验及资产堆叠/延期/替换授予逻辑。兑换码过期或礼物过期会拒绝兑换；兑换码和礼物都有效时，礼物中未生效或已过期的内容会被跳过，不会到账。
- 设备动作授权、投币冷却、执行与审计。设备能做什么由绑定的能力决定（`device_capabilities`），每次动作是一条 `device_operations`，请求、结果、设备回报和状态变化都是 `shop_events`，当前状态在 `device_state`；电源和空调的状态分两种模式：有监听器（店铺 Bot 或 HINATA IO，Bot 优先，数量由平台管理员按店铺设置，默认 2 个）监听该 Home Assistant 连接时（事件驱动，`ha_event_connections`）每个 HA 事件写一次 `device_state`，读者只读这份事实，不再问 HA；没有人监听时设备无已知状态，读者现查 HA 且不记录。TTLock 账号在 `app_settings.devices.ttlock_connection`，access token 过期时自动刷新并持久化。玩家触发 `coin`、`aime.scan`、`power.on` 或 `power.off` 必须处于活跃计费 session；网页刷卡卡号来自账号的 `cards`；店员和 Bot 替玩家刷卡用玩家在本店的卡片（`player_cards`，只存带密钥的哈希和密文），卡号都不写入日志。谁在用哪个资源由占用记录（`resource_occupancies`）回答，见 [卡片、占用与查人](occupancy.md)。失败原因写入结果事件；TTLock 临时密码仅通过本次成功响应返回。详见 [集成与设备](integrations-and-machines.md)。
- 统一的持久化仓储接口及其 SQLite 与 D1 双适配器实现。
- 可热启用的计费配置仓储（支持后台启用/禁用/归档/还原），在结账时动态解析。
- 运行时插件系统：支持注册业务线特定的计费规则与资产效果。插件计费逻辑在结算时叠加生效。
- 内建的资产计费效果只读取资产定义绑定的 `PricingEffect`。application 的统一效果解析器负责生效日期（开台或结账时任一有效）、作用域、定向方案额度上限跟踪、最低消费门槛（`minSubtotal`）、卡券数量守恒及适用范围过滤；比例折扣计算保留角分精度；资产 `metadata` 不参与结算。
- 员工资产操作命令：人工授予/增删/ revoke。
- Aime 卡扫码自动绑定并转换命令发送至机器软件通道。
- 机器软件状态定时上报并于 Staff Web 展示；Home Assistant 状态读取由 runtime 外部适配器实现，application 的同步服务负责并发读取、容错和批量持久化，Hono 只触发服务并返回缓存结果。
- 员工前台覆盖结算（Checkout Override）：手动改单，溢出部分自动以 `staff.override` 存入调整记录。
- 财务报表读模型：聚合收入、场次数量、正向资产变化笔数和出币次数；结账明细与玩家排行使用 `limit`/`offset` 分页并返回 `hasMore`，避免 Dashboard 把首屏结果误作完整数据。
- 基于 Hono 的员工 API，以及 `packages/prism-web` React 后台。独立 API 的 `/admin` 保留部署提示页；统一平台的店铺后台使用 `/merchant`。
- 现场运营读模型：`/api/v1/shops/:shopCode/staff/live-players` 将玩家、钱包、在场时间和未结 sessions 聚合为玩家优先的视图，同时批量读取只读 UTC 计费快照。统一平台的预估和时间轴由浏览器 Web Worker 复用应用层计费引擎生成，服务器保留结账核算；详见[在店计费预估](live-billing-performance.md)。未结 sessions 包含 active sessions，以及已经停止但仍是 unpaid 的 closed sessions；停止后的计时项仍留在玩家账单中，直到玩家级统一结账。每条 session 会带出当前结算预览中的 `pricingCharges`，展示该计时实际命中的计费方案、时段规则和金额；方案名称来自员工计费配置，取不到时才退回方案 ID。单条 `stop` 只停止某个 session 计时，不扣款；玩家级 `preview`/`confirm` 负责统一预览与结算。管理员加开计时时可指定这条计时使用哪些计费方案，后续资产计费效果也可以继续精确到这些方案和规则。

## 暂缓实现（Deferred）

- 员工账号使用 Passkey 或外部身份提供商登录。
- 除 Home Assistant/TTLock 网关/Hinata IO 扫码/本地投币机之外的更多硬件厂商预设集成。
- 编译期的 Hono 路由与响应体强类型客户端生成。
- 更复杂的报表图表与批量操作。
- 计费配置的多版本灰度回滚管理。

计费规则、入场判定、封顶日期边界和优惠日历统一使用 UTC；店铺时区用于 UI 输入与展示。规则编辑器在 HTTP 边界转换时钟、开始日星期和指定日期，后端预览将 UTC 收费窗口投影到 UI 的当地日。详情及历史版本兼容约定见 [UTC 时间约定](utc-time-contract.md)。

UTC 升级的数据部分由 `storage-sql/utc-pricing-migration.ts` 生成事务计划，在 SQLite 启动、D1 首次请求和活动账单后台读取之前执行。完成标记与转换一起提交，版本和发布防篡改触发器仅在事务内临时开放，随后恢复。统一平台在此之后以 `shop-location-time-zone-v1` 补齐已有店铺的展示时区，并在位置保存时原子更新 `store.profile.timeZone`；前后端共用 `core/location-time-zone.ts` 的离线 WGS84 → IANA 地理查询。手动模式下，位置变化和迁移都保留已选时区。时区修改不影响 UTC 规则与历史金额。独立旧版 runtime 没有店铺位置表，保留手动展示设置。

网页账号与店内玩家的关联是档案上的一条 `web-account` 身份（`player_identities`，见 `packages/server/src/resources/account-profiles.ts`），玩家档案上的平台身份（`player_identities` 中除 `web-account`、`aime` 以外的行，见 `packages/server/src/resources/platform-identities.ts`）即该账号的平台身份；绑定码只用来证明账号控制某个平台身份，从而认领该身份所在的档案。同一账号在同一平台可有多个 `subject`，在同店 `(provider, subject)` 唯一。账号拥有的档案上有任意平台身份即满足店铺的 `identityBindingRequired`，同值不同平台不合并。店主主动转换平台标识，迁移不自动重命名。D1 本地夹具和预览脚本通过 `splitD1MigrationStatements` 解析触发器，避免按分号截断 SQL。

### 扫码注册与可选 Passkey

新玩家从机台二维码/NFC（`/t/:shop/:device` 或 `/m#ticket=...`）进入时，MuNET OAuth 完成后返回原机台页面，保留 ticket、查询参数和锚点。新账号附带 `setup=passkey` 提示；Web 在原页面显示“建议添加 Passkey”，提供添加和跳过按钮。仅点击添加时才唤起系统验证器；成功或跳过后移除提示参数，继续平台身份绑定、入场及机台操作，不经过账号设置页。取消、绑定失败、网络错误或不支持 Passkey 均可跳过，已添加 Passkey 的账号不重复提示。OAuth 取消/失败同样返回原扫码页；授权取消不显示错误。绑定过程中 ticket 到期时，原页面内提示重新扫码，不跳转到其他页面或自动续期。普通非到店登录仍可进入账号设置完成可选设置。

iOS/App Clip 的 OAuth 回调使用 `hinata-prism-auth://callback?code=...&setup=passkey` 为新账号附带同样的可选提示，原有客户端可以忽略新增参数。Swift 保留机台 ticket 和上下文，使用 AuthenticationServices 原生注册弹窗调用现有 `/api/v1/auth/passkey/register/options` 和 `/api/v1/auth/passkey/register`；跳过、取消及失败均不跳转至 Web 设置页，也不触发入场或计费操作。Passkey 仍是可选登录方式，与店家的平台身份强制绑定策略独立。

![新玩家在原机台页面选择添加或跳过 Passkey](images/passkey-onboarding-mobile.png)

设备页面按当前能力和状态判断可执行操作。未配置任何能力，或仅有电源功能且已开机（包括未知/未托管状态）时，显示“当前设备没有可操作项”。仍在加载、等待身份绑定或入场、正在执行操作时不会误显示该提示；刷卡、开门、投币（开了自动投币也照样显示）及可上/下桌的麻将操作存在时正常显示。仅有满员麻将桌且玩家未入座时，在保留满桌信息的同时提示无可操作项。Web 与 Swift 使用一致文案。

![电源设备通电后显示无可操作项提示](images/device-no-actions-mobile.png)

扫码入口、客户端刷新预算、设备状态的读取方式、APNs 重试与临时状态清理的现行约定见 [扫码性能与请求预算](scan-performance.md)。

营业报表归档通过 `shop_events` 中的 `checkout.archived` / `checkout.restored` 事件标记（由部分索引 `shop_events_checkout_marks` 支撑），按完整 checkout 归档并从报表营业额排除；不改金融结算、余额、玩家历史或收费/封顶历史。员工账单详情复用玩家历史 receipt 查询及 Web 时间轴组件。迁移、权限和备份兼容见 [营业记录归档](./merchant-report-archive.md)。

### Web 预览计算

在店列表、玩家账单、员工结账前与前台收款前的预估共用只读计费输入，由 Web Worker 复用 application 引擎生成；24 小时规则预览和当天规则筛选复用 core 日历函数。已结账账单读取持久化结果，报表汇总由 SQL 聚合。最终扣款和所有写操作的业务校验仍在后端。Swift、Bot 和自定义运行时插件保留兼容预估 API，详见[Web 计费计算与只读输入](browser-billing-previews.md)。

## 统一服务端路由体系 (`@prism/server`)

在 `@prism/server` 合并架构中，路由层通过清晰的子路由分层，直接依托应用层用例与纯粹的依赖注入：

- **平台级认证路由 (`/api/v1/auth`)**：提供用户会话管理（登录、注册、注销）、WebAuthn Passkey 挑战生成与校验（`/passkey/options`, `/passkey/register`）。
- **用户与账号路由 (`/api/v1/user`, `/api/v1/account`)**：暴露用户信息、店铺管理员归属判断、多认证身份（MuNET 等）、Passkey 凭据的重命名与撤销管理，以及统一 `/mcp` OAuth 会话的授权店铺、细粒度权限与撤销管理（`/api/v1/account/oauth-authorizations*`）。
- **商户店铺路由 (`/api/v1/shops`, `/api/v1/merchant/shops`)**：支持店铺全生命周期（创建、查询、更新、删除）、基于经纬度的展示时区推导、初始账务设置与 Bot 令牌配置，并支持封面图的二进制分发与 `ETag` 304 缓存。
- **系统运行路由 (`/health`, `/version`)**：提供无状态健康探针，以及 Worker 名称与 Git 提交号查询（没有发布版本号）。
- **静态前端资源 (`web-assets.ts`)**：`wrangler.jsonc` 使用 `not_found_handling: "none"`，真实存在的构建产物由 Cloudflare 边缘直出，并通过 `packages/prism-web/public/_headers` 为 `/assets/*` 附带 `Cache-Control: public, max-age=31536000, immutable`（仅作用于实际命中的静态产物，不影响 Worker 返回的 `404`/`503` `no-store` 响应）；缺失文件回落到 Worker 中的 `fetchWebAsset` / `serveWebAssets`：对 `/assets/*` 及静态文件扩展名严格返回 `404` + `Cache-Control: no-store`（杜绝发版切换瞬间把缺失 JS 回退为 `200 text/html` 导致 MIME 报错或 `immutable` 缓存投毒），仅对非静态文件的 HTML 导航请求做 SPA 回退到 `/`。前端入口 `packages/prism-web/src/main.tsx` 另监听 `vite:preloadError`，旧标签页遇到已下线懒加载 chunk 时受限频保护自动刷新一次。

## TTLock 商户管理界面

`DoorControls` 中的 `DoorManagement` 按服务端远程操作目录绘制分组选择、具名字段、有效期、每周时段和照片上传；管理参数与结果只保存在当前面板内，切换操作后销毁，不进入浏览器持久化存储。管理请求使用稳定 UUID 重试，执行期间禁止切换操作，避免丢失正在进行的请求。多时段常开与自动开锁由高级表单管理，原单时段控件不会覆盖它们。此界面仅用于商户后台，不新增玩家页或 App Clip 流程。详见 [TTLock 后台远程管理](ttlock-remote-management.md)。

公告注册表继续使用自描述标签；Windows 主机动作统一显示“软重启/软关机”。Bot 播报编辑器的列内滚动在到达边界后继续向外层滚动，避免底部保存区遮挡末行。

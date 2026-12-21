# 资源与资源组

以当前代码为准。本文说明玩家扫码使用的「资源」、把资源归类并决定收费的「资源组」，以及扫码后计费怎样开始。方案之间如何叠加和互斥见[计费状态编排](pricing-sessions.md)；金额怎么算见[当前计费如何运作](billing-flow.md)。

## 1. 资源

资源是玩家扫码的对象：机台、空调、门锁、桌游桌（`table` 能力，适用麻将、桌游等多人同桌场景），或者只是贴在墙上的二维码（例如休息区入口）。资源仍存放在 `machines` 表，资源 ID、公开 ID、已打印的二维码和硬件能力都不变。

硬件能力（电源 `power`、空调 `climate`、刷卡 `hinata_io`、机台按键 `keys`、投币 `coin`、启动器 `host`、IoT 控制器 `iot`、门锁 `door`、桌游 `table`、店铺机器人 `bot`）是可选的，由声明式冲突、依赖与链接规则约束（`packages/server/src/resources/capabilities/catalog.ts`）：`bot` 与所有其它能力冲突，`iot` 与 `table`/`door`/`climate` 冲突，`coin` 依赖 `keys`；`bot` 与 `iot` 声明无需玩家链接，因此纯 `bot` 或纯 `iot` 资源自动不显示二维码且不可扫码，而没有任何能力的资源或挂有任意玩家侧能力的资源（如 `iot + keys + coin`）均保有二维码。直连的现场软硬件（HINATA IO、PRiSM Launcher、IoT 控制器）由对应能力在后台自动同步至 `shop_nodes`（迁移 `0065_shop_nodes.sql`），无需单独的硬件节点中心，详见 [边缘节点接入与通信协议](nodes-protocol.md)。此外，每个带玩家链接的资源还可在「基本信息」里设置「位置校验」（跟随店铺 / 强制校验位置，可选限定指定蓝牙信标与感应距离 / 不校验位置），覆盖店铺「设置 → 位置校验」中的默认开关；有在线蓝牙信标时严格使用蓝牙，无在线信标时自动回退 GPS 围栏。启动器的游戏可以分别设置玩家可见名称、运行时可用的操作和谁能启动（可按身份组开放），见 [身份组与启动器游戏](identity-groups.md)。

资源只决定计费方案，不保存价格：

| 字段 | 含义 |
| --- | --- |
| `machines.resource_group_id` | 所属资源组；为空表示属于店铺的默认资源组 |
| `machines.pricing_config_override_id` | 资源专属方案；为空表示跟随资源组 |

## 命名

代码与界面统一称「资源」。服务端的资源定义在 `packages/server/src/resources/resource.ts`（`Resource`、`loadResource`），硬件能力目录与执行在 `resources/capabilities/`；路由为 `platform/resource-session.ts`（扫码页）、`resource-ticket.ts`（二维码票据）、`resource-actions.ts`（硬件操作）、`merchant-resources.ts`（管理）。网页为 `ResourcePage`、`ResourceControls`、`merchant/Resources`、`merchant/ResourceEditor`。

「设备」只用于真正的硬件：连接、电源、空调状态、设备令牌、硬件操作记录。为了不影响机器人、App Clip 和已打印的二维码，以下名称保持不变：数据表 `machines` 与相关列、HTTP 路径（`/api/v1/devices/session/*`、`/api/v1/merchant/machines`、`/t/:shop/:publicId`）、响应字段 `machine` / `machines`，以及错误码（`DEVICE_NOT_FOUND` 等）。

## 2. 资源组

| 资源组 | 存储 | 计费方案 |
| --- | --- | --- |
| 默认资源组 | `resource_groups` 表里 ID 为 `default` 的一行，每店一个（迁移 `0045_default_group_and_front_desk.sql`） | `default_pricing_config_id`，和其他资源组一样 |
| 其他资源组 | `resource_groups` 表（迁移 `0040_resource_groups.sql`） | `default_pricing_config_id` |

没有指定资源组的资源（`machines.resource_group_id` 为 `NULL`）属于默认资源组。默认资源组和其他资源组平级：可以改名、设方案、停用，只是不能删除，因为新资源都落在这里。店铺缺少这一行时按「免费、启用」的默认资源组处理（`unstoredDefaultGroup`），新建店铺、导入和本地种子都会写入这一行（`ensureDefaultGroupStatement`）。

资源组只是逻辑分组，不是物理空间，也不是独立账单：结账仍是玩家级统一结算。

没有「默认计费方案」，也没有兜底方案。每次开始计费都指明对象：一个资源（开始它的方案）或一个方案。
- 扫码、机器人 `/login`：资源本身（Bot 也是资源）。
- **前台收银入场**：前台是一个资源。「设置 → 营业与计费」里选定「前台资源」（存于 `cashier.settings` 的 `resourceId`），前台刷卡入场开始它的方案，即它所在资源组的方案。开启前台收银必须选定前台资源（`409 CASHIER_RESOURCE_REQUIRED`）。迁移 0045 给已开前台收银的店铺建了名为「前台」的资源（ID `desk-<店铺 ID>`，在默认资源组）；新建店铺勾选前台收银、快速创建计费勾选前台收银时同样创建。
- **店员在后台开始计费**：必须指定方案，否则返回 `PRICING_TARGET_REQUIRED`。

店铺没有「计费店 / 不计费店」开关。哪里计费只看方案设在哪里：给资源组或资源设置方案，那里就计费；都没有设置的资源免费使用。原 `shop_billing_settings.billing_enabled` 列已停用，不再读写（迁移 `0044_retire_shop_billing_switch.sql`，见下文「停用店铺计费开关」）。

资源组停用后，组内资源不能开始新的计费，已在进行的计费不受影响。组内还有资源时不能删除（`RESOURCE_GROUP_IN_USE`）。

## 3. 资源计费哪个方案

规则只有一条：资源专属方案优先，否则用资源组的方案。代码见 `packages/server/src/resources/billing.ts`（`resolveResourcePlanId`、`resourceGroupIdOf`）。

- 专属方案**替换**资源组的方案，不会把两者叠加。需要叠加时，在计费页让专属方案 `requires` 另一个方案。
- 资源组（含默认资源组）没有设置方案、资源也没有专属方案时，资源**免费使用**：扫码页 `gate` 直接为 `ready`、`billing` 为 `null`，玩家无需确认，也不会开始任何计费。不会退回任何默认方案，也不会自动挑选「唯一的计时方案」。对免费资源调用开始计费（`session/start`、Bot 的 `/login` 等）返回 `409 RESOURCE_NOT_BILLED`。
- 给资源组或资源设置方案时（`assertBillablePlan`），方案须为有效的可开始方案，且店铺须有有效的余额货币，否则分别返回 `RESOURCE_PRICING_INVALID`、`BILLING_CONFIGURATION_REQUIRED`。清空方案总是允许，未结账单仍按已锁定的计费版本结账。
- 资源所属的资源组已删除时返回 `RESOURCE_GROUP_NOT_FOUND`，停用时返回 `RESOURCE_GROUP_DISABLED`。
- 方案必须属于玩家当前计费版本里的计时方案，由编排器校验。

## 4. 扫码流程

设置了方案的资源，其方案必须在玩家这里处于计费中，才能使用该资源，无论有没有硬件；免费资源直接可用（门锁、麻将桌仍要求是本店玩家）。设备动作的同一校验是 `resourceBilling.admits`：免费，或方案正在计费。

1. 玩家扫码后，经 `/t/:shopCode/:publicId`（无登录态、不写库）拿到导航 ticket 后访问 `/api/v1/devices/session/bootstrap`、`/session/page`、`/session/state` 或 `/machines/session*`；只要是**已登录账号**对**有效可用资源**（未停用、非 Bot、ticket 有效）的访问，会在 `shop_events` 中写入一条 `resource.visited`（`capability = 'shop'`、`kind = 'signal'`、`via = 'page'`），并按同一 `(shop, resource, user, ticket)` 去重（页面轮询与重刷同票据不重复写入；尚未在本店建立玩家档案时 `player_id` 为空并在 `payload.userId` 留存用户 ID）。该事件可在资源「操作记录」中查看，并计入经营统计热门资源的综合热度。
2. 玩家扫码，页面读取 `GET /api/v1/devices/session/bootstrap`。只读，不会开始任何计费。
2. 方案未在计费时，`state.gate` 为 `entry`，`state.billing.preview` 给出确认后会开始、结束和继续的方案，以及 `revision`。资源无法计费时，`state.billing.error` 给出原因，页面不提供确认。页面标题为「计费规则」，下面是一张卡片，内容见下文「扫码页的计费规则」。没有 `rules` 时（旧接口）按「新增方案」「结束方案」「保留方案」三行显示。无法计费时标题为「暂时无法使用」。确认按钮统一为「确认」。计费已开始后的操作页面不再显示计费规则。
3. 玩家确认，调用 `POST /api/v1/shops/:shopCode/player/session/start`，带上 `expectedRevision`。服务端重新计算；状态已变化时返回 `PRICING_STATE_REVISION_MISMATCH`，不按过期的预览执行。
4. 计费开始后，`gate` 变为 `ready`，页面显示该资源的硬件操作。方案已在计费时直接是 `ready`。

### 扫码页的计费规则

确认前要看的内容都在一张卡片里（`ui/ResourcePricing.tsx`），所有时间轴共用卡片底部的一条 0–24 点刻度：

- **方案**：该资源实际计费的每个方案一条（资源自己的方案在前，之后是它依赖的方案），颜色与账单时间轴相同（`ui/plan-colors.ts`）。
  - 标题行：方案名、确认后是「新增」还是「保留」，右侧是现在的价格。
  - 时间轴：每个时段一段，越贵颜色越深，空档为灰色；现在的位置是一个圆点，边框用这条时间轴的颜色。段内不写数字，具体价格点选该段查看。跨过 0 点的时段（如 22:00–10:00）是两段、颜色相同。
  - 下面一行说明现在所在的时段：名称、时间（跨 0 点的时段写作 22:00–10:00，`ui/period-rows.ts`）、时段封顶。当前时段写「已计 X / 封顶 Y」，封顶为 0 的时段不封顶，不写。
- **跨方案封顶**：在「跨方案封顶」小标题下，每个跨方案封顶（管所有按时计费方案）一条细时间轴。每个封顶窗口一段，当前窗口按「已计 / 封顶」的比例填色，填满即已封顶；标题行右侧是当前窗口的「已计 X / 封顶 Y」，下面一行是窗口名称和时间。全天的封顶也有分界点：06:00 重置的每日封顶是 0–6 与 6–24 两段，写作 06:00–06:00。没有窗口覆盖的时段画成虚线框，标题行和下面一行都写「未覆盖」；有窗口但封顶为 0 的写「不封顶」。
- **点选**：点时间轴上的任一段，这条时间轴的标题行和说明行改为显示该时段（价格、时间、封顶），该段加描边；再点一次或点现在所在的时段，回到现在。
- **底部**：有被结束的方案时一行「结束方案」；玩家有未结账金额时一行「已计」（各方案相加、扣除封顶之后）。

不显示各方案价格相加的合计单价：各方案的计费单位和开始时间都可能不同，相加没有意义。规则编辑页圆环下的时段列表同样把跨 0 点的时段合并为一行。

数据都在 `state.billing.rules`，取自玩家锁定的计费版本。封顶部分只在确认页（`gate` 为 `entry`）计算，放在 `rules.caps`：

- `unsettled`：玩家这次未结账的账单到现在的金额（各方案相加、扣除封顶之后）。
- `plans`：每个方案当前时段的封顶，不封顶的时段没有。
- `shared`：店里的跨方案封顶，另带它的规则配置 `config`，页面据此画出全天的窗口。

每项有 `priceCap`、`paidBefore`、`ruleId`、`ruleLabel`、`startsAt`、`endsAt`（当前窗口）。`paidBefore` = 这个窗口里已结账的金额（`pricing_history_entries` / `pricing_cap_history_entries`）+ 未结账 session 到现在已计入这个窗口的金额（取结账预览），与结账用同一套历史键。代码：`packages/application/src/cap-progress.ts`；窗口定位在 `@prism/core` 的 `priorityTimePricingWindowAt` / `timeCapPricingWindowAt`。日时间轴的每一段带 `windowStartedAt` / `windowEndedAt`，同一规则相邻的两段只在属于同一窗口时合并，所以 06:00 重置的封顶不会被并成一整段。

例如休息区：游戏区资源组的方案为「游玩差价」，休息区资源组的方案为「休息状态」，两者都依赖「普通游玩」，并且互斥。玩家扫音游机会开始普通游玩与游玩差价；之后扫休息区的空调，普通游玩继续计时，游玩差价结束，休息状态开始；再扫休息区入口，休息状态已在计费，直接进入页面。

各入口的检查方式一致，都用 `resourceBilling.activeSession`：

| 入口 | 行为 |
| --- | --- |
| 设备操作（开机、投币、空调等） | 资源的方案未在计费时返回 `403 CHECKIN_REQUIRED` |
| 刷卡登录 | 同上 |
| 门锁开门 | 方案未在计费时，带 `consent: true` 则开始该方案再开门，否则返回 `CHECKIN_CONSENT_REQUIRED` |
| 桌游入座 | 需要桌游桌这个资源的方案（等位方案）在计费中。店员或 Bot 代为入座时视为确认，直接开始该方案；但先检查座位，满桌不会开始计费。已开局的桌，占着座位就算在使用，见 [占用](occupancy.md#3-桌游等位table-能力) |
| 机器人设备操作 | 目标资源的方案都要在计费中，否则返回 `DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION` |
| 机器人入场 | 相当于扫码确认这个 Bot 资源：开始 Bot 的方案 |

桌游桌资源本身的方案（通常是普通游玩）在扫码时开始；桌游对局方案仍在满桌或上桌时开始，见[计费状态编排](pricing-sessions.md)第 5 节。

店铺启用计费但还没有任何计时方案时，沿用占位 Session：每次到店一条，不对应任何方案。

## 4.5 占用与查人

资源还有**容量**和**占用时长**：谁正在用它、能同时容纳几个人、多久没动静算离开。闲置自动关机、桌游等位和查人（Bot `list`、网页「在店」页）都建立在占用之上。见 [卡片、占用与查人](occupancy.md)。

## 5. 不再有「入场」身份

服务端不再根据 `label`、`metadata` 或方案列表判断一条 Session 是不是「入场」，`isEntry` 与 `startEntry` 已删除。Session 的展示标签就是方案名称，不再有 `entry` 标签；旧版机器人遇到其他标签时按标签原样显示。标签只用于显示。

## 6. 管理接口与界面

Bot 按消息的 `provider + subject`（如 `onebot:QQ号`）匹配平台下发的员工名单，不使用 Koishi 的管理员等级。名单来自本店店员网页账号所拥有玩家档案上的平台身份（`player_identities`，一名店员在同一平台也可有多个身份，全部同步给 Bot），账号须在本店 `shop_members` 中，或关联本店启用的账务员工。店员档案上的平台身份无论来自 Bot 验证码绑定还是后台手动添加，都会进入名单。负责人不需要手动填写 QQ 管理员列表。Bot 会缓存名单，店铺成员新增、角色变更或移除成功后，平台通知本店在线 Bot 重新读取配置，避免新增负责人仍被拒绝或已移除成员继续使用旧名单。具体命令仍受 Bot 的「店员命令」、只读模式与关机权限设置限制。

商户接口挂在 `/api/v1/merchant`，权限与资源配置相同：

- `GET /resource-groups?shopId=`：默认资源组在第一位，带 `resourceCount`。
- `POST /resource-groups`：`{ shopId, name, defaultPricingConfigId?, enabled? }`。
- `PATCH /resource-groups/:id`：`{ shopId, name?, enabled?, defaultPricingConfigId? }`。`default` 和其他资源组一样可改名称、方案与启用。
- `DELETE /resource-groups/:id?shopId=`。`default` 不能删除（`RESOURCE_GROUP_DEFAULT_FIXED`）。
- 资源接口 `POST/PATCH /machines` 接受 `resourceGroupId`（`"default"` 或 `null` 表示默认资源组）与 `pricingConfigOverrideId`；列表返回这两个字段。
- `DELETE /machines/:id` 删除未使用的资源，权限与配置相同（店铺负责人、经理或平台管理员）。资源编辑的「基本信息」提供「删除资源」，确认后执行删除；删除不要求先补齐未保存的能力配置，取消会保留编辑内容。已有登录、玩家操作、设备操作、占用历史或正在使用的桌游座位时返回 `409 MACHINE_HAS_HISTORY`，提示「资源已有使用记录，请改为停用」，保留历史与进行中的使用。成功删除时清理二维码票据、能力、设备事件与状态（改动过数据的事件保留，只清空设备编号并记下资源名称），撤销 Bot 接入凭据，并通知 Bot 和 HA 监听服务更新配置；共享的 HA 连接不删除。

方案必须是本店未归档、能开始计费的方案（按时计费，或每次开始收一次的固定收费），否则返回 `RESOURCE_PRICING_INVALID`；默认资源组也一样，可以是任意可开始的方案。扫码页的计费规则卡片里，固定收费方案没有时间轴，只写金额和「单次收取」。

商户工作台的「资源」页（`/merchant/:shop/resources`，旧地址 `/devices` 会跳转）按资源组分段列出资源，默认资源组在最前：

- 商户工作台不设独立硬件节点中心，所有设备统一以资源卡片展示；每个资源组标题旁有「编辑」（名称、方案、启用、删除；默认资源组不能删除，其余相同）和「添加资源」（新资源直接放进这个组）。纯 `bot` 或纯 `iot` 资源不显示二维码按钮。
- 资源卡片显示占用人数和容量，以及正在占用的玩家；点玩家名打开他在「在店」页的详情和账单（`/merchant/:shop/live?player=`，玩家不在店时转到「玩家」页）；绑定 `door` 能力的资源还会基于 `device_state` 缓存展示电池电量徽标并在电量 ≤ 20% 时在资源卡片与仪表板「设备状态」触发低电量告警。「操作」弹窗（`merchant/ResourceActionsPanel.tsx` 的 `ResourceActionsModal`，与仪表板共用）支持拖拽四边/四角缩放与标题栏最大化/还原并记忆尺寸，根据启用能力自适应布局：1–2 项非启动器能力保持紧凑单列，3 项及以上非启动器能力自动扩展为双栏平衡排布（`lg`）；其中 `door` 能力渲染专属控制面板（`merchant/DoorControls.tsx`），提供远程开锁/闭锁、3 分钟临时密码、网关与固件同步、受冷却保护的实时电量/锁舌查询、常开时段配置以及折叠懒加载的近期开锁记录（不展示密码明文；玩家扫码操作页保持仅开放临时开门密码，暂未接入远程门锁管理）。仅启用 `host` 时打开独立的启动器工作台（`lg`）；`host` 与其它能力同时启用时展开左右分栏工作台（`xl`，宽屏下左侧固定列展示电源/刷卡/按键/投币等「机台控制」，右侧为 `merchant/HostControls.tsx` 启动器工作台，随容器宽度自适应堆叠）。启动器工作台顶部常驻在线状态、版本号、当前运行程序与「检查更新 / 刷新」按钮，下方切换五个页签：「控制与画面」（切换游戏、临时按键、文字输入、远程画面预览、底部独立「主机电源」重启/关机二次确认）、「文件管理」（双栏目录浏览、跨页签与重开保留已打开目录及状态、允许根目录快捷切换、上传/新建/重命名/删除、跨栏快捷复制与移动（支持「复制到…」「移动到…」、可改目标名以及拖拽按住 `Ctrl`/`Alt` 复制）、点击 `.opt`/`.app`/`.zip`/`.7z` 文件名直接打开解包面板；打开文本编辑、`Ctrl+S` 保存、解包或传输面板时保留双栏可见，宽屏并排显示、常规宽度置于双栏下方，切换操作时校验未保存修改）、「远程下载」、「PowerShell」（工作目录/Shell/超时设置与输出终端）与「任务中心」。「操作记录」弹窗采用左右双栏布局（左栏「占用记录」、右栏「操作记录」；无容量且无占用记录时仅显示右栏），两栏均按店铺本地日期分组，各自拥有独立滚动容器并在滚动到底部时按 `before` 游标自动懒加载更早记录。
- 资源编辑窗口（`编辑资源` / `添加资源`）同样支持拖拽边角调整弹窗大小、标题栏最大化/还原并按弹窗类型记忆尺寸，采用左右分栏对话框：普通资源使用适中宽度（`lg` 对应 `max-w-4xl`，最宽 896px），包含 Bot 能力时自动扩展为宽版工作台（`xl` 对应 `max-w-7xl`，最宽 1280px），左侧是分组、右侧是表单：
  - Bot 的「播报」在右侧再分出 `17.5rem` 分组名称与逐行「发到」目标列，以及下划线切换的「事件」（`11rem` 事件列表 + 事件设置区）与「定时播报」（`13.5rem` 定时规则列表 + 规则编辑与预览区）双栏工作台并各自独立滚动（发到目标多时不会把事件或定时配置挤出视野）；
  - Bot 的「命令回复」在右侧采用双栏布局：左栏 `14rem` 独立滚动命令列表（带自定义标记圆点与命令名），右栏上方为「回复场景」切换标签，下方依次为「回复内容」（含模板输入框、默认模板按钮与变量芯片）与「回复预览」；
  - 「机台按键」统一维护最多 16 个按钮（每个按钮单行配置键盘按键或 GPIO 脉冲，脉冲时长/电平极性收进高级折叠项；键盘按键优先由 PRiSM Launcher 执行并自动回落 HINATA IO，GPIO 脉冲可选本机或店内任意启用了「IoT 控制器」的资源）；「投币」依赖「机台按键」，只负责选择投币按钮、直连 IO 上限/自动投币，仅当投币按钮为 GPIO 模式时可选开启实体投币回报引脚（边沿/防抖/事件类型收进高级折叠项）；「启动器」与「IoT 控制器」均在面板内直接签发/轮换连接令牌并一次性展示配置片段，IoT 控制器上线后自动启用蓝牙近场信标与常驻 Home Assistant 监听，无需店家手动开关；
  - 手机宽度下弹窗均自适应铺满并切换为单列滚动。左侧分为「基本信息」（名称、别名、定位设置覆盖、启用）、「计费与占用」（资源组、计费方案覆盖即专属方案、容量、占用时长；桌游这类按座位判断占用的资源，占用时长显示为不适用）、每个已启用的能力各一项（`桌游`能力内含 2–8 人桌位人数与常用桌型快捷按钮、对局方案与开局计费方式），以及「添加能力」（自动标示冲突与依赖）。能力页顶部不再显示图标与说明介绍，只保留未配置提示；移除能力的垃圾桶按钮位于左侧该能力项的右侧，点击后在该项内二次确认（「移除XX？」确认/取消），被其他能力依赖时禁用并提示需先移除的能力。Bot 能力一项里显示接入凭据状态和配置提示。

「设置」里没有计费方案设置（只有前台收银和按资源组分组的「前台资源」选择器），也没有「Bot 与接入」分组；Bot 的接入和设置只在资源里。「计费」页工作台的「资源计费」页签同样按资源组（含未分组兜底）列出各资源专属方案与桌游方案，并提示跟随资源组时的实际生效方案。

## 6.5 Bot

机器人也是资源：带 `bot` 能力，不能扫码。它和其他资源一样有所属资源组和可选的专属方案，玩家通过它入场时开始的就是这个方案；没改过的 Bot 在默认资源组。能力配置里只存它的接入凭据 ID 和店家设置；店员、货币名称、桌游桌和门锁由平台推导后随 `GET integration/bot` 下发。详见 [Integration：Bot 是一种资源](integrations-and-machines.md#bot-是一种资源设置由服务端下发)。

## 7. 备份

店铺数据备份格式升级为 4：新增 `resource_groups` 表，`machines` 行新增 `resource_group_id` 与 `pricing_config_override_id`。资源引用了备份中不存在的资源组时，导入检查会拒绝。仍可导入版本 1–3 的文件，其中的资源都属于默认资源组。

## 8. 验证

```bash
bun test packages/server/test/resource-billing.test.ts
bun test packages/server/test/resource-scan.test.ts
bun test packages/server/test/roster.test.ts packages/server/test/occupancy.test.ts
bun test packages/server/test/table-pricing-sessions.test.ts
bun test packages/server/test/shop-data-transfer.test.ts
```

## 停用店铺计费开关

原来店铺有一个「启用入场计费」开关（`billingEnabled` / `shop_billing_settings.billing_enabled`），它决定整店是否计费。计费方案下放到资源组和资源后，这个开关被移除：

- 服务端所有入口（扫码页、设备动作、刷卡登录、门锁、麻将桌、玩家钱包与账单、前台收银、Bot 接口）只看资源是否解析到方案，不再返回 `BILLING_DISABLED`。前台收银只看「启用前台收银」设置。
- 设置接口 `GET/PUT /settings` 不再含 `billingEnabled`；旧客户端提交该字段会被忽略。Bot 配置 `botConfigView` 的 `billingEnabled` 改为只描述这个 Bot：Bot 资源有专属方案或所在资源组有方案时为 `true`，即通过它入场会开始计费。新版 Koishi 插件只用它在本地拦截 `login`／`入场`，其他命令交给平台；旧版插件仍按它拦截所有计费类命令。修改资源组（含默认资源组）的方案、快速创建计费和导入店铺数据之后，平台都会通知在线 Bot 重新读取配置。
- 设置接口也不再含 `entryPricingIds`（默认计费方案），`billingConfiguration` 只剩 `ready`／`balanceAssetsReady`（是否有有效余额货币），新增 `cashierResourceId`（前台资源）。店铺概览 `GET /api/v1/shops/:shopCode` 的 `entryPricing` 固定为空数组、`pricingSchedule.groups` 为空，只为已发布的 App Clip 解析保留字段；店铺页 `/t/:shopCode`（网页与 App Clip）没在计费时只显示「请碰一下 NFC 或扫描机台上的二维码」。
- 迁移 `0045_default_group_and_front_desk.sql` 把每家店的默认计费方案搬到默认资源组这一行，清空 `entry_pricing_ids_json`（列保留但不再读写），并给已开前台收银的店铺建「前台」资源。
- 扫码票据的资源视图新增 `billed`（该资源是否计费）。查询里的判定见 `packages/server/src/resources/billed-sql.ts`。
- **App Clip 兼容字段**：已发布的 App Clip（`hinata_go/ios/PrismClip/Models.swift`）把店铺概览 `GET /api/v1/shops/:shopCode` 的 `shop.billingEnabled` 当作必填字段解码，缺失会导致整页读取失败；扫码资源视图的 `shop.billingEnabled` 用来区分「无硬件但需确认计费」和「无事可做」。因此这两处仍返回只读的 `billingEnabled`，背后没有开关：店铺概览里表示是否有任一资源计费（`shopBillsSql`），扫码资源视图里等于该资源的 `billed`。平台和网页不再据此做任何判断；App Clip 改用 `billed` 并发布后才能删除。
- 迁移 `0044_retire_shop_billing_switch.sql` 清空所有未启用计费店铺的默认方案、资源组方案和资源专属方案，让它们保持免费，而不会因残留的方案（例如以停用状态导入的旧规则）突然开始计费。`billing_enabled` 列保留但不再读写，因为 D1 结构变更在 `deploy:beta` 中先于数据转换执行，不能简单删列。
- 备份文件的 `settings.billingEnabled` 改为可选并已停用：新导出不再写入；导入旧文件时若为 `false`，会同样清空该店所有方案设置（`freeShopStatements`）。


### 麻将换桌与代操作

玩家直接加入另一桌即可换桌，不需要先下桌。扫码页的计费确认同时完成入座，预览按目标桌当前是否开局展示等位或对局方案；桌位或计费变化后需重新确认。相同方案保留原计时，目标满桌、方案不可用或写入失败都会保留原座位和计费。

资源操作面板的上下桌选人包含本店全部有效玩家，不局限于在店名单。管理员可直接上桌、换桌、下桌；Bot 对应 `/上桌 a @玩家` 和 `/下桌 a @玩家`，须通过店员权限检查。旧 Bot 指定 `pricingConfigIds` / `label` 开麻将计费的接口兼容已移除，使用平台上下桌接口。

### Launcher 任务中心与维护

资源操作中的 Launcher 工作台按「控制与画面 / 文件管理 / 远程下载 / PowerShell / 任务中心」排列页签，各页签使用统一的图标、间距与选中样式；「任务中心」使用列表勾选图标。任务中心汇总下载、解包与更新检查的进度、速度、预计剩余时间、结果和失败原因；可取消下载/解包、重试失败或取消的任务，QQ 验证仍在「远程下载」页完成。关闭操作弹窗不会取消机台任务，再打开可继续查看；保留 Launcher 本次运行最近 30 条历史，重启后清空。自动重连时仅在文件身份可验证的情况下尝试断点续传，主动取消不保留部分下载。

工作台各页都显示维护开关。「进入维护」暂停默认自动启动与崩溃拉起，当前游戏不退出；店家可关闭游戏、修改文件或手动启动测试。「结束维护」恢复守护。维护状态保存在机台本地，断网、配置重推及 Launcher 重启后仍有效。该开关不暂停平台计费，也不会停用资源。

任务中心进度条仅在执行中展示，使用细圆角轨道与平滑进度过渡，进行中跟随品牌蓝、等待验证为琥珀色；失败使用错误提示与状态标签。总量已知时显示百分比，未知时显示不定进度提示，并适配系统减少动画设置。

任务中心使用自适应任务网格呈现任务，进行中的任务优先排列；每行统一任务图标、名称、状态标签与右侧操作。只在执行中展示进度条，大小自动使用 KB/MB/GB；输出目录与完整时间收进「详情」，错误直接显示在对应行。维护开关使用紧凑状态行，避免大面积提示卡占用工作区。

任务中心标题栏的「下载日志」读取 Launcher 本地持久化日志（`log.read` / `host.log.read`，设备管理权限与操作审计，Launcher 0.3.9 起支持）并保存为 `.log` 文件，含上次运行与崩溃记录，用于排查节点掉线。

任务中心按实际面板宽度自适应：内容区宽度至少 680px 时双栏，窄面板/手机单栏。已结束任务提供「删除记录」（`tasks.remove {taskId}` / `host.tasks.remove`，设备管理权限与操作审计）；只清除节点内的记录及重试参数，保留下载/解包文件。进行中任务必须先取消并等待后台线程退出。删除后轮询不恢复已移除记录。

维护状态行在有游戏运行时提供「停止当前游戏」。命令 `stop` / `host.stop` 经设备管理权限和审计，节点再次校验已进入维护后，终止 Launcher 管理的整棵游戏 Job 进程树并等待退出（最多 5 秒），不会影响其它程序。维护期间保持停止；可手动启动测试，结束维护后恢复最后成功启动的游戏守护。没有游戏时重复停止安全返回成功。状态轮询返回当前 `program`，停止后立即刷新顶栏。

维护关闭时不显示状态提示栏，仅在 Launcher 顶栏提供「进入维护」入口；只有开启维护后才显示维护状态、停止游戏和结束维护操作。

Launcher 心跳增加可选布尔字段 `maintenance`，启动/重连及维护操作完成后立即上报，之后随 60 秒心跳同步。平台记录独立状态变化事件 `host.maintenance.changed`（payload.to 为开关值），与操作请求/结果审计分开；D1 按资源状态去重，相同状态、重连与平台休眠恢复不重复发事件。首次正常状态只建基线，首次发现维护开启会记事件。旧 Launcher / 非 Launcher 节点不更新维护状态。Bot「主机与硬件」新增「机台进入维护」「机台结束维护」两项（默认未开启，可分别配置播报组及自定义模板）；这两项与后端系统维护公告不同。

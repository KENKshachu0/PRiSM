# 外部入口与机器软件接入指南

PRiSM Next 的 API 服务是店铺经营数据的唯一事实源。聊天机器人、自助入场页、扫码入口这类面向玩家的系统统称为 Integration；投币、Aime、门禁、电源、空调等机器侧软件统称为 Machine。两者都通过 Staff Web 生成的接入密钥访问后端，但权限和 API 边界不同。

---

## 1. Integration：机器人与店内入口

Integration 适合 Koishi、AstrBot、自助 Web 入场页、扫码入口等“代表玩家发起业务动作”的系统。它不再需要共享 Player Token，也不需要先调用 Staff API 查询玩家 ID；调用方只需要提交外部身份，后端会负责查找或注册玩家。

**为什么要绑定 Bot 身份。** 绑定让店家知道每位玩家在该平台的身份（例如 QQ 号），玩家有迹可循；在 Koishi 里把绑定命令限制在店铺群内，就只有入群的玩家能完成绑定、进店。

**Bot 向玩家开放哪些命令，在 Bot 端配置。** Koishi 插件的 `playerCommands` 默认 `all`；设为 `readonly` 后，玩家只能绑定（`bind`）、查询（余额、账单、记录、资产、查人、设备状态）和兑换（`redeem`），入场、结账、上下桌和设备操作只有 `staffUserIds` 中的管理员能用（包括替其他玩家操作），玩家会收到 `readOnlyNotice`。后台不做这层限制，因为它分不清请求来自管理员还是玩家。

绑定确认不要求店铺启用计费。「设置 → 玩家与身份 → 绑定提示」可编辑玩家看到的**绑定提示**（`settings.botContact`，含 `{code}` 的一行显示为可复制命令，并有实时预览），用来写明去哪个群、发什么命令，取代固定的「向店铺 Bot 发送 bind 绑定码」（插件命令为 `bind`，旧的 `prism.bind` 保留为同义命令）。Bot 请求里的 `autoRegister` 一律被店铺设置覆盖。

**Token 要求：**

- 在「资源」页添加一个带「店铺 Bot」能力的资源，保存时签发 Bot 接入凭据（只显示一次，连同 API 地址；凭据自己指明店铺，界面上不再显示店铺编号）。「店铺 Bot」一项里显示凭据是否已签发，按钮与 HINATA IO 直连的「签发/轮换设备令牌」同一套：签发或轮换只换凭据，不新建 Bot 资源，旧凭据立即失效。**轮换要三次确认**（见下）——它立即吊销正在用的旧凭据，机器人会断线。设置里不再有「Bot 与接入」分组。
- 请求 Header 使用 `Authorization: Bearer <integration-token>`。
- 不需要 `X-PRiSM-Player-Id`。

### 外部身份

推荐使用结构化身份：

```json
{
  "identity": {
    "provider": "onebot",
    "subject": "123456"
  }
}
```

也可以使用迁移兼容简写：

```json
{
  "identityKey": "onebot:123456"
}
```

`provider` 会统一转成小写，`subject` 只去掉首尾空白。简写只按第一个冒号分隔，所以 `telegram:abc:def` 会解析为 provider `telegram`、subject `abc:def`。

### Bot 的 WebSocket 连接

Koishi 插件（0.2 起）只用一条 WebSocket 和平台通信，不再发 HTTP 请求；HTTP 接口原样保留给旧插件和其它集成。

- 连接：`GET /integration/ws`，一个固定路径，和机台的 `/io/ws` 一样：`Authorization: Bearer <Bot 凭据>`，凭据在握手前解析出店铺，地址里不出现店铺编号或 Bot 标识。凭据不对返回 403，请求不会到店铺的 Hub；不要求店铺启用计费（每个请求仍按自己的路由校验）。旧地址 `/api/v1/shops/:shop/integration/ws` 仍可连接。连接交给店铺 Hub（`ShopHub`），连进来的 WebSocket 可以休眠。部署时 `wrangler.jsonc` 的 `assets.run_worker_first` 必须包含 `/integration/*`（以及 `/rpc*`、`/health*`、`/version*` 等 Worker 自己处理的路径，与 `isAssetEligiblePath` 一致）：否则静态资源的单页应用回退会先接住握手，返回网页 `index.html`，插件报 `Unexpected server response: 200`。`platform-routes.test.ts` 检查两者一致。
- 设备动作失败时，Bot 只告诉玩家关于设备本身、他能理解的事：没有这个设备、设备未连接、设备已关机、设备没有响应。其余原因（配置、通信细节、TTLock 错误码等）只写日志，回复「操作没有完成，请找店员」。超时（请求发出去但没等到应答）按「设备没有响应」处理，不再只有「请稍后再试」。`action.status` 为 `pending`（未确认）时也带 `payload.executorFailure.message`，但仅供 Bot 判断，不直接展示。
- 请求：`{"type":"request","id":"<唯一 ID>","method":"GET|POST|PUT","path":"integration/players/by-identity/wallet","query":{},"body":{}}`；回复 `{"type":"response","id":…,"status":200,"body":{"data":…}}`，`body` 与 HTTP 响应完全相同（含 `{error:{code,message}}`）。Hub 带着 Bot 凭据在进程内调用同一套路由，所以鉴权、校验、灵动岛推送（`waitUntil`）都和 HTTP 一样；吊销凭据后下一个请求就会 403，Hub 随即以 4003 关闭连接；若店家把 Bot 的接入方式从 `koishi` 切换为 `qq_official`，Hub 会以 `4004`（`adapter switched`）断开 Koishi WebSocket 连接（不吊销 `tokenId`），此时调用 Koishi Integration HTTP 路由返回 `409 BOT_ADAPTER_INACTIVE`。只能访问本店的 `integration/…` 和 `version`，其它路径（包括 `..`）返回 404。
- 去重：写请求（POST/PUT）的回复按 `id` 保存 10 分钟；同一 `id` 再发一次直接返回保存的回复，不会重复执行；还在执行中的同一 `id` 不再执行。断线后插件不重发、不排队，命令直接失败（「暂时连不上服务器」），避免结账、加钱被重复执行或延后执行。在 `commands: 1` 命令协议下，当同一店铺的**多个 Bot** 同时监听同一个群聊且插件在 `command` 帧中上报了平台消息发送时间 `sentAt`（秒或毫秒，统一归一到秒）时，`ShopHub` 按 `channel`、`from`、解析内置与店铺自定义别名后的规范英文命令 ID（`resolveBotCommand(name, commandAliases).id`）、`args`、`target` 与 `sentAt` 组成唯一指纹一次性占坑（按容量淘汰，不依赖固定时间窗口；同秒内重复刷屏亦会去重，下一秒即正常放行），仅让最先通过凭据、启用状态与聊天规则（`chatRules` / 兼容 `replyGroups`）校验的 Bot 执行并回复，其他 Bot 静默忽略且不重复记入操作历史；私聊（`private:`）不跨 Bot 拦截。
- 心跳：发送文本 `ping`，回复 `pong`（Workers 上由运行时自动回复，不唤醒 Hub）。
- **玩家的名字**：`players` 表已由迁移 `20261203074112_identity_names_json_and_bot_dedup.sql` 物理移除静态 `display_name` 列（旧备份导入时自动剥离该列）。每个平台身份（含聊天平台与前台 `cashier` 档案）的全部称呼统一扁平化存在 `player_identities.names_json` 中（JSON 字典，键为作用域，如 `{"default":"全局昵称","group:<group_openid>":"群名片","guild:<guild_id>":"服务器昵称"}`，同一次迁移取代早先的 `0057` 单值 `display_name` 列，旧备份导入时自动迁移为 `{"default": ...}`）。所有作用域平级存放，各平台与每个身份只改自己那一条，不会互相覆盖。全系统（玩家列表、在店列表、结账单、报表、操作历史、桌游座位与占用记录）均通过 `player_identities.names_json` 与店铺 `player.display_name_rule` 动态派生展示名；商户后台的玩家列表与资料页「身份与状态」同时展示每个外部身份的默认称呼与额外作用域别名，右侧仅展示纯 `subject` 身份值，不重复带 `provider:` 前缀。Bot 说到一个玩家时，帧里 `player.identities` 每项带完整的扁平 `names` 字典以及派生出的纯文本 `name`（供已发布的外部插件如 Koishi 直接读取）；适配器按当前上下文作用域选用合适称呼，没有时才回落到玩家名称。名字的来源有两个：
  - **统一 Bot 命令通道与实时名字同步**：服务端 `resources/bot-channel.ts` 定义了平台无关的入站命令模型 `IncomingBotCommand`（`command`、`args`、`from`、`target?`、`channel`、`channelName?`）与适配器接口 `BotChannelAdapter`（`deliver` 及可选平台钩子 `beforeExecute` / `afterExecute` / `auditFrom`），WebSocket/Koishi（`ShopHub`）、QQ 官方机器人 Webhook 及未来新平台（如 Telegram/Discord）只需实现薄适配器接入 `dispatchBotCommand` 即可共用完整的店铺/视图加载、停用拦截、`FactOrigin` 注入、`judgeBotCommand` 执行、`bot.command` 审计与名字实时同步。发送者（`from`）及可选目标（`target`）通过统一的 `ChatIdentity` 上报全局昵称（`nickname`，写入 `default`）与当前群名片（`groupCard`，群频道内写入 `group:<群号>`；兼容仅传 `name` 的旧插件），命令处理完成时自动调用 `recordChatNames` 异步刷新（仅在名称变化时写库，覆盖 `/bind` 新建绑定及所有日常命令）。
  - **批量补名**：插件连上后约一分钟、之后每 6 小时，通过 `{"type":"names","names":[{"provider":"onebot","subject":"12345","name":"昵称","names":{"default":"昵称","group:<群号>":"群名片"}}]}` 分批发给平台（每帧至多 500 条；同时兼容只传 `name` 的旧插件）。平台只保留本店已绑定身份的人的名字，其他人直接忽略；只接受声明了 `commands` 的 Bot 发来的名单。插件配置 `syncNames: false` 可以关掉。
  - **后台动态 `defaultName` 引用规则**：玩家唯一识别代号始终为 PRiSM ID；商户后台「设置 → 玩家与身份 → 后台玩家默认名称规则」（`app_settings` 键 `player.display_name_rule`，`GET/PUT /staff/settings` 读写，`GET` 同步返回自动发现的 `identityNameSources` 候选列表及通配符兜底项）允许店家配置按优先级排列的 `{ provider, scope }` 引用链（如优先引用 `qqbot` 某主群 `group:<group_openid>` 群名片 → 其他群/平台昵称 → `*:default` / `*:*` 通配符 → 全部未命中时固定兜底 PRiSM ID）。默认配置为 `{ sources: [{ provider: "*", scope: "default" }, { provider: "*", scope: "*" }] }`。前台卡片建档（`POST /cashier/register`）会自动绑定一条特殊的 `cashier` 身份（`provider: "cashier"`, `subject: playerId`，不暴露卡 UID，将其建档名记在 `names_json.default` 中；迁移 `20261203074112` 为已有前台档案补齐该身份），因此前台档案在没有其他平台身份时会自然通过同一套 `defaultName` 规则引用该名称，无需任何特判。`@prism/core` 的 `defaultName` / `resolvePlayerDefaultName` 在读取商户玩家列表与在店玩家时按规则纯引用身份名称，不复制静态字符串也不做占位符启发式判断，玩家修改群名片后后台展示立即生效；玩家端网页与 iOS App Clip 不展示聊天群同步名称。
- `{"type":"hello","commands":1}`：插件按命令协议工作（见下文「命令协议」），平台替它判断、写话，并按 Bot 的播报组把店内动态和闲置提醒交给它说。没有声明 `commands` 的连接收不到任何店内动态，平台也不为它安排闲置提醒。
- **店内动态**：发生在店里、Bot 可以播报的事。由 `@prism/core` 的自描述事件注册表 `announcementCatalog` 统一定义：**每个事件自身声明 `tags`（多标签分类，首标签为主分组，支持「告警」「闲置」等跨分类筛选）、`label`、`text` 默认文案、参数表 `params`（含中文说明、预览示例与 `from(payload)` 自动提取器）及 `match` 匹配规则**；模板校验/编辑器（`botAnnouncementTemplates`）、服务端参数抽取（`extractAnnouncementValues`）与后台操作历史兜底标题（`announcementEventLabels`）均自动消费这份注册表，新增事件只需在注册表单点声明即可直接出现在后台面板。每项属于下面三类之一：
  - **尝试**：有人（或平台自己的规则）要求做某件事，以及结果如何。每个结果是一项：`<动作>.sent`（已发出：硬件接受了调用，不代表现场真的完成）、`<动作>.refused`（被拒绝：店铺的规则不让做，比如没入场、达到投币上限、余额不足）、`<动作>.failed`（失败：硬件没响应或拒绝了，`unanswered` 也算在这里）。设备尝试有开机 `power.on`、关机 `power.off`、延迟关机 `power.keep`、虚拟刷卡 `aime.scan`、投币 `coin`、门锁 `door.open` / `door.unlock` / `door.lock` / `door.passage_mode`；店铺尝试有入场 `entry`、结账 `checkout`、调整余额 `wallet.adjust`、兑换 `redeem`、自助购买 `gift.purchase`，它们成功时由对应的事实说，只有 `refused` 一项。机台按键 `key.press`、空调 `climate.on`／`.off`／`.set_temperature`、主机 `host.switch`／`.reboot`／`.shutdown` 也是尝试（主机三项没有「被拒绝」）。另有三项是平台自己做的，单独成项：闲置自动关机 `power.off.idle.sent`（来源 `system` 的关机）、闲置自动关空调 `climate.off.idle.sent`（来源 `system` 的关空调，失败不播）和自动投币 `coin.auto.sent`（刷卡后自动投的币，`payload.cause` 为 `card`），它们不算在「关机」「投币」里。
  - **事实**：真的发生了的事，来自现场硬件或店铺账目：设备开机／关机 `power.changed.on`／`.off`（Home Assistant 看到电源从关到开或从开到关，首份快照、从 `unavailable` 恢复不算；需要实时连接）、刷卡 `card.consumed`（游戏读到卡，实体卡和虚拟刷卡都算，需要直连的 HINATA IO）、上机 `occupancy.started`、添加卡片 `card.bound`、机台入币 `cabinet.coin`、开局扣币 `cabinet.consumed`、投币计数清零 `cabinet.reset`、门锁记录 `door.record`、门锁异常告警 `door.alert`（撬锁 `29` / 密码锁定 `48`）、门锁低电量告警 `door.battery.low`（首次跨入 `<= 20%` 时触发一次），以及入场 `session.started`、停止计费 `session.stopped`、结账 `checkout.settled`、调整余额 `wallet.adjusted`、充值购买 `gift.purchased`、兑换码兑换 `gift.redeemed`、小卖铺兑换 `kiosk.exchanged`、调整资产 `assets.adjusted`、桌游上下桌 `seat.joined`／`.left`、读卡器插拔 `reader.connected`／`.disconnected`、硬件节点上下线 `node.online`／`.offline`，以及 PRiSM Launcher 上报的 `download.completed`／`.failed`／`.captcha_required`、`archive.completed`／`.failed` 和 `game.restarted`。
    有几项只在事情确实发生时说：
    - **上下桌**：一次上下桌会给同桌的每个人各记一条 `seat.changed`（用来刷新他们的页面），只有 `moved: true`（动了的那个人）那条播报。
    - **游戏自动重启**：同一个游戏两次重启相隔不到 10 分钟算同一轮故障，只播第一次；连续退出时 Launcher 最长每分钟重试一次，每次仍记进操作历史。安静满 10 分钟或换了游戏后，下一次照常播。
    - **节点上下线**：只在连接状态翻转时记一次，且只有绑定到资源的节点才记。没有缓冲时间，短暂断线重连会各播一次。
  - **提醒**：平台自己的预告，`idle.reminder`（闲置关机预告，由 Hub 在预告时间发出）和 `platform.maintenance`（系统维护：部署新版本前按构建变量 `PRISM_MAINTENANCE_NOTICE_MINUTES` 提前预告，上线后说维护完成；Bot 重连时补发完成通知）。
  **尝试和事实互不绑定**：机台可能没人发起就开了，命令也可能被接受了机台却没开。两条事件各自记录、各自播报；只有事实自己知道它回应的是哪个请求时（比如虚拟刷卡后游戏读到卡），才带上那个操作号。店家想知道「机器真的开了」就听事实，想知道「谁按了开机」就听尝试。
  每条动态交给 Bot 的帧有 `key`（目录里的项）、`resourceId`、`resourceName`、`player`（`playerId`、`displayName`、`identities`，认不出的为 `null`）、`via`（从哪里进入平台）、需要时的 `values`（填进文案的值，比如被拒绝的原因 `reason`、投币数 `coins`、刷卡方式 `verb`、结账账单 `bill`），以及 `at`。
  `via` 的取值：`page` 扫码页、`merchant` 后台、`bot`、`api`、`relay` 机台、`ha` Home Assistant、`system` 自动（目录在 `shopAnnouncementSources`）。HA 看到的电源变化是 `ha`，闲置关机、自动投币和各种预告是 `system`。
  **说什么由每个 Bot 渲染**：平台不在帧里写好文字。Hub 按每个 Bot 的模板（没有就用目录里的默认文案）渲染后再发出，格式见下文「Bot 消息」。默认文案会说出来源，比如「小明 在扫码页开启了 舞萌」「小明 通过 Bot 给 舞萌 投币」。
  Bot 自己的命令引起的动态（来源是这个 Bot）带 `botId`，且在命令协议下附带发问聊天窗口 `botChannel`：这个 Bot 已经回复过命令，不再在该聊天窗口重复播报，但播报组里的其他目的地（如店员群或店员私聊）仍会收到；不带聊天窗口的旧版接口调用仍跳过整个 Bot。下机（占用超时）是在读取时才结算的，不会实时播报。外部中继没有回报，所以经外部中继的刷卡只有虚拟刷卡的「已发出」，没有「刷卡」。

- 设备开机／关机（`power.changed.on`／`.off`）覆盖机台电源和空调，不论是平台操作、HA 手动开关和自动化还是闲置自动关机引起的。平台命令成功只代表请求被接受，是开机、关机这两个尝试的「已发出」；必须由有完整快照的当前监听器报告明确的开／关变化才算这两个事实：电源是 `on ↔ off`，空调是 `off ↔ 运行模式`，切换运行模式、调温、风速和室温变化不算。多个设备共用一个实体时合并成一条。

### 机器人工作台分组（`BotConfigV2` 与 `shop_bots`）

在「机器人」（`/merchant/:shopCode/bots`）中，除全店共享群备注名（`app_settings` `"bot.chats"`）外，**其余配置（按群身份与权限、`broadcasts` 播报方案、默认文案与命令别名、入场计费与接入凭据）均按单个独立 Bot（`shop_bots` + `shop_bot_state`）保存与生效**；旧版「资源」页中的 Bot 能力面板及旧版独立 Bot 组件已下线，多个 Bot 之间如需复用配置，可通过页面顶部工具栏的「导出配置 / 导入配置」快速迁移。页面按四个正交页签组织，默认打开「群聊与权限」：

- **群聊与权限**（`BotAccessTab`）：集中管理本 Bot 匹配的群聊与私聊渠道（如 `qq_official` 展示 `qqbot:*`，`koishi` 展示非 `qqbot` 渠道）。页面将**群聊**与**私聊对象**分为两个标签页独立管理（底层共享 `access.chats` 稀疏覆写）：**普通玩家私聊永远不会自动进入列表**，仅展示主动添加的私聊对象；添加私聊时优先提供从已绑定身份的店员（置顶）/ 玩家中点选（自动带出 `<provider>:private:<subject>`），也保留手动输入用户 ID 的入口。列表展示默认兜底规则及每个会话的名称（**群聊自动获取到平台群名、或私聊命中已绑定身份显示名时直接展示；仅在获取不到时开放手动备注**）、会话身份（`player` / `admin` / `disabled`）、命令预设（`all` 全部开放 / `readonly` 只读查询）、隐私例外（`ignorePrivacy` 同时作用于 `/list` 等在店名单命令回复与主动播报）与播报方案胶囊（`broadcastProfileIds`）。点击「微调」可展开右侧抽屉配置单会话逐条命令三态矩阵（`all` / `staff` / `disabled`，被禁用命令在执行前拒绝并返回 `400 BOT_COMMAND_DISABLED_IN_CHAT` 且不出现在 QQ 群指令面板）及单会话 `/login` 入场计费覆盖。
- **播报方案**（`BotBroadcastsTab`）：配置可复用的主动播报方案（`broadcasts.profiles`，不硬编码群号）及闲置提醒提前分钟数（`idleReminderMinutes`）；每个方案按事件目录订阅事件、配置触发来源过滤（`via`）、自定义事件文案/按钮与定时播报（`schedules`——**定时播报仅由 Koishi / OneBot 插件执行，QQ 官方机器人页面禁用创建且明确提示从 Koishi 保留的任务不会触发**）。方案支持双向查看并一键勾选订阅该方案的群聊。
- **指令与回复**（`BotCommandsTab`）：纯管理指令定义、默认中文预设切换与中英文别名（`commands.aliases`）、受限提示文案（`commands.readOnlyNotice`），并通过作用域切换器统一编辑默认指令回复模板/QQ 按钮（`commands.defaultTemplates` / `commands.defaultButtons`）及指定群聊的命令回复覆盖（`chatOverrides`）。
- **连接与基础**（`BotSetupTab`）：设置入场计费方案（`entryPricing`：`none` / `resource_group` / `plan`）、联动门锁与入场自动发密码（`door`）、显式切换接入适配器（`connection.adapter`：`"koishi"` 或 `"qq_official"`，互切无损保留两侧凭据）；当适配器为 `koishi` 时查看、签发或轮换接入 Token，为 `qq_official` 时配置 `AppID` / `AppSecret`、沙箱开关、富消息与称呼模式、回调地址复制、连通性测试及指令面板同步（有未保存修改时禁用测试/同步并提示先保存）。

切换页签、切换机器人、切换适配器或导入配置前如有未保存修改会保留或提示确认，顶部「保存」统一通过 `PATCH /api/v1/merchant/bots/:id` 提交并清理遗留旧字段以保持单一真相源；保存或 HTTP `/import` 时严格校验非空 `readOnlyNotice`、非空定时播报文本与合法时间（HH:MM）、冲突/重复命令别名及 `qq_official` 必填 `appId`。校验失败时不保存并提示错误。

页面顶部提供**导出配置**与**导入配置**（对应接口 `GET /api/v1/merchant/bots/:id/export` 与 `POST /api/v1/merchant/bots/:id/import`）：

- 导出格式为 `prism-bot-config-v2`（版本 `2`），包含规范 `BotConfigV2` 配置；**显式剥离 `connection.qqOfficial.sandbox`（以及所有 `tokenId`、`appId`、`appSecret` 等接入凭据）**。
- 导入时严格忽略任何凭据字段，保留当前 Bot 原有 `connection.adapter`、接入凭据以及现有的 `connection.qqOfficial.sandbox` 开关不变；同时兼容新版 `prism-bot-config-v2` 与旧版 `prism-bot-config`（`version: 1`）导出文件（服务端与前端自动通过迁移转换器升级为 `BotConfigV2` 后入库）；若导入配置中引用的门锁或资源组/方案不存在，会给出警告提示。

### 群聊策略、主动播报与向后兼容（`BotConfigV2`）

每个独立机器人维护结构化 `BotConfigV2` 策略（底层运行态通过 `@prism/core/src/bot-v2.ts` 与 `@prism/core/src/bot-chat-rules.ts` 统一解析，频道格式如 `qqbot:<groupOpenId>`、`onebot:<groupId>`、`qqbot:private:<userId>`）：

- **入站命令策略（`resolveBotV2ChatPolicy`）**：优先匹配 `access.chats[channel]` 具体频道，未命中时回落全局默认策略（`defaultRole`、`defaultCommandPreset`、`defaultIgnorePrivacy`、`defaultCommandPermissions`、`staffCommands`）。`role === "admin"`（管理群）展示管理指令面板、玩家 PRiSM ID 与店员快捷按钮；`role === "disabled"` 静默忽略入站命令；`role === "player"` 按预设与单群稀疏三态权限矩阵（`commandAccess[cmdId]`：`all` / `staff` / `disabled`）裁决（被单群禁用的命令在执行前拒绝并返回 `400 BOT_COMMAND_DISABLED_IN_CHAT`）。其中 `includePlayerId` 仅在管理群或「店员在单聊」时开启，普通玩家群即便发送者是店员也不暴露 `playerId` 或店员快捷按钮。
- **忽略玩家隐私模式（统一 `ignorePrivacy`）**：`BotConfigV2.access` 中每个群聊的 `ignorePrivacy`（未单独设置时继承 `defaultIgnorePrivacy`）统一同时作用于 `/list` 等在店名单命令回复与主动播报（如店内事件、闲置关机、系统维护）；**在公开群内（非单聊）仅受该群聊 `ignorePrivacy` 控制，不再因调用者是店员就绕过隐私脱敏**；仅当店铺开启 `privacyModeEnabled` 且玩家开启 `privacyMode` 时，未开启 `ignorePrivacy` 的群聊将玩家姓名掩码为「匿名玩家」。
- **主动播报与定时播报（`resolveBotV2AnnouncementDeliveries` / `resolveBotV2ScheduledRules`）**：在具体频道订阅一个或多个 `broadcastProfileIds`，引用 `broadcasts.profiles` 中已启用的方案。即使该群聊设了 `role: "disabled"` 禁用了入站命令，只要绑定了启用的播报方案依然会正常投递。定时播报 `schedules` 仅由 Koishi / OneBot 插件拉取执行，QQ 官方适配器忽略定时任务。
- **事件列表与全选**：播报面板顶部支持按事件声明的 `tags`（如「全部标签」「开关机」「门锁」「告警」「闲置」等）筛选；左侧按主标签分组列出目录里的每一项（组内按「尝试」「事实」「提醒」归类），圆点表示当前方案是否订阅，✎ 表示改过文案。右侧展示标签徽章、按结果拆分的开关、示例预览、「编辑文案」、变量说明及触发来源（`via`）过滤。
- **失效目录宽容与历史迁移**：未知事件、未知来源、合法性失败的定时规则或非法文案键在保存与导入时拒绝；读取已保存配置时忽略目录中已下架的事件/来源/模板（记录不可读时写入错误日志），其余设置照常生效。历史资源内嵌 Bot（`machine.bot`）与 `replyGroups`/`announceGroups` 在迁移与导出兼容层中自动升级为 `BotConfigV2`。

### 命令回复模板与按群覆写

在「机器人 → 指令与回复」中设置当前 Bot 默认的兜底文案、快捷按钮（`commands.defaultTemplates` / `commands.defaultButtons`）与命令别名（`commands.aliases`），并通过顶部作用域切换器为单个群聊单独覆写 `replyTemplates` / `replyButtons`（留空回退本 Bot 默认模板；禁用或未单独覆写的场景遵循当前适配器的 Markdown 与按钮能力）：

- **适配器能力声明（`BOT_ADAPTER_CAPABILITIES`）**：Koishi（WebSocket）声明 `supportsMarkdown: false`、`buttons.supported: false`，默认选用纯文本模板；QQ 官方机器人（Webhook）声明 `supportsMarkdown: true`、`buttons.supported: true`（含样式、动作类型、点击后文案、权限、行号、二次确认弹窗与上下文变量），默认选用 Markdown 模板。
- **单面板与存储解耦**：不拆分为普通/Markdown 两套面板，自定义文案统一保存在 `BotConfigV2` 的 `commands.defaultTemplates`、`commands.chatOverrides[channel].replyTemplates` 与 `broadcasts.profiles[].templates`（兼容旧版字段导入升级）。在不支持 Markdown 的适配器中仍允许写入 `#`、`**`、`> ` 等 Markdown 语法，发送时按纯文本原样输出；在支持 Markdown 的适配器中，自定义模板同样以 Markdown 渲染发送。
- **多行动态列表逐字可定制**：账单（`billing`/`logout`/`overwrite`）、物品、历史、兑换、设备状态、在店名单、桌位列表、小卖铺库存与近期动态均保留 `{receipt}`/`{result}` 快捷引用，同时暴露细粒度字段（如 `{total}`、`{balanceBefore}`、`{balanceAfter}`、`{count}`、`{items}`、`{caps}`）与对应逐行子模板（如 `billing.item`、`billing.cap`、`show.item`、`list.item` 等）。
- **按场景/事件的快捷操作按钮自定义**：除全局默认快捷栏外，支持在全局默认（`commands.defaultButtons`）、单个群聊命令回复（`commands.chatOverrides[].replyButtons`）与播报方案（`broadcasts.profiles[].buttons`）中按场景/事件配置按钮模式（`default` / `append` / `replace` / `none`）与自定义按钮，按钮文案和指令支持插入当前消息上下文变量（如 `{playerId}`、`{player}`、`{device}`）。

`login`／`入场`、`bind`／`prism.bind`、`table`／`上桌` 共用模板（兼容旧 `mahjong`）。

模板保存在 Bot 的 `BotConfigV2` 中，复用机器人更新接口及 `config.changed` 刷新。省略该字段的更新保留已有模板，传 `{}` 恢复全部默认。每条最多 2000 字；未知场景、未知变量、不完整括号、消息标签以及缺少必要变量均拒绝保存。模板只进行一次变量替换，不执行表达式，变量中的花括号不会再次展开。

- 钱包支持 `{balance}`、`{paid}`、`{free}`、`{currency}`，余额与货币名必须保留。普通设备操作支持 `{device}`，投币还支持 `{count}`。
- 入场成功支持 `{stopped}`（必须保留，以便提示被结束的计费方案），重复入场支持 `{plan}`。代玩家操作保留包含玩家身份的 `{result}` 消息块，昵称仍由 Bot 按聊天平台解析。
- 账单保留 `{receipt}`，开门保留 `{result}`（含临时密码与有效期），物品、历史、兑换、查人、桌位等复杂结果保留 `{result}`。可以调整这些消息块前后的文字；块内的明细和计费状态由系统生成。
- 所有命令都有「参数／权限提示」和「操作失败」模板，必须保留 `{reason}`；权限检查、金额计算、门锁密码和实际操作结果不受文案影响。物品／历史为空、兑换无物品、入场无需计费有独立场景。

只对通过 `command`／`say` 协议执行的命令生效；旧版插件自行格式化的 HTTP 回复、插件本地断网／超时提示不在此范围。未设置模板时保持原有回复。

### 播报消息模板

每个播报方案（`broadcasts.profiles[]`）可以为目录里的每一项写自己的文案，尝试的每个结果各有一份文案；闲置提醒分店内无人、单台设备闲置两种，系统维护分预告和完成两种。文案存在方案的 `templates`，键为 `announce.<目录里的项>.message`，如 `announce.power.on.sent.message`；闲置提醒为 `announce.idle.reminder.shop_empty` 和 `announce.idle.reminder.device_idle`，系统维护为 `announce.platform.maintenance.ahead` 和 `.done`。迁移 `0053` 把旧的类型名和对应的模板改成了新名字，旧的「操作被拒绝」模板用的是已经不存在的 `{action}`，迁移时去掉了。

每项都可用 `{player}`（平台昵称；认不出的卡为「未绑定的卡」，扫码页无关联玩家档案时为「玩家」，后台／店员代操作没有玩家时为「店员」）、`{device}`（设备名）和 `{where}`（从哪里来：在扫码页、在后台、通过 Bot、通过接口，其他来源为空），另外按项开放：被拒绝和失败的 `{reason}`，刷卡的 `{verb}`（刷卡或虚拟刷卡），投币的 `{coins}`，机台账目的 `{coins}`、`{credits}`、`{credit}`，空调调温的 `{temperature}`，机台按键的 `{key}`，门锁常开配置的 `{mode}`，门锁远程管理的 `{operation}`，调整余额和结账的 `{amount}`，添加卡片的 `{card}`，结账和结账失败的 `{bill}`（整份账单；结账失败只在余额不足时附账单，其他情况是一句话）；闲置提醒用 `{devices}` 和 `{minutes}`，系统维护预告用 `{minutes}` 和 `{expected}`。除闲置提醒和维护预告的 `{minutes}` 外，变量都可以不写。预览、校验、恢复默认和保存方式与命令回复相同。

文案逐 Bot、逐播报方案渲染，不会改变发不发、发到哪里、真实事件和自身命令去重；昵称继续作为玩家片段交给聊天平台解析。模板不写入 WebSocket attachment，避免长文案超出休眠连接附件大小上限。未设置的消息保留原文案。

### 独立 Bot 实体与集成协议下发（`GET integration/bot`）

每个机器人作为独立实体的生命周期在「机器人」页（`shop_bots`）管理（迁移 `20261207174418_standalone_shop_bots.sql` 已将历史挂在 `machines` 上的 Bot 自动迁入独立表，且本地 SQLite 运行时兼容回填）。签发 Koishi 接入凭据只显示一次；删除 Bot、停用 Bot 或「重新签发」都会吊销旧凭据并断开旧 WebSocket 连接；**Bot 连接从不隐式创建实体**：未关联活跃机器人的凭据在连接、读取 Bot 配置或按身份上桌时返回 403 `BOT_RESOURCE_MISSING`；配置无法解析时返回 503 `BOT_CONFIG_UNREADABLE`。

仪表板与机器人页显示 Koishi Bot 在线、离线或未知，并统计启用中的 QQ 官方机器人；旧版已迁移资源不再在「资源」页重复展示为物理设备。

Koishi 插件本地只需要 API 地址和接入凭据：凭据自己指明店铺，插件直接连 `/integration/ws`，连上后从 `integration/bot` 读到店铺编号，用于构造网页链接。旧配置里的店铺编号仍被接受，但不再需要。其余都由 `GET integration/bot` 下发：

| 字段 | 来源 |
| --- | --- |
| `bot` | 独立 Bot 的 `id` 与名称（名称也用于操作流水及 Home Assistant 监听名单） |
| `settings` | 由 `BotConfigV2` 编译/导出：默认及按群命令策略（兼容 `chatRules` 与 `access`）、入场自动门锁密码（`doorPasswordOnEntry`）、默认 `replyTemplates`、`commands.aliases` 与闲置提醒提前分钟数（`idleReminderMinutes`） |
| `staff` | 自动推导：店铺负责人和在职员工的账号绑定的平台身份 `{provider, subject}` |
| `currencyName` | 自动推导：店铺余额资产的名称 |
| `door` | Bot 设置中选择的门锁；没选时若店里只有一个门锁就用它 |
| `tables` | 自动推导：带 `table` 能力的桌游资源，含名称、别名和开桌人数（即资源的容量） |
| `billingEnabled` | 自动推导：通过这个 Bot `/login` 入场是否计费，即 `entryPricing`（`"resource_group"` 或 `"plan"`）解析后绑定了有效计费方案（若选 `"none"` 或所绑资源组未设方案则为 `false`） |

机器人连上 WebSocket 后先读取这份配置，再发送 hello（名称和闲置提醒提前量取自配置）。**监听 Home Assistant 不是店家的开关**：能连上 Home Assistant 的 Bot 一律在 hello 里声明，由平台按店铺的监听名额自己挑谁在听、听哪些连接；换人、断线、停用都由平台调度，店家不用管。商家保存任何机器人/资源/资源组计费方案、快速创建计费、导入店铺数据，以及员工通过机器人绑定平台身份后，Hub 会向所有在线机器人推送 `{"type":"config.changed"}`，机器人重新读取并再发一次 hello；不再允许监听时，它正在监听的 Home Assistant 会交给下一个监听者。Bot 被停用时该接口返回 `403 BOT_DISABLED`。

每个 Bot 的入场计费方案在「机器人 → 连接与基础 → 入场计费」（`entryPricing`）中独立选择：**按资源组默认方案**（如放在麻将区即使用麻将区方案）、**指定具体计费方案**或**不计费（`none`）**。玩家通过它 `/login`、`/入场` 时，按这个 Bot 的 `entryPricing` 开始计费；Bot 替玩家操作其他设备或麻将桌时，检查的仍是目标设备或桌游桌本身的方案。当 `entryPricing` 设为不计费或所属资源组未绑定方案时，`/login`、`/入场` 返回 `409 RESOURCE_NOT_BILLED`（插件提示「这里不计费，无需入场」）。配置里的 `billingEnabled` 只描述这个 Bot 自己的入场计费开关；钱包、账单、结账、兑换、上下桌、`list` 等命令一律交给平台按对应玩家或目标资源判断。方案或机器人设置变更后平台会推送 `config.changed`，Bot 重新读取。

### 按外部身份上下麻将桌

- `POST integration/players/by-identity/table`，`{identity, table, action: "join" | "leave"}`。`table` 可以是桌游桌资源的 ID、名称或别名。上桌即玩家本人的确认：等位开始资源方案，直接开局则开始对局方案，依赖与冲突统一交给计费编排器；不需要先入场。直接加入另一桌原子换桌，同方案保持计时，失败保留原桌及计费。返回 `{table: {capacity, seats}, billing: {remaining}, movedFrom?: {id}}`，重复加入原桌返回 `alreadySeated: true`。错误包括 `TABLE_NOT_FOUND`、`TABLE_FULL`。Bot 店员可使用 `/上桌 a @玩家`、`/下桌 a @玩家` 代操作，普通玩家仅能操作自己。
- `GET integration/tables`：每张桌的座位 `{playerId, name, playing}`，供机器人列名单和不带桌名的下桌。
- 下桌只结束座位当前所在的 session（已开局为麻将方案，等位中为麻将桌自己的等位方案），响应带 `billing.remaining`：还在计费的方案名，机器人回复「仍在计费：…」。见 [卡片、占用与查人](occupancy.md#3-麻将等位)。
- `GET integration/roster` 列出在店的人：每人只列一处，正在占用的资源（麻将桌和其他游戏机一样，带人数/容量）或最具体的方案；`?name=` 只列一个资源或一个方案。
- **Bot 消息**（`@prism/core` 的 `bot-message.ts`）：平台写给 Bot 说的话是片段数组，`{"text":"..."}` 是原样文字，`{"player":{"playerId","displayName","identities"}}` 是一位玩家，由 Bot 换成它所在聊天平台上的称呼（群昵称只有 Bot 拿得到）。Bot 只做片段到聊天消息的映射，不认识的片段有 `text` 就说 `text`，否则略过，以后加片段类型（如图片）旧插件也不会出错。
- **命令协议**（`commands: 1`）：和 HINATA IO 的 MachineRelay 一样，协议在 `durable-objects/shop-hub-bot.ts`，ShopHub 的 `webSocketMessage` 只负责分发，命令在 `resources/bot-commands.ts` 里直接调用店铺的服务，不经过 HTTP 路由，说什么由 `resources/bot-replies.ts` 写。
  - Bot → 平台：`{"type":"command","id","name","args":[…],"from":{provider,subject,name},"target"?:{…},"channel","isDirect"?:boolean}`。`name` 是插件注册的命令名，`args` 是玩家打的参数（都是字符串），`target` 是 @ 的那个人，`channel` 是命令发在哪（`onebot:群号`，私聊是 `private:用户`）；可选 `isDirect: true` 显式标记该消息来自私聊（兼容不带 `private:` 前缀的适配器，平台侧据此跳过 `observed_chats` 自动录入、跨 Bot 群去重与群名片提取；未携带 `isDirect` 的旧版插件继续按 `channel` 前缀兼容识别）。
  - 平台 → Bot：`{"type":"say","replyTo"?,"to"?,"message":[…],"done"?}`。带 `replyTo` 的是对那条命令的回答，`to` 缺省就是原处，`done` 标最后一句；不带 `replyTo` 的是店内动态和闲置提醒，`to` 是播报组给出的目的地，一处一帧。
  - **主动播报**：Bot 播报什么、发到哪里、怎么说，由 `resolveBotAnnouncementDeliveries` 读取规范 `chatRules[].announcements`（若未配置 `chatRules` 则兼容读取 `announceGroups`），没有任何订阅或目的地就什么都不播。一条动态向每个订阅了该事件且来源符合的聊天窗口按各自文案发送（写了来源时，没有 `via` 的动态不算）。**目的地不分群和人**，都按 Bot 的写法：群是 `平台:群号`，个人（包括店员）是 `平台:private:用户号`。同一个目的地只投递一次；这个 Bot 自己的命令引起的动态会跳过已直接回复该命令的聊天窗口，而其他目的地（如店员群或店员私聊）仍会收到播报（不带聊天窗口的旧接口调用仍跳过整个 Bot）。闲置提醒（`idle.reminder`）是可选的一项：有聊天或播报组打开它且 `idleReminderMinutes` 大于 0 时才安排预告，多个 Bot 取最长的提前量。
  - 谁能做什么由平台判断：只读模式下改变状态的命令只有店员能用，带 `target` 只有开了员工命令的店员能用（且必须是同一个聊天平台），`add`／`addx`／`del`／`overwrite` 必须带 `target`（`add` 增加免费余额及可选付费余额，`addx` 仅增加付费余额），Bot 不计费时入场直接回「这里不计费」，`off` 可设为只有店员能用。被拒绝时按命令说（如「投币失败，机台里的币已经够了，先玩完再投」），到店校验回网页链接，平台内部错误只说「操作失败，请稍后再试」。
  - **小卖铺库存**：`库存 [小卖铺]` 谁都能查（不改状态，只读模式下也能用），列出每台小卖铺（停用的标「已停用」）每件商品的剩余数量、「不限量」或「已售罄」，给的是精确数字（扫码页只在剩 5 件以内时说）。`补货 [小卖铺] <商品> <数量>` 是店员命令：要开「店员命令」且发送者是店员，另外按网页同一套规则认出能改店铺的员工（`writableStaffOfAccount`），**只读员工被拒绝**。插件把整行原样发来，平台读最后一个词为正整数数量，前面先整体当商品名（可带空格，不分大小写），对不上再拆成「小卖铺名或别名 + 商品名」；多台有同名商品时要求指明小卖铺。不限量的商品不能用它开始计数（那会开始限制售卖），回复让店员去后台设置。成功后记一条 `stock.adjusted` 事件（员工、来源为这个 Bot），小卖铺页面随之重读；订阅「调整库存」的播报照常发出，发命令的聊天窗口除外。两条命令需要 `koishi-plugin-prism` 0.8.0。
  - 同一个 `id` 再来一次（丢了回答后重发）只执行一次，平台把第一次说的话原样再说一遍（保留 10 分钟）。令牌只在连接时验一次；撤销令牌、删除或停用 Bot 时平台通知 Hub，这样的连接以 4003 断开；切换到 `qq_official` 适配器时以 `4004`（`adapter switched`）断开。
  - 插件仍用 `request` 帧问 `version` 和测速，经平台的集成路由执行。

### 独立店铺机器人（`shop_bots` / `BotConfigV2`）与 QQ 官方机器人（Webhook 适配器）

PRiSM 的机器人已从物理资源（`machines` / `device_capabilities`）彻底独立为 `shop_bots` + `shop_bot_state`（迁移 `20261207174418_standalone_shop_bots.sql` 自动无损迁移历史 Bot 的 `id`、`public_id`、`token_id`、`secret_json` 与原入场计费绑定），并在商家后台拥有独立一级入口「机器人」（`/merchant/:shopCode/bots`，四大正交页签：**群聊与权限**、**播报方案**、**指令与回复**、**连接与基础**）。

为避免 Cloudflare Durable Objects 维护 WebSocket 长连接产生额度消耗，PRiSM 内置了基于腾讯 QQ 机器人开放平台 HTTP Webhook v2 的无状态适配器（模块化拆分在 `packages/server/src/resources/qq-bot/`，路由入口 `routes/platform/qq-bot-webhook.ts`），与 Koishi 共用同一套 `BotConfigV2` 模型、指令引擎（`judgeBotCommand`）与解耦播报方案路由（`resolveBotV2AnnouncementDeliveries`）。

- **无损适配器切换与配置方式**：在「机器人 → 连接与基础」中直接选择 `/login` 入场计费方案（`entryPricing`：`none` / `resource_group` / `plan`，不再绑死物理资源组）、门锁联动，并无损切换 `connection.adapter`（`"koishi"` | `"qq_official"`）。QQ 官方机器人密钥经 `URL_ENCRYPTION_KEY` 加密保存在 `shop_bots.secret_json`（不明文回传），接口响应返回 `hasQqOfficialSecret` 与 `qqOfficialWebhookUrl`（`https://<origin>/integration/qq-bot/<botPublicId>`）；Koishi 密钥保存在 `api_tokens` 并通过 `shop_bots.token_id` 关联。**Koishi 与 QQ 官方机器人互切完全无损**：保留双方已保存凭据，非激活侧由运行时拦截（`adapter === "qq_official"` 时 Koishi HTTP 返回 `409 BOT_ADAPTER_INACTIVE` 且 WS `4004` 断开；`adapter === "koishi"` 时 QQ Webhook 返回 `404`）。
- **正交四支柱与零硬编码播报方案**：
  - **群聊与权限（`access`）**：唯一权限中心。UI 将**群聊**与**私聊对象**拆分为独立视图管理（底层继续统一存在 `access.chats`）：将**会话身份**（`player` 玩家群/常规私聊 / `admin` 管理群/管理视图 / `disabled` 停用命令；其中「管理群」决定展示管理指令面板、玩家 PRiSM ID 与店员快捷按钮，店员在任意非停用群同样可执行管理命令）与**统一三态命令权限**（基于 `全部开放` / `只读查询` 预设，叠加默认与单会话稀疏覆写：`all` 所有人 / `staff` 仅店员 / `disabled` 停用，支持在只读会话单独放开指定命令或在玩家群将 `/off` 等高风险命令设为仅店员）彻底拆清；表格同时管理会话名称（自动获取到平台群名或已绑定店员/玩家身份显示名时直接展示，仅获取不到时开放手动备注）、会话身份、命令预设、隐私开关（同时作用于回复与播报）与播报方案胶囊（`broadcastProfileIds`），支持在「私聊对象」页签从已绑定身份的店员（置顶）/ 玩家中直接点选或手动添加用户 ID，侧滑「微调」抽屉提供单会话逐条命令三态矩阵与单会话 `/login` 入场计费覆盖。按 `botId` 严格隔离 `qqbot:*` OpenID，避免多 AppID 间串群。
  - **播报方案（`broadcasts`）**：可复用方案列表（含一键场景预设：店员运维与告警、机台开关机实况、入场与账单动态、自定义方案）与 `idleReminderMinutes`；方案内**不写死任何群号**，导出/导入或跨平台迁移零失效群 ID，并支持在方案内双向反查并一键勾选订阅群聊。
  - **指令与回复（`commands`）**：纯管理指令定义、中英文别名、受限提示文案（`readOnlyNotice`），并通过内联作用域切换器（`默认文案` / 指定群覆盖）统一管理回复模板与 QQ 按钮；不重复放置任何命令权限开关。
- **回调路径**：`POST /integration/qq-bot/:botPublicId`（位于 `/integration/*`，已被 `wrangler.jsonc` `run_worker_first` 放行，且不经过 `/api/v1` 的 `{ data }` 包装，确保符合腾讯原始 JSON 回包格式）。
- **回调验证、验签与跨 Isolate 去重**：
  - `op = 13` 回调地址验证：严格校验 `plain_token`（`1..256` 字符）与 `event_ts`（数字字符串，最大 `32` 位），不合规请求直接返回 `400 VALIDATION_FAILED`，防止将 Webhook 端点当作通用签名预言机；将 `botSecret` 重复并截断至 32 字节作为 Ed25519 Seed，对 `event_ts + plain_token` 签名并返回 `{ plain_token, signature }`。
  - 其余回调请求必须通过 `X-Signature-Ed25519` 与 `X-Signature-Timestamp` + 原始请求体字节的 Ed25519 验签，并强制校验 `X-Signature-Timestamp` 处于 ±5 分钟（`300s`，与 `bot_webhook_dedup` `10` 分钟过期窗口及平台周期清理配合）新鲜度窗口内（同时校验 `X-Bot-Appid`），验证或时间窗失败返回 401/403。
  - 幂等去重采用「内存缓存 + D1 `bot_webhook_dedup` 表（`INSERT OR IGNORE`，TTL `600s`）」双层原子占位（迁移 `20261203074112_identity_names_json_and_bot_dedup.sql`；本地 SQLite 运行时同样建表），避免腾讯回调超时重试落到不同 Cloudflare Worker Isolate 时重复执行入场、结账或余额变动；平台 Cron（`purgeExpiredPlatformState`）全局回收过期行，删除单个 Bot 时也会同步清理其 `bot_webhook_dedup` 与 `shop_bot_state` 数据。
- **事件分发、连通性测试与被动回复**：收到 `op = 0` 的 `GROUP_AT_MESSAGE_CREATE`、`GROUP_MESSAGE_CREATE`、`C2C_MESSAGE_CREATE` 后，在 Worker 内先按 `resolveBotV2ChatPolicy` 校验聊天规则（`role === "disabled"` 时静默丢弃，不发送输入态提示或未授权卡片；非命令 C2C 自动回复亦受同一规则约束），再执行 PRiSM 命令并返回 `{ op: 12 }`（HTTP Callback ACK）。回复消息通过 `POST https://api.bot.qq.com/app/getAppAccessToken` 缓存凭证，当下游请求返回 HTTP `401` 或 token 失效错误码（`11244`/`11242`）时自动清空缓存并刷新重试一次；支持在后台「连接与基础」点击「测试连接」（`POST /api/v1/merchant/bots/:id/qq-bot/test`）强制拉取一次 `access_token` 测验凭据与耗时。调用 `POST /v2/groups/{group_openid}/messages` 或 `POST /v2/users/{user_openid}/messages` 时自动递增 `msg_seq`，全程不唤醒 `ShopHub` Durable Object。店员命令支持通过玩家 ID 或唯一昵称定位目标，遇到多个同名玩家时直接拒绝（`PLAYER_AMBIGUOUS`）并在 QQ 内列出可点击的候选 `playerId`，避免误操作。
  - 公开群内关闭 `/list` 的店员隐私绕过，并在公开群即使由店员触发命令时也仅在 `role === "admin"` 管理群展示 `playerId` 与店员快捷动作按钮，防止在玩家群泄露玩家 ID 或店员操作按钮。
  - 设备与桌游命令支持多词参数连接（例如 `/on Maimai DX 1`、`/show Desk A 1`、`/下桌 Desk A 1`），店员亦可使用 `/下桌 <playerId>`（或 `@成员`）直接替指定玩家离桌。
  - `/show` 卡片中的「关机」按钮受该聊天 `commandAccess.off` 权限裁决（`disabled` 或非店员且 `off === "staff"` 时不渲染）；操作日志 `botCommandRecord` 会对包含自定义别名的 `bind`、`prism.bind`、`redeem` 参数做脱敏掩码，避免绑定码或兑换码明文落入操作流水。
- **统一指令目录与商家别名**：`@prism/core/src/bot-command-catalog.ts` 是所有 Bot 命令与快捷按钮的唯一真相源（`BOT_COMMAND_CATALOG` 与 `BOT_QUICK_ACTION_CATALOG`，涵盖玩家/店员指令、小卖铺 `shop.stock`/`shop.restock` 与支持分类筛选的店员流水 `/events [筛选/条数]`）；默认采用英文规范指令名，后台支持一键切换中文指令预设，或在「机器人 → 指令与回复」（`commands.aliases`）中自定义每条命令的主展示名与额外别名。解析时同时兼容自定义别名、默认中文别名与英文规范 ID。`BotReplyAction` 支持回调指令（`command`，映射为 QQ `action.type = 1`）与网页直达链接（`url`，映射为 QQ `action.type = 0`）。
- **干净的 Markdown 卡片、宽度感知排版与上下文去重按钮**：
  - 默认启用 `richMessages: true`，全量默认回复卡片（`render.ts`、`bot-replies.ts`、`bot-stock.ts`、`roster.ts` 及默认模板）采用紧凑清爽排版：**移除大段 `> ` 灰色引用块与 `***` 分割线**，标题不再冗余拼接 `· {shopName}` 后缀，移除多余引导空话，直接使用标题加粗正文与行内列表。
  - **玩家自查脱敏与店员闭环**：默认 `includePlayerId: false`——普通玩家自查时不再展示内部 `playerId`、自查指令不再冗余拼接个人标识；仅管理群（`role === "admin"`）与单聊中的已绑定店员开启 `includePlayerId: true`，仅 `isStaffUser && (isPrivate || isAdminGroup)` 开启店员快捷按钮（`allowStaffDecorations`），并在 `player` 片段后附带可点击 `<qqbot-cmd-input text="<playerId>" show="<playerId>" />` 及完整的店员 `/billing <playerId>` 钻取与账务微操入口。
  - **店员玩家卡片不重复操作**：一键执行的操作只做成按钮，文字行 `🛠️ 店员操作` 只放需要再填金额或桌名的 `<qqbot-cmd-input>`（加赠送、加付费、扣余额；在店或状态未知时另有调价结账、代上桌），正文已带玩家 ID 时不再重复玩家。回复卡片第一行固定为查询（账单/概览、钱包、记录、物品），其下为处理（在店：代为退场、免单结账、代下桌；不在店：代为入场）与「打开后台」；播报卡片最多两行，完整操作从「玩家概览」进入；在店状态未知时不显示入退场按钮。UUID 形式的 `playerId` 只显示前 8 位，点按仍填入完整 ID。携带玩家 ID 的行内指令一律不用 `<qqbot-cmd-enter>`：该标签没有 `show`，QQ 会直接显示整条命令。
  - **零强制全局底栏 + 自动去重重排（`packQqButtonsIntoRows`）**：`DEFAULT_BOT_QUICK_ACTIONS` 默认为空数组 `[]`（不再向每条回复强制追加 7 个全局按钮，仍可在后台按需选配 `qqOfficial.quickActions` 与 `broadcastQuickActions`）。渲染键盘时先通过 `qqButtonDedupKey` 剔除当前刚执行命令对应的重复按钮（`currentCommandId`）及语义相同的命令/链接按钮，再由 `packQqButtonsIntoRows` 按视觉宽度预算（`buttonVisualUnits`，单排最多 4 格、1–4 列对应宽度上限 `26/14/10/8`，外链按钮预留额外图标宽度 `+4`）自动分排，避免网页直达链接等长按钮被 QQ 客户端截断为「打... 🔗」。
- **玩家快捷操作与网页自动化引导**：未绑定的 QQ 官方机器人（`qqbot`）用户执行日常命令（如 `/login`、`/wallet`、`/billing`、`/上桌` 等）时**不会直接自动新建空玩家档案**，而是返回 `PLAYER_IDENTITY_NOT_FOUND` 并附带 `/t/:shopCode`「网页自助绑定」入口及 `/bind 绑定码` 引导（单聊附带“前往店铺 QQ 群 `@我` 发送”提示）；玩家打开网页获取绑定码并在群内 `/bind` 时，若该网页账号在本店已有档案则直接挂回原档案，仅当尚无任何档案且店铺启用 `autoRegister` 时才创建新档案。已绑定玩家在 `/login`、`/billing`（余额不足时突出展示「前往网页充值」）、`/wallet`（附带 `<qqbot-cmd-input>` 兑换码快捷输入）、`/list`、`/show`（附带按权限裁剪的开关机按钮与投币/刷卡/续时快捷输入）、`/table.list`、`/items`、`/history`、只读模式拦截、未绑定提示与单聊引导中均获得精准的上下文气泡按钮（如只读拦截展示「打开店铺网页」、空桌列表无多余按钮、`entry` 展示「预览账单」、条件「门锁密码」与「退场结账」）。
- **四级自动降级**：若域名未加入 QQ 开放平台白名单或未开通按钮/Markdown 权限，适配器按「Markdown + 完整按钮 → 剥离 URL 按钮（保留回调按钮）与外链 → 纯 Markdown（含剥离外链重试，不重复发送已剥离分支）→ 纯文本（`msg_type = 0`，外链被拒或被动序号到达 `msg_seq = 5` 时自动剥离外链，避免超出 `msg_seq <= 5` 上限）」顺序自动降级。收到回调按钮触发的 `INTERACTION_CREATE` 事件时，立即调用 `PUT /interactions/{interaction_id}`（`{ code: 0 }`）消除加载转圈，群内回调同时异步补采未知群信息（`recordObservedGroupIfMissing`），再用外层 `event_id` 被动回复。自定义回复模板校验同时放行安全 QQ 行内指令标签 `<qqbot-cmd-input ... />` 与 `<qqbot-cmd-enter ... />`。
- **单聊输入状态、富媒体与多作用域名称显示**：单聊收到允许的指令时会使用 `defer(...)` 异步下发 `msg_type = 6`（`input_notify`）正在输入提示（失败写入 `log.warn`）；`BotMessage` 中的图片段（含被动回复及主动播报如 `gift.purchased` 充值凭证图）复用共享媒体上传辅助函数经 `/v2/groups/{group_openid}/files` 或 `/v2/users/{user_openid}/files` 上传并以 `msg_type = 7` 发送；支持通过 `qqOfficial.nameDisplayMode`（`group_card` / `nickname`）控制优先渲染当前群名片（读取 `player_identities.names_json` 的 `group:<group_openid>` 键）或全局昵称（`default` 键），管理群与店员单聊同时附带规范 `playerId` 消歧。
- **全店共享群聊通讯录（`bot.chats` + 运行态观测）**：支持 `GROUP_ADD_ROBOT`、`GROUP_DEL_ROBOT`、`GROUP_MSG_REJECT`、`GROUP_MSG_RECEIVE`、`FRIEND_ADD`、`FRIEND_DEL`、`C2C_MSG_REJECT`、`C2C_MSG_RECEIVE`。启用 `welcomeEnabled: true` 时，进群与加好友会自动使用 `event_id` 被动回复欢迎卡片；收到 `GROUP_DEL_ROBOT` 时从 `shop_bot_state`（`qq_groups`）移除该群并清理对应特定群指令面板；`C2C_MSG_REJECT` / `FRIEND_DEL` 与 `C2C_MSG_RECEIVE` / `FRIEND_ADD` 会持久化更新 `shop_bot_state`（`qq_c2c`），拒收或删好友后自动跳过对应该用户的主动推送与单聊指令面板分发。
  - 全店会话备注配置统一保存在 `app_settings` `"bot.chats"`，由 `GET/PUT /api/v1/merchant/bot-chats` 与 `GET /api/v1/merchant/bots/:id/chats` 读写，合并 `shop_bot_state` 中的群聊观测（`observed_chats`、`qq_groups`、`qq_status`），按 `botId` 严格隔离 `qqbot:*` OpenID。**普通私聊与 QQ `qq_c2c` 事件不会自动录入 `observed_chats` 或列表**：`qq_c2c` 仅用于向已主动配置的私聊条目补充 `rejectProactive` 拒收状态；同时接口返回按适配器过滤、店员置顶的 `privateCandidates` 供商家挑选绑定私聊播报/权限，并为已配置的 `kind === "private"` 条目解析已绑定身份的 `fetchedName`、`playerId` 与 `isStaff` 标记；商家后台仅在未返回 `fetchedName` 时开放手动备注输入。
- **身份、目的地与全量主动推送**：平台标识为 `qqbot`；群聊目的地写作 `qqbot:<group_openid>`（或 `qqbot:group:<group_openid>`），单聊目的地写作 `qqbot:private:<user_openid>`。以下三类主动通知均直接经 HTTPS OpenAPI 投递到当前启用（`adapter === "qq_official"` 且已配置 `appId` 与密文）的 Bot 播报方案订阅频道，并统一遵守群/C2C 拒收过滤、自身命令窗口去重以及与 `ShopHub` 共享的隐私模式判断（`isPrivacyActiveForAnnouncement`，读取 `app_settings` 的 `player.privacy` 与聊天隐私例外 `ignorePrivacy`），`idle.reminder` 与 `platform.maintenance` 同样读取店铺名称与编号作为卡片及按钮上下文（`ShopHub` 异步调用写入错误日志以便排查）：
  - 店铺动态播报：`announce()` → `deliverQqOfficialAnnouncements`
  - 闲置关机提醒（`idle.reminder`）：`ShopHub`（即使无任何 Koishi WebSocket 在线连接，也会读取数据库中已启用 `qq_official` 机器人的 `idleReminderMinutes` 与 `idle.reminder` 订阅安排预警并在 `botsChanged()` 时重算定时器）→ `deliverQqOfficialIdleReminders`
  - 平台维护通知（`platform.maintenance`）：`deployment-gate.ts` → `deliverQqOfficialMaintenance`
- **从 OneBot 无损迁移至 QQ 官方机器人**：由于 QQ 官方机器人使用按 Bot 隔离的 `openid`（而非真实 QQ 号），无法通过 `identity-conversion` 直接转换。店家可在「设置 → 玩家与身份 → 必绑平台身份」中勾选 `qqbot`（并同步更新下方「绑定提示」）：历史 `onebot` 身份完整保留，老玩家下次扫码或打开店铺主页时会自动进入标准绑定页面，按店家设置的绑定提示在 QQ 官方群发一次 `/bind` 即可把 `qqbot` 挂回原档案并保留余额与卡片；并行期误发给旧 Bot 的绑定码会被拒绝且不消费验证码。
- **群聊规则驱动的多档指令面板同步**：支持通过 `POST /api/v1/merchant/bots/:id/qq-bot/sync-commands`（保存启用了 QQ 官方适配器的机器人、`/bind`、`GROUP_ADD_ROBOT`/`GROUP_DEL_ROBOT`、店铺成员或权限变更、网页/员工确认绑定及员工增删玩家 `qqbot` 身份或删除含 `qqbot` 身份玩家时均会自动尽最大努力触发对应作用域同步）经 `resolveQqGroupPanelRouting` 根据 `BotConfigV2.access` 解析群聊身份（`player` / `admin` / `disabled`）与逐群 `commandAccess` 三态权限矩阵（`all` / `staff` / `disabled`；管理面板优先纳入 `shop.restock`/`shop.stock`，已绑定单聊面板纳入 `shop.stock` 并尊重自定义禁用/店员规则），调用腾讯 `/v2/panels` 接口自动管理 5 档活跃面板（不再包含 `group_uninitialized`；当全局未绑定单聊权限不完全开放时清理/过滤 `c2c_unbound` 并跳过已禁用的 C2C 私聊），且对特定群与特定单聊变更采用**先删旧档再添新档的两阶段同步**，避免面板变更时短暂重叠或遗留陈旧面板，并同步遵循 `access.staffCommands` 与 `commands.aliases`。
- `POST integration/players/by-identity/presence` 回答一位玩家是否在店、计费哪些方案、占用哪些资源。`GET integration/sessions/active` 的每条 session 带 `pricingConfigId` 与 `planName`。

### 常用玩家动作

### 在场客流与设备状态

机器人对自己投资的入口可以读取「在场玩家」和店内设备上报：

| 路由 | 用途 |
| --- | --- |
| `GET /api/v1/shops/:shopCode/integration/roster` | 在店的人，每人只列一处（见上文）。每位成员带 `displayName` 与 `identities` (provider+subject)；认不出主人的刷卡不产生占用，不会出现在这里。机器人在 `/list` 里用 `identities` 中的 `subject`（平台用户 ID）去调用聊天平台 API 拉昵称，而不是直接显示后台存的 `displayName`。 |
| `GET /api/v1/shops/:shopCode/integration/sessions/active` | 列出在场所有活跃 session，含 `playerDisplayName`、`identities`、`startedAt`、`label`、`elapsedMinutes`、`pricingConfigId`、`planName`。 |
| `GET /api/v1/shops/:shopCode/integration/device-states` | 列出每台已启用、绑定了电源的设备的电源状态。设备所在的 HA 连接处于事件驱动时读存储的事实，**不去问 Home Assistant**；无状态时才现场读取 Home Assistant 且不记录（电源可能在平台外被改动，所以这时每次请求都会现查，会变慢）。`state` 为 `on`/`off`；读不到时 `status` 为 `offline`、`state` 为 `unknown`（无状态时存储里残留的旧值是历史，不是当前状态，不再拿来顶替）。`metadata.aliases` 为设备别名。bot 的 `/show` 直接消费。（插件原来的无人自动关机 `powerOffInterval` 已删除，改为后台的「闲置自动关机」。） |

平台昵称的取法因适配器而异：Koishi 走 `session.bot.getUser(qq)`，AstrBot 在 aiocqhttp 走 `bot.call_action("get_stranger_info", user_id=qq)`，telegram、微信、Aime 等按对应适配器提供的方法拉取；取不到则退化为后台存的玩家名。机器人不要把后台存的 displayName 直接写进消息，避免不同身份来源的玩家出现 `Player 123` 这种开发者命名。

### 按外部身份的玩家动作

Integration player actions 都在 `/api/v1/shops/:shopCode/integration/players/by-identity/*` 下：

| 路由 | 用途 |
| --- | --- |
| `POST /resolve` | 查找已绑定玩家。 |
| `POST /register` | 查找或注册玩家，并绑定外部身份。 |
| `POST /session/start` | 给玩家开启一条计费 session。 |
| `POST /checkout/preview` | 预览玩家当前 session 结算。 |
| `POST /checkout/confirm` | 确认玩家当前 session 结算。 |
| `POST /sessions/:sessionId/stop` | 停止这名玩家名下的某一条 session，不论它由谁开启。 |
| `POST /wallet` | 查看玩家钱包。 |
| `POST /assets` | 查看玩家资产与流水。 |
| `POST /history` | 查看玩家计时记录。 |
| `POST /redeem` | 为玩家兑换礼物码。 |
| `POST /device-actions` | 按玩家外部身份申请设备动作，例如投币或 Aime 扫卡。 |

示例：平台用户第一次发送 `/入场`，不存在就自动注册，并开始这个 Bot 的计费方案：

```bash
curl -X POST https://prism.example.com/api/v1/shops/:shopCode/integration/players/by-identity/session/start \
  -H "Authorization: Bearer <integration-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "identityKey": "onebot:123456",
    "autoRegister": true,
    "displayName": "onebot:123456"
  }'
```

开始哪个方案只由发请求的 Bot 设置中的入场计费绑定决定（见上文「独立 Bot 实体与集成协议下发」）；请求携带旧版 `pricingConfigIds` 或 `label` 时返回 `400 VALIDATION_FAILED`；`pricingConfigId`、`entry` 不决定计费。麻将由上下桌接口开始和结束计费，不再由机器人另开 session。无论请求里的 `autoRegister` 如何设置，服务端都以店铺是否允许自动注册为准。

机器人、店员后台、前台收银和扫码确认都走同一个开始入口（`resourceBilling.activate`），结果相同；响应的 `billing.stopped` 列出因互斥被结束的方案，机器人在回复里列出。Bot 所在资源组（包括默认资源组）没有方案时返回 `RESOURCE_NOT_BILLED`；所在资源组停用时返回 `RESOURCE_GROUP_DISABLED`。在场就是有进行中的 session，在哪个场由 session 的方案区分：响应带 `created` 与 `planName`，`created: false` 表示这个方案在这次请求之前就在计费（例如已在「普通游玩」中），返回的是原 session。机器人对设备的操作要求该设备的计费方案在玩家这里计费中，否则返回 `DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION`。

如果 `autoRegister` 为 `false` 或未传，而身份没有绑定玩家，接口会返回 `PLAYER_IDENTITY_NOT_FOUND` 和 HTTP 404。

`POST /sessions/:sessionId/stop` 用于结束某一条 session 的计时但不结账。麻将不再由机器人自己开 session，改用下面的上下桌接口，座位和开台都由服务端管理。它会把 session 关闭并标记为待结算，不会扣款；依赖该方案的其他 session 会在同一时间点一并关闭（见[计费状态编排](pricing-sessions.md)）；玩家最终离店时，统一结算会把仍在运行的 session 和已经停止但未结算的 session 一起计算。

授权边界是**玩家**，不是开启渠道：接口校验外部身份对应的玩家与 session 归属，拿一个 Integration Token 停不了别人的 session；但在这名玩家名下，无论 session 是机器人开的、扫码入口开的还是员工在后台开的，都可以停。计费和结账历来不区分开启渠道，停表也一致。session 上的 `metadata.createdBy` 只记录来源供审计，不参与任何鉴权判断。

没有单独的客户端 SDK；集成直接调用 HTTP API。以下示例使用平台原生 `fetch`：

```ts
await fetch("https://prism.example.com/api/v1/shops/:shopCode/integration/players/by-identity/session/start", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.PRISM_INTEGRATION_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    identity: { provider: "onebot", subject: "123456" },
    autoRegister: true,
    displayName: "onebot:123456",
  }),
});
```

玩家命令需要操作机器或设施时，也继续使用 Integration Token。后端会先按 平台用户 ID解析玩家，再检查该玩家是否已入场、投币冷却是否满足，最后生成发给机器通道或设施执行器的指令：

Aime 扫卡可以走便利方法：

```ts
await client.requestScanByIdentity(
  {
    provider: "onebot",
    subject: "123456",
  },
  {
    deviceRef: "舞萌左机",
    provider: "aime",
  },
);
```

`coin`、`aime.scan`、`power.on` 和 `power.off` 都要求玩家当前至少有一条正在运行的计费 session。未入场时接口返回 `DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION`。Bot 不接收游戏机内部 ID 或 Aime 卡号：游戏机通过后台配置的 `name` / `aliases` 解析，刷卡用的是玩家在本店最近用过的卡（加密保存在 `player_cards`，见 [卡片、占用与查人](occupancy.md#1-卡片)）；请求指明卡号时只在它属于该玩家时使用。Bot 配置为关机仅管理员可用时，只允许白名单管理员提交 `power.off` 请求，并附加 `staffOverride: true`；`power.on` 仍要求玩家已入场。后端将覆盖请求记录为员工动作。该覆盖只接受 `power.on/off`，不能用于投币、刷卡或其他设施动作。

旧的 `botToken + playerToken + staffToken` 普通命令模式已经废弃。Integration Token 可调用受限的管理员快捷操作接口：按外部身份调整玩家资产（`POST /api/v1/shops/:shopCode/integration/players/by-identity/assets/adjustments`，请求体的 `adjustments` 至少一项，每项要有 `assetType`、`assetCode` 和数字 `quantityDelta`，否则返回 422 `VALIDATION_FAILED`）和按指定总价立即结账（`POST /api/v1/shops/:shopCode/integration/players/by-identity/checkout/override`）。这两个接口不授予完整 Staff API 权限；机器人仍必须在自身配置中限制可发起该操作的平台管理员。麻将上桌、下桌这类玩家业务命令不需要额外权限。

---

## 2. 设备：能力、动作与事件

一台设备（`machines`）只表示身份：名称、别名、二维码 `public_id`、是否启用。它能做什么由绑定的**能力**决定，每个能力是 `device_capabilities` 的一行：

| 能力 | 配置（`config_json`） | 密钥（`secret_json`，每个值单独加密） | 动作 | 设备回报 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `power` | `connectionId`、`entityId`（`switch.*`/`input_boolean.*`） | —（旧绑定：`binding`，见下文「店铺 Home Assistant 连接」） | `power.on`、`power.off` | — | `power`，外部权威（事件驱动读存储，无状态现查） |
| `climate` | `connectionId`、`entityId`（`climate.*`） | —（同上） | `climate.on`、`climate.off`、`climate.set_mode`、`climate.set_temperature`、`climate.set_fan_mode` | — | `climate`，外部权威（同上） |
| `hinata_io` | `transport`（`external`/`embedded`）、`nodeId`（指向 `shop_nodes`）、`channel` | `url`、`password`（仅外部中继） | `aime.scan` | `card.state`、`card.consumed`、`led.set`（不存）；平台从机台账本推出的 `cabinet.coin`、`cabinet.credit`、`cabinet.consumed`、`cabinet.reset` | `link`，平台权威；`cabinet`（最近一次机台账本），外部权威 |
| `keys` | `buttons`（最多 16 个按钮：键盘 `mode: "keyboard"` 优先 Launcher 回落 HINATA IO，或 `mode: "gpio"` 指向店内任意 IoT 控制器引脚） | — | `key.press` | — | — |
| `coin` | `keyId`（依赖 `keys` 能力中的按钮）、`cap`、`afterSwipe`、可选硬件回报 `feedbackNodeId` / `feedbackPin` / `feedbackEdge` / `feedbackDebounceMs` / `feedbackSignal` | — | `coin` | `cabinet.coin`、`cabinet.consumed`、`cabinet.activity`（硬件 GPIO 回报） | — |
| `host` | `nodeId`（指向 `launcher` 节点）、`defaultProgram`、`programs`、可选 `allowedRoots` | — | `host.switch`、`host.key`、`host.text`、`host.screenshot`、`host.log.read`、`host.reboot`、`host.shutdown`、`host.fs.list`、`host.fs.read`、`host.fs.write`、`host.fs.mkdir`、`host.fs.rename`、`host.fs.copy`、`host.fs.delete`、`host.powershell` | — | `link`（平台权威）、`program`（外部权威） |
| `iot` | `nodeId`（指向 `iot` 节点）、`haWatch`、`ble`（`enabled`、`beaconId`、`txPower`、`rssiThreshold`） | — | — | — | `link`（平台权威） |
| `door` | `lockId` | — | `door.open` | — | — |
| `table` | `pricingConfigIds`（最多一个方案）、`startWhen`（资源本身另有 `capacity`） | — | —（上下桌走桌游流程） | — | — |

**空调（`climate`）单列一个能力，不并入电源**：它的状态是模式和温度而不是开/关；用空调不算「玩过」机台（所有空调动作 `countsAsPlay: false`，不会取消入场的免费宽限）；空调关着也不应该挡住机台投币、刷卡（那只看 `power`）。一台设备可以同时带电源和空调（例如包间：灯电源 + 空调）。

- 动作对应 Home Assistant 的 `climate/turn_on`、`turn_off`、`set_hvac_mode`（`mode`）、`set_temperature`（`temperature`）、`set_fan_mode`（`fanMode`）。可选的模式、风速、温度范围和步长不写死，每次从实体的 `hvac_modes`、`fan_modes`、`min_temp`、`max_temp`、`target_temp_step` 读取；实体不接受的值由 Home Assistant 拒绝，操作记为失败。
- 状态读取：看板的整店读取 `GET /api/v1/merchant/machines/states`、玩家页的 `GET /api/v1/devices/session/device`、两者的 WebSocket 帧和动作的响应都带 `climate`（`{ mode, modes, temperature, currentTemperature, minTemperature, maxTemperature, temperatureStep, fanMode, fanModes }`，读不到为 `null`）；玩家页首屏接口 `GET /api/v1/devices/session/bootstrap` 只在设备实时时带（`state.device.climate`）。从哪里读由后端决定（实时读存储，否则现读 HA），客户端不知道也不需要知道。只把**设定**（模式、目标温度、风速）记为 `change` 事件；室温会自己漂移，完整视图另存为不记事件的 `climate/view`。
- 玩家扫码后能做全部空调操作（含关空调）；空调所在资源设置了计费方案时要求先入场，和其它设备动作一样。`power.off` 仍然仅限店员。开启位置校验后，每个空调动作都和机台操作一样要求在店内（`checkShopLocation(…, "machine")`），后台店员操作不校验。
- 玩家页是独立的空调卡片（`PlayerClimate`）：关着时只有「开空调」；开着时中间是大号设定温度和 −/+，下面是带图标的模式分段和风速分段，卡片颜色随模式变化（制冷蓝、制热橙等）。其它按钮实时发送；−/+ 在停下 1 秒后合并成一次 `climate.set_temperature`，连按会重新计时，避免每一步都重新定位、都调用一次 Home Assistant。选择立即显示，以后端说的实际状态为准（动作的响应、Hub 的推送，哪个先到用哪个），6 秒内没有对上就回到实际状态；不论设备是否实时都是同一套逻辑。后台操作面板沿用同一套逻辑，样式更紧凑。
- **「全部开/关机」（`target.ref: "all"` 的 `power.on/off`）同时开/关所有空调**，不同实体各记一条 `climate.on/off` 操作，与电源操作共用一个父操作 ID。多个资源绑定同一 HA 连接和同一实体时，每次全部开／关只下发一次，操作记录归到首个资源；不同 HA 连接上的同名实体分开执行。所有关联资源的权限检查仍在去重之前完成。Bot 的 `off all` 与 Koishi 的无人自动关机都走这条路径，因此也会关空调。
- 保存设备时 `climate` 与电源的 `homeAssistant` 形状相同（见下一节），实体必须是 `climate.*`。

### 店铺 Home Assistant 连接

Home Assistant 的地址和令牌是**店铺级**的：一个 Home Assistant 一条连接，店里所有电源和空调能力都指向其中一条，能力里只存 `connectionId` 和 `entityId`。换令牌或地址只改一处。

- 每条连接是一行 `app_settings`，键为 `devices.ha_connection:<id>`，值为 `{ id, url, internalUrl, token, readToken, readUserId, readAccess, readError, updatedAt }`。`token`（控制用）和 `readToken`（只读）用平台密钥加密；店铺备份下载时解密、导入时用目标环境密钥重新加密，和设备能力的密钥一样。
- 保存设备时 `homeAssistant` / `climate` 二选一：`{ connectionId, entityId }` 直接选连接；或沿用旧形状 `{ url, entityId, token? }`，平台按地址找到或新建连接。令牌留空时依次沿用：这个能力原来的令牌、同一地址的另一个 HA 能力的令牌、店里这个地址已有的连接；都没有返回 `HOME_ASSISTANT_TOKEN_REQUIRED`。同一地址、不同令牌会成为两条连接。
- 旧绑定（url、令牌、实体都在能力密钥 `binding` 里）照常工作，在下次读取店铺设备列表时**自动迁到连接上**：按「地址 + 令牌」生成固定的连接 ID，只在能力行未被改动时改写，所以重复执行或并发执行结果相同；备份正在导出、店铺只读时迁移失败，下次再试。
- 后台接口（店长、管理员；令牌永不返回）：`GET /api/v1/merchant/ha-connections?shopId=` 列出连接与使用它的能力数；`PATCH /ha-connections/:id?shopId=` 改 `url` / `token`；`DELETE` 仅限无设备使用（否则 `HA_CONNECTION_IN_USE`）；`GET /ha-connections/:id/entities?shopId=` 实时读取 HA 的 `switch`、`input_boolean`、`climate` 实体，供设备编辑器选择。

#### 只读账号（实时状态用）

店里负责盯 Home Assistant 的游戏机拿到的令牌**不能开关任何东西**。Home Assistant 没有按实体的权限，但内置用户组 `system-read-only` 只能读、不能控制（调用实体服务时检查控制权限，没有就拒绝）。

- 新建连接后，平台在后台（`waitUntil`）用连接的控制令牌执行：`auth/current_user` 确认是管理员 → `config/auth/create`（`group_ids: ["system-read-only"]`）建用户 → `config/auth_provider/homeassistant/create` 给它随机用户名和密码 → 走 HA 登录流程（`/auth/login_flow` + `/auth/token`，`client_id` 为平台地址）以该用户登录 → 以该用户身份 `auth/long_lived_access_token`（3650 天）→ `config/auth_provider/homeassistant/delete` 删掉它的密码，长期令牌成为这个账号唯一的入口。顺带读 `GET /api/config` 的 `internal_url` 存为 `internalUrl`，供店内机台优先使用。重做时先删除旧的只读用户。
- 控制令牌不是管理员的，`readAccess` 为 `needs_admin`：设备编辑器提示贴一次管理员令牌，`POST /ha-connections/:id/read-access?shopId=`（`{ adminToken? }`）只在这一次请求里使用它，不保存。其它失败记为 `failed` 并带原因，可以重试。本地 Bun 服务端没有 `waitUntil`，只能用这个接口手动触发。
- **旧连接补建**：只读账号只在新建连接、改连接的地址或令牌时自动创建，而功能上线之前存下的连接是第一次读取时由旧绑定「采纳」出来的，`readAccess` 为空，从没有人尝试过，编辑器里会一直显示「正在启用实时状态…」。所以店铺 Hub 在构建监听任务时（IO 上线、设备或连接变化、闹钟补位都会走到），对**有设备在用、`readAccess` 为空**的连接补建一次：用控制令牌走上面的流程，成功后立刻重建监听。补建放在 Hub 里而不是请求里，因为每个店铺只有这一个对象，能看到「已经在跑」，同一条连接同一时间只会跑一次；两次并发会在 HA 里各建一个用户，先建的那个留下仍然有效的令牌。结果是 `needs_admin` 或 `failed` 的不会再自动重试，由编辑器提示原因。没有 IO 在线的店铺不会触发，也就不会在没有人需要实时状态时去动店家的 Home Assistant。
- 依赖 Home Assistant 默认的用户名密码登录方式；店家关掉它时这一步失败，需要手动提供令牌。只读用户仍可调用少数不针对实体的服务（如发通知），但控制不了任何设备。整条流程已在真实 Home Assistant（官方 docker 镜像）上跑过：管理员令牌得到 `ready`，非管理员令牌得到 `needs_admin`，IO 固件用只读令牌订阅事件并收到完整快照；见 [开发环境](dev-environment.md#真实-home-assistant-与-hinata-io-的端到端测试)。

能力目录写在 `packages/server/src/resources/capabilities/catalog.ts`，是唯一的定义处：配置校验、动作是否算作「玩过」（计费宽限用）、哪些回报要存、状态由谁权威，都在这里声明。数据库里没有能力名或事件类型的 CHECK 约束，新增能力不需要改表。

### 动作、副作用与事件

- **动作**是平台向设备提出的请求（意图）。每次动作记为一条 `device_operations`，同时写入一条 `request` 事件；执行后写 `result` 事件并结算为 `succeeded`/`failed`。网络超时等**无法确定结果**的情况保持 `pending`：设备可能已经动作了，计费一直把未结算的请求算作使用。
- **副作用**是现实中发生的事（机器开了、卡进了游戏），平台不能直接观察。
- **事件**是平台记录下来的事实（`shop_events`，只增不改）：`request`/`result`（平台发起）、`signal`（设备回报，如 `card.consumed`）、`change`（状态变化，如电源从开到关、机台上线/掉线）。
- **请求和事件互不关联**：回报里带的 `operationId`（如卡的 `source`）只说明它回应的是哪个请求，不改变那个请求，也没有「已确认」这种状态（`device_operations.confirmed_at` 已由迁移 `0047` 删除）。占用、播报都只看事件；只有投币，因为机台账本说不出是谁投的，仍按「谁通过平台投币」判断占用。
- **等待回报**：调用方需要即时结果时，`perform({ wait: true })` 等待动作在能力目录里声明的 `awaits: { signal, timeoutMs }`——第一条点名这次操作的该名回报，或超时返回 `null`。只存在于收回报的那个对象（`MachineRelay`）的内存里，不写库，回报照样是普通事件。目前只有 `aime.scan` 声明了 `card.consumed`／4500 ms。
- 状态（`device_state`）只在值变化时写一条 `change` 事件。电源和空调是**外部权威**：真相在 Home Assistant。一个连接被监听者订阅时（事件驱动），每个事件写入 `device_state`，存储的值就是事实，读者只读存储；没有人监听时（无状态）设备没有已知状态，读者现查 HA 且不记录，存储里残留的旧值被忽略（见「店铺 Hub」）。直连链路 `link` 是**平台权威**，由中继在连接/断开时写入。
- 以后要做「空闲/忙碌」这类派生状态时，应当监听**事件**（包括设备回报和观测到的变化），而不是只看平台发出的动作。

- **来源**：每条事件记下它是从哪里进入平台的（`via`）：`page`（扫码页）、`merchant`（商户后台）、`bot`、`api`（带 Token 的 HTTP 接口）、`relay`（HINATA IO 自己的通道）、`ha`（Home Assistant 监听者）、`system`（平台自己的规则，如闲置关机、刷卡后投币）。来源是店铺自己的某个资源时再记下它的编号（`via_resource_id`），目前只有 Bot：经 Bot 发起的请求及其结果都带着那个 Bot 的资源编号，不再往 payload 里塞 `viaBot`。迁移 `0050` 加这两列，并把旧数据里带 `viaBot` 的请求及其结果补上；其余历史事件保持空值，不去猜。
- **事件名**：监听者只认一个名字（`@prism/core` 的 `deviceEventType`）。请求是 `<动作>.requested`；结果是 `<动作>.sent`（硬件收下了）、`<动作>.failed`（硬件拒绝）、`<动作>.unanswered`（无法确定）；回报就是它自己的名字（`card.consumed`）；状态变化是 `<能力>.<键>.changed`，能力只有一个同名状态时简写（`power.changed`、`climate.changed`、`hinata_io.link.changed`）。叫 `sent` 而不叫成功：结果只说明硬件收下了调用，设备之后真的做了什么是另一条事件。
- **分发**：事件写入后由总线交给分发器（`packages/server/src/events/dispatcher.ts`），按事件名交给订阅者。订阅者是写在代码里的一张表（`events/subscribers.ts`），没有运行时注册：Worker 只活一次请求，分发就是写入之后的一次函数调用。订阅者只对已经发生的事做出反应，不决定它是否发生，所以某个订阅者出错只记日志（`event_subscriber_failed`），不影响其他订阅者，也不撤销已写入的事件。状态没变的 `change` 没有写入，也就不会分发。订阅者分两档：
  - `inline`：逐条听，在回答调用方之前跑完，只给回答或计费依赖的东西用。它得出的结论本身也是一件发生了的事，用 `emit` 说出来；这条**派生事件**紧接着被所有订阅者听到，排在原本还在等的事件之前。派生事件不写入 `shop_events`，由得出结论的模块自己留记录（占用是 `resource_occupancies` 的一行）；它带着起因事件的编号和事件名（`payload.cause`、`payload.causeType`）。一次分发里派生事件超过 32 条视为自己喂自己，停止并记日志。
  - `after`：`inline` 全部跑完后，把这一次分发里它要的事件按发生顺序**一起**听到；有 `waitUntil` 时交给它，不拖慢回答。
- **现有订阅者**（按表里的顺序）：
  - `occupancy`（`inline`，全部事件）：硬件收下的动作（`<动作>.sent`）和设备回报交给占用判定，含义仍由各能力自己决定（见 [卡片、占用与查人](occupancy.md)）。资源对其计费的玩家被看到时发出 `occupancy.seen`，此前不在这个资源上则再发出 `occupancy.started`。员工替玩家操作时，结果事件的 payload 也带 `forPlayerId`，订阅者不用回头查请求；动作在能力目录里声明了 `carryToResult` 时（如空调调温的 `temperature`、投币的 `count`、机台按键的 `keyName`、常开模式配置及门锁远程管理 `label`），`bus.perform` 也会把这些非敏感请求参数一并复制到结果事件的 payload（绝不复制 `transient` 参数，也不影响 `sensitiveResult` 返回值的脱敏），以便只听结果事件的播报与日志使用。 `occupancy.started` 同时写进事件记录，是这个资源操作记录里的一条「上机」；`occupancy.seen` 只用于分发，不落库。
  - `billing-pages`（`after`）：玩家的账单或余额动了（入场、停止计费、结账、调余额、调资产、兑换、订单变化、玩家资格变化、上下桌），或硬件收下了为他发的请求，就让他打开的页面重读，并推 Live Activity——入场推开始，结账与停止计费推结束，其余刷新进行中的账单。
  - `shop-pages`（`after`）：店铺自己的规则变了（店铺资料 `shop.updated`、店铺设置 `settings.updated`、启用计费 `billing.enabled`，计费方案、计费效果和资产定义的事件，调价生效 `pricing_change.applied`），所有打开的页面重读，正在手机上计费的玩家账单刷新。
  - `bot-announcements`（`after`）：用 `announcementKeyOf` 找出每条事件在播报目录里对应的项（请求本身不播，只播它的结果；刷卡后自动投的币、来源为 `system` 的关机各自成项），算出文案需要的值，交给 Hub。每条带上事件的来源（`via`）；来源是 Bot 的带上 `botId`，那个 Bot 已经回答过自己的命令，不再播报。
  - `hub-power-off`（`after`）：`power.off.sent` 之后让店铺 Hub 开始观察这台机器的 IO。
  - `hub-idle-timers`（`after`）：把动到闲置计时器的事件告诉 Hub，别的不说：开机、关机、投币、被授权的刷卡（`occupancy.seen`）、延迟关机、场次的开始和结束、上下桌（同时按场次变化处理，因为账单随座位变了）、闲置设置被保存。Hub 自己的闲置关机除外，由 Hub 自己结算。见「闲置自动关机」。
  - `coin-after-card`（`after`，只在 `MachineRelay` 自己的总线上）：听 `occupancy.seen`，起因是 `card.consumed` 时按机台设置补一枚币；这枚币是只有该对象能按下的按键，所以订阅者由它自己提供。
- **Hub 自己写的事件也走同一批订阅者**：闲置规则的关机、监听者上报的状态、Bot 命令的记录，都由 Hub 用自己的总线写入，并把自己交给订阅者（`EventContext.hub`）。订阅者要找 Hub 时（播报、释放监听、闲置计时器）直接调用它，而不是经过 Durable Object 再调回 Hub（Durable Object 不能从内部调用自己）。所以 HA 看到的开关、闲置自动关机和其他事件一样，由 `bot-announcements` 播报，不再由 Hub 另写一份。唯一的例外是闲置计时器：Hub 自己的关机（来源 `system`）由 Hub 自己结算，订阅者不再转告它，否则会在 Hub 的闲置队列里等自己。
- **不在订阅表里的**：动作后回读设备状态（那是回答调用方的一部分）；闲置关机预告和系统维护（不是设备上发生的事，没有事件，由 Hub 在需要时按 Bot 的播报组发出）。
- **HA 看到的开关怎样成为播报**：Hub 存下监听者上报的电源或空调状态时，只有当前监听器在完整快照之后、亲眼看到从关到开或从开到关，才在这条状态变化的 payload 里写 `switched: { from, to }`；首份快照、监听器未就绪或已过期、从 `unavailable` 恢复的都只存状态。播报目录只把带 `switched` 的变化当作「设备开机／关机」。同一个开关上的几个资源在同一批里一起变化，播报时合并成一条，比如「m1、m2 已开机」。
- **业务事实也是事件**（`packages/server/src/events/shop-facts.ts`）：没有设备参与、但改变了账单、余额或玩家资格的事，记为能力 `shop` 的事件，同一批订阅者听：`session.started`（入场，`device_id` 是入场所经的资源）、`session.stopped`、`checkout.settled`、`card.bound`（添加卡片，只在玩家于读卡器上添加卡片时发布，只带卡的种类）、`gift.purchase.refused`（充值购买被拒绝，带具体原因和凭证编号，由购买接口自己发布，见 [self-service-gift-store.md](self-service-gift-store.md)）、`checkout.refused`、`entry.refused`、`wallet.adjust.refused`、`redeem.refused`（结账、入场、调整余额、兑换被店铺的规则拒绝，即这几个尝试的「被拒绝」：只有业务拒绝，即领域错误才算，程序故障不算，等玩家同意条款、没有可结的账单、前台预览过期也不算；调用方照样收到原来的错误）、`wallet.adjusted`、`assets.adjusted`、`gift.redeemed`、`seat.changed`（桌游桌上下桌，`resourceId` 是桌子，`payload.joined` 表示坐下还是离开，换桌时 `payload.left` 是原来那张桌；由 `moveTable` 按调用方的来源连同座位和计费改动一起提交，扫码页、后台、Bot 各自带自己的来源）、`player.changed`（玩家建档、启用停用、身份绑定或解绑）。店铺配置的改动（包括闲置自动关机设置的 `idle.settings.changed`）是能力 `config` 的事件，改了什么记在副作用里，见 [architecture.md](architecture.md)。改变资产、计费场次、桌位或账单的几项（`session.started`、`session.stopped`、`seat.changed`、`checkout.settled`、`wallet.adjusted`、`assets.adjusted`、`gift.redeemed`、`gift.purchased`、`kiosk.exchanged` 小卖铺兑换、`signup.granted` 新玩家赠礼）由服务连同副作用一起提交（见 [architecture.md](architecture.md) 的「事件与副作用」），写不进事件就什么都不改。带副作用的事件由服务提交，提交即通知订阅者。被规则拒绝的尝试由调用方拿到的服务包装（`withOrigin`）按服务的结果事后写入。两者都带上调用方所在的来源——店铺路由按入口分为 `page`（`/player`）、`merchant`（`/staff`、`/cashier` 等）、`api`（`/integration`），扫码页与后台的设备操作路由同理，Bot 命令是 `bot` 加 Bot 的资源编号。所以经 Bot 入场、结账会出现在 Bot 的记录里，扫码页上的入场、结账也带着 `page` 来源。这些事实在服务提交之后写入，写入失败只记日志（`shop_fact_publish_failed`），不影响已完成的操作。随提交写下的事件同样带调用方的来源。已经在运行的方案再次「入场」什么都没开始，不记事件。
  **玩家的页面和手机只由这些事实通知**：没有别的地方从 URL 或响应体里反推发生了什么。新增一种改动时提交带副作用的事件，通知随提交自动发出，只需把事件名加入订阅者关心的名单。
- **被拒绝的请求也是事件**：设备请求在发给硬件之前被挡下（未入场、投币冷却、机台币满、设备不支持、没有这个设备）时，记一条 `<动作>.refused`，带 `code`（平台的原因码）和可读的 `message`（有的话），说明谁试了、从哪来。没有 `device_operations` 行，也不算作使用。Bot、员工和接口的请求在 `capabilities/actions.ts` 记；扫码页和商户后台的在 `routes/platform/resource-actions.ts` 记，其中询问玩家确认（`CHECKIN_CONSENT_REQUIRED`）、防重复提交、限流和硬件未响应不算拒绝。请求没有指明存在的设备时 `device_id` 为空，仍按来源出现在 Bot 的记录里。
- **Bot 命令也是事件**：对 Bot 说的每条命令在回答之后记为这个 Bot 资源自己的一条回报（能力 `bot`，名字 `bot.command`，来源是这个 Bot）。payload 是 `command`、`args`、`from`／`target`（聊天平台身份）、`channel` 和 `outcome`：`answered`（执行并回答了）、`refused`（被 Bot 设置或平台拒绝，带 `code`）、`failed`（出错）。`bind` 和 `redeem` 的参数是可以再用的码，只记 `***`。因丢失回答而重发的同一条命令只记一次；记录写入失败只记日志，不影响回答。旧插件走 `request` 帧的请求不是命令，没有这条记录，但它发起的设备请求同样带着 Bot 来源。

所有写入都经过 `packages/server/src/resources/capabilities/bus.ts`：`perform`（动作）、`signal`（回报）、`setOwned`（平台权威状态）、`reportMany`（监听者上报的外部状态，一批写入，可只存储不记事件）。`observe`（现读后写入）仍在总线上但不再用于任何读取路径。动作不会在完成后读回外部状态。其他代码不直接写设备表。卡号只作为临时参数交给执行器，从不落库；门锁临时密码只在本次响应返回。

### 设备看板与编辑器（Web）

商户后台的资源页按「资源是身份、能力是配置」组织，与服务端能力目录一一对应：

- 设备卡片只陈述三件事：设备身份（名称、别名、启用状态）、已绑定的能力徽章、实时状态（电源、空调模式与温度、直连在线）。**每个带电源或空调的设备有一个「实时 / 非实时」标签**：「实时」表示它用到的 Home Assistant 连接有监听者订阅着并交付了完整状态，「非实时」表示没有。**标签只是显示，看板不按它做任何决定**：何时去问 Home Assistant、值从哪来，都由后端决定。值不会因为旧而变成「未知」：后端还没说的字段显示「读取…」，后端读不到（`null`）才是「未知」；一台设备变成非实时时保留它最后一次的值，直到后端说出新值。门锁、麻将桌这类没有电源和空调的设备没有标签。
- **看板只显示后端告诉它的，自己不读。** 进入资源页后连上店铺 Hub 的一条 WebSocket：连接建立时 Hub 发整店的标签和实时设备的值，随后发它替非实时设备问到的 Home Assistant 结果；之后每次变化（电源开关、空调设定和室温）推过来。哪些设备是实时的发生变化时，Hub 重发整店的标签，并替刚变成非实时的设备问一次 Home Assistant、把结果推过来。对任何设备执行开关机或空调操作，响应里带操作后设备的状态（见下文「动作读回」），看板直接显示；非实时设备的这份结果也由 Hub 推给其它看板和该设备的玩家页。操作后只重载设备列表（名称、绑定等），不读状态。
- **HTTP 读取只有两种用途**：页头店铺级的「刷新设备状态」按钮（一直可用，后端决定每台设备从哪里读），和 Hub 没给出状态时的兜底（连不上或连上后 3 秒内什么都没说时读一次整店；某台设备的值 20 秒后还没跟上标签时也读一次）。HTTP 的回答和推送谁新用谁：一台设备在这次请求发出之后收到过推送，就保留推送的值。连接断开后按 5、10、20、60 秒递增重连，Hub 在重连成功时重发整店，断开期间看板显示断开前的值。「操作」面板的电源和空调直接取看板已有的状态，打开时不读；桌游座位不是 Home Assistant 状态，没有推送，面板用 `GET …/machines/:id/table` 单独读。卡片底部是「操作」（主按钮）、「编辑」、「操作记录」和二维码入口；有可执行能力的设备才显示「操作」，只读账号不显示。
- **下发操作与历史记录是两个入口**：`操作` 打开只含开机/关机/投币/开门密码的确认面板，`操作记录` 打开只读的事件时间线。两者混在一个弹窗里会让有后果的按钮看起来像记录的一部分。
- 编辑器分两段：**设备身份**（名称、别名、启用）和**设备能力**。每项能力是一张带开关的卡片——电源、空调、刷卡（外部中继或直连）、开门密码、麻将桌；关闭的能力不渲染其表单，避免四种凭据同时铺开。提交按钮吸底，长表单无需滚到末尾才能保存。
- 刷卡能力的连接方式里「直连本平台」排在前面，新加的刷卡能力默认直连；已经在用外部中继的资源保持原样。资源页对还在用外部中继的刷卡机台显示横幅，建议改为直连，点机台名直接打开它的编辑器。
- 直连模式（`transport: "embedded"`）的令牌是**显式签发的**：面板里只有「签发设备令牌 / 轮换设备令牌」按钮，普通保存不会顺手创建凭据；未签发就保存会被拒绝并提示先签发或改用外部中继。签发成功后弹窗切换为一次性交付步骤，显示令牌、可复制的两行 INI 片段（`serverUrl=` / `deviceToken=`），在点击「我已写入机台」之前关闭按钮禁用。
- **IO 心跳与「机台在线」**：直连 IO 用设备令牌连上后，**每 60 秒发一条 `io.heartbeat`**，不论它是不是当前的 HA 监听者——「连上了」和「还活着」是两件事，机器断电时进程直接消失，没有 close 帧，socket 会留在 `MachineRelay` 里直到运行时自己发现。平台记录每条连接的最近消息时间（任何消息都算，不只心跳），**连续 150 秒（两个心跳加余量）没有消息就判离线**。IO 是否在线统一由 `MachineRelay` 根据 WebSocket 和最近消息判断；心跳超时 alarm、连接关闭以及面板查询发现离线时，都会同步通知 Hub 删除该 IO 的 HA 任务及候选并补位，不再等待另一份 HA 租约到期。没有人打开面板时 alarm 也会执行；刷新只读连接记录，不向 IO 发 ping。心跳里带 `ha[]`（每条 HA 连接的 `term`、`connection`、`connected`、`error`），所以 HA 健康不再单独发 `ha.status`；`ha.states` 仍单独上报状态。密码连接（E2EE 或旧中继）不发心跳。
- **关机之后的观察**：机台断电时，平台**不知道它的 IO 是不是也断电了**——IO 可能跑在机台里，也可能独立供电。这不是能从平台侧看出来的一件事，所以平台不猜，改成看 IO 实际的表现。
  - 关机时**保留**它已有的订阅和任期，不发 `HA_UNWATCH`，不关任何连接。只把它的报告暂时标为「待确认」：最后一帧快照是断电之前拍的，不能当作此刻的事实。
  - 如果这条 HA 连接没有别的可信订阅者，前后台暂时回到非实时读取，直到该 IO 发来**断电之后**、`connected=true` 的健康心跳为止（触发关机的状态报告、关机前已经排队的心跳都不算）。恢复用的是原来的 WebSocket 和原来的任期，不重新订阅。触发关机的可以是新任期的**首次全量快照**（平台上次看到机台开着，新连上的 IO 一报上来机台已是关的）：这份快照仍然记为该连接已交付全量状态，只是不能证明 IO 存活；IO 不会重发，所以之后那条断电后的心跳解除待确认时连接就能直接宣布为实时，不必再等新的快照。
  - **待确认的旧任期不占正常名额**，平台立即按店铺配置补齐其它监听者，即使已有历史信用也要等本次心跳。临时补位的机台再关机，继续补下一台，不等前一台的租约到期。配置上限 4 限制正常名额；保留的待确认任务和交接中的旧任务可使总任务数临时超过配置值，旧任务恢复后按优先级收回多余任务，静默任务仍在 150 秒租约到期时清理。
  - 观察窗口 3 分钟：IO 全程照常上报、HA 也确认机台确实关了，就记一次成功，这个 IO 从此算「断电也不死」，同类候选里优先选择；它之后关机仍须用本次心跳确认，恢复后不继续保留额外名额。IO 停止上报、租约最终过期，就记一次失败；连续两次失败撤销信用。关了一半又开机的，算不确定，不加分也不扣分。
  - 同一次关机可能被报两遍（平台的命令一次、HA 的状态变化一次），按**一次**观察处理。
  - **共用电源按整组处理**：相同 Home Assistant 连接与电源实体绑定的资源，不论关机命令针对哪一个、是否自带 IO，先一起暂停采信所有在任监听器，再选择备用。同组待命候选先退出候选名单，收到断电后的无任务心跳或新的 hello 后才能再参与，避免把同一电源下另一台机台当成备用；HA 的 `on → off` 事件同样处理整组。不同连接或不同实体不会合并；未配置的物理接线关系无法推断。
  - 平台**不主动断开** IO 连接：断开也拦不住它重连（客户端把 Close 当普通断线，2 秒起、30 秒封顶退避重连），所以在线与否一律由心跳判定，见上一节。
- 空资源页说明「资源」是店里玩家扫码就能用的东西（机台、门、麻将桌，或没有硬件、只用来开始计费的二维码）；`/merchant/:shop/resources?add=1` 直接打开添加资源弹窗（开店指引使用；旧地址 `/devices` 会跳转过来）。二维码弹窗提供「打印」（新窗口只含二维码和资源名）、带「已复制」反馈的复制链接和测试扫码入口。NFC 入口就是把同一个链接写进标签的 NDEF URI 记录：iPhone 碰一下会唤起 hinata_go 里的 PRiSM Link App Clip（免安装），其它手机用浏览器或 HINATA Go 打开；弹窗下方写明了这一点。
- 编辑器里开门密码能力会检查店铺 TTLock 账号：未连接时红字提示并链接到「设置 → 设备与连接」；麻将桌没有可选计费规则时链接到「计费」页；麻将桌所在资源没有计费方案时不要求选择对局方案，入座免费；外部中继缺连接密码时说明投币为何不可设置。
- 能力判定集中在前端适配层 `packages/prism-web/src/ui/merchant/resource-capabilities.ts`（`resourceCapabilities`、`canOperateCoin`、`deviceActions`、`deviceSummaryKey`）。卡片徽章、操作记录里的可用动作、编辑器里的开关都读这一处，不再各自从 `ttlockLockId`/`homeAssistant`/`hasHinata` 推导。
- 提交仍使用商户 API 的扁平字段（`homeAssistant`、`ttlockLockId`、`table`、`hinataUrl`/`hinataPassword`、`relayConnection`、`keys`），投币用 `coin` 对象（`{ method, keyId, cap, afterSwipe }`，`null` 去掉投币）。旧客户端的 `coinKey`、`coinKeyId`、`coinCap`、`coinAfterSwipe` 仍然认：`coinKey` 是键码（0 表示不投币，没有这个键码的按键就加一个叫「投币」的），其余改动已有的投币。响应里的 `coin*` 扁平字段照旧，`coinEnabled` 是服务端判断的能不能投；关闭某项能力时发送 `null`（刷卡为 `relayConnection: "external"` + `hinataUrl: null`）让服务端删除对应能力行。适配层只是视图模型，不改变接口契约。

**轮换令牌一律三次确认**（`ResourceEditor` 的 `RotateTokenConfirm`）。签发和轮换是两回事：签发是第一次给凭据，没有旧值可吊销，一次点击即可；**轮换**会立即吊销旧值、让正在用它的 Bot 或机台断线，因此要走三步：

1. 一个说明将要发生什么的按钮，点开才进入确认；
2. 读出后果，勾选「我知道旧令牌取不回来」才能继续；
3. 手打确认词「轮换」，只有打对了表单真正的提交按钮才会出现在页面里。

三步走完之前 DOM 里没有提交按钮，所以误点或回车都到不了服务端。后台的两处轮换——Bot 接入凭据和直连设备令牌——都走这套。

### 「操作」面板

- `GET /api/v1/merchant/machines` 的每台设备带 `actions`：能力目录里当前可用的动作，形如 `{ name: "power.on", capability: "power" }`。后台「操作」面板（`merchant/ResourceActionsPanel.tsx`，由资源页与仪表板共用）按 `capability` 分组并自适应分栏渲染：1–2 项非启动器能力使用紧凑单列，3 项及以上非启动器能力按权重平衡拆为两列，含 `host`（PRiSM Launcher）时左侧展示「机台控制」、右侧嵌入带「控制与画面 / 文件管理 / PowerShell」三页签的启动器工作台；**新增能力不需要改前端**，前端只在接口没有 `actions` 时退回本地推导。
- 空调分组（`ClimateControls`，与玩家扫码页共用）：开/关空调，以及按实体上报的模式、温度加减（按步长、限制在最低/最高温度之间）和风速，单击即下发；标题右侧显示「模式 · 设定温度 · 室温」。
- 每个分组标题右侧显示与该组操作相关的状态：电源为实时 `power`（已开机/已关机/未知），直连刷卡为链路在线状态（外部中继则显示连接方式），门锁显示 `lockId`，麻将桌显示 `已入座 / 容量`。
- 麻将上桌的候选人来自 `staff/live-players`（已入场在店玩家），已入座的人不重复出现；上桌要求该玩家有进行中的入场，所以全量玩家列表里大多数人本来就会失败。
- 刷卡由店员直接输入 **20 位卡号**（`cardNumber`）发送；也可以传 `playerId`，平台解密该玩家在本店最近用过的卡，这次操作同时记为该玩家占用这台机台。卡号只作为临时参数交给执行器，不落库；卡号格式不合法返回 400，玩家没有绑定卡返回 `SCAN_IDENTITY_NOT_BOUND_TO_PLAYER`。
- `table.seat` / `table.unseat` 接受 `playerId`，让所选玩家上桌/下桌。上桌与玩家自身上桌走同一套校验：玩家必须启用、计费开启时必须有进行中的入场（`CHECKIN_REQUIRED`），桌游计费规则必须齐全且处于可计费时段。店员操作不校验店员自身定位，但玩家资格、封禁与牌桌容量照常校验。
- `GET /api/v1/merchant/machines/:id/table` 返回 `{ table }`；`table` 为 `{ capacity, seats: [{ playerId, name, playing }] }`，供操作面板显示座位并选择下桌对象。没有桌游能力的设备返回 `null`。电源和空调的状态是另一个接口 `…/:id/state`，见「读取的接口」。

- **按键和投币是两个能力。**
  - **按键**（`hinata_io` 的 `keys`，「刷卡 · HINATA IO」里的「按键」）：店家自己添加的按键，每个有名称和键，最多 16 个，例如「投币」「服务」「测试」。键填字母、数字、F1–F24、Enter、Space、常用未加 Shift 的符号，或直接填 Windows Virtual-Key 码；服务端换算成数字键码保存（协议只传键码，带 Shift 的符号如 `!` 无法表示），后台读回来显示成键名（如 125 显示为 F14）。每个按键在后台这台资源的操作面板里显示为一个按钮，玩家页面不显示；被选作投币的那个按键不再单独列出，它就是「投币」按钮。
  - 按下其中一个是 `key.press`，请求带 `keyId`。只有店员能按（玩家请求返回 `403`），没有这个按键返回 `404 KEY_NOT_FOUND`。按键不走投币冷却、不查投币上限、不算投币、也不算在玩，事件记为 `key.press.*`，按了哪个（`keyId`、名称、键码）记在事件里。
  - **投币**（`coin` 能力，编辑器里单独的「投币」一栏）：资源怎么收一枚币，以及管住每一枚币的规则——冷却、投币上限、投币事件和播报、计费里的「在玩」、谁在占用。投币事件记在 `coin` 能力下（迁移前的投币事件仍是 `hinata_io`）。店员在后台投币不受投币冷却限制（冷却是防玩家连点的），投币上限照样检查。
- **投币方式**（`coin.method`，「投币方式」）：目前只有 `key`（HINATA IO 按键）：从 IO 的按键里选一个作「投币按键」（`keyId`），投币时由 IO 按下它。用按键投币要先有「刷卡 · HINATA IO」；去掉 IO 时投币一起去掉，删掉被选的按键投币就停用（编辑器提示选一个）。以后接 Home Assistant 继电器之类的方式会加在 `method` 里，投币的规则不变。
- **迁移 `0056`** 把每台 IO 原来的投币设置（`coinKey`、`coinKeyId`、`coinCap`、`coinAfterSwipe`）搬到新的 `coin` 行：没有命名按键的，投币键变成一个叫「投币」、`id` 为 `coin` 的按键；IO 里只留连接和按键。备份、旧数据导入和旧注册表里还带 `coinKey` 的 IO，读的时候也按同样的规则读成 IO 加投币，保存时按新样子写回。

### 引用设备与 Bot 动作

Bot、员工和 integration API 用 `target.ref` 引用设备，匹配设备 ID、`public_id`、名称或任一别名（不区分大小写、去首尾空白）；多台同名返回 `DEVICE_REFERENCE_AMBIGUOUS`。`all` 只用于 `power.on/off`，作用于所有已启用且绑定电源的设备，每台一条操作，共用同一个父操作 ID。玩家发起 `coin`、`aime.scan`、`power.*` 需要处于活跃计费场次；投币受店铺 `venue.operations.coinCooldownMs` 冷却限制。返回体保持旧的 `DeviceCommand` 形状（`status` 为 `acked`/`pending`/`expired`，`executorKind`、`payload.deviceLabel`、`payload.executorFailure`、门锁的 `temporaryPassword`），Bot 与员工视图无需改动。

### 旧版设备注册表

早期部署把 HA、HINATA IO、TTLock 设备列表存在店铺设置（`devices.homeassistant`、`devices.hinata_io`、`devices.ttlock`）。平台不再读取这些键，也不会据此创建资源；`/staff/settings` 里对应的三个设备列表字段已删除。设备一律在「资源」页添加。账号连接配置 `devices.homeassistant_connection` 与 `devices.ttlock_connection` 仍在使用。

### TTLock

TTLock 账号是店铺级的，保存在 `app_settings` 的 `devices.ttlock_connection`（`baseUrl` 默认 `https://cnapi.ttlock.com`，预设中国区 `cnapi.ttlock.com` 与国际区 `api.ttlock.com`；另含 `clientId`、`clientSecret`、`appAccount`、`appPwd`、`accessToken`、`refreshToken`、`accessTokenExpiresAt` 及回调校验密钥 `callbackSecret`）。`appPwd` 既可直接填明文（驱动只在认证时通过 `normalizeTTLockPasswordMd5` 做一次 MD5，避免对已有 32 位 hex MD5 二次加密），也可直接填 32 位 hex MD5；access token 过期时先用 `refreshToken`，失败后用账号密码重新获取并写回设置。

资源绑定 `door` 能力并填写 `lockId`（编辑页支持按店拉取 `GET /api/v1/merchant/ttlock/locks?shopId=` 下拉选择并预览网关与特性）：

- **能力与权限边界**：`door.open`（玩家扫码页、Bot `/lock` 与后台通用）调用 `/v3/keyboardPwd/add` 生成 8 位、3 分钟有效的随机临时密码；新增的远程开锁 `door.unlock`（`/v3/lock/unlock`）、远程闭锁 `door.lock`（`/v3/lock/lock`）与常开模式配置 `door.passage_mode`（`/v3/lock/configPassageMode`）标记为 `staffOnly: true`，仅允许在后台工作台调用，玩家扫码页与 `/api/v1/devices/session/actions` 会以 `403` 拒绝（玩家侧页面协议不变）。驱动对同一 `lockId` 通过 `enqueueLockCommand` 串行排队，对网关忙 `-3003` 单次重试，并将常见错误码翻译为中文提示（`TTLockApiError`）。
- **状态缓存与防耗电策略（零 BLE 轮询）**：设备状态表 `device_state` 的 `door/summary` 键缓存锁别名、MAC、电量（`electricQuantity`，`<= 20` 标记低电量并触发仪表板与资源卡告警）、网关绑定（`hasGateway`）、锁舌状态（`locked`/`unlocked`/`unknown`）、常开模式（`passageMode`）、特性位（`parseTTLockFeatures`）及固件型号。`GET /api/v1/merchant/machines` 只读缓存、`DoorControls` 弹窗打开时仅发 `GET /api/v1/merchant/machines/:id/door?sync=cloud` 同步云端详情与网关（15 分钟缓存 TTL）；真实蓝牙读取电量（`POST /api/v1/merchant/machines/:id/door/refresh` `{ mode: "battery" }`，60 秒冷却 `429 TTLOCK_BATTERY_COOLDOWN`）和锁舌状态（`{ mode: "open_state" }`，15 秒冷却 `429 TTLOCK_OPEN_STATE_COOLDOWN`）仅在店员手动点击时触发。
- **完整远程管理**：后台「更多远程功能」覆盖锁设置、工作/常开时段、密码/IC 卡/已有指纹/电子钥匙/二维码/人脸/已有掌静脉与可远程更新的配件。权限、归属校验、敏感参数与重试规则及 81 项操作目录见 [TTLock 后台远程管理](ttlock-remote-management.md)。
- **连接测试、记录读取与回调推送**：`POST /api/v1/merchant/ttlock/test?shopId=` 使用提交的未保存凭据测试拉取门锁列表，不覆写已保存设置；`GET /api/v1/merchant/machines/:id/door/records` 按需分页读取开锁记录；回调入口 `POST /api/v1/integrations/ttlock/callback/:shopPublicId` 校验 `?secret=` 或请求头 `x-ttlock-secret` 与 `callbackSecret` 一致后，按顶层或单条记录中的 `lockId` 路由匹配资源，精确返回纯文本 `"success"`（绕过 JSON 包装），按 `(deviceId, lockDate, recordType, success)` 去重记为 `door.record` 事件（其中撬锁 `29` / 密码锁定 `48` 自动匹配 Bot 播报的 `door.alert` 告警），并在电量首次跨入 `<= 20%` 时触发一次 `door.battery.low` 低电量告警信号及刷新缓存电量与 `lockMac`。所有云端查询及回调日志均经 `sanitizeTTLockRecord` 剔除 `keyboardPwd`，不存储或返回键盘密码明文。

### HINATA IO：外部中继

`transport: "external"` 时平台通过 HTTP 访问外部 relay（`secret.url`）。有连接密码时按 Hinata IO 协议用 PBKDF2-HMAC-SHA256 与 AES-256-GCM 生成 `E2EE_V1`：投币向 `<url>/event` 发送有效期 30 秒、带去重 ID 的 `KEY_PRESS`；刷卡向 `<url>` 发送一次性 `SET_CARD`。投币必须有密码，按键码 1–65535。relay 的 HTTP 拒绝记为失败（状态码写入结果事件和登录审计），无响应记为结果未知。外部 relay 的「已接收」不等于机台真正读到了卡。

启动器的 Windows 电源操作在按钮、确认提示、操作历史与默认 Bot 播报中统一称为「软重启」和「软关机」（`host.reboot` / `host.shutdown`），与 Home Assistant 的电源开关、断电关机区分。

### 边缘节点直连（内嵌中继：HINATA IO / PRiSM Launcher / IoT 控制器）

`transport: "embedded"` 的 HINATA IO 与 PRiSM Launcher、独立 IoT 硬件节点统一纳入店铺级节点表 `shop_nodes`（迁移 `0065_shop_nodes.sql`），共享同一套令牌鉴权、心跳活性、配置下发与 Durable Object 中继生命周期，仅线协议帧格式按节点类型适配（详见 [边缘节点接入与通信协议](nodes-protocol.md)）。

- 公开 WebSocket 路径为 `/node/ws`（同时保留 `/io/ws` 兼容已部署 HINATA IO，两者均列入 `wrangler.jsonc` 的 `run_worker_first`）。
- 令牌只存 SHA-256（`shop_nodes.credential_hash`），**只在签发/轮换响应里返回一次**；既有 `hinata_io` 迁移时保留原 `channel` 与 `credential_hash`，现场机台不断线。通过 `POST/PATCH /api/v1/merchant/machines` 启用直连或 `rotateRelayToken: true` 会自动同步对应的 `hinata_io` 节点。
- WebSocket 升级请求带 `Authorization: Bearer <token>`，平台在握手前按令牌权威解析出店铺、节点 ID、节点类型和通道；令牌无效或节点/机台停用返回 401，客户端将 401/403 视为永久失败停止重连。
- 直连不做端到端加密：平台既是中继也是控制端，卡号本来就由平台从 `cards.access_code` 取出，身份由节点令牌承担，机密性由 `wss://` 承担。保存为直连时会丢弃之前给外部中继存的密码；请求里同时提交密码返回 `DEVICE_RELAY_PASSWORD_CONFLICT`。机台若仍设置了 `remotePassword`，会在 `CLIENT_HELLO` 里声明 `e2ee: true`，平台拒绝下发并在设备看板提示清空。
- 每个节点独立占用一个 `MachineRelay` Durable Object（binding `MACHINE_RELAY`，按 `shop_nodes.channel` 寻址）。控制端接口不对外暴露。设备看板上的「已连接」直接问 Durable Object，不读存储：部署重启会断开连接却不触发断开回调。
- 机台通过同一连接回报 `event.cardStateChanged`、`event.cardConsumed`、`event.ledSet`，分别记为 `card.state`、`card.consumed` 信号；`led.set` 每帧都有，不存储。下发刷卡时平台把操作 ID 放进 `source`，机台原样回传；只有 UUID 形式的 `source` 被当作关联，`Remote`、`HINATA(<实例>)` 等机台本地来源不关联任何操作。卡片事件带着卡号（包括玩家直接在读卡器上刷的实体卡）：平台用它认出卡主人、记在事件的 `player_id` 上，并推断谁在占用机台，存入日志前去掉卡号：卡片快照只按白名单保留 `type`、`source`、`duration`、`disposable`（`withoutCardNumber`），设备换一种结构上报，卡号也进不了记录。
- 机台断线重连时，平台只重发**仍在有效期内、且还没被游戏取走**的那张卡（客户端默认 3 秒后丢弃远程卡）。游戏取走后（`source` 一致的 `card.consumed`）或过了有效期，存着的卡就被删除；旧版本存下的、没有有效期的卡一律不重发。否则机台几小时后重启，会把上一位玩家的卡再塞进游戏。

#### 机台账本与投币上限

机台 IO 开启 `cabinetMonitor=1` 后（协议见 `clients/hinata-io` 的 `docs/remote-protocol.md`「机台状态」），每当 amdaemon 的 `sysfile.dat` 变化就发 `event.cabinetSnapshot`，心跳 `io.heartbeat` 里的 `cabinet` 也带同一份。内容是解析好的计费设置、两个玩家槽的 `credit`/`remain`、累计计数器（`total_coin`、`coin_credit`、`service_credit`、`emoney_credit`、`total_credit` 等），读失败时只有 `error`。IO 只报事实，含义由平台判断：

- `MachineRelay` 保存最近一份**读成功**的账本，下一份与它比较（`resources/capabilities/cabinet.ts`）：`total_coin` 增加是 `cabinet.coin`（平台不判断投的币有没有变成币，玩家在机台上看得到）；「原有的 + 新给的（投币、服务、电子支付）− 现有的」大于 0 是 `cabinet.consumed`；任一计数器变小是 `cabinet.reset`（清账），这一步不再推别的。计数器是累计的，漏收的快照由下一份补齐，心跳最多晚 60 秒。读失败的那份也存下来给看板看，但不参与比较。
- 服务币、电子支付币，以及没有伴随投币计数增加的加币，记为 `cabinet.credit`；即使同一采样间隔内加币后又扣币，也分别记录增加和消耗。没有累计计数变化但余额上升时，也记录增加量。首份成功账本只作为基线，重复快照和心跳不重复记账。
- 推出的事件记为 `hinata_io` 的 `signal`，日志附带 `previousCredit` / `credit` 和 `previousTotalCoin` / `totalCoin`，表示两次采样的读数；同一间隔有多件事时共用这对读数，不代表逐笔瞬时余额。原有投币、扣币、清零事件继续同名播报（没有 `player`：账本说不出是谁投的）；新增 `cabinet.credit` 只用于操作记录，不单独算作游玩活动。账本本身存为设备状态 `cabinet`，不记事件。
- 令牌直连的 IO（不是端到端加密）发 hello 后，平台接着发 `io.setLiveConfig cabinetMonitor=1`，不用改机器上的配置文件。IO 只记在内存里，每次连接平台都再发一次；旧版 IO 不认识这个方法，游戏没有 `sysfile.dat` 时 IO 不会开始读，这两种都只回一个错误，平台不处理。
- 后台「操作」面板的 HINATA IO 一栏显示 `GET /api/v1/merchant/machines/:id/cabinet` 的账本；「刷新机台状态」调 `POST …/cabinet/refresh`，平台向 IO 发 JSON-RPC `cabinet.getSnapshot`（5 秒超时），回答按普通快照处理并返回。这是平台第一个发给 IO 的 RPC，`MachineRelay` 按请求 `id` 匹配回答。

**投币上限**（`coin.cap`，直连机台的设置，「投币」里的「机台投币上限」）：平台投币前读设备状态 `cabinet`，机台里的币 ≥ 上限就拒绝（`COIN_CABINET_FULL`，「达到机台投币上限」），防止先存很多币再结账。放行的投币占用一个 2 秒的设备锁，让下一次投币判断时账本已经反映了这一次，期间的投币按冷却拒绝。没设上限、IO 没上报账本或链路不在线时，按原来的投币冷却处理。扫码页投币、刷卡后自动投币、Bot 和店员的投币都走这一处（`coinGate`）。

**自动投币**（`coin.afterSwipe`，「投币」里的「自动投币」）：只对直连 IO 且设了投币上限的机台开放，外部中继保存时一律关掉。游戏取走一张卡（IO 的 `event.cardConsumed`，读卡器上的实体卡和平台送的卡都算）时，`MachineRelay` 用和闲置判断相同的条件判断：卡的主人是本店玩家，且正在为这台机台的计费方案计费。满足条件，并且 `coinGate` 放行（账本读得到，没到上限），就以这位玩家的名义投一币；读不到账本时不按冷却兜底，直接不投。扫码刷卡的响应里不带投币结果，客户端也拿不到这个开关。开了自动投币，扫码页照样显示「投币」按钮，玩家也可以手动投币（冷却和上限照常）。 这枚币在操作记录和播报里叫「自动投币」（`payload.cause: "card"`），和有人投的币分开。

#### 扫码刷卡的结果

玩家在扫码页刷卡（`POST /api/v1/machines/login`）时，直连机台会等到游戏取走卡再返回，**不等读卡器灯光**：

1. 路由以 `wait: true` 执行 `aime.scan`，发卡前先在 `MachineRelay` 内存里登记等待（`awaits` 声明的 `card.consumed`），再下发 `SET_CARD`；等待期间请求未返回，对象不会休眠。
2. 约 4.5 秒内收到 `source` 一致的 `event.cardConsumed` 就是 `read`（游戏拿到了卡），立即返回；收不到就是 `not_read`（游戏不在读卡，卡已作废）。没读到的卡不产生 `card` 事件，也不让任何人上机。
3. 新卡会顶掉机台上还没被取走的旧卡，旧卡的等待随即以 `not_read` 结束。

游戏服务器是否接受了这张卡不再判断：以前要再等最多 15 秒读卡器的结果灯（`event.ledSet`），等待期间操作一直显示「结果待确认」，现在 `event.ledSet` 一律忽略、不再记 `card.login`。设备日志里以前记下的 `card.login` 照常显示。

**操作编号与重试**：网页的写操作带 UUID `operationId`，响应丢失时用原编号重试，服务器重放保存的结果、不会重复执行（`runPlayerOperation`）。设备操作（后台 `POST /api/v1/merchant/machines/:id/actions`、扫码页 `POST /api/v1/devices/session/actions`）放宽了两点：服务器只要给了回答（包括设备失败的 502），编号就作废，下次是新请求，否则用原编号重试只会一直重放那次失败；没收到回答时编号保留，但换一个操作或换一张卡会直接作为新请求发出，不再提示「上一笔操作尚未确认」。没确认的那一笔仍留在设备日志里。结账、充值等扣款操作不变：没收到回答时，换参数的请求仍会被拦下。

响应的 `card` 字段：`read`、`not_read`；外部中继收不到任何回报，记为 `sent`。旧客户端忽略这个字段。扫码页在卡片行的说明文字里显示「已刷卡」或「登录失败」（`not_read`）；结果停留几秒，期间其它卡片和投币按钮照常可用。游戏没取走的卡不会触发自动投币，因为自动投币只跟 `card.consumed`。

### HINATA IO：版本和读卡器

只有直连平台的 IO 会上报这些，旧 IO 和外部中继看不到任何变化。

- **版本：** `CLIENT_HELLO` 的 `body.io.version`。`hello` 不带读卡器。
- **读卡器列表：** 每个读卡器有 `chip_id`、`name`、`firmware_timestamp`、`commit_hash`。网页只显示固件版本，格式是 `timestamp-commithash`。`io.heartbeat` 带完整的 `readers`；IO 第一轮扫描完成前不带这个字段，这和空列表（确实没有读卡器）不是一回事。
- **变化：** IO 看到读卡器变化时发 `event.readersChanged`，带完整的 `readers`。真的插入或拔出时再带 `change: {type: "connected" | "disconnected", reader}`；IO 启动后第一轮扫到的读卡器不算插入，只有列表。
- **平台：** 收到列表，和存的不同就整个替换（`device_state` 的 `readers`、`version`），相同就不写。插拔记录照 `change` 写进设备日志（`reader.connected`、`reader.disconnected`），不做比较；Bot 的播报组打开这两项时也会播报。

IO 没运行时拔掉的读卡器不会留下“拔出”记录，下次上报时只有列表变了。`GET /api/v1/merchant/machines/:id/cabinet` 的 `io` 字段返回版本、列表和 IO 是否在线；离线时是最后上报的信息。

### 店铺 Hub：谁替店里盯着 Home Assistant，以及设备状态的两种模式

每家店有一个 `ShopHub` Durable Object（binding `SHOP_HUB`，迁移 tag `shop-hub-v1`，名字是店铺 ID），它从店里**在线的独立 IoT 硬件节点、Bot 和直连 HINATA IO 中按优先级（IoT 节点 > Bot > 稳定 IO > 普通 IO）挑最多两个**（默认两个，平台管理员可按店铺调整，见下），让它们用只读令牌订阅 Home Assistant（`subscribe_entities`），把状态变化经已有的连接报回来。HA 不必暴露到公网（监听者在局域网里也行），节点连进来的 WebSocket 照常可以休眠。Bot 的 WebSocket、玩家资源页和商户看板的 WebSocket 都进这个对象；只有边缘节点直连走每节点一个的 `MachineRelay`。

#### 两种模式（按 Home Assistant 连接）

- **事件驱动**：一个 HA 连接被至少一台存活的监听者订阅着、并且那台已经交付了完整状态时，`ha_event_connections` 里有它的一行。此时 `device_state` 就是**事实**：玩家页的首屏接口、后台设备看板、Bot 的 `device-states`、投币前的电源检查都直接读 D1，**不再去问 Home Assistant**，也就不需要信任或过期的判断。
- **无状态**：其余情况下设备没有已知状态。需要状态的读者自己现查 Home Assistant，**不写入任何状态或事件**；只有平台自己发起的动作（开关机、空调）会写 `request`/`result` 事件。闲置自动关机不依赖设备的实际状态，所以不受影响（见下）。后台设备看板给这样的设备打「非实时」标签；它的值由后端替客户端去问 HA（Hub 发给看板和玩家页时、动作读回时、刷新时），客户端不自己决定，见下。

连接进入事件驱动要同时满足：监听者的租约有效（150 秒内有上报：两次 60 秒心跳加余量）、它对这个连接最近一次 `ha.status` 是已连接、当前这一任期已交付该连接的全量状态。**先把状态写进 D1，再把连接宣布为事件驱动**；任何一条不满足就回到无状态。只有 ShopHub 判定模式，`ha_event_connections` 只在切换时写。模式变化时 Hub 把设备的当前状态推给相关的玩家资源页（`watching` 帧）：变成事件驱动时带存储的值，退出时替页面问一次 HA 再带上。**只有开着页面或看板的设备才会被问**：没人看时，连接进出实时都不碰 HA。同一台设备被几个页面和看板同时需要时只问一次：Hub 里同一设备的 HA 读取进行中或刚答完（2 秒内）就共用这一份；实时设备的读取不共用（它的存储值随每次上报变化），实时集合一变就全部作废，动作读回（`deviceRead`）也会作废那台设备的共用读取。Hub 把 HA 的回答发给页面或看板之前会再确认那台设备仍不是实时：问的期间它变成了实时，就丢弃这份回答，免得它把「实时」标签和更新的值改回去。`watching` 字段是设备用到的所有连接都处于事件驱动，**只留给还自己判断模式的旧版 App Clip**；网页客户端不读它（看板上它只是「实时 / 非实时」标签）。值为 `null` 表示读不到或 HA 报告不可用（`unavailable`/`unknown`），不当作开也不当作关。

**读取只有一个入口**：`packages/server/src/resources/capabilities/device-state.ts`。除 ShopHub（它写这两张表）外，没有别的代码为电源或空调去读 `device_state` 或 `ha_event_connections`。读者分两种：

- **要答案的**：`readDeviceState`（单台）、`readShopDeviceStates`（整店或给定的一组设备）、只要一项时的 `readPower` / `readClimate`。实时设备读存储，其余当场问 Home Assistant（整店读取时并发上限 4），不记录。玩家页 `/session/device` 与 WebSocket 帧、看板 `/machines/states` 与 Hub 替看板问的非实时设备、`readAfterAction` 的动作读回、Bot 的 `device-states`、投币与刷卡前的电源检查、`power.keep` 都走这里。
- **只能读存储、不能碰 HA 的**：`readLiveState`（单台）、`readShopLiveStates`（一组设备）。非实时设备返回 `{ watching: false, power: null, climate: null }`（`unknownState`）。看板连接时的第一份快照、玩家页首屏里的 `device`（首屏不等 HA）、闲置自动关机用这一种；闲置检查直接传入 Hub 自己持有的实时连接集合，不再查表。

客户端拿到的永远是 `DeviceView`：只有设备具备的 `power` / `climate`，没有「从哪来」。没说的键是「还没说」，`null` 是「读不到」。

是否实时只有一条规则：设备的电源和空调用到的**每一条**连接都在实时集合里。闲置检查也按这条规则判断，所以看板显示「非实时」的设备，闲置规则同样把它的电源当未知。

#### 监听者

- **谁能被选**：`CLIENT_HELLO` 的 `body.features` 含 `ha.watch` 的机台。`MachineRelay` 收到这样的 hello 就告诉 Hub 自己上线（`relayOnline`），连接关闭或心跳判离线时告诉 Hub 下线（`relayOffline`）。每个 WebSocket 有独立的会话标识，部署后即使机台、通道名不变，新会话也会重新下发任务，并且只发到该会话；旧会话迟到的心跳和状态不会抢回任务。健康心跳保持原任期；`ha[]` 为空表示 IO 没有任务，Hub 会重新分配，不必等 150 秒超时。网关把通道名放在 `x-prism-relay-channel` 头里交给 `MachineRelay`，Hub 用它回头找到这台机台。
- **选谁**：名额是这家店的监听器数量（默认 2，平台管理员可改，见下）。**Bot 优先于机台**：一个 Bot 在线就占一个名额，两个 Bot 就占满，机台只补空位；同类里在线最久的优先；刚失败过的（连不上 HA、没能下发、租约过期）5 分钟内排在后面，不论是 Bot 还是机台，所以一个连不上 HA 的 Bot 不会把名额一直占着。两个监听者同时报同一个事件，谁先到谁生效，另一份按下面的去重丢弃，不分高低。第二个名额的作用是**不让状态断流**：一个掉线时另一个仍在报，模式不会闪回无状态，空出来的位置由下一个在线的候选补上。令牌只在监听者的内存里。
- **让位没有空窗**：Bot 上线或名额调小，会让原来在监听的机台被「挤出去」。被挤的监听者要等**留下的监听者对每条已宣布为事件驱动的连接都交付了完整状态**才收到 `HA_UNWATCH`；在那之前它继续报，每一份新的全量状态到达时 Hub 再判断一次。所以只有一个名额时，Bot 先交完全量，机台才退出，连接不会闪成无状态。
- **Bot 作为监听者**：Koishi 插件的 `hello` 带 `{ha: true, name}` 才会被考虑（旧插件不声明，永远不会被分配）。Hub 用 `bot:<连接 id>` 记它，下发 `{"type":"ha.watch","watch":{term,connections}}`（内容与机台的 `HA_WATCH` 相同）、撤销 `{"type":"ha.unwatch"}`；Bot 上报 `{"type":"ha","method":"ha.status|ha.states","params":{…}}`，字段与机台一致，所以后面的任期、租约、去重、记录对两者完全相同。Bot 的连接断开（包括出错）立即让位给下一个候选；部署会让连接静默丢失，每次重新分配时都会对照仍在线的 Bot 连接清理，不等租约。Bot 重连是一个新连接、新 id，要重新 hello 才再被分配。监听名额由平台分配，店家不设开关；Bot 只要能连上 Home Assistant 就会被考虑。
- **下发**：`{"action":"HA_WATCH","body":{"term":3,"connections":[{"id":"ha_…","urls":["http://ha.local:8123","https://ha.example"],"token":"<只读令牌>","entities":["switch.a","climate.b"]}]}}`。`urls` 按顺序尝试，店内地址（HA 的 `internal_url`）在前，所有监听器收到的是同一个列表，平台不区分它在哪、是什么：HA 可能托管在别处，监听器也可能在店外，哪个地址通就用哪个。监听器侧每个地址有 10 秒连接超时，上次连上的排在最前，一轮全部失败才上报断开（见固件 `docs/remote-protocol.md`）；真实环境实测内部地址不可达时 10.2 秒变成实时（没有超时时是 75.2 秒）。每次下发用新的任期号。换人时给原来那台发 `{"action":"HA_UNWATCH","body":{}}`。只有已经签好只读账号、且有设备用到的连接会下发；一条都没有就不选人。
- **上报**（JSON-RPC 通知，无 `id`），两种监听者各有一条路径：
  - **机台 IO**：健康随 `io.heartbeat` 的 `ha[]` 一起发（每 60 秒一条，见上文心跳一节），平台把它逐条当成 `ha.status` 交给 Hub；状态用 `ha.states` 单独上报。
  - **Bot**：`ha.status {term, connection, connected, error?}` 在订阅建立或断开时、以及每 60 秒一次作为心跳；`ha.states` 与机台相同。
  `ha.states {term, connection, full, states:[{entity_id, state, last_changed, last_updated, attributes}]}`，第一次是全量，之后只报变化；时间是 HA 压缩状态里的 Unix 秒（也接受 ISO 文本），`attributes` 只带平台用到的空调属性。任何上报都给租约续期 150 秒；`term` 不是该监听者当前的任期，一律丢弃，所以交接时新旧两个任期短暂同时上报也无害。
- **去重与乱序**：两台监听者看到同一个事件，只记一次。Hub 按每个实体最近一次已应用的 `last_updated`（旧固件没有这个字段时退回 `last_changed`）判断：不比已应用的新就丢弃，所以一台晚到的旧事件不会把状态改回去。`last_updated` 要单独带，因为空调的温度、风速变化不会动 `last_changed`。设备事件的去重另有 SQL 保证：状态值没变就既不写事件也不写状态。两份报告同一时刻到达时 Hub 一份一份处理（`haReport` 排队），第二份要等第一份存完才判断，否则两份都会认为事件是新的、各推送一次。
- **换人**：监听者下线时立即补位；150 秒没有任何上报，Hub 的 alarm 把它排到后面并补位。**平台关机**（玩家、店员、闲置自动关机的 `power.off` 成功后），Hub 将共用电源的监听器一起置为待确认、保留任期并补齐正常名额；同组待命候选须重新上报证明存活，详见上文「关机之后的观察」。`ha.status` 报告连不上 HA 而店里还有没在盯的候选，立即换人；没有候选就保留，该连接回到无状态直到它重新订阅并交付全量。部署丢失连接时，IO 的存活检查会清理旧任务；IO 新会话接入立即重新分配，不以通道名相同为由保留旧任务。HA 报告租约仍用于识别“IO 在线但监听任务没有报告”的故障，不替代 IO 的存活判断。
- **记录**：上报的状态一批写入 D1（`bus.reportMany`，一次往返）。电源写 `power/power`（`on`/`off`/`null`）；空调写两个键：`climate/climate` 只含设定（模式、目标温度、风速），变化时记 `change` 事件，`climate/view` 是完整视图（含室温、可选模式、范围），只存储不记事件，因为室温会自己漂移。**时间用 HA 的 `last_changed`**，所以在米家或物理按钮开机，也能知道真正的开机时间。写入失败时不宣布该连接，并让监听者用新任期重新订阅（30 秒内最多一次），换回一份全量状态重写。
- **成本**：每次心跳只写一行存储（租约），且不重设 alarm，只在租约可能到期时才醒来；设备状态本身只在变化时写 D1。

#### 监听器数量与看板上的监听器区域

- **数量只有平台管理员能改，范围是单个店铺。** `PUT /api/v1/merchant/ha-watchers?shopId=`，body `{"count": 1–4}`，非管理员（包括这家店的店主）返回 403，越界或不是整数返回 422，店铺不存在返回 404。存在这家店的 `app_settings`（键 `devices.ha_watcher_limit`），默认 2，上限 `MAX_WATCHERS = 4`。写入后 Hub 重读（`refresh`），名额变大就补人，变小就按上面的规则让位。限制值读不出来或越界一律回到默认。
- **看板能看到谁在监听。** 资源页（有带电源或空调的资源时）的「HA 监听器」区域，数据来自看板那条 WebSocket 的 `watchers` 帧：`{"type":"watchers","limit":2,"max":4,"standby":1,"watchers":[{"id":"bot:…","kind":"bot","name":"前台","state":"watching"},{"id":"<机台 ID>","kind":"device","deviceId":"<机台 ID>","state":"starting"}]}`。连接建立时发一次，之后只在内容变化时发（监听者上线、让位、报告连不上 HA、数量变化）。Bot 排在前面，用它 hello 里的名字；机台用资源页已有的资源名。`state` 是 `watching`（已交付完整状态）、`subscribing`（等待 HA 全量状态）、`starting`（等待 HA 首次报告）、`confirming`（关机后等待心跳确认，不占正常名额）、`unreachable`（报告连不上 Home Assistant）；租约过期的不列。顶部监听器计数不包含 `confirming`，其原任务只为接收存活证明而保留。`standby` 是在线但没拿到名额的候选数。没有任何监听者时区域写明设备状态是非实时。
- 所有人都能看到这个区域和名额；下拉框只对平台管理员显示，店主看到的是「由平台管理员设置」。

#### 读取的接口

- `GET /api/v1/devices/session/bootstrap?ticket=`：扫码首屏一次请求拿到机台和（已登录时）页面状态；页面状态里的 `device: { watching, power, climate }` 是**已知的事实**，不问 HA。启用计费的店铺里，任何资源（包括没有硬件的二维码）的方案未在计费时 `gate` 为 `entry`，`billing.preview` 列出确认后开始、结束和继续的方案及 `revision`，无法计费时为 `billing.error`；见 [资源与资源组](resources.md)。`/session/state` 同样带 `device`；它的 `includePower` / `includeClimate` 默认仍现读 HA，给没升级的旧客户端用，新客户端传 `=0`。
- `GET /api/v1/devices/session/device?ticket=`：玩家页的兜底读取，只在页面和 Hub 的通道 3 秒内没说话（连不上或断开）时用。后端照常读（实时读存储，否则并发问 HA，不记录），返回 `{ watching, power?, climate? }`，`watching` 只给旧版 App Clip。`/session/power` 语义相同，只返回电源。
- `GET /api/v1/merchant/machines/states?shopId=`：看板的整店读取，用于**刷新按钮和 Hub 没给出状态时的兜底**。返回 `{ states: { [deviceId]: { watching, power?, climate? } } }`，只含带电源或空调的设备，每台只带它具备的能力：实时设备读存储，其余问 Home Assistant（并发上限 4，不记录），问不到的是 `null`。`watching` 只是标签。没有任何开关参数。店铺成员可读，非成员 403，缺 `shopId` 为 400。
- `GET /api/v1/merchant/machines/:id/state`：单台设备，读法同上。只为动作读回之前的旧版看板保留，当前看板不再调用。
- `GET /api/v1/merchant/machines/:id/table`：返回 `{ table }`（`{ capacity, seats: [{ playerId, name, playing }] }`，没有桌游能力为 `null`），给操作面板显示座位并选择下桌对象。座位不是 Home Assistant 状态，读它不会去问 HA。
- `GET /api/v1/merchant/machines/ws?shopId=`（WebSocket 升级）：看板的实时通道，连到该店的 Hub。只给店铺成员（非成员 403，缺 `shopId` 400，没有 `Upgrade` 头 426）；浏览器带了 `Origin` 就必须是平台自己的来源（`APP_ORIGIN` / `EXTRA_ALLOWED_ORIGINS`），否则 403，因为会话是 Cookie。路由把店铺 ID 和 `x-prism-hub-board` 交给 Hub 并去掉 `Authorization`，Hub 以 `board` 标签接受连接。帧：`{"type":"states","states":{<deviceId>:{watching,power?,climate?}},"liveConnections"?:[…]}`：连接建立时、以及哪些设备是实时的发生变化时发整店，实时设备带值，非实时设备只带标签；紧接着 Hub 把替非实时设备问到的值再以 `states` 帧发出（只含这些设备）。`{"type":"state","deviceId":…,"power"?:"on"|"off"|null,"climate"?:{…}|null}`：某台设备现在的样子（实时设备的变化，或非实时设备的动作读回），没说的键不是这次的内容。客户端对每一帧都只是把说了的键写到那台设备上，不判断是否实时。实时设备的变化要它用到的所有 HA 连接都已宣布为实时才推，所以一个连接的第一份快照不会逐台推，只在宣布之后以 `states` 整店帧发一次。客户端每 30 秒发一次 `ping`，Hub 的自动应答 `pong` 不会唤醒对象。
- **动作读回**：玩家和店员的开关机、空调动作成功后，后端读一次设备（`readAfterAction`，读法和其它读取一样：实时读存储，否则问 HA），读到的还没体现这个动作就在 0.4 秒和 1.6 秒时再读，最后一次就是答案。响应带 `device: { power?, climate? }`。设备不是实时的，这份结果交给 Hub（`deviceRead`），推给该设备的玩家页和所有看板；实时设备的变化由监听者的事件推送，Hub 忽略读回，免得旧值盖过新事件。Hub 自己的闲置关机不读回。

#### 扫码页

- 页面不分模式。首屏接口在设备实时时带电源和空调（不等 HA）。带电源或空调的设备，页面总是连上 `GET /api/v1/devices/session/ws?ticket=`（玩家登录态 + 设备二维码会话，WebSocket 升级），Hub 的 `hello` **从不等 HA**：实时设备带存储的值，非实时设备不带值，Hub 随后去问 HA，问到了用 `state` 帧补发。之后后端知道的每个新值都推过来。通道 3 秒内没连上（或断开后还没重连上），或者打过招呼但 10 秒内没说设备状态，页面读一次 `/session/device` 兜底，一次断开只读一次。还没有任何来源说过电源时，设备名后面显示「正在获取电源状态」，不阻塞选卡；说了是关机就直接切到电源页。HTTP 的回答和推送谁新用谁：请求发出之后收到过推送，就保留推送的值。
- 帧：`{"type":"hello","watching":…,"power"?,"climate"?}`；`{"type":"watching","watching":…,"power"?,"climate"?}`（模式变化，带设备现在的状态）；`{"type":"state","power"?,"climate"?}`（这台设备的新值：实时设备的变化，或非实时设备的动作读回，空调含室温）；`{"type":"refresh","reason":"binding"}`（页面显示的东西在别处变了，例如 Bot 刚确认了绑定，页面重新读一次状态）。网页把 `hello`、`watching`、`state` 一律当作状态，不读 `watching`。按下开机后先看响应里的读回：已经是开就放行，读不到（`null`）也放行，仍是关就等后端说开（15 秒没等到，按钮回来并提示「未检测到开机」）。机器被后台关掉时，玩家页同步切到开机页。Bot 绑定在通道连着时走推送，否则轮询。
- 旧版 App Clip 仍按 `watching` 自己判断模式：它需要的 `watching` 字段、`/session/state`、`/session/power` 和 `/session/device` 都保持可用；它在非实时时收到的 `state` 帧会忽略，所以新增的推送不影响它。
- 麻将座位不是 Home Assistant 状态，仍按原来的方式轮询。

### 闲置自动关机

两条规则，**默认都关**，由店长在「设置 → 设备与连接 → 闲置自动关机」打开（`GET/PUT /api/v1/merchant/idle-power?shopId=`，存在 `app_settings` 的 `devices.idle_power`）。

**模型是计时器，不是定期检查**（`resources/capabilities/idle-power.ts`）。店铺 Hub 为每个开着的开关记一个计时器，只有事件能动它：

| 发生的事 | 事件 | 计时器 |
|---|---|---|
| 开机 | `power.on.sent`，或 Home Assistant 上报由关变开 | 启动 |
| 关机 | `power.off.sent`，或 Home Assistant 上报变为关 | 销毁 |
| 建立或续上占用：被授权的刷卡、为玩家投的币 | `occupancy.seen`（资源对其计费的玩家才会有） | 重设到这次占用的到期时刻 |
| 不带占用的使用：没有指定玩家的投币、机台自己记到的币、平台送卡 | `coin.sent`、`cabinet.coin`／`cabinet.consumed`、`aime.scan.sent` | 重设到此刻 |
| 延迟关机 | `power.keep.sent` | 保持到「此刻 + 延迟关机时长」 |
| 上桌 | 座位变化 | 暂停，没有到期时间 |
| 最后一人下桌 | 座位变化 | 从此刻重新启动 |

Hub 只在计时器到点时被唤醒，到点后不再读取店里的状态去重新判断：计时器记的就是「最后一次被动到是什么时候」。没有被授权的卡（未绑定、没有对应方案的计费、计费已结束）不产生 `occupancy.seen`，不动计时器。

- **单台设备闲置**（`device.enabled`）：计时器走满「闲置后关机等待时长」（`device.minutes`，默认 10 分钟，全店一个值）就关机。计时器听的是占用判定的结果，不是动作本身：刷卡或为玩家投币建立、续上了占用，就重设到占用到期的时刻，所以不会在资源仍把玩家算作在玩时断电；没有占用的使用从当下算起。两者都不会把已经更晚的时刻往前拉。店里有人时由店长选择：到期关机（`whileOccupied: "off"`），或到期后只标记不关（`"mark"`）；标记的设备在最后一个场次结束后重新判断。旧的 `"remind"` 按 `"off"` 处理。可以把设备设为「从不自动关机」（`PUT /idle-power/devices/:deviceId?shopId=`，`{ exclude }`）。
- **店里没人**（`shopEmpty.enabled`）：最后一个场次结束（`session.stopped`／`checkout.settled`）启动一个全店的计时器，有人入场（`session.started`）就取消。走满 N 分钟（默认 15）后关掉所有开着的开关和空调，每段「没人」只执行一次。这个计时器还没到点时，单台规则不单独关机；到点之后再在空店里开的设备，各自按自己的计时器走——开了单台规则用它的时长，没开就用店里没人的时长。上桌的桌子和「从不自动关机」的设备不关。

**到期分两段**。Bot 要预告时（有播报组打开了 `idle.reminder` 且有目的地、`idleReminderMinutes` 大于 0，多个 Bot 取最长的提前量 L）：第一段在到期前 L 分钟按各 Bot 的播报组发出 `idle.reminder`，说清哪些设备、几点关；第二段到点才以系统身份关机。预告发晚了（Hub 被唤醒得晚、标记的设备重新判断）也给足 L 分钟再关。预告之后设备又被用了，预告作废，计时器重设，下次到期重新预告。没有 Bot 要预告就只有第二段。Bot 离线或发送失败不阻止关机。

**关机**由 Hub 以系统身份（`{type:"system"}`，来源 `system`）执行 `power.off`，不算作活动。失败 10 分钟后重发，不再预告。成功后：Home Assistant 上报这台设备的（事件驱动的连接），计时器留到它上报「关」为止，期间每 10 分钟重发，最多三次；没有东西上报的，接受就算结束。关掉监听 HA 的机台时，Hub 同时标为下线并补位。

**空调随最后一台机器**：没有自己的计时器。一次闲置关机之后，一旦没有任何计时器剩下（上桌的、被标记的、没有开关但在用的机台都算剩下，「从不自动关机」的不算），关掉所有没有明确关着的空调；店里没人的计时器到点时也一起关。没有电源绑定的 IO 机台同样有计时器，到期时没有东西可关，只是不再算作在用。

**共用一个开关的资源**（同一条 HA 连接上的同一个实体）共用一个计时器：任何一台投币、刷卡都重设它，到期只下发一次关机，预告列出全部受影响的资源。任一资源设了「从不自动关机」，整组不关。

**Hub 不知道开着的设备没有计时器**：没有东西上报、也没有经过平台开机或使用的设备，平台不知道它开着，不会去关。事件驱动连接上的设备由 Home Assistant 的上报告诉 Hub；首次上报就是「开」的，按 HA 说的开机时刻启动计时器。

**清点**只发生在两种时候：闲置设置被保存（`merchant-idle.ts` 发 `settings`），或 Hub 还没有计时器（首次使用、从旧的检查模型升级）。这时读一次设置、有没有进行中的场次、哪些座位有人、Home Assistant 当前报告哪些设备开着，之后全靠事件。设置随计时器一起存在 Hub 里，事件到来时不读库取设置。

**闹钟不丢**：Hub 只有一个 alarm，设在最近的预告或关机时刻。部署期间的维护 Worker 收到这个 alarm 不处理，每分钟把它往后推一次，部署结束后由真正的 Hub 处理，所以到期的关机最多晚到部署结束。一次只处理一个闲置变化：关机在等 Home Assistant 时到来的事件排在它后面，不会被覆盖。

**关机时间**：`GET /api/v1/merchant/machines/occupancy` 带上 `powerOffAt`（设备 ID → 时间，已过去的不列），出自计时器（`idleScheduleOf`）：只包含到期会被关掉的设备，只标记不关、上桌、被排除的没有。后台按店铺时区显示「HH:MM 自动关机（N 分钟后）」。

**延迟关机**：`power.keep`（电源能力的动作，玩家要求已入场；店员可直接操作）。面板的 `POST /api/v1/merchant/machines/:id/actions` 与扫码动作接口、Bot 的 `keep` 命令都走它。它不向 HA 下发开机命令，设备开着才成功；已关机或状态读不到时拒绝，所以延迟永远不会把设备开起来。硬件收下后（`power.keep.sent`），这个开关在「延迟关机时长」（`keepMinutes`，默认 45 分钟，全店一个值，与闲置等待时长无关）内不会被自动关机，已发出的预告作废；之后的刷卡、投币不会把这段时间缩短，「店里没人」的计时器到点时也不关它。到期前照常预告，可以再延迟一次。它是给运行不上报刷卡和投币的软件准备的：闲置等待设得很短时，不用每隔几分钟续一次。

### 设备日志

`GET /api/v1/merchant/machines/:id/events?limit=50&before=<上一页 nextCursor>`（每页 1–200 条，默认 50）按时间、事件 ID 倒序返回该资源的记录。**一个资源的记录是它出现过的全部事件**：发生在它身上的（`device_id` 是它），和经由它发起的（`via_resource_id` 是它），两者都是的只列一次。不按资源类型或事件类型挑选，所以新增一种资源或事件不用为记录另写代码。Bot 的记录因此包含对它说过的每条命令，以及它让别的资源做的事；机台的记录里能看出每条请求来自哪里。首屏不传 `before`；`nextCursor` 为 `null` 表示已经读完。游标是末条事件 ID，只在同一店铺、同一资源的记录内有效，同一毫秒内的事件不会漏掉。每条事件另带三个字段：`player`（事件关于谁：发起的玩家，或员工代为操作的玩家，`{id,name}`，没有为 `null`）、`device`（事件发生在别的资源上时是 `{id,name}`，发生在本资源上为 `null`）和 `via`（`{channel, resource}`；`resource` 是它经过的另一个资源，如 Bot，经过的就是本资源或没有时为 `null`；记录来源之前的旧事件整个为 `null`）：

```json
{ "events": [
  { "id": "...", "capability": "hinata_io", "kind": "signal", "name": "card.consumed", "origin": "device",
    "operationId": "6f1c…", "parentOperationId": null, "at": "2026-10-17T10:00:02.000Z",
    "payload": { "card": { "source": "6f1c…" } } },
  { "id": "...", "capability": "hinata_io", "kind": "result", "name": "aime.scan", "origin": "platform",
    "operationId": "6f1c…", "parentOperationId": null, "at": "2026-10-17T10:00:00.400Z", "payload": { "outcome": "ok" } },
  { "id": "...", "capability": "hinata_io", "kind": "request", "name": "aime.scan", "origin": "platform",
    "operationId": "6f1c…", "parentOperationId": null, "at": "2026-10-17T10:00:00.000Z", "payload": { "cardId": "card-1" } }
], "nextCursor": null }
```

`origin` 为 `platform`（平台发起）、`device`（设备回报）或 `observer`（平台读外部状态时发现变化）。看板把同一操作的 `request` 与 `result` 合并成一行，跨页加载后也会合并；提供刷新和加载更多。币数事件显示投入／增加／消耗数量及两次余额读数，清零显示累计投币计数变化；旧记录没有前值时只显示已保存的剩余币数，失败操作显示失败原因。

机台必须支持并上报账本才能追踪币数变化。历史未采集的事件不能补造；离线期间只能从下次累计计数推断合计变化，无法还原每一笔的发生时间和操作者。

**由事件触发操作目前只预留、未实现。** 投币要先抢冷却锁、刷卡要先确定玩家，在确定哪些动作能安全自动执行之前，事件只被记录和读取。

### 旧接口

`/rpc/machine/ws`（原生机器软件 WebSocket 与 `machine_ws` 执行器，只有本地 Bun 服务端提供过，Worker 部署从未开放）已移除；机台改用 `/io/ws` 直连。旧 `/staff/machine-connections` 路由已移除，设备连接状态从当前资源与节点接口读取。`/api/v1/merchant/device-bindings` 保留但总是返回空列表（注册表已自动转为设备）。旧的 `device_commands`、`device_states`、`machine_connections` 表与 `machines` 上的能力列由迁移 0037 复制到新表后不再写入，保留一个版本以便回滚。

Cloudflare Workers 运行时通过保持原生 `fetch` 调用上下文的包装函数访问 Home Assistant，避免把运行时函数作为普通对象方法调用而触发 `Illegal invocation`。

### 余额不足提示

Web 与 Swift（主 App / App Clip 共用 API 层）按 `INSUFFICIENT_BALANCE` 错误码显示本地化提示：中文“余额不足，请充值后重试”，英文“Insufficient balance. Please top up and try again.”。内部诊断文本变化不影响提示；HTTP 状态与错误码保留，余额不足不视为会话失效。结账被拒绝后保留当前账单和计费状态，不自动重发结账；充值后可手动重试，并使用新的操作 ID。

### Bot 定时播报

播报组支持定时发送固定文字，可选每天、每周指定星期或指定日期发送。每条规则可添加多个不同的发送时间，例如每天 09:00、13:00、18:00 各发一次。时间使用店铺时区，收件人沿用播报组。每组最多 20 条，每条最多 2000 字。需使用支持 schedules 的新版 Koishi 插件。

插件 hello 声明 schedules: true，平台返回 schedules 帧（timeZone、rules）。rules 为启用且有目的地的规则，包含 id、首个时间 time（HH:mm）、text、to，其余时间在可选数组 additionalTimes 中。0.6.1 插件只读取首个时间，多时点和失败重试需配套更新插件。规则另可指定 date（YYYY-MM-DD）或 weekdays（0 为周日）。平台在重新 hello 时下发全量配置，配置变化通过 config.changed 让插件重新 hello。旧插件继续工作。定时播报由插件本地按分钟检查，无需增加服务端 alarm 或轮询请求。

断线、停用或配置更新会取消旧计时，重连后恢复。离线错过的分钟跳过，夏令时跳过的时间也跳过，同一进程按当地日期、时间点及收件人去重。发送成功即完成；首次失败后等待 60 秒，只向失败的收件人重试一次。再次失败会记日志并将本次投递标为完成。断线或停用会取消待重试投递。单个 Bot 凭据应只运行一个插件实例，多实例各自计时可能重复发送。进程重启后仅安排后续分钟。

播报组左侧统一配置名称和收件人，右侧通过「事件」「定时播报」下划线标签页切换。定时播报沿用「事件」与「命令回复」的双栏主从工作台布局：中栏展示最多 20 条定时规则的独立滚动列表（含状态圆点、内容摘要、重复与时间以及手机端内联展开），右栏提供分组卡片式的启用开关、分段重复方式选择器、先选星期或日期、再添加发送时间、正文输入与字数统计及实时发送预览；暂无规则时显示带操作按钮的空状态引导。规则列表与编辑区均在弹窗内部独立滚动。

# MCP 店家接入

PRiSM 提供统一的无状态 Streamable HTTP MCP 服务端点，地址为 `https://你的域名/mcp`。Bun 与 Cloudflare Worker 共用实现。设置 `APP_ORIGIN` 为用户实际访问的公开源地址，本地可使用 `http://localhost:8787`。`wrangler.jsonc` 中的 `assets.run_worker_first` 及 `isAssetEligiblePath` 均已将 `/mcp`、`/oauth/mcp/*` 与 `/.well-known/*` 显式保留给 Worker 路由，避免被静态前端 SPA 回退截获。

资源组的 `manage_resource(target="group")` 创建/更新支持 `identityPricingRules: [{ identityGroupIds: ["group-id"], pricingConfigId: "plan-id" }]`，规则按数组顺序首条命中；`pricingConfigId: null` 为该身份免费，`defaultPricingConfigId` 为所有人回退。更新省略规则保持不变，传空数组清空。规则选择发生在资源计费开始时，不改变进行中的会话价格，详见[资源组](resources.md#按身份组选择价格)。

## 初始化与多店铺选择

Worker 部署前应用 `0068_mcp_oauth.sql` 与 `0070_mcp_oauth_sessions.sql`，本地 Bun 初始化会自动创建及升级对应 MCP 表与 `mcp_authorizations` 会话表。运行 `bun run dev:local` 后，在支持 Streamable HTTP、OAuth 授权码与动态客户端注册的 MCP 客户端中添加上述 `/mcp` URL（个人账号页 `/settings` 的 OAuth 面板也可一键复制该地址）。客户端必须支持授权请求和换取令牌时传递 `resource`（精确等于 `${APP_ORIGIN}/mcp`），并请求 `prism:read offline_access` 权限以启用自动续期。

连接后客户端会打开 PRiSM 登录和授权确认页。授权确认页支持中英文与浅色/深色系统主题，展示：
- 统一接入端点（`/mcp`）、应用名称、当前登录账号；
- **授权店铺多选列表**：列出当前账号具备店主身份或至少一项细粒度店铺权限的全部店铺及各自角色（店主 / 店员管理 / 只读成员），支持勾选 1 家或多家店铺，并提供多店一键全选或「仅可写店铺」筛选；
- 请求的 10 项细粒度权限分类（含实体设备控制风险标注）、后台自动续期选项及回调地址：当所选店铺全部为只读成员（`viewer`）时，写入权限自动锁定禁用；混合选择不同权限店铺时，每次调用都会将 MCP 授权权限与目标店铺的实时细粒度店铺权限（`shop_members.permissions_json`）取交集并拦截越权调用（例如仅拥有 `resources.operate` 的成员在 MCP 中只能调用 `write:devices`，无法调用 `write:players`）；
- 每次 MCP 调用与令牌刷新都会重新校验会话撤销状态、授权店铺列表（`shop_ids_json`）、MCP 权限集合、令牌、资源地址、用户禁用状态及目标店铺的实时成员角色与细粒度权限，撤销成员资格、降级店主、调整店铺列表或调整权限后立即生效。独立部署仅有旧员工账号时，需先建立平台登录账户与店铺成员关系。

访问令牌一小时有效。授权时请求并勾选 `offline_access` 会签发刷新令牌，刷新令牌每次使用都轮换，整个授权链从首次签发起最长 30 天，续期不延长这个期限。旧刷新令牌被重放会撤销整条授权链中的访问和刷新令牌，并在 `mcp_authorizations` 记录撤销原因 `refresh_replay`，客户端应串行刷新并保存新令牌。未请求或取消勾选 `offline_access` 时不签发刷新令牌。支持公开客户端、`token_endpoint_auth_method=none`、授权码、刷新令牌和 PKCE S256。通过动态注册获取 `client_id`，不支持远程 Client ID Metadata Document 注册。平台 Cookie 或原有 integration/machine token 无法直接调用 MCP。

## 细粒度权限与用户页会话管理

PRiSM 将 31 个 MCP 工具划分为 1 个基础入口工具与 10 项细粒度权限分类（5 项只读 / 自管理权限 + 5 项写入 / 设备控制权限）：

| 权限标识 | 所属 Scope | 说明 | 覆盖工具数 |
| --- | --- | --- | --- |
| 基础入口（始终可用） | `prism:read` | `list_authorized_shops`：查看当前会话已授权的店铺清单与角色 | 1 |
| `read:players` | `prism:read` | 在店与全部玩家、余额与持仓、场次详情、在店态势与操作预览 | 5 |
| `read:billing` | `prism:read` | 资产定义、计费效果、计费方案、调价计划、礼物兑换码与模拟计费 | 2 |
| `read:reports` | `prism:read` | 统一事件与审计检索、事件类型目录、营业报表分析与账单查询 | 4 |
| `read:resources` | `prism:read` | 店铺设置、资源、资源组、占用、设备状态、连接与边缘节点 | 2 |
| `manage:authorizations` | `prism:read` | 查询与撤销本人在各店铺的 MCP 授权 | 2 |
| `write:players` | `prism:write` | 玩家建档/启停/报表隐私选项、身份绑定解绑、余额与资产变更 | 3 |
| `write:sessions` | `prism:write` | 开始/停止场次、确认/改价/充值/批量结账、账单归档与前台收款 | 4 |
| `write:billing` | `prism:write` | 资产定义、计费效果、计费规则与调价、礼物与兑换码管理 | 4 |
| `write:resources` | `prism:write` | 店铺与报表设置、资源及资源组增删改 | 2 |
| `write:devices` | `prism:write` | 实体设备控制（`request_device_action`） | 1 |

授予任一 `write:*` 权限时会自动开放 `get_operation_status`（合计 31 个工具）。未授予的权限分类不会出现在 `tools/list` 中，调用也会被拒绝。

登录用户可在网页端「账号设置」（`/settings`）的 **OAuth 授权与会话** 面板统一复制 `/mcp` 接入地址并管理名下所有 MCP OAuth 会话：
- 查看活跃/可续期会话与已过期/已撤销的历史记录，包含客户端名称、授权店铺标签与各店实时角色、已授权时间、最近使用时间（`lastUsedAt`）、最近续期时间（`lastRefreshedAt`）、回调地址、撤销原因及令牌有效期；
- 在线编辑该会话的**授权店铺列表**（勾选或移除当前账号有权限的店铺），并在原始授权 `requested_scope` 允许且所选店铺中至少有一家可写的前提下，在线收窄或重新勾选权限分类，或关闭后台自动续期（保存后立即在当前访问令牌生效，关闭续期会立即删除刷新令牌且需重新授权才能开启）；
- 支持单个撤销、全部撤销（保留审计历史并立即使对应令牌失效）以及清理已失效历史记录。定时任务 `purgeExpiredPlatformState` 会周期清理已过期的 `mcp_grants`/`mcp_tokens`/`mcp_refresh_tokens` 及超过 30 天的已失效 `mcp_authorizations` 记录。

## 多店铺解析与工具清单

所有店铺作用域工具均支持可选参数 `shopCode`（店铺的 `public_id` 或内部 ID），解析规则如下：
- **先查店铺**：`list_authorized_shops` 返回 `{ defaultShopCode, shopCodeRequired, shops }`，列出本次会话已授权的店铺及其 `shopCode`、`name`、`timeZone`、`staffRole`、`canWrite`。
- **单店会话自动默认**：当前会话仅授权 1 家有效店铺时，调用工具可省略 `shopCode`（自动作用于该店），也可显式传入该店 `shopCode`。
- **多店会话显式指定**：当前会话授权 2 家及以上店铺时，调用店铺作用域工具必须传入 `shopCode`；若省略会直接返回 `SHOP_CODE_REQUIRED` 错误并提示先调用 `list_authorized_shops`，避免 AI 误操作其他店铺。
- **严格隔离**：传入不在当前会话已授权列表中的 `shopCode` 会立即被 `SHOP_NOT_AUTHORIZED` 拒绝；对混合授权中的只读成员店铺发起写调用会被目标店铺的实时权限检查拦截。

完整权限下，只读授权提供 `list_authorized_shops`、13 个只读工具与 2 个本人授权管理自查工具（共 16 个）；写授权额外提供 14 个领域聚合操作工具及 `get_operation_status`，合计 31 个工具。列表默认每页 50 条、上限 100 条，支持的分页参数由各工具 schema 指定。列表中的 `items`/`page`/`hasMore` 供客户端继续取页。

| 功能 | 工具 |
| --- | --- |
| 店铺列表与基础信息 | `list_authorized_shops`、`get_shop_info` |
| 玩家、在店态势与预览 | `list_players`（`liveOnly` 切换在店/全部）、`get_player`（含持仓与可选场次历史）、`get_player_session`、`get_live_status`（`roster`/`sessions`）、`preview_player_action`（`checkout`/`session_change`） |
| 资源、占用与设备状态 | `list_resources`（`view`: `resources`/`groups`/`occupancy`/`states`/`connections`/`nodes`） |
| 计费、礼物与模拟 | `list_billing_catalog`（`kind`: `asset_definitions`/`pricing_effects`/`pricing_configs`/`pricing_changes`/`presents`/`redemption_codes`，支持 `changeId`）、`simulate_billing` |
| 统一事件与审计检索 | `list_events`（支持 `category`/`scope`/`names`/`capability`/`playerId`/`resourceId`/`onlyEffects`/`from`/`to`/`before`）、`list_event_types` |
| 账单与营业报表 | `get_reports`（`view`: `analytics`/`summary`/`players`/`settlements`）、`query_checkouts`（按 `checkoutId`、`playerId` 或 `from`/`to`） |
| 本人授权管理 | `list_mcp_authorizations`、`revoke_mcp_authorization` |

玩家查询省略聊天平台身份绑定。设备和节点返回可读身份与状态，省略连接凭据、节点通道和配置。兑换码列表省略可使用的兑换码字符串，`list_events` 返回自声明 `display` 与结构化 `effects`、省略原始 `payload`（统一替代原分散的玩家兑换记录、资产流水、资源占用历史与操作日志工具）。旧版访问令牌通过迁移补充独立随机授权 ID 与 `mcp_authorizations`（含 `shop_ids_json`）记录，已有访问能力和有效期保留。令牌管理只返回应用名称、店铺列表及各店角色、授权范围与权限集合、授权 ID、是否为当前授权、访问及刷新有效期与会话活动时间，不返回令牌或摘要。

余额、消费账单、资产中的货币数量、报表与模拟金额为人民币元。计费规则、礼物资产定义和计费效果保持现有员工 API 的字段及单位，时间保留带时区的 ISO 时间戳。`get_reports(view="analytics")` 支持最近 7/14/30 天或同时指定 `startDate`/`endDate`（店铺当地日期，最多 366 天），复用后台报表排除规则。`query_checkouts` 传 `checkoutId` 返回单张账单详情，传 `playerId` 默认列出该玩家全部账单（含归档），传 `from`/`to` 按 ISO 时间范围查询。

`preview_player_action` 和 `simulate_billing` 只计算预览。模拟使用店铺当前计费规则，不包含玩家资产、历史已付费用。资源占用查询沿用服务端的衍生状态同步行为，不执行设备控制、充值、资产调整或结账。

`list_mcp_authorizations` 列出当前登录用户的活跃 MCP 授权及其关联店铺清单。`revoke_mcp_authorization` 接受列表中的 `authorizationId`，幂等撤销该用户的整条授权链。工具标记为 `readOnlyHint=false`、`destructiveHint=true`，客户端应仅在用户要求断开授权时调用。撤销当前授权后，后续调用与刷新均失效。

## 写操作

写客户端需请求 `prism:read prism:write offline_access` 并完成店家同意。已有只读访问令牌及其刷新链保留原有范围，刷新不会增加写权限。授权页明确展示操作范围，写工具只向当前具备写权限的店铺及员工开放，店主专用操作继续由原 API 检查店主身份。员工降级或成员资格撤销后，每次调用、权限/店铺调整和令牌刷新都会重新检查权限。

| 功能 | 操作工具 |
| --- | --- |
| 玩家与身份 | `manage_player`（`create`/`set_status`/`set_report_options`）、`manage_player_identity`（`bind`/`unbind`） |
| 钱包与资产 | `adjust_player_balance`（`adjust_wallet`/`grant_assets`/`adjust_assets`） |
| 场次、结账与前台 | `manage_player_session`（`start`/`stop`）、`checkout_player`（`mode`: `normal`/`override`/`recharge`/`all`）、`set_checkout_archived`、`manage_cashier`（`register`/`start_visit`/`settle_checkout`） |
| 资产定义与计费效果 | `manage_asset_definition`（`save`/`archive`/`restore`）、`manage_pricing_effect`（`save`/`archive`/`restore`） |
| 计费规则与调价 | `manage_pricing`（`create_config`/`update_config`/`archive_config`/`restore_config`/`save_change`/`cancel_change`/`apply_change`） |
| 礼物与兑换码 | `manage_presents`（`create_present`/`archive_present`/`restore_present`/`create_code`/`create_code_batch`/`revoke_code`） |
| 店铺与资源 | `update_shop_settings`（`target`: `shop`/`report`）、`manage_resource`（`target`: `resource`/`group`, `action`: `create`/`update`/`delete`） |
| 设备 | `request_device_action` |

写工具使用固定的现有商家 API 入口，继承员工角色校验、计费与资产规则、资源能力限制、事件发布和操作记录。资源创建和更新覆盖身份、启停、别名、容量和计费绑定。`request_device_action` 覆盖电源、门禁、投币、读卡、按键、空调及桌游入座动作。`manage_presents` 的 `create_code` 和 `create_code_batch` 会返回本次生成的可用兑换码，需写授权。

所有操作工具必须提供 UUID `operationId`，相同用户在相同店铺中重试同一操作时复用该编号及参数。重复请求返回保存的结果并标记 `replayed=true`，同一编号用于其他参数或操作会冲突。返回 `{ operationId, status, replayed, data }`，`status` 是原 API 的 HTTP 状态，API 拒绝时 MCP 返回 `isError=true`。余额调整的余额、持有量和流水中的货币数量统一为人民币元。`adjust_player_balance(action="adjust_wallet")` 遵循现有 API 的免费余额默认规则，`checkout_player(mode="recharge")` 使用付费余额及原子结账规则。

开始场次前可用 `preview_player_action(action="session_change")` 取得 `expectedRevision`，空初始状态的合法 revision 可以为空字符串。前台收款需使用 `preview_player_action(action="checkout")` 的 `previewedAt`、`sessionIds` 和 `expectedTotal`。`checkout_player(mode="all")` 按现有 API 逐人执行，可能部分完成。

响应丢失或设备结果不确定时，用 `get_operation_status`（同样支持 `shopCode`）查询同一编号，配合账单、在店玩家和 `list_events` 确认结果。`pending`/`unknown` 表示结果仍需核对，工具不会用新编号自动重做。`completed` 表示 API 响应已保存，设备执行结果还需读取返回命令状态或 `list_events`。MCP 操作记录使用 `kind=mcp/<toolName>`，用户、店铺和请求摘要绑定在现有 `player_operations` 表内。

本地初始化已对齐 D1 的 `player_operations` 结构，旧本地 `type` 记录事务迁移为 `kind` 并保留为 `unknown`，保留已有记录和设备关联。共享变更订阅所需的 `live_activity_tokens` 表也与已有 D1 迁移对齐。

## OAuth 端点与账号管理端点

- `GET /.well-known/oauth-protected-resource/mcp` 与 `GET /.well-known/oauth-protected-resource` 返回统一资源 `${APP_ORIGIN}/mcp` 的受保护资源元数据。
- `GET /.well-known/oauth-authorization-server` 返回授权服务器元数据。
- `POST /oauth/mcp/register` 接受 JSON `client_name`、`redirect_uris`，返回公开 `client_id`。回调须为 HTTPS 或 localhost/回环地址的 HTTP，精确匹配注册地址。
- `GET /oauth/mcp/authorize` 接受 `client_id`、`redirect_uri`、`response_type=code`、`code_challenge`、`code_challenge_method=S256`、`resource`（必须精确等于 `${APP_ORIGIN}/mcp`）、`scope=prism:read`、`scope=prism:read offline_access` 或 `scope=prism:read prism:write offline_access` 和可选 `state`，返回带 CSP nonce、可选授权店铺复选列表与细粒度权限选项的授权确认页；浏览器 `Accept: text/html` 报错返回同样式错误页。
- `POST /oauth/mcp/consent` 为登录用户提交的授权表单，支持提交所选 `shop` 店铺列表、`perm` 权限列表及 `offline_access` 开关，随机请求标识绑定用户并一次性消费，五分钟过期。
- `POST /oauth/mcp/token` 使用表单编码，传入 `grant_type=authorization_code`、`client_id`、`code`、`redirect_uri`、`resource`、`code_verifier`。授权码两分钟有效，原子消费一次，并创建 `mcp_authorizations` 会话记录。
- `POST /oauth/mcp/token` 也接受 `grant_type=refresh_token`、`client_id`、`refresh_token`，可选 `resource` 和 `scope` 必须与当前生效授权一致。刷新前重查会话撤销状态、用户、已授权店铺集合及员工权限，响应返回新的 `access_token` 与 `refresh_token`，并更新 `last_refreshed_at`。
- `GET /oauth/mcp/authorizations` 使用平台登录会话，列出当前用户的全部活跃授权。
- `DELETE /oauth/mcp/authorizations/:authorizationId` 使用平台登录会话，撤销本人授权。移除店铺成员资格后仍可撤销本人已签发的授权。
- `POST /oauth/mcp/revoke` 使用表单编码，传入 `client_id` 和 `token`，支持访问或刷新令牌，并撤销同一授权链的所有令牌。重复撤销也成功。
- `GET /api/v1/account/oauth-authorizations` 使用平台登录会话，列出当前用户的全部活跃与历史 OAuth 会话，并返回完整 `permissionsCatalog` 与当前可授权的 `availableShops` 列表。
- `PATCH /api/v1/account/oauth-authorizations/:id` 使用平台登录会话，在线调整会话的授权店铺集合 `shopIds`、权限分类或关闭 `offlineAccess`（所选店铺均须归当前用户管理且至少保留一家，不可突破原始 `requested_scope` 或所选店铺实时写权限，不可重新开启已关闭的 `offlineAccess`）。
- `DELETE /api/v1/account/oauth-authorizations/:id` 使用平台登录会话，撤销指定 OAuth 会话（与是否在原店铺仍有成员身份无关）。
- `POST /api/v1/account/oauth-authorizations/revoke-all` 使用平台登录会话，批量撤销当前用户全部活跃 OAuth 会话（可选传 `shopId` 按关联店铺筛选撤销）。
- `DELETE /api/v1/account/oauth-authorizations/history` 使用平台登录会话，清理已过期或已撤销的 OAuth 历史记录，保留活跃会话。

客户端调用 MCP 时发送 `Authorization: Bearer <access_token>`，并按 Streamable HTTP 协议设置 Accept。授权码、访问令牌与刷新令牌只存 SHA-256 摘要。注册与授权交换有限流，OAuth 请求体上限 16 KiB，MCP 请求体上限 64 KiB。过期记录不再参与鉴权，定时清理任务会自动清理过期 grants/tokens/refresh tokens 以及超过 30 天的已失效授权记录。已消费刷新令牌保留到授权链过期，以检测重放。

## 验证

`bun test packages/server/test/mcp.test.ts` 覆盖真实 SQLite 下的 31 个工具与权限映射完整性、统一事件检索（`list_events` / `list_event_types`）、统一 `/mcp` 资源发现与旧按店端点下线（404/400）、多店铺 OAuth 同意勾选与单店默认 / 多店强制 `shopCode` 规则、混合可写/只读角色跨店隔离、升级后的中英文授权 UI 与 CSP nonce、只读员工自动降级、细粒度权限子集授权与运行时立即生效、用户账号页 `/api/v1/account/oauth-authorizations*` 跨店查询/在线调整授权店铺与权限/关闭续期/单个及批量撤销/历史清理、操作幂等与丢失响应、角色降级、原 API 操作和审计、旧本地数据库及 `0070` D1 迁移升级、cron 过期清理、长 OAuth 登录回跳路径，以及动态注册、登录授权、PKCE、授权码并发消费、资源绑定、刷新轮换及重放撤销、MCP JSON-RPC 初始化与调用、未授权店铺拒绝、金额单位、只读工具、本人授权隔离、成员撤销和令牌撤销，也会启动真实 Bun HTTP 服务并用独立 Node 客户端验证网络请求体与协议兼容。构建检查使用 `bun run typecheck` 与 `bun run check:platform`。已用独立 Node SDK 客户端完成 HTTP OAuth 发现、动态注册、PKCE、刷新轮换及两个工具调用，MCP Inspector CLI 识别全部只读工具并调用授权查询；独立客户端通过公开 HTTPS 成功调用 34 个新增查询；测试数据为隔离数据库中的合成店铺与玩家。已通过当前 ChatGPT 自定义 MCP 连接调用在店玩家与结账预览。将合成测试库中仅 ChatGPT 的访问令牌设为过期后，再次调用成功，并确认新访问令牌签发、旧刷新令牌已消费，验证自动续期。

独立 Node SDK 客户端已通过公开 HTTPS 取得写授权，识别全部写与只读工具，并完成创建玩家、12.34 元充值与重复请求、参数冲突拒绝、操作状态查询、计费配置、场次开始和停止、结账去重、账单归档、礼物及兑换码、资源与资源组增删改，以及刷新后保留写权限的验证。测试使用隔离合成店铺；未验证实体设备的实际执行。

## ChatGPT 验收

浏览器客户端发送 Origin 时，需要将其准确来源加入 `EXTRA_ALLOWED_ORIGINS`。ChatGPT 可配置为 `https://chatgpt.com,https://chat.openai.com`，`APP_ORIGIN` 则保持 PRiSM 自身的公开 HTTPS 来源，使用临时隧道时也需与隧道地址一致。漏配会在注册、授权表单或 MCP POST 上返回 `FORBIDDEN / 请求来源无效`。服务端继续拒绝其他未配置来源。

部分 OAuth 用户代理提交授权表单时发送 `Origin: null`。仅 `POST /oauth/mcp/consent` 接受这种来源，接口继续检查登录会话、绑定该用户的随机授权请求标识、有效期和一次性消费状态。不会向 null 来源开放 CORS 读取，其他写接口仍拒绝 null 来源。无需把 `null` 加入全局来源白名单。

在 ChatGPT 的自定义 MCP/插件添加入口输入可从客户端访问的统一服务 URL（`https://你的域名/mcp`），选择 OAuth，并在 PRiSM 授权页面登录并勾选要授权的店铺与权限。远程连接使用公开 HTTPS 地址，本地开发环境可通过临时 HTTPS 隧道提供测试地址。自动续期须请求 `offline_access`。具体入口随 ChatGPT 版本和工作区配置变化，参见 [OpenAI 官方接入说明](https://developers.openai.com/api/docs/guides/custom-mcp-server)。

连接后询问“我授权了哪些店铺”或“列出当前在店玩家”，检查是否先通过 `list_authorized_shops` 确定 `shopCode` 并调用 `list_live_players`，再用结果中的 `playerId`（以及多店时的 `shopCode`）请求结账预览，检查 `preview_checkout` 返回结果。续期测试可在隔离测试数据库将该访问令牌的 `expires_at` 调整为过去，继续查询并核对客户端使用 `refresh_token` 换取新令牌。

更新服务端后，在 ChatGPT 的自定义 MCP/插件管理页刷新工具清单，以加载新增工具。使用同一 `/mcp` 地址和持久化授权数据库时可以保留已有连接，无需因更新工具而重新授权。

新增写能力时需要重新连接并同意 `prism:write`，再刷新 ChatGPT 工具清单。仅刷新清单会保留既有只读授权。验证写工具应使用隔离测试店铺，覆盖创建玩家、余额调整重复请求、场次和结账、商品和计费配置，以及授权降级与撤销。

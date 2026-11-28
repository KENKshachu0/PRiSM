# MCP 店家接入

PRiSM 提供无状态 Streamable HTTP MCP 服务，地址为 `https://你的域名/mcp/店铺public_id`。Bun 与 Cloudflare Worker 共用实现。设置 `APP_ORIGIN` 为用户实际访问的公开源地址，本地可使用 `http://localhost:8787`。

## 初始化

Worker 部署前应用 `0068_mcp_oauth.sql`、`0069_mcp_refresh_tokens.sql`、`0070_mcp_authorization_families.sql` 和 `0071_mcp_write_scope.sql`，本地 Bun 初始化会自动创建对应表，并升级已有 MCP 表。运行 `bun run dev:local` 后，在支持 Streamable HTTP、OAuth 授权码与动态客户端注册的 MCP 客户端中添加上述 URL。客户端必须支持授权请求和换取令牌时传递 `resource`，并请求 `prism:read offline_access` 权限以启用自动续期。

连接后客户端会打开 PRiSM 登录和授权页。店家登录已有平台账户，检查应用名称、回调地址、店铺与权限，再选择允许读取或拒绝。每次调用都会检查令牌、资源地址、店铺、用户禁用状态及当前员工权限，撤销店铺成员资格后立即失效。独立部署仅有旧员工账号时，需先建立平台登录账户与店铺成员关系。

访问令牌一小时有效。授权时请求 `offline_access` 会签发刷新令牌，授权页同时提示后台续期。刷新令牌每次使用都轮换，整个授权链从首次签发起最长 30 天，续期不延长这个期限。旧刷新令牌被重放会撤销整条授权链中的访问和刷新令牌，客户端应串行刷新并保存新令牌。未请求 `offline_access` 时不签发刷新令牌。支持公开客户端、`token_endpoint_auth_method=none`、授权码、刷新令牌和 PKCE S256。通过动态注册获取 client_id，不支持远程 Client ID Metadata Document 注册。请求中的店铺地址须使用 public_id。平台 Cookie 或原有 integration/machine token 无法直接调用 MCP。

## 工具

只读授权提供 38 个只读工具与 1 个本人授权撤销工具。写授权额外提供 51 个操作工具及 `get_operation_status`，合计 91 个工具。所有工具仅访问授权店铺，每次调用重新验证用户及员工权限。列表默认每页 50 条、上限 100 条，支持的分页参数由各工具 schema 指定。列表中的 `items`/`page`/`hasMore` 供客户端继续取页。

| 功能 | 工具 |
| --- | --- |
| 店铺与玩家 | `get_shop_info`、`list_players`、`get_player`、`list_live_players`、`list_roster` |
| 玩家资产及历史 | `get_player_assets`、`list_player_sessions`、`get_player_session`、`list_player_redemptions`、`list_player_checkouts` |
| 当前场次与资源 | `list_active_sessions`、`list_resources`、`list_resource_groups`、`list_resource_occupancy`、`list_occupancy_history` |
| 设备与节点 | `list_device_states`、`list_machine_connections`、`list_nodes` |
| 计费与资产定义 | `list_asset_definitions`、`list_pricing_effects`、`list_pricing_configs`、`list_pricing_changes`、`get_pricing_change` |
| 礼物与商品 | `list_presents`、`list_redemption_codes`、`list_business_items`、`list_business_orders` |
| 账单与报表 | `get_reports_summary`、`get_reports_analytics`、`list_checkouts`、`get_checkout`、`list_report_players`、`list_settlements` |
| 操作记录与预览 | `list_operation_events`、`preview_checkout`、`preview_session_change`、`simulate_billing` |
| 本人授权管理 | `list_mcp_authorizations`、`revoke_mcp_authorization` |

玩家查询省略聊天平台身份绑定。设备和节点返回可读身份与状态，省略连接凭据、节点通道和配置。兑换记录与兑换码列表省略可使用的兑换码字符串，操作记录省略原始 payload。旧版访问令牌通过迁移补充独立随机授权 ID，已有访问能力和有效期保留。令牌管理只返回应用名称、授权范围、授权 ID、是否为当前授权、访问及刷新有效期与状态，不返回令牌或摘要。

余额、消费账单、资产中的货币数量、报表与模拟金额为人民币元。计费规则、礼物资产定义和计费效果保持现有员工 API 的字段及单位，时间保留带时区的 ISO 时间戳。`get_reports_analytics` 支持最近 7/14/30 天或同时指定 `startDate`/`endDate`（店铺当地日期，最多 366 天），复用后台报表排除规则。`list_checkouts` 按 ISO 时间范围筛选，`list_player_checkouts` 则列出某玩家所有账单并包含归档记录。

`preview_checkout`、`preview_session_change` 和 `simulate_billing` 只计算预览。模拟使用店铺当前计费规则，不包含玩家资产、历史已付费用。资源占用查询沿用服务端的衍生状态同步行为，不执行设备控制、充值、资产调整或结账。

`list_mcp_authorizations` 仅列出当前登录用户在本店的授权。`revoke_mcp_authorization` 接受列表中的 `authorizationId`，幂等撤销该用户在本店的整条授权链。工具标记为 `readOnlyHint=false`、`destructiveHint=true`，客户端应仅在用户要求断开授权时调用。撤销当前授权后，后续调用与刷新均失效。

## 写操作

写客户端需请求 `prism:read prism:write offline_access` 并重新完成店家同意。已有只读访问令牌及其刷新链保留原有范围，刷新不会增加写权限。授权页明确展示操作范围，写工具只向当前具备写权限的员工开放，店主专用操作继续由原 API 检查店主身份。员工降级或成员资格撤销后，每次调用和令牌刷新都会重新检查权限。

| 功能 | 操作工具 |
| --- | --- |
| 玩家与身份 | `create_player`、`set_player_status`、`bind_player_identity`、`unbind_player_identity` |
| 钱包与资产 | `adjust_wallet`、`grant_player_assets`、`adjust_player_assets` |
| 场次 | `start_player_session`、`stop_player_session` |
| 结账与报表 | `checkout_player`、`override_player_checkout`、`recharge_and_checkout_player`、`checkout_all_players`、`set_checkout_archived`、`set_player_report_options`、`set_report_settings` |
| 店铺与资源 | `update_shop_settings`、`create_resource`、`update_resource`、`delete_resource`、`create_resource_group`、`update_resource_group`、`delete_resource_group` |
| 前台收款 | `register_cashier_profile`、`start_cashier_visit`、`settle_cashier_checkout` |
| 资产定义 | `save_asset_definition`、`archive_asset_definition`、`restore_asset_definition`、`save_pricing_effect`、`archive_pricing_effect`、`restore_pricing_effect` |
| 计费与调价 | `create_pricing_config`、`update_pricing_config`、`archive_pricing_config`、`restore_pricing_config`、`save_pricing_change`、`cancel_pricing_change`、`apply_pricing_change` |
| 礼物与兑换码 | `create_present`、`archive_present`、`restore_present`、`create_redemption_code`、`create_redemption_code_batch`、`revoke_redemption_code` |
| 商品与订单 | `create_business_item`、`archive_business_item`、`restore_business_item`、`fulfill_business_order`、`cancel_business_order` |
| 设备 | `request_device_action` |

写工具使用固定的现有商家 API 入口，继承员工角色校验、计费与资产规则、资源能力限制、事件发布和操作记录。资源创建和更新覆盖身份、启停、别名、容量和计费绑定。`request_device_action` 覆盖电源、门禁、投币、读卡、按键、空调及桌游入座动作。`create_redemption_code` 和批量创建会返回本次生成的可用兑换码，需写授权。

所有操作工具必须提供 UUID `operationId`，相同用户在相同店铺中重试同一操作时复用该编号及参数。重复请求返回保存的结果并标记 `replayed=true`，同一编号用于其他参数或操作会冲突。返回 `{ operationId, status, replayed, data }`，`status` 是原 API 的 HTTP 状态，API 拒绝时 MCP 返回 `isError=true`。余额调整的余额、持有量和流水中的货币数量统一为人民币元。普通充值遵循现有 API 的免费余额默认规则，`recharge_and_checkout_player` 使用付费余额及原子结账规则。

开始场次前可用 `preview_session_change` 取得 `expectedRevision`，空初始状态的合法 revision 可以为空字符串。前台收款需使用 `preview_checkout` 的 `previewedAt`、`sessionIds` 和 `expectedTotal`。批量结账按现有 API 逐人执行，可能部分完成。

响应丢失或设备结果不确定时，用 `get_operation_status` 查询同一编号，配合账单、在店玩家和操作记录确认结果。`pending`/`unknown` 表示结果仍需核对，工具不会用新编号自动重做。`completed` 表示 API 响应已保存，设备执行结果还需读取返回命令状态或操作记录。MCP 操作记录使用 `kind=mcp/<toolName>`，用户、店铺和请求摘要绑定在现有 `player_operations` 表内。

本地初始化已对齐 D1 的 `player_operations` 结构，旧本地 `type` 记录事务迁移为 `kind` 并保留为 `unknown`，保留已有记录和设备关联。共享变更订阅所需的 `live_activity_tokens` 表也与已有 D1 迁移对齐。

## OAuth 端点

- `GET /.well-known/oauth-protected-resource/mcp/:shopCode` 返回资源元数据。
- `GET /.well-known/oauth-authorization-server` 返回授权服务器元数据。
- `POST /oauth/mcp/register` 接受 JSON `client_name`、`redirect_uris`，返回公开 `client_id`。回调须为 HTTPS 或 localhost/回环地址的 HTTP，精确匹配注册地址。
- `GET /oauth/mcp/authorize` 接受 `client_id`、`redirect_uri`、`response_type=code`、`code_challenge`、`code_challenge_method=S256`、`resource`、`scope=prism:read`、`scope=prism:read offline_access` 或 `scope=prism:read prism:write offline_access` 和可选 `state`。
- `POST /oauth/mcp/consent` 为登录用户提交的授权表单，随机请求标识绑定用户并一次性消费，五分钟过期。
- `POST /oauth/mcp/token` 使用表单编码，传入 `grant_type=authorization_code`、`client_id`、`code`、`redirect_uri`、`resource`、`code_verifier`。授权码两分钟有效，原子消费一次。
- `POST /oauth/mcp/token` 也接受 `grant_type=refresh_token`、`client_id`、`refresh_token`，可选 `resource` 和 `scope` 必须与授权时一致。刷新前重查用户和员工权限，响应返回新的 `access_token` 与 `refresh_token`。
- `GET /oauth/mcp/authorizations/:shopCode` 使用平台登录会话，列出本人在该店铺的授权。
- `DELETE /oauth/mcp/authorizations/:shopCode/:authorizationId` 使用平台登录会话，撤销本人授权。移除店铺成员资格后仍可撤销本人已签发的授权。
- `POST /oauth/mcp/revoke` 使用表单编码，传入 `client_id` 和 `token`，支持访问或刷新令牌，并撤销同一授权链的所有令牌。重复撤销也成功。

客户端调用 MCP 时发送 `Authorization: Bearer <access_token>`，并按 Streamable HTTP 协议设置 Accept。授权码、访问令牌与刷新令牌只存 SHA-256 摘要。注册与授权交换有限流，OAuth 请求体上限 16 KiB，MCP 请求体上限 64 KiB。过期记录不再参与鉴权，目前未配置自动清理任务，可定期删除过期 grants/tokens。已消费刷新令牌需保留到授权链过期，以检测重放。

## 验证

`bun test packages/server/test/mcp.test.ts` 覆盖真实 SQLite 下的读写授权隔离、操作幂等与丢失响应、角色降级、原 API 操作和审计、旧本地数据库升级，以及动态注册、登录授权、PKCE、授权码并发消费、资源绑定、刷新轮换及重放撤销、MCP JSON-RPC 初始化与调用、跨店拒绝、金额单位、只读工具、本人授权隔离、成员撤销和令牌撤销，也会启动真实 Bun HTTP 服务并用独立 Node 客户端验证网络请求体与协议兼容。构建检查使用 `bun run typecheck` 与 `bun run check:platform`。已用独立 Node SDK 客户端完成 HTTP OAuth 发现、动态注册、PKCE、刷新轮换及两个工具调用，MCP Inspector CLI 识别全部 39 个工具并调用授权查询；独立客户端通过公开 HTTPS 成功调用 34 个新增查询；测试数据为隔离数据库中的合成店铺与玩家。已通过当前 ChatGPT 自定义 MCP 连接调用在店玩家与结账预览。将合成测试库中仅 ChatGPT 的访问令牌设为过期后，再次调用成功，并确认新访问令牌签发、旧刷新令牌已消费，验证自动续期。


独立 Node SDK 客户端已通过公开 HTTPS 取得写授权，识别全部 91 个工具，并完成创建玩家、12.34 元充值与重复请求、参数冲突拒绝、操作状态查询、计费配置、场次开始和停止、结账去重、账单归档、礼物及兑换码、资源与资源组增删改，以及刷新后保留写权限的验证。测试使用隔离合成店铺；未验证实体设备的实际执行。

## ChatGPT 验收

浏览器客户端发送 Origin 时，需要将其准确来源加入 `EXTRA_ALLOWED_ORIGINS`。ChatGPT 可配置为 `https://chatgpt.com,https://chat.openai.com`，`APP_ORIGIN` 则保持 PRiSM 自身的公开 HTTPS 来源，使用临时隧道时也需与隧道地址一致。漏配会在注册、授权表单或 MCP POST 上返回 `FORBIDDEN / 请求来源无效`。服务端继续拒绝其他未配置来源。

部分 OAuth 用户代理提交授权表单时发送 `Origin: null`。仅 `POST /oauth/mcp/consent` 接受这种来源，接口继续检查登录会话、绑定该用户的随机授权请求标识、有效期和一次性消费状态。不会向 null 来源开放 CORS 读取，其他写接口仍拒绝 null 来源。无需把 `null` 加入全局来源白名单。

在 ChatGPT 的自定义 MCP/插件添加入口输入可从客户端访问的服务 URL，选择 OAuth，并完成 PRiSM 登录与店家授权。远程连接使用公开 HTTPS 地址，本地开发环境可通过临时 HTTPS 隧道提供测试地址。自动续期须请求 `offline_access`。具体入口随 ChatGPT 版本和工作区配置变化，参见 [OpenAI 官方接入说明](https://developers.openai.com/api/docs/guides/custom-mcp-server)。

连接后询问“列出当前在店玩家”，检查是否调用 `list_live_players`，再用结果中的 playerId 请求结账预览，检查 `preview_checkout` 返回结果。续期测试可在隔离测试数据库将该访问令牌的 expires_at 调整为过去，继续查询并核对客户端使用 refresh_token 换取新令牌。

更新服务端后，在 ChatGPT 的自定义 MCP/插件管理页刷新工具清单，以加载新增工具。使用同一地址和持久化授权数据库时可以保留已有连接，无需因更新工具而重新授权。

新增写能力时需要重新连接并同意 `prism:write`，再刷新 ChatGPT 工具清单。仅刷新清单会保留既有只读授权。验证写工具应使用隔离测试店铺，覆盖创建玩家、余额调整重复请求、场次和结账、商品和计费配置，以及授权降级与撤销。
